import { afterAll, describe, expect, test } from "bun:test";
import { createAuthGate } from "../src/auth.ts";
import { AuditLog, AUDIT_MAX } from "../src/audit.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];
afterAll(async () => { for (const s of servers) await s.stop(); });

async function gateLogin(url: string) {
  const gate = createAuthGate("kata-sandi-uji");
  const res = await gate.login(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "kata-sandi-uji" }),
    }),
    "203.0.113.7",
  );
  return { gate, res, cookie: res.headers.get("set-cookie") ?? "" };
}

describe("session cookie flags", () => {
  test("https: HttpOnly Secure SameSite Path Max-Age 7d, 64-hex token", async () => {
    const { res, cookie } = await gateLogin("https://luma.example/api/login");
    expect(res.status).toBe(200);
    expect(cookie).toMatch(/^luma_session=[0-9a-f]{64}; /);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=604800"]) {
      expect(cookie).toContain(flag);
    }
    expect(cookie).not.toContain("kata-sandi-uji");
  });

  test("Secure omitted only for plain-http loopback", async () => {
    expect((await gateLogin("http://127.0.0.1:8787/api/login")).cookie).not.toContain("Secure");
    expect((await gateLogin("http://localhost:8787/api/login")).cookie).not.toContain("Secure");
    expect((await gateLogin("https://127.0.0.1/api/login")).cookie).toContain("Secure");
    expect((await gateLogin("http://luma.example/api/login")).cookie).toContain("Secure");
  });

  test("logout clears value, Max-Age=0, same flags, session dead", async () => {
    const { gate, cookie } = await gateLogin("https://luma.example/api/login");
    const pair = cookie.split(";")[0]!;
    const out = gate.logout(new Request("https://luma.example/api/logout", {
      method: "POST", headers: { cookie: pair },
    }));
    const cleared = out.headers.get("set-cookie") ?? "";
    expect(cleared).toStartWith("luma_session=;");
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=0"]) {
      expect(cleared).toContain(flag);
    }
    const status = await gate.status(new Request("https://luma.example/api/auth/status", {
      headers: { cookie: pair },
    })).json();
    expect(status.authed).toBe(false);
  });
});

describe("audit log", () => {
  test("ring buffer bounded, seq monotonic, fields clamped", () => {
    const log = new AuditLog(3);
    for (let i = 0; i < 5; i++) log.record("auth.login_fail", { ip: "1.2.3.4" });
    expect(log.size).toBe(3);
    expect(log.list(100).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(log.list(2).map((e) => e.seq)).toEqual([4, 5]);
    const dirty = new AuditLog();
    const e = dirty.record("agent.spawn", {
      agentId: "abc; password=hunter2 transcript halo",
      outcome: "berjalan",
    });
    expect(JSON.stringify(e)).not.toContain("hunter2");
    expect(JSON.stringify(e)).not.toContain("halo");
    expect(AUDIT_MAX).toBe(500);
  });

  test("ip must parse as IPv4/IPv6, else recorded unknown", () => {
    const log = new AuditLog();
    const ipOf = (ip?: string) => log.record("auth.login_fail", { ip }).ip;
    expect(ipOf("203.0.113.7")).toBe("203.0.113.7");
    expect(ipOf("::1")).toBe("::1");
    expect(ipOf("2001:db8::1")).toBe("2001:db8::1");
    expect(ipOf("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    // Zone id stripped, not a free-text channel.
    expect(ipOf("fe80::1%hunter2secret")).toBe("fe80::1");
    for (const bad of [
      "evil-token", "999.1.1.1", "1.2.3", "010.0.0.1", "1.2.3.4.5",
      "unknown", "", " 203.0.113.7", "203.0.113.7 ", "host.example",
      "::ffff:999.1.1.1", "password=hunter2",
    ]) {
      expect(ipOf(bad)).toBe("unknown");
    }
    // Omitted ip stays omitted; non-string is unknown, never echoed.
    expect(log.record("auth.logout").ip).toBeUndefined();
    expect(log.record("auth.login_fail", { ip: 42 as never }).ip).toBe("unknown");
    expect(JSON.stringify(log.list(100))).not.toContain("hunter2");
  });

  test("/api/audit auth-only; login+spawn recorded without secrets", async () => {
    const server = createRelayServer({
      port: 0, hostname: "127.0.0.1", allowedOrigins: ORIGIN,
      upstream: new MockUpstreamConnector(), log: () => {},
      accessPassword: "kata-sandi-uji", agentRunner: "mock",
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${base}/api/audit`)).status).toBe(401);

    await fetch(`${base}/api/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "salah-rahasia" }),
    });
    const login = await fetch(`${base}/api/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "kata-sandi-uji" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const spawn = await fetch(`${base}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ task: "tugas rahasia sekali", brief: "brief rahasia" }),
    });
    expect(spawn.status).toBe(202);
    const { agentId } = await spawn.json();

    const res = await fetch(`${base}/api/audit?limit=50`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { events } = await res.json();
    const types = events.map((e: { type: string }) => e.type);
    expect(types).toContain("auth.login_fail");
    expect(types).toContain("auth.login_ok");
    const spawnEvent = events.find((e: { type: string }) => e.type === "agent.spawn");
    expect(spawnEvent.agentId).toBe(agentId);
    expect(spawnEvent.source).toBe("http");
    const raw = JSON.stringify(events);
    for (const secret of ["kata-sandi-uji", "salah-rahasia", "tugas rahasia", "brief rahasia", cookie.split("=")[1]]) {
      expect(raw).not.toContain(secret);
    }
    // limit clamp
    const one = await (await fetch(`${base}/api/audit?limit=1`, { headers: { cookie } })).json();
    expect(one.events.length).toBe(1);
  });
});
