// Unit tests: resolve chains, HTTP backend (mock server), CLI backend
// (shim binary), conflict-retry and idempotency-key reuse, error mapping.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CliCardsClient } from "../src/backend-cli.ts";
import { HttpCardsClient } from "../src/backend-http.ts";
import { CardsError, isVersionConflict } from "../src/client.ts";
import {
  findDotCards,
  isWorkspaceDir,
  normalizeWorkspaceDir,
  resolveActor,
  resolveWorkspaceDir,
} from "../src/resolve.ts";
import { FIXTURE } from "./helpers.ts";

// ---------- resolve.ts ----------

test("resolve: isWorkspaceDir + normalizeWorkspaceDir rules", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-cards-resolve-"));
  try {
    assert.equal(isWorkspaceDir(root), false);
    mkdirSync(path.join(root, "definitions"));
    writeFileSync(path.join(root, "definitions", "workspace.json"), '{"id":"w1"}');
    assert.equal(isWorkspaceDir(root), true);
    assert.equal(normalizeWorkspaceDir(root), root);

    // Project root whose .cards child is the workspace → resolves to child.
    const proj = mkdtempSync(path.join(tmpdir(), "pi-cards-proj-"));
    mkdirSync(path.join(proj, ".cards", "definitions"), { recursive: true });
    writeFileSync(path.join(proj, ".cards", "definitions", "workspace.json"), '{"id":"w2"}');
    assert.equal(normalizeWorkspaceDir(proj), path.join(proj, ".cards"));

    // Both self and child are workspaces → ambiguous, loud error.
    mkdirSync(path.join(proj, "definitions"));
    writeFileSync(path.join(proj, "definitions", "workspace.json"), '{"id":"w3"}');
    assert.throws(() => normalizeWorkspaceDir(proj), /ambiguous workspace/);
    rmSync(proj, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolve: workspace chain setting > CARDS_WORKSPACE > walk-up > home", () => {
  const proj = mkdtempSync(path.join(tmpdir(), "pi-cards-walk-"));
  try {
    mkdirSync(path.join(proj, ".cards", "definitions"), { recursive: true });
    writeFileSync(path.join(proj, ".cards", "definitions", "workspace.json"), '{"id":"walk"}');
    const nested = path.join(proj, "a", "b");
    mkdirSync(nested, { recursive: true });

    assert.equal(findDotCards(nested), path.join(proj, ".cards"));
    assert.equal(
      resolveWorkspaceDir({ setting: "/explicit/ws", env: {}, startDir: nested }),
      "/explicit/ws",
    );
    assert.equal(
      resolveWorkspaceDir({ env: { CARDS_WORKSPACE: "/env/ws" }, startDir: nested }),
      "/env/ws",
    );
    assert.equal(resolveWorkspaceDir({ env: {}, startDir: nested }), path.join(proj, ".cards"));
    assert.equal(resolveWorkspaceDir({ env: { CARDS_HOME: "/home/ws" }, startDir: "/" }), "/home/ws");
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("resolve: actor chain + suffix", () => {
  assert.equal(resolveActor({ setting: "cfg", env: { CARDS_USER: "envu", USER: "u" } }), "cfg");
  assert.equal(resolveActor({ env: { CARDS_USER: "envu", USER: "u" } }), "envu");
  assert.equal(resolveActor({ env: { USER: "u" } }), "u");
  assert.equal(resolveActor({ env: {}, defaultUser: "local-dev" }), "local-dev");
  assert.equal(resolveActor({ env: {}, defaultUser: "" }), "");
  assert.equal(resolveActor({ env: { USER: "foz" }, suffix: "-pi" }), "foz-pi");
});

// ---------- HTTP backend (mock server) ----------

interface CapturedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function withMockServer(
  handler: (req: CapturedReq, respond: (status: number, body: unknown) => void) => void,
  fn: (client: HttpCardsClient, captured: CapturedReq[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedReq[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const entry: CapturedReq = {
        method: req.method ?? "?",
        url: req.url ?? "?",
        headers: req.headers,
        body,
      };
      captured.push(entry);
      handler(entry, (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const client = new HttpCardsClient({ baseUrl: `http://127.0.0.1:${port}`, actor: "tester" });
  try {
    await fn(client, captured);
  } finally {
    server.close();
  }
}

const CARD = {
  id: "card_0123456789abcdef0123456789abcdef",
  type_id: "programming-task",
  title: "t",
  status: "todo",
  fields: {},
  version: 2,
};

test("http: listCards unwraps items and sends actor header", async () => {
  await withMockServer(
    (_req, respond) => respond(200, { items: [CARD] }),
    async (client, captured) => {
      const cards = await client.listCards({ board_id: "engineering", status: "todo" });
      assert.equal(cards.length, 1);
      assert.equal(cards[0].id, CARD.id);
      assert.equal(captured[0].headers["x-work-cards-actor"], "tester");
      assert.match(captured[0].url, /board_id=engineering/);
      assert.match(captured[0].url, /status=todo/);
    },
  );
});

test("http: mutations send Idempotency-Key; conflict retry reuses it", async () => {
  const patches: CapturedReq[] = [];
  await withMockServer(
    (req, respond) => {
      if (req.method === "PATCH") {
        patches.push(req);
        if (patches.length === 1) {
          respond(409, {
            error: "version_conflict",
            message: "Stale version; another mutation has occurred.",
          });
          return;
        }
        respond(200, { ...CARD, version: 3, title: "updated" });
        return;
      }
      if (req.method === "GET") {
        respond(200, { ...CARD, version: 2 });
        return;
      }
      respond(404, { error: "not_found", message: "nope" });
    },
    async (client) => {
      const out = await client.updateCard(CARD.id, { title: "updated" }, 1);
      assert.equal(out.version, 3);
      assert.equal(patches.length, 2);
      const keys = patches.map((p) => p.headers["idempotency-key"]);
      assert.ok(keys[0], "first PATCH must carry Idempotency-Key");
      assert.equal(keys[0], keys[1], "retry must reuse the same Idempotency-Key (§5.5)");
      // Second attempt used the fresh version from the re-GET.
      assert.equal(JSON.parse(patches[1].body).version, 2);
    },
  );
});

test("http: second conflict throws verbatim", async () => {
  await withMockServer(
    (req, respond) => {
      if (req.method === "PATCH") {
        respond(409, {
          error: "version_conflict",
          message: "Stale version; another mutation has occurred.",
        });
        return;
      }
      respond(200, { ...CARD, version: 2 });
    },
    async (client) => {
      await assert.rejects(
        () => client.updateCard(CARD.id, { title: "x" }, 1),
        (err: unknown) => {
          assert.ok(isVersionConflict(err));
          assert.equal((err as CardsError).code, "version_conflict");
          return true;
        },
      );
    },
  );
});

test("http: structured 422 passes through code/field/valid_options", async () => {
  await withMockServer(
    (_req, respond) =>
      respond(422, {
        error: "validation_failed",
        message: 'field "kind" must be one of [feature bug design infra]',
        field: "kind",
        valid_options: ["feature", "bug", "design", "infra"],
      }),
    async (client) => {
      await assert.rejects(
        () => client.createCard({ type_id: "programming-task", title: "x" }),
        (err: unknown) => {
          const e = err as CardsError;
          assert.equal(e.code, "validation_failed");
          assert.equal(e.field, "kind");
          assert.deepEqual(e.validOptions, ["feature", "bug", "design", "infra"]);
          return true;
        },
      );
    },
  );
});

test("http: verifyWorkspace mismatches loudly", async () => {
  await withMockServer(
    (_req, respond) => respond(200, { workspace: { id: "not-demo" } }),
    async (client) => {
      await assert.rejects(
        () => client.verifyWorkspace(FIXTURE),
        /workspace_mismatch|does not match/,
      );
    },
  );
});

// ---------- CLI backend (shim binary) ----------

function makeShim(script: string, logFile: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-cards-shim-"));
  const bin = path.join(dir, "cards-shim");
  writeFileSync(bin, `#!/bin/bash\necho "$*" >> ${logFile}\n${script}\n`);
  execFileSync("chmod", ["+x", bin]);
  return bin;
}

function logPath(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "pi-cards-log-")), "argv.log");
}

test("cli: take-next {card:null} maps to null; args are constructed correctly", async () => {
  const log = logPath();
  const shim = makeShim(
    `case "$*" in\n  *take-next*) echo '{"card":null}' ;;\n  *) echo '{}' ;;\nesac`,
    log,
  );
  const client = new CliCardsClient({ workspace: "/ws/dir", actor: "tester", bin: shim });
  const got = await client.takeNext({
    assign_to: "tester",
    status: "todo",
    board_id: "engineering",
  });
  assert.equal(got, null);
  const argv = readFileSync(log, "utf8");
  assert.match(
    argv,
    /--workspace \/ws\/dir --as tester --json take-next --assign-to tester --status todo --board engineering/,
  );
});

test("cli: stderr maps to structured CardsError; conflict retry re-fetches version", async () => {
  const log = logPath();
  const shim = makeShim(
    `case "$*" in
  *" get "*) echo '{"id":"card_aaaaaaaabbbbbbbbccccccccdddddddd","type_id":"programming-task","title":"t","status":"todo","fields":{},"version":5}' ;;
  *patch*)
    if [ "$(grep -c patch ${log})" = "1" ]; then
      echo "cards: version_conflict: Stale version; another mutation has occurred." >&2
      exit 1
    fi
    echo '{"id":"card_aaaaaaaabbbbbbbbccccccccdddddddd","type_id":"programming-task","title":"x","status":"todo","fields":{},"version":6}' ;;
  *) echo '{}' ;;
esac`,
    log,
  );
  const client = new CliCardsClient({ workspace: "/ws/dir", actor: "tester", bin: shim });
  const out = await client.updateCard("card_aaaaaaaabbbbbbbbccccccccdddddddd", { title: "x" }, 4);
  assert.equal(out.version, 6);
  const argv = readFileSync(log, "utf8");
  assert.match(argv, /patch card_\w+ --version 4/);
  assert.match(argv, /patch card_\w+ --version 5/);
});

test("cli: unknown stderr shape falls back to exit code", async () => {
  const log = logPath();
  const shim = makeShim(`echo "something weird happened" >&2\nexit 3`, log);
  const client = new CliCardsClient({ workspace: "/ws/dir", actor: "tester", bin: shim });
  await assert.rejects(
    () => client.getCard("card_aaaaaaaabbbbbbbbccccccccdddddddd"),
    (err: unknown) => {
      const e = err as CardsError;
      assert.equal(e.code, "cli_exit_3");
      assert.match(e.message, /something weird happened/);
      return true;
    },
  );
});

test("cli: release throws the honest unsupported_backend error (no CLI verb)", async () => {
  const log = logPath();
  const shim = makeShim(`echo '{}'`, log);
  const client = new CliCardsClient({ workspace: "/ws/dir", actor: "tester", bin: shim });
  await assert.rejects(
    () => client.release("card_x", 2),
    (err: unknown) => {
      const e = err as CardsError;
      assert.equal(e.code, "unsupported_backend");
      assert.match(e.message, /POST \/v1\/cards\/:id\/release/);
      return true;
    },
  );
});
