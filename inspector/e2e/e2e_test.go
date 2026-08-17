//go:build e2e

// End-to-end smoke: a real `cards serve` on a scratch workspace, a run-log
// sequence written through the public HTTP API (exactly what the pi-cards
// publisher emits), then the inspector's fold read back via --dump.
//
//	CARDS_BIN=/path/to/cards go test -tags e2e ./e2e/
//
// Skips (does not fail) when no cards binary is available.
package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cardsBin(t *testing.T) string {
	if b := os.Getenv("CARDS_BIN"); b != "" {
		return b
	}
	if b, err := exec.LookPath("cards"); err == nil {
		return b
	}
	// Sibling checkout convenience: ../cards/cards
	for _, cand := range []string{"../../../cards/cards", "../../cards/cards"} {
		abs, _ := filepath.Abs(cand)
		if _, err := os.Stat(abs); err == nil {
			return abs
		}
	}
	t.Skip("no cards binary (set CARDS_BIN or put `cards` on PATH)")
	return ""
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func writeWorkspace(t *testing.T, dir string) {
	files := map[string]string{
		"definitions/workspace.json": `{
			"id": "e2e", "name": "E2E",
			"columns": [
				{"id":"todo","name":"Todo"},{"id":"in_progress","name":"In Progress"},
				{"id":"review","name":"Review"},{"id":"done","name":"Done"}
			],
			"settings": {"default_user":"e2e","strict_fields":true}
		}`,
		"definitions/card-types/task.json": `{
			"id":"task","name":"Task","schema_version":1,
			"fields":[
				{"id":"description","type":"text","required":true},
				{"id":"work_log","type":"repeating","item_fields":[
					{"id":"commit_hash","type":"string","required":true},
					{"id":"notes","type":"text"},
					{"id":"author","type":"user","required":true},
					{"id":"timestamp","type":"date","required":true}
				]}
			],
			"allowed_columns":["todo","in_progress","review","done"]
		}`,
		"definitions/boards/main.json": `{
			"id":"main","name":"Main","columns":["todo","in_progress","review","done"],
			"card_type_ids":["task"],
			"transitions":{
				"todo":["in_progress"],"in_progress":["review","todo"],"review":["done","todo"],"done":["review"]
			}
		}`,
	}
	for rel, content := range files {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

type api struct {
	base  string
	actor string
	t     *testing.T
}

func (a *api) req(method, path string, body any) map[string]any {
	a.t.Helper()
	var rd *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, a.base+path, rd)
	if err != nil {
		a.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Work-Cards-Actor", a.actor)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		a.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if resp.StatusCode >= 300 {
		a.t.Fatalf("%s %s → %d: %v", method, path, resp.StatusCode, out)
	}
	return out
}

func TestInspectorSeesPublishedRun(t *testing.T) {
	bin := cardsBin(t)
	dir := t.TempDir()
	writeWorkspace(t, dir)
	port := freePort(t)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	serve := exec.Command(bin, "serve", "--workspace", dir, "--port", fmt.Sprint(port))
	serve.Stdout = os.Stderr
	serve.Stderr = os.Stderr
	if err := serve.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = serve.Process.Kill()
		_, _ = serve.Process.Wait()
	}()

	// Wait for the server.
	deadline := time.Now().Add(15 * time.Second)
	for {
		resp, err := http.Get(base + "/v1/health")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("cards serve did not become healthy")
		}
		time.Sleep(150 * time.Millisecond)
	}

	a := &api{base: base + "/v1", actor: "e2e", t: t}
	a.req("POST", "/users", map[string]any{"id": "e2e", "kind": "agent"})

	// The exact sequence the pi-cards publisher emits for a successful run.
	const runID = "pr_e2etest1_deadbeef"
	created := a.req("POST", "/cards", map[string]any{
		"type_id": "task", "title": "E2E run target", "status": "todo",
		"fields": map[string]any{"description": "e2e"},
	})
	cardID := created["id"].(string)
	version := func() int {
		c := a.req("GET", "/cards/"+cardID, nil)
		return int(c["version"].(float64))
	}

	a.req("POST", "/cards/"+cardID+"/claim", map[string]any{"version": version(), "status": "in_progress"})
	entry := func(notes string) {
		a.req("POST", "/cards/"+cardID+"/fields/work_log/append", map[string]any{
			"version": version(),
			"entry": map[string]any{
				"author": "e2e", "commit_hash": "abc1234",
				"timestamp": time.Now().UTC().Format(time.RFC3339), "notes": notes,
			},
		})
	}
	entry("[pi-run " + runID + " start] claimed by e2e")
	entry("[pi-run " + runID + " phase=editing]")
	entry("[pi-run " + runID + " done] → review")
	a.req("POST", "/cards/"+cardID+"/comments", map[string]any{
		"body": "[pi-run " + runID + " done] → review\n\nE2E summary prose.",
	})
	a.req("PATCH", "/cards/"+cardID, map[string]any{"version": version(), "status": "review"})

	// Fold it back through the real binary path (--dump, headless).
	dump := exec.Command("go", "run", "./cmd/pi-cards-inspector", "--dump", "--url", base)
	dump.Dir = filepath.Join("..")
	out, err := dump.CombinedOutput()
	if err != nil {
		t.Fatalf("inspector --dump: %v\n%s", err, out)
	}
	text := string(out)
	for _, want := range []string{
		runID,
		"state=done",
		"tier=1",
		"start",
		"phase:editing",
		`title="E2E run target"`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("dump missing %q:\n%s", want, text)
		}
	}
}
