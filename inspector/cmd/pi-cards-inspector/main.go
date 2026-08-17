// pi-cards-inspector — standalone viewer for pi-cards runs, a pure client
// of the cards HTTP/SSE contract.
//
// Catch-up is trim-proof: seed from materialized cards (work_log + comments),
// then follow live SSE only as an invalidate/re-seed signal (and for the
// legacy claim heuristic). The event log is coordination memory and may be
// trimmed — the durable run trail lives on the card.
//
//	pi-cards-inspector [--url http://127.0.0.1:8787] [--board eng] \
//	    [--actor pi] [--owner pi] [--card id] [--dump]
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	tea "charm.land/bubbletea/v2"

	"github.com/somebox/pi-cards/inspector/internal/events"
	"github.com/somebox/pi-cards/inspector/internal/model"
	"github.com/somebox/pi-cards/inspector/internal/ui"
)

func main() {
	url := flag.String("url", envOr("CARDS_URL", "http://127.0.0.1:8787"), "cards server base URL")
	board := flag.String("board", "", "filter cards/events to a board")
	actor := flag.String("actor", "", "filter live events to an actor")
	owner := flag.String("owner", "", "seed/list cards owned by this actor")
	card := flag.String("card", "", "seed a single card id")
	dump := flag.Bool("dump", false, "print a snapshot and exit (no TUI)")
	flag.Parse()

	if err := run(*url, events.Filter{BoardID: *board, Actor: *actor, Owner: *owner, CardID: *card}, *dump); err != nil {
		fmt.Fprintln(os.Stderr, "pi-cards-inspector:", err)
		os.Exit(1)
	}
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func run(base string, filter events.Filter, dump bool) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	client := events.New(base)
	folder := model.NewFolder()

	cards, err := client.ListCards(ctx, filter)
	if err != nil {
		return fmt.Errorf("seed cards from %s: %w (is `cards serve` running?)", base, err)
	}
	for i := range cards {
		folder.ReplaceFromCard(cards[i].Snapshot())
	}

	if dump {
		fmt.Println(ui.Dump(folder.Runs(), time.Now()))
		return nil
	}

	last, err := client.EventHead(ctx, filter)
	if err != nil {
		return fmt.Errorf("event head: %w", err)
	}

	p := tea.NewProgram(ui.New(strings.TrimSuffix(base, "/v1")))
	go func() {
		p.Send(ui.RunsMsg{Runs: folder.Runs()})
		// Single fold goroutine — the Folder is not concurrent-safe.
		err := client.Stream(ctx, last, filter, func(ev model.Event) error {
			switch ev.Type {
			case "item_appended", "comment_added":
				if ev.CardID == "" {
					return nil
				}
				card, err := client.Card(ctx, ev.CardID)
				if err != nil {
					return nil // transient; next event can retry
				}
				folder.ReplaceFromCard(card.Snapshot())
			case "owner_changed", "status_changed":
				// Legacy heuristic tier — best-effort from the live window only.
				folder.Apply(model.Input{Event: ev})
			}
			p.Send(ui.RunsMsg{Runs: folder.Runs()})
			return nil
		})
		if err != nil && ctx.Err() == nil {
			p.Send(tea.Quit())
		}
	}()
	_, err = p.Run()
	stop()
	return err
}
