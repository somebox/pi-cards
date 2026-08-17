// Package ui renders live runs — a bubbletea v2 model mirroring the idioms
// of the cards core TUI (same charmed stack, separate domain: cards owns
// boards, pi-cards owns runners).
package ui

import (
	"fmt"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"

	"github.com/somebox/pi-cards/inspector/internal/model"
)

// RunsMsg replaces the displayed run set (sent by the fold goroutine).
type RunsMsg struct{ Runs []model.Run }

// tickMsg drives duration redraws.
type tickMsg time.Time

func tickCmd() tea.Cmd {
	return tea.Tick(time.Second, func(t time.Time) tea.Msg { return tickMsg(t) })
}

type Model struct {
	runs   []model.Run
	cursor int
	detail bool
	width  int
	height int
	source string // connection label for the header
	now    time.Time
}

func New(source string) Model {
	return Model{source: source, now: time.Now(), width: 80, height: 24}
}

func (m Model) Init() tea.Cmd {
	return tickCmd()
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
	case tickMsg:
		m.now = time.Time(msg)
		return m, tickCmd()
	case RunsMsg:
		m.runs = msg.Runs
		if m.cursor >= len(m.runs) {
			m.cursor = max(0, len(m.runs)-1)
		}
	case tea.KeyPressMsg:
		switch msg.String() {
		case "q", "ctrl+c":
			return m, tea.Quit
		case "esc":
			if m.detail {
				m.detail = false
				return m, nil
			}
			return m, tea.Quit
		case "j", "down":
			if m.cursor < len(m.runs)-1 {
				m.cursor++
			}
		case "k", "up":
			if m.cursor > 0 {
				m.cursor--
			}
		case "enter", "l":
			if len(m.runs) > 0 {
				m.detail = true
			}
		}
	}
	return m, nil
}

var (
	styleHeader = lipgloss.NewStyle().Bold(true)
	styleDim    = lipgloss.NewStyle().Faint(true)
	styleSel    = lipgloss.NewStyle().Bold(true)
	styleDone   = lipgloss.NewStyle().Foreground(lipgloss.Color("2"))
	styleFail   = lipgloss.NewStyle().Foreground(lipgloss.Color("1"))
	styleRun    = lipgloss.NewStyle().Foreground(lipgloss.Color("4"))
)

func (m Model) View() tea.View {
	v := tea.NewView(m.renderView())
	v.AltScreen = true
	v.WindowTitle = "pi-cards runners"
	return v
}

func mark(r model.Run) string {
	switch r.State {
	case model.StateDone:
		return styleDone.Render("✓")
	case model.StateFailed, model.StateAbandoned:
		return styleFail.Render("✗")
	default:
		return styleRun.Render("●")
	}
}

