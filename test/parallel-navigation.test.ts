/**
 * Parallel agents + voice navigation (Rizky 2026-12-12 13:18 WIB):
 * AgentManager FIFO queue beyond maxConcurrent, navigation actions
 * in the pure action core, and client markers for the live-agent
 * Tugas list. Local only; real Gemini voice E2E is post-deploy.
 */
import { describe, expect, test } from "bun:test";
import { AgentManager } from "../src/agent.ts";
import { ACTION_CORE_JS } from "../src/action-core.ts";
import { APP_PAGE_HTML } from "../src/app-page.ts";

async function waitFor(pred: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timeout waiting ${label}`);
}

describe("AgentManager parallel queue", () => {
  test("default max concurrent is 4", () => {
    const manager = new AgentManager({ log: () => {}, runner: "mock" });
    expect(manager.maxConcurrent).toBe(4);
    expect(manager.activeCount).toBe(0);
    expect(manager.queuedCount).toBe(0);
  });

  test("FIFO: queued starts when a running agent finishes", async () => {
    const manager = new AgentManager({
      log: () => {},
      runner: "mock",
      maxConcurrent: 2,
    });
    const a = manager.spawn({ task: "LAMA a", brief: "LAMA a" });
    const b = manager.spawn({ task: "cepat b", brief: "kerjakan b" });
    const c = manager.spawn({ task: "LAMA c", brief: "LAMA c" });
    if ("error" in a || "error" in b || "error" in c)
      throw new Error("spawn refused");
    expect(a.status).toBe("berjalan");
    expect(b.status).toBe("berjalan");
    expect(c.status).toBe("antre");
    expect(c.queuePosition).toBe(1);
    expect(manager.activeCount).toBe(2);
    expect(manager.queuedCount).toBe(1);
    expect(manager.get(c.agentId)?.brief).toBe("LAMA c");

    // b finishes on its own -> c auto-starts, no new spawn needed.
    await waitFor(
      () => manager.get(c.agentId)?.status === "berjalan",
      "queued c starts",
    );
    expect(manager.get(b.agentId)?.status).toBe("selesai");
    expect(manager.queuedCount).toBe(0);
    expect(manager.list().length).toBe(3);

    manager.stop(a.agentId);
    manager.stop(c.agentId);
    expect(manager.get(a.agentId)?.status).toBe("dihentikan");
    expect(manager.get(c.agentId)?.status).toBe("dihentikan");
  });

  test("queue cap refuses beyond maxQueued; stop queued frees position", async () => {
    const manager = new AgentManager({
      log: () => {},
      runner: "mock",
      maxConcurrent: 1,
      maxQueued: 1,
    });
    const a = manager.spawn({ task: "LAMA a", brief: "LAMA a" });
    const b = manager.spawn({ task: "LAMA b", brief: "LAMA b" });
    const c = manager.spawn({ task: "LAMA c", brief: "LAMA c" });
    if ("error" in a || "error" in b) throw new Error("spawn refused");
    expect(b.status).toBe("antre");
    expect(c).toEqual({ error: "agent_antre_penuh" });

    expect(manager.stop(b.agentId)).toBe(true);
    expect(manager.get(b.agentId)?.status).toBe("dihentikan");
    const d = manager.spawn({ task: "LAMA d", brief: "LAMA d" });
    if ("error" in d) throw new Error("spawn refused after stop queued");
    expect(d.status).toBe("antre");
    expect(d.queuePosition).toBe(1);

    manager.stop(a.agentId);
    await waitFor(
      () => manager.get(d.agentId)?.status === "berjalan",
      "d starts after a stopped",
    );
    manager.stop(d.agentId);
  });
});

// ---------------------------------------------------------------------------
// Navigation actions in the pure core (same JS embedded in client).
// ---------------------------------------------------------------------------

interface Core {
  lumaActExecute: (state: any, act: any, env?: any) => any;
  lumaActTier: (state: any, act: any) => any;
  lumaActEnsureRevs: (state: any) => any;
}
const core = new Function(
  ACTION_CORE_JS +
    ";return {lumaActExecute,lumaActTier,lumaActEnsureRevs};",
)() as Core;

let seq = 0;
function freshState(): any {
  return core.lumaActEnsureRevs({
    spaces: [
      { id: "sp-kerja", name: "Kerja" },
      { id: "sp-pribadi", name: "Pribadi" },
    ],
    groups: [{ id: "gr-rencana", spaceId: "sp-pribadi", name: "Rencana" }],
    threads: [
      {
        id: "th-jadwal",
        spaceId: "sp-pribadi",
        groupId: "gr-rencana",
        title: "Jadwal hari ini",
        pinned: false,
        updatedAt: 1,
        messages: [],
      },
      {
        id: "th-belanja",
        spaceId: "sp-pribadi",
        groupId: null,
        title: "Belanja mingguan",
        pinned: true,
        updatedAt: 2,
        messages: [],
      },
      {
        id: "th-standup",
        spaceId: "sp-kerja",
        groupId: null,
        title: "Standup tim",
        pinned: false,
        updatedAt: 3,
        messages: [],
      },
    ],
    tasks: [],
    studio: { docs: [], decks: [], visuals: [] },
    prefs: { activeSpaceId: "sp-pribadi", activeThreadId: "th-jadwal", view: "chat" },
  });
}
const run = (state: any, action: string, params: any) =>
  core.lumaActExecute(
    state,
    { action, requestId: `req-${++seq}`, actor: "voice", params },
    { now: 1_700_000_000_000, uid: (p: string) => `${p}-${++seq}` },
  );

describe("navigation actions", () => {
  test("tier is navigate, no undo snapshot", () => {
    const s = freshState();
    expect(core.lumaActTier(s, { action: "open_thread", params: {} }).tier).toBe(
      "navigate",
    );
    const out = run(s, "open_view", { view: "tugas" });
    expect(out.tier).toBe("navigate");
    expect(out.undo).toBeNull();
  });

  test("open_thread by partial name switches thread+space+view", () => {
    const s = freshState();
    const out = run(s, "open_thread", { threadName: "Standup" });
    expect(out.result.ok).toBe(true);
    expect(out.result.summary).toContain("Standup tim");
    expect(out.result.data).toEqual({
      view: "chat",
      threadId: "th-standup",
      spaceId: "sp-kerja",
      groupId: null,
    });
    expect(s.prefs.activeThreadId).toBe("th-standup");
    expect(s.prefs.activeSpaceId).toBe("sp-kerja");
    expect(s.prefs.view).toBe("chat");
  });

  test("open_space/open_group land on riwayat with ids for client sync", () => {
    const s = freshState();
    const space = run(s, "open_space", { spaceName: "kerja" });
    expect(space.result.ok).toBe(true);
    expect(s.prefs.activeSpaceId).toBe("sp-kerja");
    expect(s.prefs.activeThreadId).toBe("th-standup");
    expect(s.prefs.view).toBe("riwayat");

    const group = run(s, "open_group", { groupName: "Rencana" });
    expect(group.result.ok).toBe(true);
    expect(group.result.data.groupId).toBe("gr-rencana");
    expect(s.prefs.activeSpaceId).toBe("sp-pribadi");
    expect(s.prefs.view).toBe("riwayat");
  });

  test("open_view validates view; studio keeps prefs.view for drawer", () => {
    const s = freshState();
    for (const view of ["chat", "riwayat", "tugas", "pengaturan"]) {
      const out = run(s, "open_view", { view });
      expect(out.result.ok).toBe(true);
      expect(s.prefs.view).toBe(view);
    }
    const studio = run(s, "open_view", { view: "studio" });
    expect(studio.result.ok).toBe(true);
    expect(studio.result.data.view).toBe("studio");
    expect(s.prefs.view).toBe("pengaturan"); // drawer, not a prefs view

    const bad = run(s, "open_view", { view: "dapur" });
    expect(bad.result.ok).toBe(false);
    expect(bad.result.reason).toBe("invalid");

    const missing = run(s, "open_thread", { threadName: "Tidak Ada" });
    expect(missing.result.ok).toBe(false);
    expect(missing.result.reason).toBe("not_found");
  });
});

describe("client live-agent + navigation markers", () => {
  test("served page carries registry, Tugas list, nav commands", () => {
    for (const marker of [
      "liveAgents",
      "Agen langsung",
      "data-agent-stop",
      "data-agent-open",
      "openAgentDetail",
      "refreshLiveAgents",
      "buka thread",
      "open_thread",
      "Antre",
      "finishGenerating",
    ]) {
      expect(APP_PAGE_HTML).toContain(marker);
    }
    // Bottom nav (Chat/Riwayat/Tugas/Pengaturan) must be visible on
    // desktop too, not only <=767px — otherwise Tugas is unreachable.
    expect(APP_PAGE_HTML).toContain("#bottom-nav{display:flex");
    expect(APP_PAGE_HTML).not.toContain("#bottom-nav{display:none");
    // Escapes survive the template literal (served regex is \s, not s).
    expect(APP_PAGE_HTML).toContain("buka thread\\s+");
    expect(APP_PAGE_HTML).toContain("buka space\\s+");
  });
});
