package model

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func fixturesDir(t *testing.T) string {
	t.Helper()
	// inspector/internal/model → ../../../test/fixtures/run-log
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "test", "fixtures", "run-log"))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func at(sec int) time.Time {
	return time.Date(2026, 7, 23, 4, 0, sec, 0, time.UTC)
}

func entryEvent(id int64, cardID, notes string, ts time.Time) Input {
	entry, _ := json.Marshal(map[string]string{
		"author": "pi", "commit_hash": "abc1234", "timestamp": ts.Format(time.RFC3339), "notes": notes,
	})
	diff, _ := json.Marshal(map[string]any{"field": "work_log", "entry_id": fmt.Sprintf("e%d", id), "entry": json.RawMessage(entry), "index": id})
	return Input{Event: Event{ID: id, CardID: cardID, Type: "item_appended", Actor: "pi", At: ts, Diff: diff}}
}

func commentEvent(id int64, cardID, body string, ts time.Time) Input {
	diff, _ := json.Marshal(map[string]string{"comment_id": fmt.Sprintf("cm%d", id)})
	return Input{Event: Event{ID: id, CardID: cardID, Type: "comment_added", Actor: "pi", At: ts, Diff: diff}, CommentBody: body}
}

func statusEvent(id int64, cardID, before, after, actor string, ts time.Time) Input {
	diff, _ := json.Marshal(map[string]string{"before": before, "after": after})
	return Input{Event: Event{ID: id, CardID: cardID, Type: "status_changed", Actor: actor, At: ts, Diff: diff}}
}

func ownerEvent(id int64, cardID, after, actor string, ts time.Time) Input {
	diff, _ := json.Marshal(map[string]string{"before": "", "after": after})
	return Input{Event: Event{ID: id, CardID: cardID, Type: "owner_changed", Actor: actor, At: ts, Diff: diff}}
}

// TestMarkerFixtures pins the marker grammar against the shared fixture file
// — the same cases the TypeScript side round-trips.
func TestMarkerFixtures(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(fixturesDir(t), "markers.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Cases []struct {
			Name   string `json:"name"`
			Line   string `json:"line"`
			Parsed struct {
				RunID  string `json:"runId"`
				Event  string `json:"event"`
				Phase  string `json:"phase"`
				Detail string `json:"detail"`
			} `json:"parsed"`
		} `json:"cases"`
		NonMarkers []string `json:"nonMarkers"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	for _, c := range fx.Cases {
		m := parseMarker(c.Line)
		if m == nil {
			t.Fatalf("%s: expected marker, got nil", c.Name)
		}
		if m.runID != c.Parsed.RunID || m.event != c.Parsed.Event || m.phase != c.Parsed.Phase || m.detail != c.Parsed.Detail {
			t.Errorf("%s: got %+v want %+v", c.Name, m, c.Parsed)
		}
	}
	for _, line := range fx.NonMarkers {
		if m := parseMarker(line); m != nil {
			t.Errorf("non-marker parsed: %q → %+v", line, m)
		}
	}
}

// TestWorkLogSequenceFixture folds the canonical work_log run and checks the
// reconstructed timeline matches the fixture's expectation.
func TestWorkLogSequenceFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(fixturesDir(t), "sequence-worklog.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		RunID          string `json:"runId"`
		CardID         string `json:"cardId"`
		WorkLogEntries []struct {
			Notes     string    `json:"notes"`
			Timestamp time.Time `json:"timestamp"`
		} `json:"workLogEntries"`
		TerminalComment  string   `json:"terminalComment"`
		ExpectedTimeline []string `json:"expectedTimeline"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	f := NewFolder()
	var id int64 = 1
	for _, e := range fx.WorkLogEntries {
		f.Apply(entryEvent(id, fx.CardID, e.Notes, e.Timestamp))
		id++
	}
	f.Apply(commentEvent(id, fx.CardID, fx.TerminalComment, at(30)))

	runs := f.Runs()
	if len(runs) != 1 {
		t.Fatalf("want 1 run, got %d", len(runs))
	}
	r := runs[0]
	if r.RunID != fx.RunID || r.State != StateDone || r.Tier != TierMarkerEntry {
		t.Fatalf("run = %+v", r)
	}
	var got []string
	for _, item := range r.Timeline {
		got = append(got, item.Label)
	}
	want := make([]string, len(fx.ExpectedTimeline))
	for i, l := range fx.ExpectedTimeline {
		want[i] = l
	}
	if len(got) != len(want) {
		t.Fatalf("timeline %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("timeline[%d] = %q want %q", i, got[i], want[i])
		}
	}
}

