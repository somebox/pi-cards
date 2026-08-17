package ui

import (
	"fmt"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"

	"github.com/somebox/pi-cards/inspector/internal/model"
)

func sampleRuns() []model.Run {
	t0 := time.Date(2026, 7, 23, 4, 0, 0, 0, time.UTC)
	return []model.Run{
		{
			RunID: "pr_ly0abc12_deadbeef", CardID: "card_0123456789abcdef0123456789abcdef",
			CardTitle: "Fix the flux capacitor", Actor: "pi", State: model.StateRunning,
			Phase: "editing", Tier: 1, StartedAt: t0, UpdatedAt: t0.Add(time.Minute),
			Timeline: []model.TimelineItem{
				{At: t0, Label: "start", Detail: "claimed by pi"},
				{At: t0.Add(30 * time.Second), Label: "phase:editing"},
			},
		},
		{
			RunID: "pr_ly0xyz99_cafef00d", CardID: "card_fedcba9876543210fedcba9876543210",
			Actor: "pi", State: model.StateFailed, Detail: "subagent aborted",
			Tier: 2, StartedAt: t0.Add(-time.Hour), UpdatedAt: t0.Add(-50 * time.Minute),
			Timeline: []model.TimelineItem{{At: t0.Add(-time.Hour), Label: "start"}, {At: t0.Add(-50 * time.Minute), Label: "failed", Detail: "subagent aborted"}},
		},
	}
}

func press(t *testing.T, m tea.Model, key string) tea.Model {
	t.Helper()
	var kp tea.KeyPressMsg
	switch key {
	case "enter":
		kp = tea.KeyPressMsg{Code: tea.KeyEnter}
	case "esc":
		kp = tea.KeyPressMsg{Code: tea.KeyEscape}
	default:
		kp = tea.KeyPressMsg{Code: rune(key[0]), Text: key}
	}
	next, _ := m.Update(kp)
	return next
}

func TestListAndDetailRender(t *testing.T) {
	var m tea.Model = New("http://127.0.0.1:8787")
	m, _ = m.Update(tea.WindowSizeMsg{Width: 100, Height: 30})
	m, _ = m.Update(RunsMsg{Runs: sampleRuns()})

	list := m.(Model).renderView()
	for _, want := range []string{"pi-cards runners", "2 run(s) · 1 active", "Fix the flux capacitor", "editing"} {
		if !strings.Contains(list, want) {
			t.Errorf("list view missing %q:\n%s", want, list)
		}
	}

	// Enter opens detail of the selected (first, active) run.
	m = press(t, m, "enter")
	detail := m.(Model).renderView()
	for _, want := range []string{"pr_ly0abc12_deadbeef", "timeline", "phase:editing", "claimed by pi", "tier 1"} {
		if !strings.Contains(detail, want) {
			t.Errorf("detail view missing %q:\n%s", want, detail)
		}
	}

	// Esc returns to the list; second esc would quit (not asserted here).
	m = press(t, m, "esc")
	if !strings.Contains(m.(Model).renderView(), "2 run(s)") {
		t.Error("esc should return to list")
	}
}

func TestNavigationClampsAndSelects(t *testing.T) {
	var m tea.Model = New("src")
	m, _ = m.Update(RunsMsg{Runs: sampleRuns()})
	m = press(t, m, "k") // clamp at top
	m = press(t, m, "j")
	m = press(t, m, "j") // clamp at bottom (2 runs)
	m = press(t, m, "enter")
	detail := m.(Model).renderView()
	if !strings.Contains(detail, "pr_ly0xyz99_cafef00d") {
		t.Errorf("expected second run selected:\n%s", detail)
	}
	if !strings.Contains(detail, "failed") {
		t.Errorf("terminal state shown:\n%s", detail)
	}
}

func TestEmptyState(t *testing.T) {
	m := New("src")
	out := m.renderView()
	if !strings.Contains(out, "no runs observed") {
		t.Errorf("empty state:\n%s", out)
	}
}

func TestDumpSnapshot(t *testing.T) {
	out := Dump(sampleRuns(), time.Date(2026, 7, 23, 4, 2, 0, 0, time.UTC))
	for _, want := range []string{
		"pr_ly0abc12_deadbeef",
		"state=running",
		"phase=editing",
		"state=failed",
		"start",
		`title="Fix the flux capacitor"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("dump missing %q:\n%s", want, out)
		}
	}
}

func TestRunsMsgClampsCursor(t *testing.T) {
	var m tea.Model = New("src")
	m, _ = m.Update(RunsMsg{Runs: sampleRuns()})
	m = press(t, m, "j")
	// Run set shrinks to one — cursor must clamp, render must not panic.
	m, _ = m.Update(RunsMsg{Runs: sampleRuns()[:1]})
	out := m.(Model).renderView()
	if !strings.Contains(out, "1 run(s)") {
		t.Errorf("shrunk set renders:\n%s", out)
	}
}

func TestListScrollKeepsCursorVisible(t *testing.T) {
	t0 := time.Date(2026, 7, 23, 4, 0, 0, 0, time.UTC)
	var runs []model.Run
	for i := 0; i < 10; i++ {
		runs = append(runs, model.Run{
			RunID: fmt.Sprintf("pr_run%02d_xxxxxxxx", i), CardID: fmt.Sprintf("card_%032d", i),
			CardTitle: fmt.Sprintf("Card %d", i), Actor: "pi", State: model.StateDone,
			StartedAt: t0, UpdatedAt: t0,
		})
	}
	var m tea.Model = New("src")
	// height 10 → maxRows = max(3, 10-8) = 3
	m, _ = m.Update(tea.WindowSizeMsg{Width: 100, Height: 10})
	m, _ = m.Update(RunsMsg{Runs: runs})
	for i := 0; i < 7; i++ {
		m = press(t, m, "j")
	}
	out := m.(Model).renderView()
	if !strings.Contains(out, "Card 7") {
		t.Errorf("cursor at 7 should be visible:\n%s", out)
	}
	if !strings.Contains(out, "›") {
		t.Errorf("selection marker should be on-screen:\n%s", out)
	}
	if strings.Contains(out, "Card 0") {
		t.Errorf("scrolled window should not still show first card:\n%s", out)
	}
}

func TestSanitizeStripsEscapes(t *testing.T) {
	got := sanitizeTerminal("ok\x1b[31mRED\x1b[0m\x07bell")
	if strings.Contains(got, "\x1b") || strings.Contains(got, "\x07") {
		t.Fatalf("escapes remain: %q", got)
	}
	if !strings.Contains(got, "ok") || !strings.Contains(got, "RED") {
		t.Fatalf("payload lost: %q", got)
	}
	// truncate path used by renderView
	line := truncate("hi\x1b]8;;http://evil\x07link", 40)
	if strings.Contains(line, "\x1b") || strings.Contains(line, "\x07") {
		t.Fatalf("truncate left escapes: %q", line)
	}
}
