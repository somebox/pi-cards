package events

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/somebox/pi-cards/inspector/internal/model"
)

func TestEventHeadPagination(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events" {
			http.NotFound(w, r)
			return
		}
		cursor := r.URL.Query().Get("cursor")
		start := int64(1)
		if cursor != "" {
			n, _ := strconv.ParseInt(cursor, 10, 64)
			start = n + 1
		}
		w.Header().Set("Content-Type", "application/json")
		if start > 6 {
			fmt.Fprint(w, `{"items":[],"next_cursor":""}`)
			return
		}
		next := ""
		if start+1 < 6 {
			next = strconv.FormatInt(start+1, 10)
		}
		fmt.Fprintf(w,
			`{"items":[{"id":%d,"card_id":"c","type":"noop","actor":"pi","at":"2026-07-23T04:00:00Z","diff":{}},{"id":%d,"card_id":"c","type":"noop","actor":"pi","at":"2026-07-23T04:00:01Z","diff":{}}],"next_cursor":"%s"}`,
			start, start+1, next)
	}))
	defer ts.Close()

	c := New(ts.URL)
	last, err := c.EventHead(context.Background(), Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if last != 6 {
		t.Fatalf("last=%d, want 6", last)
	}
}

func TestStreamResumesWithLastEventID(t *testing.T) {
	var connects atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events/stream" {
			http.NotFound(w, r)
			return
		}
		n := connects.Add(1)
		fl := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		if n == 1 {
			if r.Header.Get("Last-Event-ID") != "" {
				t.Errorf("first connect should have no Last-Event-ID")
			}
			fmt.Fprint(w, "id: 1\nevent: noop\ndata: {\"id\":1,\"card_id\":\"c\",\"type\":\"noop\",\"actor\":\"pi\",\"at\":\"2026-07-23T04:00:00Z\",\"diff\":{}}\n\n")
			fmt.Fprint(w, "id: 2\nevent: noop\ndata: {\"id\":2,\"card_id\":\"c\",\"type\":\"noop\",\"actor\":\"pi\",\"at\":\"2026-07-23T04:00:01Z\",\"diff\":{}}\n\n")
			fl.Flush()
			return
		}
		if got := r.Header.Get("Last-Event-ID"); got != "2" {
			t.Errorf("Last-Event-ID = %q, want 2", got)
		}
		fmt.Fprint(w, "id: 3\nevent: noop\ndata: {\"id\":3,\"card_id\":\"c\",\"type\":\"noop\",\"actor\":\"pi\",\"at\":\"2026-07-23T04:00:02Z\",\"diff\":{}}\n\n")
		fl.Flush()
		<-r.Context().Done()
	}))
	defer ts.Close()

	c := New(ts.URL)
	c.ReconnectBackoff = 10 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var saw []int64
	err := c.Stream(ctx, 0, Filter{}, func(ev model.Event) error {
		saw = append(saw, ev.ID)
		if ev.ID == 3 {
			cancel()
		}
		return nil
	})
	if err != nil && ctx.Err() == nil {
		t.Fatal(err)
	}
	if len(saw) < 3 || saw[0] != 1 || saw[len(saw)-1] != 3 {
		t.Fatalf("saw %v", saw)
	}
}

func TestStreamBackoffResetsAfterSuccessfulConnect(t *testing.T) {
	var connects atomic.Int32
	var afterSuccessGap time.Duration
	var successEndedAt time.Time
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := connects.Add(1)
		if n <= 3 {
			// Fail before "connected" so backoff grows toward the cap.
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		fmt.Fprintf(w, "id: %d\nevent: noop\ndata: {\"id\":%d,\"card_id\":\"c\",\"type\":\"noop\",\"actor\":\"pi\",\"at\":\"2026-07-23T04:00:00Z\",\"diff\":{}}\n\n", n-3, n-3)
		w.(http.Flusher).Flush()
		if n == 4 {
			successEndedAt = time.Now()
			return // clean EOF after a healthy connect
		}
		afterSuccessGap = time.Since(successEndedAt)
		<-r.Context().Done()
	}))
	defer ts.Close()

	c := New(ts.URL)
	c.ReconnectBackoff = 1500 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_ = c.Stream(ctx, 0, Filter{}, func(ev model.Event) error {
		if ev.ID >= 2 {
			cancel()
		}
		return nil
	})
	if afterSuccessGap == 0 {
		t.Fatal("did not observe reconnect after successful stream")
	}
	// Without reset, backoff would sit near the 1.5s cap after three 503s.
	// With reset, the post-success wait returns to the 250ms floor.
	if afterSuccessGap > 700*time.Millisecond {
		t.Fatalf("after-success gap %v suggests sticky max backoff", afterSuccessGap)
	}
}

func TestCardSnapshotParsesWorkLogAndComments(t *testing.T) {
	card := &Card{
		ID:     "card_abc",
		Title:  "T",
		Fields: []byte(`{"work_log":[{"author":"pi","notes":"[pi-run pr_ly0abc12_deadbeef start]","timestamp":"2026-07-23T04:00:00Z"}]}`),
		Comments: []struct {
			ID        string    `json:"id"`
			Body      string    `json:"body"`
			Author    string    `json:"author"`
			CreatedAt time.Time `json:"created_at"`
		}{
			{ID: "cm1", Body: "[pi-run pr_ly0abc12_deadbeef done] → review\n\nProse.", Author: "pi", CreatedAt: time.Date(2026, 7, 23, 4, 0, 30, 0, time.UTC)},
		},
	}
	snap := card.Snapshot()
	if len(snap.WorkLog) != 1 || snap.WorkLog[0].Notes == "" {
		t.Fatalf("work_log: %+v", snap.WorkLog)
	}
	if len(snap.Comments) != 1 || !stringsHasPrefix(snap.Comments[0].Body, "[pi-run") {
		t.Fatalf("comments: %+v", snap.Comments)
	}
}

func stringsHasPrefix(s, p string) bool {
	return len(s) >= len(p) && s[:len(p)] == p
}