// TestReplaceFromCardSeedsFromMaterializedTrail is the trim-proof catch-up
// path: work_log + comments on the card, no events feed.
func TestReplaceFromCardSeedsFromMaterializedTrail(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(fixturesDir(t), "sequence-worklog.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		RunID          string `json:"runId"`
		CardID         string `json:"cardId"`
		WorkLogEntries []struct {
			Notes     string    `json:"notes"`
			Timestamp time.Time `json:"timestamp"`
		} `json:"workLogEntries"`
		TerminalComment  string   `json:"terminalComment"`
		ExpectedTimeline []string `json:"expectedTimeline"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	snap := CardSnapshot{ID: fx.CardID, Title: "from card"}
	for _, e := range fx.WorkLogEntries {
		snap.WorkLog = append(snap.WorkLog, WorkLogEntry{Notes: e.Notes, Author: "pi", Timestamp: e.Timestamp})
	}
	snap.Comments = append(snap.Comments, CommentBody{
		Body: fx.TerminalComment, Author: "pi",
		CreatedAt: time.Date(2026, 7, 23, 4, 6, 0, 0, time.UTC),
	})

	f := NewFolder()
	f.ReplaceFromCard(snap)
	runs := f.Runs()
	if len(runs) != 1 || runs[0].RunID != fx.RunID || runs[0].State != StateDone {
		t.Fatalf("runs = %+v", runs)
	}
	if runs[0].CardTitle != "from card" {
		t.Errorf("title = %q", runs[0].CardTitle)
	}
	var got []string
	for _, item := range runs[0].Timeline {
		got = append(got, item.Label)
	}
	if len(got) != len(fx.ExpectedTimeline) {
		t.Fatalf("timeline %v want %v", got, fx.ExpectedTimeline)
	}
	for i := range fx.ExpectedTimeline {
		if got[i] != fx.ExpectedTimeline[i] {
			t.Errorf("timeline[%d] = %q want %q", i, got[i], fx.ExpectedTimeline[i])
		}
	}
	// Re-seed replaces prior runs for the card (no duplicates).
	f.ReplaceFromCard(snap)
	if len(f.Runs()) != 1 {
		t.Fatalf("re-seed duplicates: %d", len(f.Runs()))
	}
}

// TestCommentOnlySequenceFixture folds the comment-only run.
func TestCommentOnlySequenceFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(fixturesDir(t), "sequence-comment-only.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		RunID    string   `json:"runId"`
		CardID   string   `json:"cardId"`
		Comments []string `json:"comments"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	f := NewFolder()
	for i, c := range fx.Comments {
		f.Apply(commentEvent(int64(i+1), fx.CardID, c, at(i)))
	}
	runs := f.Runs()
	if len(runs) != 1 || runs[0].RunID != fx.RunID || runs[0].State != StateFailed || runs[0].Tier != TierMarkerComment {
		t.Fatalf("runs = %+v", runs)
	}
}

func TestDuplicateAndOutOfOrderEventsAreIdempotent(t *testing.T) {
	f := NewFolder()
	card := "card_0123456789abcdef0123456789abcdef"
	start := entryEvent(10, card, "[pi-run pr_ly0abc12_deadbeef start]", at(0))
	phase := entryEvent(11, card, "[pi-run pr_ly0abc12_deadbeef phase=editing]", at(5))
	done := commentEvent(12, card, "[pi-run pr_ly0abc12_deadbeef done] → review", at(9))
	f.Apply(start)
	f.Apply(phase)
	f.Apply(phase) // duplicate
	f.Apply(done)
	f.Apply(start) // replay of an older event after terminal
	f.Apply(phase) // late replay must not resurrect
	r := f.Runs()[0]
	if r.State != StateDone {
		t.Fatalf("state = %s", r.State)
	}
	if len(r.Timeline) != 3 {
		t.Fatalf("timeline = %+v", r.Timeline)
	}
}

func TestHeuristicRunOpensAndCloses(t *testing.T) {
	f := NewFolder()
	card := "card_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	f.Apply(ownerEvent(1, card, "claude", "claude", at(0)))
	f.Apply(statusEvent(2, card, "todo", "in_progress", "claude", at(1)))
	runs := f.Runs()
	if len(runs) != 1 || runs[0].Tier != TierHeuristic || runs[0].State != StateRunning {
		t.Fatalf("runs = %+v", runs)
	}
	f.Apply(statusEvent(3, card, "in_progress", "review", "claude", at(60)))
	if r := f.Runs()[0]; r.State != StateDone {
		t.Fatalf("state = %s", r.State)
	}
}

func TestMarkerRunSuppressesHeuristic(t *testing.T) {
	f := NewFolder()
	card := "card_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	// Marker start first (real publisher writes land at claim time).
	f.Apply(entryEvent(1, card, "[pi-run pr_ly0abc12_cafecafe start]", at(0)))
	f.Apply(ownerEvent(2, card, "pi", "pi", at(0)))
	f.Apply(statusEvent(3, card, "todo", "in_progress", "pi", at(1)))
	runs := f.Runs()
	if len(runs) != 1 {
		t.Fatalf("heuristic must be suppressed while marker run live: %+v", runs)
	}
	if runs[0].Tier != TierMarkerEntry {
		t.Fatalf("tier = %d", runs[0].Tier)
	}
}

func TestUnknownEventTypesIgnored(t *testing.T) {
	f := NewFolder()
	f.Apply(Input{Event: Event{ID: 1, Type: "definitely_not_a_thing", Diff: json.RawMessage(`{"x":1}`)}})
	f.Apply(Input{Event: Event{ID: 2, Type: "artifact_added", Diff: json.RawMessage(`{}`)}})
	if len(f.Runs()) != 0 {
		t.Fatal("unknown events must not create runs")
	}
}

func TestStalledDetection(t *testing.T) {
	f := NewFolder()
	card := "card_cccccccccccccccccccccccccccccccc"
	f.Apply(entryEvent(1, card, "[pi-run pr_ly0abc12_beefbeef start]", at(0)))
	stalled := f.Stalled(at(0).Add(10*time.Minute), 5*time.Minute)
	if len(stalled) != 1 {
		t.Fatalf("stalled = %+v", stalled)
	}
	f.Apply(commentEvent(2, card, "[pi-run pr_ly0abc12_beefbeef done]", at(30)))
	if len(f.Stalled(at(0).Add(10*time.Minute), 5*time.Minute)) != 0 {
		t.Fatal("terminal runs are never stalled")
	}
}
