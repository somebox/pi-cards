// Package model folds cards events / card snapshots into run timelines.
// Pure — zero I/O — so the fold is table-testable against the canonical
// fixtures in test/fixtures/run-log/ (shared with the TypeScript publisher
// tests).
//
// Trim-proof catch-up seeds from the *materialized card* (work_log +
// comments). The event log is coordination memory and may be trimmed; live
// SSE only invalidates and re-seeds a card, or feeds the legacy heuristic
// tier.
//
// Three signal tiers, strongest first:
//  1. work_log entries whose notes lead with a [pi-run …] marker
//  2. comments whose body leads with the same marker
//  3. legacy heuristics: owner_changed followed by status_changed→in_progress
//     by the same actor opens a synthetic run; status_changed away from
//     in_progress by that actor closes it. Suppressed while a marker run is
//     live on the same card.
package model

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Event is the wire shape of one cards event (subset the fold reads).
type Event struct {
	ID     int64           `json:"id"`
	CardID string          `json:"card_id"`
	Type   string          `json:"type"`
	Actor  string          `json:"actor"`
	At     time.Time       `json:"at"`
	Diff   json.RawMessage `json:"diff"`
}

// Input pairs an event with caller-resolved enrichment.
type Input struct {
	Event Event
	// CommentBody is the comment text for comment_added events ("" if the
	// caller could not resolve it).
	CommentBody string
}

type State string

const (
	StateRunning   State = "running"
	StateDone      State = "done"
	StateFailed    State = "failed"
	StateAbandoned State = "abandoned" // tier-3 run whose card left in_progress without a marker
)

// Tier of the strongest signal seen for a run.
const (
	TierMarkerEntry   = 1
	TierMarkerComment = 2
	TierHeuristic     = 3
)

type TimelineItem struct {
	At     time.Time
	Label  string // "start", "phase:editing", "done", "failed", …
	Detail string
}

type Run struct {
	// RunID is the pi-run id, or "card:<id>@<event-id>" for tier-3 runs.
	RunID     string
	CardID    string
	CardTitle string // set via SetCardTitle enrichment; may be ""
	Actor     string
	State     State
	Phase     string // last phase name seen
	Detail    string // last marker detail
	Tier      int
	StartedAt time.Time
	UpdatedAt time.Time
	Timeline  []TimelineItem
	lastEvent int64
}

var markerRe = regexp.MustCompile(`^\[pi-run (pr_[0-9a-z]+_[0-9a-f]{8}) (start|done|failed|phase=([a-z][a-z0-9-]*))\](?: (.*))?$`)

type marker struct {
	runID  string
	event  string // start | phase | done | failed
	phase  string
	detail string
}

func parseMarker(text string) *marker {
	first := text
	if i := strings.IndexByte(text, '\n'); i >= 0 {
		first = text[:i]
	}
	m := markerRe.FindStringSubmatch(strings.TrimSpace(first))
	if m == nil {
		return nil
	}
	out := &marker{runID: m[1], event: m[2], phase: m[3], detail: m[4]}
	if out.phase != "" {
		out.event = "phase"
	}
	return out
}

// Folder accumulates runs from events. Not safe for concurrent use; the
// caller owns serialization (a single fold goroutine).
type Folder struct {
	runs    map[string]*Run
	titles  map[string]string // cardID → title enrichment
	pending map[string]pendingClaim
}

func NewFolder() *Folder {
	return &Folder{
		runs:    map[string]*Run{},
		titles:  map[string]string{},
		pending: map[string]pendingClaim{},
	}
}

// SetCardTitle records a card title for display (enrichment, optional).
func (f *Folder) SetCardTitle(cardID, title string) {
	f.titles[cardID] = title
	for _, r := range f.runs {
		if r.CardID == cardID {
			r.CardTitle = title
		}
	}
}

// CardSnapshot is the durable fold input: work_log notes + comment bodies
// from GET /v1/cards/:id (optionally via list ?include=comments).
type CardSnapshot struct {
	ID       string
	Title    string
	WorkLog  []WorkLogEntry
	Comments []CommentBody
}

type WorkLogEntry struct {
	Notes     string
	Author    string
	Timestamp time.Time
}

