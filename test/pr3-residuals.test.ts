/**
 * PR #3 (85) residuals:
 * 1) LUMA_GATE_DISABLED scope: loopback AND NODE_ENV dev/test.
 * 2) Pi OS isolation spawn plan + env allowlist + fail-closed
 *    degraded policy.
 * 3) Guarded undo: no orphan group/thread/space/prefs, monotonic
 *    rev/_fieldRev advance (never rewind).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { ACTION_CORE_JS } from "../src/action-core.ts";
import {
  buildPiEnv,
  buildPiSpawnPlan,
  piIsolationAllowed,
  piIsolationPolicyFromEnv,
  PI_NOBODY_GID,
  PI_NOBODY_UID,
} from "../src/agent.ts";
import {
  createAuthGate,
  gateDisableHonored,
  isLoopbackHost,
} from "../src/auth.ts";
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
    accessPassword: "",
    ...opts,
  } as never);
  servers.push(server);
  return server;
}
afterAll(async () => {
  for (const s of servers) await s.stop();
});

describe("residual 1: gate-disable scope", () => {
  test("loopback AND dev/test required (both, not either)", () => {
    for (const h of ["127.0.0.1", "127.0.1.5", "localhost", "::1", "[::1]"]) {
      expect(isLoopbackHost(h)).toBe(true);
      expect(gateDisableHonored({ host: h, nodeEnv: "development" })).toBe(true);
      expect(gateDisableHonored({ host: h, nodeEnv: "test" })).toBe(true);
      // Loopback alone is NOT enough (prod behind Traefik binds loopback).
      expect(gateDisableHonored({ host: h, nodeEnv: "production" })).toBe(false);
      expect(gateDisableHonored({ host: h })).toBe(false);
      expect(gateDisableHonored({ host: h, nodeEnv: "staging" })).toBe(false);
    }
    for (const h of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.5", "luma.halotec.my.id", undefined]) {
      expect(isLoopbackHost(h)).toBe(false);
      // Dev/test alone is NOT enough on a public bind.
      expect(gateDisableHonored({ host: h, nodeEnv: "development" })).toBe(false);
      expect(gateDisableHonored({ host: h, nodeEnv: "test" })).toBe(false);
      expect(gateDisableHonored({ host: h, nodeEnv: "production" })).toBe(false);
      expect(gateDisableHonored({ host: h })).toBe(false);
    }
  });

  test("auth gate: public+production ignores disable, warns, fail-closed", () => {
    const logs: string[] = [];
    const gate = createAuthGate(undefined, (l) => logs.push(l), {
      disabled: true,
      host: "0.0.0.0",
      nodeEnv: "production",
    });
    expect(gate.state).toBe("not_configured");
    expect(gate.configured).toBe(false);
    expect(gate.isAuthed(new Request("http://x/"))).toBe(false);
    expect(logs.some((l) => l.includes("DIABAIKAN"))).toBe(true);
  });

  test("auth gate: loopback+test disable honored; password still wins", () => {
    const loopbackProd = createAuthGate(undefined, () => {}, {
      disabled: true,
      host: "127.0.0.1",
      nodeEnv: "production",
    });
    expect(loopbackProd.state).toBe("not_configured");
    const dev = createAuthGate(undefined, () => {}, {
      disabled: true,
      host: "127.0.0.1",
      nodeEnv: "test",
    });
    expect(dev.state).toBe("disabled");
    expect(dev.isAuthed(new Request("http://x/"))).toBe(true);
    const prod = createAuthGate("rahasia", () => {}, {
      disabled: true,
      host: "0.0.0.0",
      nodeEnv: "production",
    });
    expect(prod.state).toBe("configured");
    expect(prod.isAuthed(new Request("http://x/"))).toBe(false);
  });

  test("server: public bind + gateDisabled stays fail-closed", async () => {
    const logs: string[] = [];
    const server = start({
      hostname: "0.0.0.0",
      gateDisabled: true,
      nodeEnv: "production",
      log: (l: string) => logs.push(l),
    });
    const health = await (
      await fetch(`http://127.0.0.1:${server.port}/healthz`)
    ).json();
    expect(health.gate).toBe("not_configured");
    expect(logs.some((l) => l.includes("DIABAIKAN"))).toBe(true);
    const status = await (
      await fetch(`http://127.0.0.1:${server.port}/api/auth/status`)
    ).json();
    expect(status).toEqual({ gate: "not_configured", authed: false });
  });

  test("server: public bind + NODE_ENV=test still fail-closed", async () => {
    const server = start({
      hostname: "0.0.0.0",
      gateDisabled: true,
      nodeEnv: "test",
    });
    const health = await (
      await fetch(`http://127.0.0.1:${server.port}/healthz`)
    ).json();
    expect(health.gate).toBe("not_configured");
  });

  test("server: loopback + NODE_ENV=test honors disable", async () => {
    const server = start({ gateDisabled: true, nodeEnv: "test" });
    const health = await (
      await fetch(`http://127.0.0.1:${server.port}/healthz`)
    ).json();
    expect(health.gate).toBe("disabled");
  });
});

describe("residual 2: Pi isolation spawn plan", () => {
  const base = {
    piBin: "pi",
    piArgs: ["--mode", "rpc", "--tools", "read,write,edit"],
    work: "/tmp/luma-agent-x/work",
    home: "/tmp/luma-agent-x/home",
  };

  test("unshare-user: mount+pid+user ns, binds only work/home, cap drop, net kept", () => {
    const plan = buildPiSpawnPlan({ ...base, currentUid: 1000, unshareMode: "user" });
    expect(plan.mode).toBe("unshare-user");
    expect(plan.command).toBe("unshare");
    expect(plan.args.slice(0, 6)).toEqual([
      "--user", "--map-root-user", "--mount", "--pid", "--fork", "/bin/sh",
    ]);
    const script = plan.args[plan.args.indexOf("-c") + 1] as string;
    expect(script).toContain('mount --bind "$work" /mnt');
    expect(script).toContain('mount --bind "$home" /media');
    expect(script).toContain("tmpfs /tmp");
    expect(script).toContain("remount,ro,bind");
    expect(script).toContain("setpriv --bounding-set=-all --inh-caps=-all --no-new-privs");
    expect(plan.args).not.toContain("--net");
    expect(plan.args).not.toContain("--network");
    // work/home/pi passed positionally, pi args preserved verbatim
    expect(plan.args.slice(plan.args.indexOf("-c") + 2)).toEqual([
      "luma-pi", base.work, base.home, "pi", ...base.piArgs,
    ]);
    expect(plan.uid).toBeUndefined();
  });

  test("unshare-root: mount+pid ns and setuid nobody inside", () => {
    const plan = buildPiSpawnPlan({ ...base, currentUid: 0, unshareMode: "root" });
    expect(plan.mode).toBe("unshare-root");
    expect(plan.args.slice(0, 4)).toEqual(["--mount", "--pid", "--fork", "/bin/sh"]);
    const script = plan.args[plan.args.indexOf("-c") + 1] as string;
    expect(script).toContain(`--reuid=${PI_NOBODY_UID}`);
    expect(script).toContain(`--regid=${PI_NOBODY_GID}`);
    expect(script).toContain("--clear-groups");
  });

  test("fallback root: direct nobody uid/gid drop", () => {
    const plan = buildPiSpawnPlan({ ...base, currentUid: 0, unshareMode: null });
    expect(plan).toEqual({
      mode: "uid-drop",
      command: "pi",
      args: base.piArgs,
      uid: PI_NOBODY_UID,
      gid: PI_NOBODY_GID,
    });
  });

  test("fallback non-root: current user, no fake uid drop", () => {
    const plan = buildPiSpawnPlan({ ...base, currentUid: 1000, unshareMode: null });
    expect(plan.mode).toBe("current-user");
    expect(plan.command).toBe("pi");
    expect(plan.uid).toBeUndefined();
  });

  test("fail-closed: current-user refused by default, opt-in only", () => {
    // Namespace + nobody-drop always allowed.
    for (const m of ["unshare-root", "unshare-user", "uid-drop"] as const) {
      expect(piIsolationAllowed(m)).toBe(true);
      expect(piIsolationAllowed(m, { requireIsolation: true, allowDegraded: false })).toBe(true);
    }
    // Degraded same-user: default refuse.
    expect(piIsolationAllowed("current-user")).toBe(false);
    expect(piIsolationAllowed("current-user", { requireIsolation: true })).toBe(false);
    expect(piIsolationAllowed("current-user", { allowDegraded: false })).toBe(false);
    // Explicit opt-ins.
    expect(piIsolationAllowed("current-user", { allowDegraded: true })).toBe(true);
    expect(piIsolationAllowed("current-user", { requireIsolation: false })).toBe(true);
  });

  test("isolation env policy: defaults fail-closed, explicit opt-in", () => {
    expect(piIsolationPolicyFromEnv({})).toEqual({
      requireIsolation: true, allowDegraded: false,
    });
    expect(piIsolationPolicyFromEnv({ LUMA_AGENT_ALLOW_DEGRADED: "1" })).toEqual({
      requireIsolation: true, allowDegraded: true,
    });
    expect(piIsolationPolicyFromEnv({ AGENT_REQUIRE_ISOLATION: "0" })).toEqual({
      requireIsolation: false, allowDegraded: false,
    });
    // Garbage values never opt in / never disable requirement.
    expect(piIsolationPolicyFromEnv({
      AGENT_REQUIRE_ISOLATION: "maybe", LUMA_AGENT_ALLOW_DEGRADED: "sure",
    })).toEqual({ requireIsolation: true, allowDegraded: false });
  });

  test("env allowlist: private home/tmp, brain, key; no other secrets", () => {
    const env = buildPiEnv({
      home: "/tmp/luma-agent-x/home",
      tmp: "/tmp/luma-agent-x/tmp",
      baseUrl: "http://9router:20128/v1",
      model: "glm/glm-5.3-flash",
      path: "/usr/bin:/bin",
      nineRouterKey: "k",
    });
    expect(Object.keys(env).sort()).toEqual([
      "BRAIN_BASE_URL", "BRAIN_MODEL", "HOME", "NINEROUTER_API_KEY",
      "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
    ]);
    expect(env.HOME).toBe("/tmp/luma-agent-x/home");
    expect(env.TMPDIR).toBe("/tmp/luma-agent-x/tmp");
    expect(env).not.toHaveProperty("GEMINI_API_KEY");
    expect(env).not.toHaveProperty("LUMA_ACCESS_PASSWORD");
    const noKey = buildPiEnv({
      home: "/h", tmp: "/t", baseUrl: "u", model: "m",
    });
    expect(noKey).not.toHaveProperty("NINEROUTER_API_KEY");
    expect(noKey.PATH).toContain("/usr/local/bin");
  });
});

const core = new Function(
  ACTION_CORE_JS +
    ";return {lumaActExecute,lumaActRestore,lumaActTouch,lumaActEnsureRevs};",
)() as any;
let seq = 0;
const uid = (p: string) => `${p}-r3-${++seq}`;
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
        id: "th-2", spaceId: "sp-1", groupId: "gr-1", title: "Dua",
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
function expectNoOrphans(s: any) {
  const spaceIds = new Set(s.spaces.map((x: any) => x.id));
  const groupById = new Map(s.groups.map((g: any) => [g.id, g]));
  for (const g of s.groups) expect(spaceIds.has(g.spaceId)).toBe(true);
  for (const t of s.threads) {
    expect(spaceIds.has(t.spaceId)).toBe(true);
    if (t.groupId) {
      expect(groupById.has(t.groupId)).toBe(true);
      expect(groupById.get(t.groupId).spaceId).toBe(t.spaceId);
    }
  }
  if (s.prefs.activeSpaceId) expect(spaceIds.has(s.prefs.activeSpaceId)).toBe(true);
  if (s.prefs.activeThreadId) {
    expect(s.threads.some((t: any) => t.id === s.prefs.activeThreadId)).toBe(true);
  }
}

describe("residual 3: guarded undo orphans + revision", () => {
  test("undo create_group keeps group user filed a thread into", () => {
    const s = freshState();
    const out = run(s, "create_group", { name: "Baru" });
    const group = s.groups.find((g: any) => g.name === "Baru");
    // User files an existing thread into the new group afterwards.
    s.threads[0].groupId = group.id;
    core.lumaActTouch(s.threads[0], ["groupId"], Date.now());
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toContain(`groups:${group.id}`);
    expect(s.groups.some((g: any) => g.id === group.id)).toBe(true);
    expect(s.threads[0].groupId).toBe(group.id);
    expectNoOrphans(s);
  });

  test("undo create_space keeps space with user group+thread inside (fixpoint)", () => {
    const s = freshState();
    const out = run(s, "create_space", { name: "Kerja" });
    const space = s.spaces.find((x: any) => x.name === "Kerja");
    s.groups.push({ id: "gr-user", spaceId: space.id, name: "User", rev: 0, _fieldRev: {} });
    s.threads.push({
      id: "th-user", spaceId: space.id, groupId: "gr-user",
      title: "User", pinned: false, updatedAt: 3, messages: [], rev: 0, _fieldRev: {},
    });
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toContain(`spaces:${space.id}`);
    expect(s.spaces.some((x: any) => x.id === space.id)).toBe(true);
    expectNoOrphans(s);
  });

  test("undo move into auto-created space+group: edited thread keeps parents", () => {
    const s = freshState();
    const out = run(s, "move_thread", {
      threadId: "th-1", spaceName: "Proyek", groupName: "Sprint",
    });
    expect(out.result.ok).toBe(true);
    const space = s.spaces.find((x: any) => x.name === "Proyek");
    const group = s.groups.find((g: any) => g.name === "Sprint");
    expect(s.threads[0].groupId).toBe(group.id);
    // User edits the moved thread: undo must skip it AND keep the
    // auto-created group+space it now lives in (no orphans).
    s.threads[0].title = "Satu (edit pengguna)";
    core.lumaActTouch(s.threads[0], ["title"], Date.now());
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toContain("threads:th-1");
    expect(rep.skipped).toContain(`groups:${group.id}`);
    expect(rep.skipped).toContain(`spaces:${space.id}`);
    expect(s.threads[0].title).toBe("Satu (edit pengguna)");
    expectNoOrphans(s);
  });

  test("undo move into auto-created group (unedited) removes group, restores thread", () => {
    const s = freshState();
    const beforeThread = JSON.parse(JSON.stringify(s.threads[0]));
    const out = run(s, "move_thread", { threadId: "th-1", groupName: "Sprint" });
    const group = s.groups.find((g: any) => g.name === "Sprint");
    const afterRev = s.threads[0].rev;
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.groups.some((g: any) => g.id === group.id)).toBe(false);
    expect(s.threads[0].groupId).toBe(beforeThread.groupId);
    expect(s.threads[0].title).toBe(beforeThread.title);
    expect(s.threads[0].rev).toBeGreaterThan(afterRev);
    expectNoOrphans(s);
  });

  test("undo create_thread: prefs never points at removed thread", () => {
    const s = freshState();
    const out = run(s, "create_thread", { title: "Agen" });
    const created = s.threads.find((t: any) => t.title === "Agen");
    expect(s.prefs.activeThreadId).toBe(created.id);
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.threads.some((t: any) => t.id === created.id)).toBe(false);
    expect(s.prefs.activeThreadId).toBe("th-1");
    expectNoOrphans(s);
  });

  test("undo rev monotonic: advances beyond current, content restored", () => {
    const s = freshState();
    s.threads[0].rev = 7;
    s.threads[0]._fieldRev = { title: 7, pinned: 3, spaceId: 0, groupId: 0, messages: 5, deleted: 0 };
    s.threads[0].updatedAt = 12345;
    const beforeThread = JSON.parse(JSON.stringify(s.threads[0]));
    const out = run(s, "rename_thread", { threadId: "th-1", title: "Baru" });
    expect(s.threads[0].rev).toBe(8);
    expect(s.threads[0]._fieldRev.title).toBe(8);
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    // Content back to before, updatedAt included...
    expect(s.threads[0].title).toBe(beforeThread.title);
    expect(s.threads[0].updatedAt).toBe(12345);
    // ...but rev/_fieldRev advance beyond after-state (8), never rewind to 7.
    expect(s.threads[0].rev).toBe(9);
    for (const v of Object.values(s.threads[0]._fieldRev) as number[]) {
      expect(v).toBe(9);
    }
    // Stale actor holding pre-undo baseRevision 8 now conflicts.
    const stale = run(s, "rename_thread",
      { threadId: "th-1", title: "Stale" }, { baseRevision: 8 });
    expect(stale.result.ok).toBe(false);
    expect(stale.result.reason).toBe("conflict");
  });

  test("deleted group+threads undo restores content, rev advanced, no orphans", () => {
    const s = freshState();
    const beforeGroup = JSON.parse(JSON.stringify(s.groups[0]));
    const beforeThread = JSON.parse(JSON.stringify(s.threads[1]));
    const out = run(s, "delete_group", { groupId: "gr-1" }, { confirmed: true });
    expect(out.result.ok).toBe(true);
    expect(s.threads[1].groupId).toBeNull();
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    const g = s.groups.find((x: any) => x.id === "gr-1");
    expect(g.name).toBe(beforeGroup.name);
    expect(g.rev).toBeGreaterThan(beforeGroup.rev);
    expect(s.threads[1].groupId).toBe(beforeThread.groupId);
    expect(s.threads[1].rev).toBeGreaterThan(beforeThread.rev);
    for (const v of Object.values(s.threads[1]._fieldRev) as number[]) {
      expect(v).toBe(s.threads[1].rev);
    }
    expectNoOrphans(s);
  });

  test("undo delete_space restores space/groups/threads, no orphans", () => {
    const s = freshState();
    s.spaces.push({ id: "sp-2", name: "Lain", rev: 0, _fieldRev: {} });
    const out = run(s, "delete_space", { spaceId: "sp-1" }, { confirmed: true });
    expect(out.result.ok).toBe(true);
    expect(s.spaces.some((x: any) => x.id === "sp-1")).toBe(false);
    const rep = core.lumaActRestore(s, out.undo);
    expect(rep.skipped).toEqual([]);
    expect(s.spaces.some((x: any) => x.id === "sp-1")).toBe(true);
    expect(s.groups.some((g: any) => g.id === "gr-1")).toBe(true);
    expect(s.threads[1].groupId).toBe("gr-1");
    expectNoOrphans(s);
  });
});
