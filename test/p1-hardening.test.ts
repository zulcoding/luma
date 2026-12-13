/**
 * Overall-review P1 hardening:
 * P1-01 auth fail-closed, P1-02 Pi tool allowlist + host-path
 * stripping, P1-03 guarded undo (no overwrite of newer edits).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { ACTION_CORE_JS } from "../src/action-core.ts";
import { PI_TOOL_ALLOWLIST, stripHostPaths } from "../src/agent.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];
function start(opts: Record<string, unknown> = {}): RelayServer {
  const server = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ORIGIN,
    upstream: new MockUpstreamConnector(),
    log: () => {},
    agentRunner: "mock",
    ...opts,
  } as never);
  servers.push(server);
  return server;
}
afterAll(async () => {
  for (const s of servers) await s.stop();
});

describe("P1-01 auth fail-closed", () => {
  test("missing password denies chat/agent/login/status + warns", async () => {
    const logs: string[] = [];
    const server = start({ log: (l: string) => logs.push(l) });
    const base = `http://127.0.0.1:${server.port}`;
    expect(logs.some((l) => l.includes("FAIL-CLOSED"))).toBe(true);
    const health = await (await fetch(`${base}/healthz`)).json();
    expect(health.gate).toBe("not_configured");
    const status = await (await fetch(`${base}/api/auth/status`)).json();
    expect(status).toEqual({ gate: "not_configured", authed: false });
    const chat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ messages: [{ role: "user", content: "halo" }] }),
    });
    expect(chat.status).toBe(401);
    const agent = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ task: "uji" }),
    });
    expect(agent.status).toBe(503);
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "apa pun" }),
    });
    expect(login.status).toBe(503);
  });

  test("explicit gateDisabled opens (dev only), healthz says disabled", async () => {
    const server = start({ gateDisabled: true, nodeEnv: "test" });
    const base = `http://127.0.0.1:${server.port}`;
    const health = await (await fetch(`${base}/healthz`)).json();
    expect(health.gate).toBe("disabled");
    const status = await (await fetch(`${base}/api/auth/status`)).json();
    expect(status).toEqual({ gate: "disabled", authed: true });
  });
});

describe("P1-02 Pi sandbox hardening", () => {
  test("tool allowlist has file tools, no bash", () => {
    expect(PI_TOOL_ALLOWLIST).toBe("read,write,edit");
    expect(PI_TOOL_ALLOWLIST).not.toContain("bash");
  });
  test("host paths stripped from brief text, URLs kept", () => {
    const out = stripHostPaths(
      "baca /home/rizky/rahasia.txt lalu ~/dokumen/a.md dan " +
        "C:\\Users\\rizky\\b.txt, lihat https://contoh.id/x",
    );
    expect(out).not.toContain("/home/rizky");
    expect(out).not.toContain("~/dokumen");
    expect(out).not.toContain("C:\\Users");
    expect(out).toContain("https://contoh.id/x");
  });
});

const core = new Function(
  ACTION_CORE_JS +
    ";return {lumaActExecute,lumaActRestore,lumaActTouch,lumaActEnsureRevs};",
)() as any;
let seq = 0;
const uid = (p: string) => `${p}-p1-${++seq}`;
const env = (confirmed = false) => ({ now: 1_700_000_000_000, uid, confirmed });
function freshState(): any {
  return core.lumaActEnsureRevs({
    spaces: [{ id: "sp-1", name: "Pribadi" }],
    groups: [{ id: "gr-1", spaceId: "sp-1", name: "Rencana" }],
    threads: [
      {
        id: "th-1", spaceId: "sp-1", groupId: null, title: "Satu",
        pinned: false, updatedAt: 1, messages: [],
      },
      {
        id: "th-2", spaceId: "sp-1", groupId: null, title: "Dua",
        pinned: false, updatedAt: 2, messages: [],
      },
    ],
    tasks: [],
    studio: { docs: [], decks: [], visuals: [] },
    prefs: { activeSpaceId: "sp-1", activeThreadId: "th-1", view: "chat" },
    actionLedger: [],
  });
}
const run = (s: any, action: string, params: any, extra: any = {}) =>
  core.lumaActExecute(
    s,
    { action, requestId: uid("req"), actor: "glm", params, ...extra },
    env(extra.confirmed),
  );

describe("P1-03 guarded undo", () => {
  test("undo restores changed entity when revision unchanged", () => {
    const s = freshState();
    const out = run(s, "rename_thread", { threadId: "th-1", title: "Baru" });
    expect(out.result.ok).toBe(true);
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.threads[0].title).toBe("Satu");
  });

  test("undo skips entity user edited since; newer value kept", () => {
    const s = freshState();
    const out = run(s, "rename_thread", { threadId: "th-1", title: "Baru" });
    s.threads[0].title = "Edit pengguna";
    core.lumaActTouch(s.threads[0], ["title"], Date.now());
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toContain("threads:th-1");
    expect(s.threads[0].title).toBe("Edit pengguna");
  });

  test("unrelated changes after action survive undo", () => {
    const s = freshState();
    const out = run(s, "pin_thread", { threadId: "th-1" });
    s.threads[1].title = "Dua (diubah)";
    core.lumaActTouch(s.threads[1], ["title"], Date.now());
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.threads[0].pinned).toBe(false);
    expect(s.threads[1].title).toBe("Dua (diubah)");
  });

  test("created entity edited since is not removed by undo", () => {
    const s = freshState();
    const out = run(s, "create_thread", { title: "Thread agen" });
    const created = s.threads.find((t: any) => t.title === "Thread agen");
    expect(created).toBeTruthy();
    created.title = "Sudah diedit pengguna";
    core.lumaActTouch(created, ["title"], Date.now());
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped.length).toBeGreaterThan(0);
    expect(s.threads.some((t: any) => t.id === created.id)).toBe(true);
  });

  test("deleted entity restored when still absent", () => {
    const s = freshState();
    const out = run(
      s, "delete_thread", { threadId: "th-2" }, { confirmed: true },
    );
    expect(out.result.ok).toBe(true);
    expect(s.threads.some((t: any) => t.id === "th-2")).toBe(false);
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.threads.some((t: any) => t.id === "th-2")).toBe(true);
  });
});
