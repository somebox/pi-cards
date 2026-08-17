// Package events is the HTTP client for the cards contract: list/get cards
// for trim-proof catch-up, live follow over GET /v1/events/stream (SSE), and
// a lightweight event-head probe so the stream resumes after the seed.
// Stdlib only — boring by design.
package events

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/somebox/pi-cards/inspector/internal/model"
)

type Filter struct {
	BoardID string
	Actor   string
	Owner   string
	CardID  string
	Types   []string
}

func (f Filter) query() url.Values {
	v := url.Values{}
	if f.BoardID != "" {
		v.Set("board_id", f.BoardID)
	}
	if f.Actor != "" {
		v.Set("actor", f.Actor)
	}
	if f.Owner != "" {
		v.Set("owner", f.Owner)
	}
	if f.CardID != "" {
		v.Set("card_id", f.CardID)
	}
	if len(f.Types) > 0 {
		v.Set("types", strings.Join(f.Types, ","))
	}
	return v
}

type Client struct {
	Base string // e.g. http://127.0.0.1:8787 (with or without /v1)
	HTTP *http.Client
	// ReconnectBackoff caps the SSE retry delay (default 5s, doubling from 250ms).
	ReconnectBackoff time.Duration
}

func New(base string) *Client {
	base = strings.TrimRight(base, "/")
	if !strings.HasSuffix(base, "/v1") {
		base += "/v1"
	}
	return &Client{Base: base, HTTP: &http.Client{}, ReconnectBackoff: 5 * time.Second}
}

// EventHead walks the durable feed and returns only the highest event id —
// used as the SSE resume floor after card-based catch-up (we do not fold
// historical events; the card is the source of truth).
func (c *Client) EventHead(ctx context.Context, f Filter) (int64, error) {
	last := int64(0)
	cursor := ""
	for {
		q := f.query()
		q.Set("limit", "500")
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var page struct {
			Items      []model.Event `json:"items"`
			NextCursor string        `json:"next_cursor"`
		}
		if err := c.getJSON(ctx, "/events?"+q.Encode(), &page); err != nil {
			return last, err
		}
		for _, ev := range page.Items {
			if ev.ID > last {
				last = ev.ID
			}
		}
		if page.NextCursor == "" || len(page.Items) == 0 {
			return last, nil
		}
		cursor = page.NextCursor
	}
}

// Stream follows the SSE endpoint from the given floor, invoking fn for each
// event. Reconnects with capped backoff, resuming via Last-Event-ID — the
// fold is never restarted from zero on a blip. Returns when ctx is done or
// fn errors.
func (c *Client) Stream(ctx context.Context, from int64, f Filter, fn func(model.Event) error) error {
	backoff := 250 * time.Millisecond
	last := from
	for {
		connected, err := c.streamOnce(ctx, &last, f, fn)
		if connected {
			// Healthy session (or clean EOF): next retry starts from the floor.
			backoff = 250 * time.Millisecond
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil && isCallerError(err) {
			return err
		}
		// Transport hiccup: back off and resume from `last`.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
		if max := c.ReconnectBackoff; backoff > max {
			backoff = max
		}
	}
}

type callerError struct{ error }

func isCallerError(err error) bool {
	_, ok := err.(callerError)
	return ok
}

func (c *Client) streamOnce(ctx context.Context, last *int64, f Filter, fn func(model.Event) error) (connected bool, err error) {
	q := f.query()
	if *last > 0 {
		q.Set("since", strconv.FormatInt(*last, 10))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.Base+"/events/stream?"+q.Encode(), nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Accept", "text/event-stream")
	if *last > 0 {
		req.Header.Set("Last-Event-ID", strconv.FormatInt(*last, 10))
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return false, fmt.Errorf("stream: %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	var id int64
	var data strings.Builder
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case line == "":
			if data.Len() > 0 {
				var ev model.Event
				if err := json.Unmarshal([]byte(data.String()), &ev); err == nil {
					if ev.ID == 0 {
						ev.ID = id
					}
					if ev.ID > *last {
						*last = ev.ID
					}
					if err := fn(ev); err != nil {
						return true, callerError{err}
					}
				}
			}
			id, data = 0, strings.Builder{}
		case strings.HasPrefix(line, "id: "):
			id, _ = strconv.ParseInt(strings.TrimPrefix(line, "id: "), 10, 64)
		case strings.HasPrefix(line, "data: "):
			data.WriteString(strings.TrimPrefix(line, "data: "))
		default:
			// event:, retry:, comments — framing we don't need.
		}
	}
	return true, scanner.Err()
}

type Card struct {
	ID       string          `json:"id"`
	Title    string          `json:"title"`
	Status   string          `json:"status"`
	Owner    string          `json:"owner"`
	Fields   json.RawMessage `json:"fields"`
	Comments []struct {
		ID        string    `json:"id"`
		Body      string    `json:"body"`
		Author    string    `json:"author"`
		CreatedAt time.Time `json:"created_at"`
	} `json:"comments"`
}

// Snapshot converts a wire card into the fold's durable seed input.
func (card *Card) Snapshot() model.CardSnapshot {
	snap := model.CardSnapshot{ID: card.ID, Title: card.Title}
	if len(card.Fields) > 0 {
		var fields struct {
			WorkLog []struct {
				Notes     string    `json:"notes"`
				Author    string    `json:"author"`
				Timestamp time.Time `json:"timestamp"`
			} `json:"work_log"`
		}
		if err := json.Unmarshal(card.Fields, &fields); err == nil {
			for _, e := range fields.WorkLog {
				snap.WorkLog = append(snap.WorkLog, model.WorkLogEntry{
					Notes: e.Notes, Author: e.Author, Timestamp: e.Timestamp,
				})
			}
		}
	}
	for _, cm := range card.Comments {
		snap.Comments = append(snap.Comments, model.CommentBody{
			Body: cm.Body, Author: cm.Author, CreatedAt: cm.CreatedAt,
		})
	}
	return snap
}

func (c *Client) Card(ctx context.Context, id string) (*Card, error) {
	var card Card
	if err := c.getJSON(ctx, "/cards/"+url.PathEscape(id), &card); err != nil {
		return nil, err
	}
	return &card, nil
}

// ListCards pages GET /v1/cards with include=comments for fold seeding.
func (c *Client) ListCards(ctx context.Context, f Filter) ([]Card, error) {
	if f.CardID != "" {
		card, err := c.Card(ctx, f.CardID)
		if err != nil {
			return nil, err
		}
		return []Card{*card}, nil
	}
	var out []Card
	cursor := ""
	for {
		q := url.Values{}
		q.Set("include", "comments")
		q.Set("limit", "100")
		if f.BoardID != "" {
			q.Set("board_id", f.BoardID)
		}
		if f.Owner != "" {
			q.Set("owner", f.Owner)
		}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var page struct {
			Items      []Card `json:"items"`
			NextCursor string `json:"next_cursor"`
		}
		if err := c.getJSON(ctx, "/cards?"+q.Encode(), &page); err != nil {
			return nil, err
		}
		out = append(out, page.Items...)
		if page.NextCursor == "" || len(page.Items) == 0 {
			return out, nil
		}
		cursor = page.NextCursor
	}
}

func (c *Client) getJSON(ctx context.Context, path string, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.Base+path, nil)
	if err != nil {
		return err
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("GET %s: %s: %s", path, resp.Status, strings.TrimSpace(string(body)))
	}
	return json.NewDecoder(resp.Body).Decode(into)
}