type CommentBody struct {
	Body      string
	Author    string
	CreatedAt time.Time
}

// ReplaceFromCard drops any prior runs for this card and rebuilds them from
// the materialized work_log + comments. This is the trim-proof catch-up path.
func (f *Folder) ReplaceFromCard(card CardSnapshot) {
	if card.ID == "" {
		return
	}
	f.SetCardTitle(card.ID, card.Title)
	for id, r := range f.runs {
		if r.CardID == card.ID {
			delete(f.runs, id)
		}
	}
	type hit struct {
		at    time.Time
		actor string
		tier  int
		m     *marker
		seq   int64
	}
	var hits []hit
	var seq int64
	for _, e := range card.WorkLog {
		if m := parseMarker(e.Notes); m != nil {
			seq++
			at := e.Timestamp
			if at.IsZero() {
				at = time.Unix(seq, 0).UTC()
			}
			hits = append(hits, hit{at: at, actor: e.Author, tier: TierMarkerEntry, m: m, seq: seq})
		}
	}
	for _, c := range card.Comments {
		if m := parseMarker(c.Body); m != nil {
			seq++
			at := c.CreatedAt
			if at.IsZero() {
				at = time.Unix(seq, 0).UTC()
			}
			hits = append(hits, hit{at: at, actor: c.Author, tier: TierMarkerComment, m: m, seq: seq})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if !hits[i].at.Equal(hits[j].at) {
			return hits[i].at.Before(hits[j].at)
		}
		return hits[i].seq < hits[j].seq
	})
	for _, h := range hits {
		ev := Event{ID: h.seq, CardID: card.ID, Actor: h.actor, At: h.at}
		f.applyMarker(ev, h.m, h.tier)
	}
}

// Apply folds one event. Unknown event types are ignored silently — the
// contract may grow types this fold has never heard of.
func (f *Folder) Apply(in Input) {
	ev := in.Event
	switch ev.Type {
	case "item_appended":
		var diff struct {
			Field string          `json:"field"`
			Entry json.RawMessage `json:"entry"`
		}
		if err := json.Unmarshal(ev.Diff, &diff); err != nil || diff.Field != "work_log" {
			return
		}
		var entry struct {
			Notes string `json:"notes"`
		}
		if err := json.Unmarshal(diff.Entry, &entry); err != nil {
			return
		}
		if m := parseMarker(entry.Notes); m != nil {
			f.applyMarker(ev, m, TierMarkerEntry)
		}
	case "comment_added":
		if in.CommentBody == "" {
			return
		}
		if m := parseMarker(in.CommentBody); m != nil {
			f.applyMarker(ev, m, TierMarkerComment)
		}
	case "owner_changed":
		// Tier-3 open half: remember the claim; completed by status_changed.
		// We fold lazily: owner_changed alone doesn't open a run — the
		// status_changed handler looks back via pendingClaims.
		var d struct {
			After string `json:"after"`
		}
		if err := json.Unmarshal(ev.Diff, &d); err == nil && d.After != "" {
			f.notePendingClaim(ev.CardID, d.After, ev)
		}
	case "status_changed":
		var d struct {
			Before string `json:"before"`
			After  string `json:"after"`
		}
		if err := json.Unmarshal(ev.Diff, &d); err != nil {
			return
		}
		if d.After == "in_progress" {
			f.maybeOpenHeuristicRun(ev)
		} else if d.Before == "in_progress" {
			f.maybeCloseHeuristicRun(ev, d.After)
		}
	default:
		// Silently ignore: unknown or irrelevant event types.
	}
}

// --- marker runs (tiers 1–2) ---

