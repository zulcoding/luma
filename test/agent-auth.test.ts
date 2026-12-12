/**
 * Access gate + Pi agent spawn tests (Step 1, CONTRACTS.md 1-2).
 * Uses AGENT_RUNNER mock (scripts/mock-pi.ts); no real Pi, no secrets
 * beyond a throwaway test password.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];

function startServer(opts: { password?: string } = {}): RelayServer {
  const server = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ORIGIN,
    upstream: new MockUpstreamConnector(),
    log: () => {},
    accessPassword: opts.password,
    agentRunner: "mock",
  });
  servers.push(server);
  return server;
}

afterAll(async () => {
  for (const s of servers) await s.stop();
});

async function login(base: string, password: string) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ password }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { res, cookie };
}

describe("access gate", () => {
  test("gate not configured: healthz reports it, agent spawn 503", async () => {
    const server = startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const health = await (await fetch(`${base}/healthz`)).json();
    expect(health.gate).toBe("not_configured");
    const res = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ task: "uji" }),
    });
    expect(res.status).toBe(503);
  });

  test("unauthenticated chat/agent/ws rejected, login works, rate limit", async () => {
    const server = startServer({ password: "kata-sandi-uji" });
    const base = `http://127.0.0.1:${server.port}`;

    const chat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ messages: [{ role: "user", content: "halo" }] }),
    });
    expect(chat.status).toBe(401);
    expect((await chat.json()).error).toBe("belum_login");

    const agent = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ task: "uji" }),
    });
    expect(agent.status).toBe(401);

    const status = await (await fetch(`${base}/api/auth/status`)).json();
    expect(status).toEqual({ gate: "configured", authed: false });

    // 5 wrong attempts then rate limited (even correct password).
    for (let i = 0; i < 5; i++) {
      const { res } = await login(base, "salah");
      expect(res.status).toBe(401);
    }
    const limited = await login(base, "kata-sandi-uji");
    expect(limited.res.status).toBe(429);
  });

  test("login cookie attributes + authed status + logout", async () => {
    const server = startServer({ password: "kata-sandi-uji" });
    const base = `http://127.0.0.1:${server.port}`;
    const { res, cookie } = await login(base, "kata-sandi-uji");
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    const status = await (
      await fetch(`${base}/api/auth/status`, { headers: { cookie } })
    ).json();
    expect(status.authed).toBe(true);
    await fetch(`${base}/api/logout`, { method: "POST", headers: { cookie } });
    const after = await (
      await fetch(`${base}/api/auth/status`, { headers: { cookie } })
    ).json();
    expect(after.authed).toBe(false);
  });
});

describe("agent spawn (mock runner)", () => {
  test("spawn -> selesai, result + file, tmp dir wiped", async () => {
    const server = startServer({ password: "kata-sandi-uji" });
    const base = `http://127.0.0.1:${server.port}`;
    const { cookie } = await login(base, "kata-sandi-uji");
    const res = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ task: "Tugas uji", brief: "Kerjakan tugas uji" }),
    });
    expect(res.status).toBe(202);
    const { agentId } = await res.json();
    let info: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      info = await (
        await fetch(`${base}/api/agent/${agentId}`, { headers: { cookie } })
      ).json();
      if (info.status === "selesai" || info.status === "gagal") break;
      await Bun.sleep(100);
    }
    expect(info.status).toBe("selesai");
    expect(String(info.result)).toContain("Tugas mock selesai");
    expect((info.files as { name: string }[]).map((f) => f.name)).toContain(
      "hasil.md",
    );
    expect(existsSync(`/tmp/luma-agent-${agentId}`)).toBe(false);
  });

  test("action round-trip via SSE + action-result", async () => {
    const server = startServer({ password: "kata-sandi-uji" });
    const base = `http://127.0.0.1:${server.port}`;
    const { cookie } = await login(base, "kata-sandi-uji");
    const res = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ task: "AKSI cari", brief: "AKSI cari liburan" }),
    });
    const { agentId } = await res.json();
    const eventsRes = await fetch(`${base}/api/agent/${agentId}/events`, {
      headers: { cookie },
    });
    expect(eventsRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = eventsRes.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let answered = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !text.includes('"type":"done"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
      if (!answered && text.includes('"type":"action"')) {
        answered = true;
        const post = await fetch(`${base}/api/agent/${agentId}/action-result`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, cookie },
          body: JSON.stringify({
            requestId: "mock-req-1",
            ok: true,
            summary: "1 thread ditemukan",
            data: { hits: [{ id: "th-1", title: "Liburan" }] },
          }),
        });
        expect(post.status).toBe(200);
      }
    }
    reader.cancel().catch(() => {});
    expect(answered).toBe(true);
    expect(text).toContain('"type":"done"');
    expect(text).toContain("selesai");
  });

  test("stop kills long agent; max 2 concurrent -> 429", async () => {
    const server = startServer({ password: "kata-sandi-uji" });
    const base = `http://127.0.0.1:${server.port}`;
    const { cookie } = await login(base, "kata-sandi-uji");
    const spawnLong = () =>
      fetch(`${base}/api/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ task: "LAMA", brief: "LAMA sekali" }),
      });
    const a = await (await spawnLong()).json();
    const b = await (await spawnLong()).json();
    const third = await spawnLong();
    expect(third.status).toBe(429);
    expect((await third.json()).error).toBe("agent_penuh");
    for (const id of [a.agentId, b.agentId]) {
      const stop = await fetch(`${base}/api/agent/${id}/stop`, {
        method: "POST",
        headers: { cookie },
      });
      expect(stop.status).toBe(200);
      const info = await (
        await fetch(`${base}/api/agent/${id}`, { headers: { cookie } })
      ).json();
      expect(info.status).toBe("dihentikan");
      expect(existsSync(`/tmp/luma-agent-${id}`)).toBe(false);
    }
  });
});