func shortCard(id string) string {
	id = strings.TrimPrefix(id, "card_")
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func dur(from, to time.Time) string {
	d := to.Sub(from).Round(time.Second)
	if d < 0 {
		d = 0
	}
	if d < time.Minute {
		return fmt.Sprintf("%ds", int(d.Seconds()))
	}
	return fmt.Sprintf("%dm%02ds", int(d.Minutes()), int(d.Seconds())%60)
}

// renderView is the headless seam (mirrors cards internal/tui/snapshot.go).
func (m Model) renderView() string {
	w := max(48, m.width)
	var b strings.Builder
	b.WriteString(styleHeader.Render("pi-cards runners") + styleDim.Render("  "+m.source) + "\n")
	b.WriteString(styleDim.Render(strings.Repeat("─", min(w, 100))) + "\n")

	if len(m.runs) == 0 {
		b.WriteString(styleDim.Render("no runs observed — start one with /cards work (or wait for events)") + "\n")
		b.WriteString("\n" + styleDim.Render("q quit"))
		return b.String()
	}

	if m.detail && m.cursor < len(m.runs) {
		r := m.runs[m.cursor]
		title := r.CardTitle
		if title == "" {
			title = shortCard(r.CardID)
		}
		b.WriteString(fmt.Sprintf("%s %s  %s\n", mark(r), styleSel.Render("#"+shortCard(r.CardID)), truncate(title, w-14)))
		end := m.now
		if r.State != model.StateRunning {
			end = r.UpdatedAt
		}
		b.WriteString(styleDim.Render(fmt.Sprintf("%s · %s · %s · run %s · tier %d",
			r.State, r.Actor, dur(r.StartedAt, end), r.RunID, r.Tier)) + "\n")
		if r.Detail != "" {
			b.WriteString(truncate(r.Detail, w-2) + "\n")
		}
		b.WriteString("\n" + styleDim.Render("timeline") + "\n")
		for _, item := range r.Timeline {
			line := fmt.Sprintf("  %s  %-16s %s", item.At.Local().Format("15:04:05"), item.Label, item.Detail)
			b.WriteString(truncate(line, w-2) + "\n")
		}
		b.WriteString("\n" + styleDim.Render("esc back · q quit"))
		return b.String()
	}

	active := 0
	for _, r := range m.runs {
		if r.State == model.StateRunning {
			active++
		}
	}
	b.WriteString(styleDim.Render(fmt.Sprintf("%d run(s) · %d active", len(m.runs), active)) + "\n\n")
	maxRows := max(3, m.height-8)
	start := 0
	if len(m.runs) > maxRows {
		start = max(0, m.cursor-maxRows+1)
	}
	end := min(start+maxRows, len(m.runs))
	visible := m.runs[start:end]
	for i, r := range visible {
		title := r.CardTitle
		if title == "" {
			title = shortCard(r.CardID)
		}
		endT := m.now
		if r.State != model.StateRunning {
			endT = r.UpdatedAt
		}
		phase := string(r.State)
		if r.State == model.StateRunning && r.Phase != "" {
			phase = r.Phase
		}
		line := fmt.Sprintf("%s #%s %s · %s · %s · %s",
			mark(r), shortCard(r.CardID), truncate(title, 36), phase, r.Actor, dur(r.StartedAt, endT))
		prefix := "  "
		if start+i == m.cursor {
			prefix = styleSel.Render("› ")
			line = styleSel.Render(line)
		}
		b.WriteString(prefix + line + "\n")
	}
	if start > 0 || end < len(m.runs) {
		hidden := len(m.runs) - (end - start)
		b.WriteString(styleDim.Render(fmt.Sprintf("  … %d more", hidden)) + "\n")
	}
	b.WriteString("\n" + styleDim.Render("j/k nav · enter detail · q quit"))
	return b.String()
}

// Dump renders a plain-text snapshot for --dump / e2e (no terminal needed).
func Dump(runs []model.Run, now time.Time) string {
	if len(runs) == 0 {
		return "no runs observed"
	}
	var b strings.Builder
	for _, r := range runs {
		end := now
		if r.State != model.StateRunning {
			end = r.UpdatedAt
		}
		title := sanitizeTerminal(r.CardTitle)
		if title == "" {
			title = shortCard(r.CardID)
		}
		fmt.Fprintf(&b, "%s  card=%s  state=%s  phase=%s  actor=%s  dur=%s  tier=%d  title=%q\n",
			r.RunID, shortCard(r.CardID), r.State, r.Phase, sanitizeTerminal(r.Actor), dur(r.StartedAt, end), r.Tier, title)
		for _, item := range r.Timeline {
			fmt.Fprintf(&b, "  %s  %-16s %s\n", item.At.UTC().Format(time.RFC3339), sanitizeTerminal(item.Label), sanitizeTerminal(item.Detail))
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func truncate(s string, w int) string {
	if w <= 1 {
		return ""
	}
	s = sanitizeTerminal(s)
	r := []rune(strings.ReplaceAll(s, "\n", " "))
	if len(r) <= w {
		return string(r)
	}
	return string(r[:w-1]) + "…"
}

// sanitizeTerminal strips ANSI/OSC escapes and C0/C1 controls so card-sourced
// text cannot hijack the inspector TUI on a shared board.
func sanitizeTerminal(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == 0x1b { // ESC — drop CSI / OSC / other sequences
			i++
			if i >= len(s) {
				break
			}
			switch s[i] {
			case '[': // CSI: ESC [ ... final byte @-~
				for i+1 < len(s) {
					i++
					if s[i] >= 0x40 && s[i] <= 0x7e {
						break
					}
				}
			case ']': // OSC: ESC ] ... BEL or ST (ESC \)
				for i+1 < len(s) {
					i++
					if s[i] == 0x07 {
						break
					}
					if s[i] == 0x1b && i+1 < len(s) && s[i+1] == '\\' {
						i++
						break
					}
				}
			default:
				// Other ESC Fe sequences: skip the next byte.
			}
			continue
		}
		if c < 0x20 && c != '\t' && c != '\n' {
			continue // C0 controls
		}
		if c == 0x7f {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}