func (f *Folder) applyMarker(ev Event, m *marker, tier int) {
	r, ok := f.runs[m.runID]
	if !ok {
		r = &Run{
			RunID:     m.runID,
			CardID:    ev.CardID,
			CardTitle: f.titles[ev.CardID],
			Actor:     ev.Actor,
			State:     StateRunning,
			Tier:      tier,
			StartedAt: ev.At,
		}
		f.runs[m.runID] = r
		// A marker run supersedes any live tier-3 run on the same card.
		f.dropHeuristicRun(ev.CardID)
	}
	if ev.ID <= r.lastEvent {
		return // duplicate or replay
	}
	r.lastEvent = ev.ID
	if tier < r.Tier {
		r.Tier = tier
	}
	r.UpdatedAt = ev.At
	switch m.event {
	case "start":
		if r.StartedAt.IsZero() || ev.At.Before(r.StartedAt) {
			r.StartedAt = ev.At
		}
		f.appendTimeline(r, ev.At, "start", m.detail)
	case "phase":
		if terminal(r.State) {
			return
		}
		r.Phase = m.phase
		f.appendTimeline(r, ev.At, "phase:"+m.phase, m.detail)
	case "done", "failed":
		r.State = StateDone
		if m.event == "failed" {
			r.State = StateFailed
		}
		r.Detail = m.detail
		f.appendTimeline(r, ev.At, m.event, m.detail)
	}
	if m.detail != "" {
		r.Detail = m.detail
	}
}

// --- heuristic runs (tier 3) ---

type pendingClaim struct {
	actor string
	at    time.Time
	id    int64
}

var pendingClaimWindow = 30 * time.Second

func (f *Folder) notePendingClaim(cardID, actor string, ev Event) {
	if f.pending == nil {
		f.pending = map[string]pendingClaim{}
	}
	f.pending[cardID] = pendingClaim{actor: actor, at: ev.At, id: ev.ID}
}

func (f *Folder) maybeOpenHeuristicRun(ev Event) {
	// Suppress when a marker run is already live on this card.
	for _, r := range f.runs {
		if r.CardID == ev.CardID && r.Tier <= TierMarkerComment && !terminal(r.State) {
			return
		}
	}
	claim, ok := f.pending[ev.CardID]
	if !ok || ev.At.Sub(claim.at) > pendingClaimWindow {
		return
	}
	id := fmt.Sprintf("card:%s@%d", ev.CardID, claim.id)
	if _, exists := f.runs[id]; exists {
		return
	}
	f.runs[id] = &Run{
		RunID:     id,
		CardID:    ev.CardID,
		CardTitle: f.titles[ev.CardID],
		Actor:     claim.actor,
		State:     StateRunning,
		Tier:      TierHeuristic,
		StartedAt: ev.At,
		UpdatedAt: ev.At,
		Timeline:  []TimelineItem{{At: ev.At, Label: "start", Detail: "claimed (heuristic)"}},
		lastEvent: ev.ID,
	}
}

func (f *Folder) maybeCloseHeuristicRun(ev Event, to string) {
	for _, r := range f.runs {
		if r.CardID == ev.CardID && r.Tier == TierHeuristic && !terminal(r.State) {
			if ev.ID <= r.lastEvent {
				return
			}
			r.lastEvent = ev.ID
			r.State = StateAbandoned
			if to == "review" || to == "done" {
				r.State = StateDone
			}
			r.UpdatedAt = ev.At
			f.appendTimeline(r, ev.At, string(r.State), "→ "+to)
			return
		}
	}
}

func (f *Folder) dropHeuristicRun(cardID string) {
	for id, r := range f.runs {
		if r.CardID == cardID && r.Tier == TierHeuristic && !terminal(r.State) {
			delete(f.runs, id)
		}
	}
}

func (f *Folder) appendTimeline(r *Run, at time.Time, label, detail string) {
	r.Timeline = append(r.Timeline, TimelineItem{At: at, Label: label, Detail: detail})
}

func terminal(s State) bool {
	return s == StateDone || s == StateFailed || s == StateAbandoned
}

// Runs returns all runs, active first, then newest-updated first.
func (f *Folder) Runs() []Run {
	out := make([]Run, 0, len(f.runs))
	for _, r := range f.runs {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool {
		ti, tj := terminal(out[i].State), terminal(out[j].State)
		if ti != tj {
			return !ti
		}
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	return out
}

// Stalled reports runs still running with no signal for the given window.
func (f *Folder) Stalled(now time.Time, window time.Duration) []Run {
	var out []Run
	for _, r := range f.runs {
		if !terminal(r.State) && now.Sub(r.UpdatedAt) > window {
			out = append(out, *r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.Before(out[j].UpdatedAt) })
	return out
}
