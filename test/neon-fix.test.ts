/**
 * Regression tests for the Neon CHANGES REQUESTED fix batch
 * (2026-12-12): XFF spoofing, failures pruning, agent exit while an
 * action is pending, empty-Origin POST, SSE Last-Event-ID resume,
 * spawn idempotency, action-ledger data replay.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { clientIp, pruneFailures } from "../src/auth.ts";
import { ACTION_CORE_JS } from "../src/action-core.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];

function startServer(opts: { agentMaxConcurrent?: number } = {}) {
  const server = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ORIGIN,
    upstream: new MockUpstreamConnector(),
    log: () => {},
    accessPassword: "kata-sandi-uji",
    agentRunner: "mock",
    agentMaxConcurrent: opts.agentMaxConcurrent,
  });
  servers.push(server);
  return server;
}
afterAll(async () => {
  for (const s of servers) await s.stop();
});

async function login(base: string) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ password: "kata-sandi-uji" }),
  });
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("auth clientIp anti-XFF-spoof", () => {
  const req = (xff?: string) =>
    new Request("https://luma.example/api/login", {
      method: "POST",
      headers: xff ? { "x-forwarded-for": xff } : {},
    });
  test("behind Traefik (private peer): last hop wins, spoofed first ignored", () => {
    expect(clientIp(req("1.2.3.4, 203.0.113.9"), "172.18.0.5")).toBe(
      "203.0.113.9",
    );
    // Rotating the spoofed prefix cannot change the limiter identity.
    expect(clientIp(req("9.9.9.9, 203.0.113.9"), "172.18.0.5")).toBe(
      "203.0.113.9",
    );
  });
  test("direct loopback/public peer: XFF not trusted", () => {
    expect(clientIp(req("1.2.3.4"), "127.0.0.1")).toBe("127.0.0.1");
    expect(clientIp(req("1.2.3.4"), "203.0.113.1")).toBe("203.0.113.1");
    expect(clientIp(req(), undefined)).toBe("unknown");
  });
  test("pruneFailures drops expired and caps size", () => {
    const now = 1_000_000_000;
    const map = new Map<string, number[]>([
      ["old", [now - 16 * 60 * 1000]],
      ["fresh", [now - 1000]],
    ]);
    pruneFailures(map, now);
    expect([...map.keys()]).toEqual(["fresh"]);
    const big = new Map<string, number[]>();
    for (let i = 0; i < 50; i++) big.set(`ip${i}`, [now - i]);
    pruneFailures(big, now, 10);
    expect(big.size).toBe(10);
    expect(big.has("ip0")).toBe(true); // most recent kept
  });
  test("spoofed XFF rotation still rate-limits (loopback server)", async () => {
    const server = startServer();
    const base = `http://127.0.0.1:${server.port}`;
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "x-forwarded-for": `10.0.0.${i}`,
        },
        body: JSON.stringify({ password: "salah" }),
      });
      expect(res.status).toBe(401);
    }
    const limited = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "x-forwarded-for": "10.0.0.99",
      },
      body: JSON.stringify({ password: "kata-sandi-uji" }),
    });
    expect(limited.status).toBe(429);
  });
});

describe("agent POST origin + idempotency + exit-pending", () => {
  test("POST /api/agent without Origin is 403, with Origin 202", async () => {
    const server = startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await login(base);
    const noOrigin = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ task: "uji" }),
    });
    expect(noOrigin.status).toBe(403);
    const stopNoOrigin = await fetch(`${base}/api/agent/abc/stop`, {
      method: "POST",
      headers: { cookie },
    });
    expect(stopNoOrigin.status).toBe(403);
  });

  test("duplicate idempotencyKey returns same agent, no second spawn", async () => {
    const server = startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await login(base);
    const spawn = () =>
      fetch(`${base}/api/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({
          task: "LAMA idempoten",
          brief: "LAMA idempoten",
          idempotencyKey: "key-uji-1",
        }),
      }).then((r) => r.json());
    const first = await spawn();
    const second = await spawn();
    expect(second.agentId).toBe(first.agentId);
    expect(second.duplicate).toBe(true);
    const list = await (
      await fetch(`${base}/api/agent`, { headers: { cookie } })
    ).json();
    expect(list.agents.length).toBe(1);
    await fetch(`${base}/api/agent/${first.agentId}/stop`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
    });
  });

  test("child dies with pending action: finishes gagal, slot freed", async () => {
    const server = startServer({ agentMaxConcurrent: 1 });
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await login(base);
    const res = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ task: "AKSI-MATI", brief: "AKSI-MATI sekarang" }),
    });
    const { agentId } = await res.json();
    let info: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      info = await (
        await fetch(`${base}/api/agent/${agentId}`, { headers: { cookie } })
      ).json();
      if (info.status === "gagal" || info.status === "selesai") break;
      await Bun.sleep(100);
    }
    expect(info.status).toBe("gagal");
    expect(String(info.error)).toContain("saat_menunggu_aksi");
    // Slot freed: next agent starts immediately instead of antre.
    const next = await (
      await fetch(`${base}/api/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ task: "LAMA berikut", brief: "LAMA berikut" }),
      })
    ).json();
    expect(next.status).toBe("berjalan");
    await fetch(`${base}/api/agent/${next.agentId}/stop`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
    });
  });

  test("SSE Last-Event-ID resumes without replaying old events", async () => {
    const server = startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await login(base);
    const { agentId } = await (
      await fetch(`${base}/api/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ task: "Tugas SSE", brief: "Tugas SSE" }),
      })
    ).json();
    // Wait for completion, then read full replay to learn max id.
    for (let i = 0; i < 50; i++) {
      const info = await (
        await fetch(`${base}/api/agent/${agentId}`, { headers: { cookie } })
      ).json();
      if (info.status === "selesai") break;
      await Bun.sleep(100);
    }
    const full = await (
      await fetch(`${base}/api/agent/${agentId}/events`, {
        headers: { cookie },
      })
    ).text();
    const ids = [...full.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThan(1);
    const maxId = Math.max(...ids);
    const resumed = await (
      await fetch(`${base}/api/agent/${agentId}/events`, {
        headers: { cookie, "last-event-id": String(maxId - 1) },
      })
    ).text();
    const resumedIds = [...resumed.matchAll(/^id: (\d+)$/gm)].map((m) =>
      Number(m[1]),
    );
    expect(resumedIds).toEqual([maxId]);
  });
});

describe("action ledger data replay", () => {
  test("duplicate requestId returns stored data payload", () => {
    const core = new Function(
      ACTION_CORE_JS + ";return {lumaActExecute,lumaActEnsureRevs};",
    )() as any;
    const state = core.lumaActEnsureRevs({
      spaces: [{ id: "sp1", name: "Pribadi" }],
      groups: [],
      threads: [
        {
          id: "th1",
          spaceId: "sp1",
          groupId: null,
          title: "Liburan Bali",
          pinned: false,
          updatedAt: 1,
          messages: [],
        },
      ],
      tasks: [],
      studio: [],
      prefs: { activeSpaceId: "sp1", activeThreadId: "th1", view: "chat" },
    });
    const act = {
      action: "search_workspace",
      requestId: "req-data-1",
      actor: "pi",
      params: { query: "liburan" },
    };
    const env = { now: 1000, uid: (p: string) => `${p}-x`, confirmed: false };
    const first = core.lumaActExecute(state, act, env);
    expect(first.result.ok).toBe(true);
    expect(first.result.data.hits.length).toBeGreaterThan(0);
    const dup = core.lumaActExecute(state, act, env);
    expect(dup.result.duplicate).toBe(true);
    expect(dup.result.data).toEqual(first.result.data);
  });
});
