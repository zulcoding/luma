/**
 * Access gate for Luma (CONTRACTS.md section 1 + Gemini hardening).
 *
 * - Password from env LUMA_ACCESS_PASSWORD. If unset/empty the gate is
 *   DISABLED (healthz reports gate:"not_configured") so deploying this
 *   code before Rizky sets a password does not lock him out. Agent
 *   spawn additionally requires the gate to be configured (server.ts).
 * - POST /api/login {password}: timingSafeEqual compare, rate limit
 *   5 failed attempts / 15 min / IP, then 429. Success sets cookie
 *   luma_session (32-byte random token, in-memory session map,
 *   7-day expiry) with HttpOnly; Secure; SameSite=Lax; Path=/.
 *   Secure is omitted only when the request is plain http to a
 *   loopback host (local dev/smoke); behind Traefik TLS it is set.
 * - Rate-limit IP: LAST X-Forwarded-For hop, trusted only when the
 *   socket peer is a private (Docker/Traefik) address. Traefik appends
 *   the real client IP, so client-spoofed XFF entries sit before it
 *   and are ignored; a direct/loopback peer cannot spoof via XFF.
 * - Sessions are in-memory: a container restart logs everyone out;
 *   GET /api/auth/status lets the UI show the gate again.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "luma_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const FAILURES_MAX_IPS = 1000;

export interface AuthGate {
  /** True when LUMA_ACCESS_PASSWORD is set (gate enforced). */
  configured: boolean;
  /** True when request may proceed (gate off, or valid session). */
  isAuthed(req: Request): boolean;
  login(req: Request, socketIp: string | undefined): Promise<Response>;
  logout(req: Request): Response;
  status(req: Request): Response;
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get("cookie") ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function isPrivateSocket(ip: string | undefined): boolean {
  if (!ip) return false;
  const v4 = ip.replace(/^::ffff:/, "");
  return (
    v4.startsWith("10.") ||
    v4.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v4)
  );
}

/**
 * Rate-limit identity. Behind Traefik (private Docker peer) the LAST
 * XFF hop is the client IP Traefik itself appended; earlier hops are
 * client-controlled and must never key the limiter. Direct peers
 * (loopback/public) get no XFF trust at all.
 */
export function clientIp(req: Request, socketIp: string | undefined): string {
  if (isPrivateSocket(socketIp)) {
    const hops = (req.headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
    const real = req.headers.get("x-real-ip")?.trim();
    if (real) return real;
  }
  return socketIp ?? "unknown";
}

/** Drop expired failure entries and cap map size (memory-DoS guard). */
export function pruneFailures(
  failures: Map<string, number[]>,
  now: number,
  maxIps: number = FAILURES_MAX_IPS,
): void {
  for (const [ip, times] of failures) {
    const recent = times.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length) failures.set(ip, recent);
    else failures.delete(ip);
  }
  // Evict least-recently-failing IPs first when still oversized.
  if (failures.size > maxIps) {
    const byOldest = [...failures.entries()].sort(
      (a, b) => Math.max(...a[1]) - Math.max(...b[1]),
    );
    for (const [ip] of byOldest.slice(0, failures.size - maxIps)) {
      failures.delete(ip);
    }
  }
}

function isLoopbackHttp(req: Request): boolean {
  try {
    const url = new URL(req.url);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function sessionCookie(token: string, req: Request, maxAgeSec: number): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSec}`,
  ];
  if (!isLoopbackHttp(req)) parts.push("Secure");
  return parts.join("; ");
}

export function createAuthGate(
  password: string | undefined,
  log: (line: string) => void = () => {},
): AuthGate {
  const configured = Boolean(password);
  const sessions = new Map<string, number>(); // token -> expiresAtMs
  const failures = new Map<string, number[]>(); // ip -> failure times

  function validSession(req: Request): boolean {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return false;
    const expires = sessions.get(token);
    if (!expires) return false;
    if (Date.now() > expires) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  return {
    configured,

    isAuthed(req) {
      if (!configured) return true;
      return validSession(req);
    },

    async login(req, socketIp) {
      if (!configured) {
        return Response.json({ ok: true, gate: "not_configured" });
      }
      const ip = clientIp(req, socketIp);
      const now = Date.now();
      pruneFailures(failures, now);
      const recent = (failures.get(ip) ?? []).filter(
        (t) => now - t < RATE_LIMIT_WINDOW_MS,
      );
      failures.set(ip, recent);
      if (recent.length >= RATE_LIMIT_MAX) {
        log(`[auth] login rate-limited ip=${ip}`);
        return Response.json(
          { error: "terlalu_banyak_percobaan" },
          { status: 429 },
        );
      }
      let body: { password?: unknown };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return Response.json({ error: "json_tidak_valid" }, { status: 400 });
      }
      const given = typeof body.password === "string" ? body.password : "";
      const a = Buffer.from(given);
      const b = Buffer.from(password as string);
      const match = a.length === b.length && timingSafeEqual(a, b);
      if (!match) {
        recent.push(now);
        failures.set(ip, recent);
        log(`[auth] login failed ip=${ip} attempts=${recent.length}`);
        return Response.json({ error: "kata_sandi_salah" }, { status: 401 });
      }
      failures.delete(ip);
      const token = randomBytes(32).toString("hex");
      sessions.set(token, now + SESSION_TTL_MS);
      log(`[auth] login ok ip=${ip}`);
      return Response.json(
        { ok: true },
        {
          headers: {
            "set-cookie": sessionCookie(token, req, SESSION_TTL_MS / 1000),
          },
        },
      );
    },

    logout(req) {
      const token = parseCookies(req)[SESSION_COOKIE];
      if (token) sessions.delete(token);
      return Response.json(
        { ok: true },
        { headers: { "set-cookie": sessionCookie("", req, 0) } },
      );
    },

    status(req) {
      return Response.json({
        gate: configured ? "configured" : "not_configured",
        authed: !configured || validSession(req),
      });
    },
  };
}
