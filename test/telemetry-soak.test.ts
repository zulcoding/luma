import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Telemetry, percentile95 } from "../src/telemetry.ts";
import {
  AgentManager, cleanupOrphanAgentDirs, readProcIdentityResult,
  readProcProvenance, writeAgentDirMarker,
} from "../src/agent.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];
afterAll(async () => { for (const s of servers) await s.stop(); });

function start(opts: Record<string, unknown> = {}) {
  const server = createRelayServer({
    port: 0, hostname: "127.0.0.1", allowedOrigins: ORIGIN,
    upstream: new MockUpstreamConnector(), log: () => {},
    accessPassword: "kata-sandi-uji", agentRunner: "mock", ...opts,
  } as never);
  servers.push(server);
  return server;
}
async function cookieFor(base: string) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ password: "kata-sandi-uji" }),
  });
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}
async function connect(port: number, cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { origin: ORIGIN, cookie },
  } as unknown as string[]);
  const messages: Record<string, unknown>[] = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") { try { messages.push(JSON.parse(e.data)); } catch {} }
  });
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", () => rej(new Error("ws")), { once: true });
  });
  const waitFor = async (pred: (m: Record<string, unknown>) => boolean) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const f = messages.find(pred);
      if (f) return f;
      await Bun.sleep(25);
    }
    throw new Error(`timeout; got ${JSON.stringify(messages)}`);
  };
  return { ws, messages, waitFor };
}

describe("telemetry", () => {
  test("p95 + snapshot counters, no content fields", () => {
    expect(percentile95([])).toBeNull();
    expect(percentile95([10, 20, 30, 40, 100])).toBe(100);
    const t = new Telemetry();
    t.recordError("sesi_idle"); t.recordError("sesi_idle");
    t.recordTurnLatency(120); t.recordQueueWait(50);
    const snap = t.snapshot();
    expect(snap.errorsByCode).toEqual({ sesi_idle: 2 });
    expect(snap.turnLatencyMs.p95).toBe(120);
    expect(JSON.stringify(snap)).not.toContain("transcript");
  });

  test("/api/metrics requires auth; healthz has summary", async () => {
    const server = start();
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${base}/api/metrics`)).status).toBe(401);
    const cookie = await cookieFor(base);
    const metrics = await (await fetch(`${base}/api/metrics`, { headers: { cookie } })).json();
    expect(metrics.sessions.started).toBe(0);
    expect(metrics.agents.queueWaitMs.count).toBe(0);
    const health = await (await fetch(`${base}/healthz`)).json();
    expect(health.telemetry.errorsTotal).toBe(0);
  });
});

describe("voice cost guardrails", () => {
  test("idle session closes with sesi_idle", async () => {
    const server = start({ voiceIdleMs: 300, voiceMaxMs: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const { ws, waitFor } = await connect(server.port, await cookieFor(base));
    ws.send(JSON.stringify({ type: "session.start", language: "id-ID", sampleRate: 16000, encoding: "pcm16" }));
    await waitFor((m) => m.type === "status" && m.status === "terhubung");
    const err = await waitFor((m) => m.type === "error" && m.code === "sesi_idle");
    expect(String(err.message)).toContain("tidak ada aktivitas");
    ws.close();
  });

  test("max duration closes with sesi_batas_waktu", async () => {
    const server = start({ voiceIdleMs: 0, voiceMaxMs: 300 });
    const base = `http://127.0.0.1:${server.port}`;
    const { ws, waitFor } = await connect(server.port, await cookieFor(base));
    ws.send(JSON.stringify({ type: "session.start", language: "id-ID", sampleRate: 16000, encoding: "pcm16" }));
    await waitFor((m) => m.type === "error" && m.code === "sesi_batas_waktu");
    ws.close();
  });
});

