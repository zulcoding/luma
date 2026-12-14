import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Telemetry, percentile95 } from "../src/telemetry.ts";
import { AgentManager, cleanupOrphanAgentDirs } from "../src/agent.ts";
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
  test("orphan dirs cleaned, pid group killed, others untouched", () => {
    const base = mkdtempSync(join(tmpdir(), "luma-orphan-"));
    const orphan = join(base, "luma-agent-abc123");
    mkdirSync(orphan); writeFileSync(join(orphan, "pid"), "424242");
    const keep = join(base, "lainnya"); mkdirSync(keep);
    const killed: number[] = [];
    expect(cleanupOrphanAgentDirs(base, (pid) => killed.push(pid))).toBe(1);
    expect(killed).toEqual([424242]);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(keep)).toBe(true);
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