describe("crash recovery", () => {
  // Fake /proc identity for cleanup tests.
  function fakeProc(root: string, pid: number, start: string, uid: number, cmd: string) {
    const d = join(root, String(pid)); mkdirSync(d, { recursive: true });
    const rest = ["S", ...Array(18).fill("0"), start, "0", "0"].join(" ");
    writeFileSync(join(d, "stat"), `${pid} (proc) ${rest}`);
    writeFileSync(join(d, "status"), `Name:\tproc\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(d, "cmdline"), cmd.split(" ").join("\0") + "\0");
  }
  function agentDir(base: string, name: string, marker: unknown) {
    const dir = join(base, name); mkdirSync(dir);
    if (marker !== null) writeFileSync(join(dir, "owner.json"), JSON.stringify(marker));
    return dir;
  }
  // Fake provenance (Dot 89): boot_id + pid-namespace inode symlink.
  const BOOT_ID = "9cb9c6fd-eadf-474f-9690-544e2cfb4fcd";
  const PID_NS = "4026531836";
  function fakeProvenance(root: string, bootId = BOOT_ID, pidNs = PID_NS) {
    const bootDir = join(root, "sys", "kernel", "random");
    mkdirSync(bootDir, { recursive: true });
    writeFileSync(join(bootDir, "boot_id"), bootId + "\n");
    const nsDir = join(root, "self", "ns");
    mkdirSync(nsDir, { recursive: true });
    symlinkSync(`pid:[${pidNs}]`, join(nsDir, "pid"));
  }
  function fakeProcRoot() {
    const proc = mkdtempSync(join(tmpdir(), "luma-proc-"));
    fakeProvenance(proc);
    return proc;
  }
  const provenance = { bootId: BOOT_ID, pidNsInode: PID_NS };
  const deadOwner = {
    v: 1, instanceId: "inst-dead", ownerPid: 41001, ownerStartTime: "111",
    ownerUid: 1000, ...provenance,
  };

  test("proc identity: absent vs present vs unknown are distinct", () => {
    const proc = fakeProcRoot();
    fakeProc(proc, 42001, "222", 1000, "pi --mode rpc");
    expect(readProcIdentityResult(42001, proc).kind).toBe("present");
    expect(readProcIdentityResult(42999, proc).kind).toBe("absent");
    // Missing procRoot is unknown, never proof of death.
    expect(readProcIdentityResult(42001, join(proc, "tidak-ada")).kind).toBe("unknown");
    // Entry exists but unparseable / incomplete => unknown.
    const bad = join(proc, "42002"); mkdirSync(bad);
    writeFileSync(join(bad, "stat"), "bukan stat");
    expect(readProcIdentityResult(42002, proc).kind).toBe("unknown");
    const partial = join(proc, "42003"); mkdirSync(partial);
    const rest = ["S", ...Array(18).fill("0"), "222", "0", "0"].join(" ");
    writeFileSync(join(partial, "stat"), `42003 (proc) ${rest}`);
    expect(readProcIdentityResult(42003, proc).kind).toBe("unknown");
  });

  test("orphan: verified-live agent never signalled, dir kept", () => {
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const proc = fakeProcRoot();
    // Real child stands in for the orphan agent: cleanup must not
    // signal it even though the fake /proc identity fully matches.
    const child = Bun.spawn(["sleep", "30"]);
    try {
      fakeProc(proc, child.pid, "222", 1000, "pi --mode rpc");
      const orphan = agentDir(base, "luma-agent-abc123", {
        ...deadOwner, agentPid: child.pid, agentStartTime: "222", agentUid: 1000,
        agentCmdline: "pi --mode rpc",
      });
      const keep = join(base, "lainnya"); mkdirSync(keep);
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(orphan)).toBe(true);
      expect(() => process.kill(child.pid, 0)).not.toThrow(); // not signalled
      expect(existsSync(keep)).toBe(true);
    } finally { child.kill(); }
  });

  test("orphan: owner dead + agent absent => dir cleaned", () => {
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const proc = fakeProcRoot();
    const orphan = agentDir(base, "luma-agent-gone01", {
      ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
      agentCmdline: "pi --mode rpc",
    });
    expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(1);
    expect(existsSync(orphan)).toBe(false);
  });

  test("orphan: unknown owner/agent identity => no signal, no delete", () => {
    // Owner entry exists but unparseable: death unproven.
    {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      const bad = join(proc, "41001"); mkdirSync(bad);
      writeFileSync(join(bad, "stat"), "bukan stat");
      const dir = agentDir(base, "luma-agent-unkown", { ...deadOwner });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
    // Owner proven dead, agent identity unknown: keep dir.
    {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      const bad = join(proc, "42001"); mkdirSync(bad);
      writeFileSync(join(bad, "stat"), "bukan stat");
      const dir = agentDir(base, "luma-agent-unkagn", {
        ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
        agentCmdline: "pi --mode rpc",
      });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
    // Incomplete agent marker: identity unproven, keep dir.
    {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      const dir = agentDir(base, "luma-agent-incomp", {
        ...deadOwner, agentPid: 42001,
      });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
  });

  test("orphan: only starttime-different agent pid is reuse => dir cleaned", () => {
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const proc = fakeProcRoot();
    fakeProc(proc, 42001, "999", 1000, "pi --mode rpc"); // reused pid
    const dir = agentDir(base, "luma-agent-stale1", {
      ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
      agentCmdline: "pi --mode rpc",
    });
    expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  test("orphan: same pid+starttime, cmdline/uid changed => same process, dir kept (Dot 89)", () => {
    // Agent exec'd / setuid: incarnation unchanged, NOT pid reuse.
    for (const [uid, cmd] of [
      [1000, "postgres -D /data"], // different program, same starttime
      [0, "pi --mode rpc"],        // different uid, same starttime
      [0, "postgres -D /data"],    // both changed, same starttime
    ] as const) {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      fakeProc(proc, 42001, "222", uid, cmd);
      const dir = agentDir(base, "luma-agent-exec01", {
        ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
        agentCmdline: "pi --mode rpc",
      });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
    // Owner same pid+starttime, uid/cmdline changed, agent absent:
    // owner is still that incarnation — keep.
    {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      fakeProc(proc, 41001, "111", 0, "bun src/lain.ts");
      const dir = agentDir(base, "luma-agent-ownrex", {
        ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
        agentCmdline: "pi --mode rpc",
      });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
    // Owner pid present with DIFFERENT starttime (verified reuse)
    // + agent absent => cleaned.
    {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const proc = fakeProcRoot();
      fakeProc(proc, 41001, "999", 1000, "bun src/main.ts");
      const dir = agentDir(base, "luma-agent-ownrre", {
        ...deadOwner, agentPid: 42001, agentStartTime: "222", agentUid: 1000,
        agentCmdline: "pi --mode rpc",
      });
      expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(1);
      expect(existsSync(dir)).toBe(false);
    }
  });

  test("orphan: provenance mismatch/unknown => skip, dir kept (Dot 89)", () => {
    const agent = {
      agentPid: 42001, agentStartTime: "222", agentUid: 1000,
      agentCmdline: "pi --mode rpc",
    };
    // Owner+agent absent in every case: only provenance blocks.
    const cases: Array<[string, Record<string, unknown>, () => string]> = [
      // Marker from another boot.
      ["boot", { ...deadOwner, bootId: "11111111-2222-3333-4444-555555555555", ...agent },
        () => fakeProcRoot()],
      // Marker from another pid namespace.
      ["pidns", { ...deadOwner, pidNsInode: "4026539999", ...agent },
        () => fakeProcRoot()],
      // Legacy marker without provenance fields.
      ["legacy", { v: 1, instanceId: "inst-old", ownerPid: 41001,
        ownerStartTime: "111", ownerUid: 1000, ...agent },
        () => fakeProcRoot()],
      // Current provenance unknown: no boot_id / ns in procRoot.
      ["unknown", { ...deadOwner, ...agent },
        () => mkdtempSync(join(tmpdir(), "luma-proc-"))],
      // Current provenance malformed boot_id.
      ["badboot", { ...deadOwner, ...agent }, () => {
        const proc = mkdtempSync(join(tmpdir(), "luma-proc-"));
        fakeProvenance(proc, "bukan-boot-id");
        return proc;
      }],
    ];
    for (const [name, marker, makeProc] of cases) {
      const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
      const dir = agentDir(base, `luma-agent-prov${name}`, marker);
      expect(cleanupOrphanAgentDirs(base, { procRoot: makeProc() })).toBe(0);
      expect(existsSync(dir)).toBe(true);
    }
  });

  test("provenance: read + marker write carry boot_id + pid ns inode", () => {
    const proc = fakeProcRoot();
    expect(readProcProvenance(proc)).toEqual(provenance);
    expect(readProcProvenance(mkdtempSync(join(tmpdir(), "luma-proc-")))).toBeNull();
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const dir = join(base, "luma-agent-marker"); mkdirSync(dir);
    writeAgentDirMarker(dir, undefined, proc);
    const marker = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
    expect(marker.bootId).toBe(BOOT_ID);
    expect(marker.pidNsInode).toBe(PID_NS);
    expect(marker.ownerPid).toBe(process.pid);
  });

  test("orphan: active other instance untouched; unmarked dir untouched", () => {
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const proc = fakeProcRoot();
    fakeProc(proc, 41002, "333", 1000, "bun src/main.ts"); // live owner
    fakeProc(proc, 42002, "444", 1000, "pi --mode rpc");
    const active = agentDir(base, "luma-agent-active", {
      v: 1, instanceId: "inst-other", ownerPid: 41002, ownerStartTime: "333",
      ownerUid: 1000, ...provenance,
      agentPid: 42002, agentStartTime: "444", agentUid: 1000,
      agentCmdline: "pi --mode rpc",
    });
    const unmarked = agentDir(base, "luma-agent-legacy", null);
    writeFileSync(join(unmarked, "pid"), "42002");
    expect(cleanupOrphanAgentDirs(base, { procRoot: proc })).toBe(0);
    expect(existsSync(active)).toBe(true);
    expect(existsSync(unmarked)).toBe(true);
  });

  test("orphansCleaned wired into telemetry/metrics + healthz", async () => {
    const server = start({ orphansCleaned: 3 });
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await cookieFor(base);
    const metrics = await (await fetch(`${base}/api/metrics`, { headers: { cookie } })).json();
    expect(metrics.agents.orphansCleaned).toBe(3);
    const health = await (await fetch(`${base}/healthz`)).json();
    expect(health.telemetry.orphansCleaned).toBe(3);
  });

  test("reconnect metric: only same session token returning counts", async () => {
    const server = start();
    const base = `http://127.0.0.1:${server.port}`;
    const cookieA = await cookieFor(base);
    const cookieB = await cookieFor(base);
    const reconnects = async () =>
      (await (await fetch(`${base}/healthz`)).json()).telemetry.reconnects;
    const a1 = await connect(server.port, cookieA); a1.ws.close();
    await Bun.sleep(150);
    const b1 = await connect(server.port, cookieB); // different client: no count
    await Bun.sleep(50);
    expect(await reconnects()).toBe(0);
    b1.ws.close(); await Bun.sleep(150);
    const a2 = await connect(server.port, cookieA); // same token returns
    await Bun.sleep(50);
    expect(await reconnects()).toBe(1);
    a2.ws.close();
  });

  test("stuck agent killed by watchdog", async () => {
    let stuck = 0;
    const agents = new AgentManager({
      runner: "mock", log: () => {}, stuckMs: 400, watchdogMs: 100,
      onStuckKilled: () => { stuck += 1; },
    });
    const spawned = agents.spawn({ task: "LAMA macet", brief: "LAMA" });
    if (!("agentId" in spawned)) throw new Error("spawn gagal");
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && agents.get(spawned.agentId)?.status === "berjalan") {
      await Bun.sleep(50);
    }
    const info = agents.get(spawned.agentId);
    expect(info?.status).toBe("gagal");
    expect(info?.error).toBe("agent_macet");
    expect(stuck).toBe(1);
    agents.shutdown();
  });

  test("shutdown kills running + queued agents", async () => {
    const agents = new AgentManager({ runner: "mock", log: () => {}, maxConcurrent: 1, stuckMs: 0 });
    const a = agents.spawn({ task: "LAMA satu", brief: "LAMA" });
    const b = agents.spawn({ task: "antre", brief: "biasa" });
    if (!("agentId" in a) || !("agentId" in b)) throw new Error("spawn gagal");
    expect(agents.get(b.agentId)?.status).toBe("antre");
    agents.shutdown();
    expect(agents.get(a.agentId)?.status).toBe("dihentikan");
    expect(agents.get(b.agentId)?.status).toBe("dihentikan");
    expect(agents.activeCount).toBe(0);
    expect(agents.queuedCount).toBe(0);
  });
});
