/**
 * Access gate for Luma (CONTRACTS.md section 1 + Gemini hardening).
 *
 * - Password from env LUMA_ACCESS_PASSWORD. FAIL-CLOSED (P1-01): if
 *   unset/empty and LUMA_GATE_DISABLED is not exactly "1", every
 *   guarded route is DENIED (healthz gate:"not_configured") and a
 *   startup warning is logged. LUMA_GATE_DISABLED=1 opens the gate
 *   (healthz gate:"disabled") ONLY on a loopback bind AND with
 *   NODE_ENV=development/test (both required); otherwise it is
 *   IGNORED with a warning and the gate stays fail-closed, so a
 *   stray env var can never open a deployed instance.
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
  /** True when password set OR gate explicitly disabled for dev. */
  configured: boolean;
  /** "configured" | "disabled" | "not_configured" (fail-closed). */
  state: "configured" | "disabled" | "not_configured";
  /** True when request may proceed (dev-disabled, or valid session). */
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
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out[name] = part.slice(eq + 1).trim();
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

/** Loopback bind hosts where a disabled gate cannot be reached remotely. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * Scope check for LUMA_GATE_DISABLED: honored only on a loopback
 * bind AND with NODE_ENV=development/test — both required, so a
 * loopback production bind (e.g. behind Traefik, HOST=127.0.0.1)
 * and a public dev bind both ignore it. Fail-closed wins.
 */
export function gateDisableHonored(opts: {
  host?: string;
  nodeEnv?: string;
}): boolean {
  const env = (opts.nodeEnv ?? "").trim().toLowerCase();
  return (
    isLoopbackHost(opts.host) &&
    (env === "development" || env === "test")
  );
}

export function createAuthGate(
  password: string | undefined,
  log: (line: string) => void = () => {},
  opts: {
    disabled?: boolean;
    host?: string;
    nodeEnv?: string;
    onAudit?: (
      type: "auth.login_ok" | "auth.login_fail" | "auth.rate_limited" | "auth.logout",
      fields: { ip?: string },
    ) => void;
  } = {},
): AuthGate {
  const hasPassword = Boolean(password);
  const disableRequested = opts.disabled === true;
  const disableHonored =
    disableRequested &&
    gateDisableHonored({ host: opts.host, nodeEnv: opts.nodeEnv });
  if (disableRequested && !disableHonored) {
    log(
      "[auth] PERINGATAN: LUMA_GATE_DISABLED=1 DIABAIKAN — hanya " +
        "berlaku pada bind loopback DAN NODE_ENV=development/test " +
        `(host=${opts.host ?? "?"} NODE_ENV=${opts.nodeEnv ?? "?"}). ` +
        "Gerbang tetap FAIL-CLOSED.",
    );
  }
  const disabled = !hasPassword && disableHonored;
  const configured = hasPassword || disabled;
  const state = hasPassword
    ? "configured"
    : disabled
      ? "disabled"
      : "not_configured";
  if (state === "not_configured") {
    log(
      "[auth] PERINGATAN: LUMA_ACCESS_PASSWORD belum diatur — gerbang " +
        "FAIL-CLOSED, semua akses ditolak. Atur kata sandi, atau " +
        "LUMA_GATE_DISABLED=1 hanya untuk dev lokal.",
    );
  } else if (state === "disabled") {
    log("[auth] PERINGATAN: gerbang akses DINONAKTIFKAN (LUMA_GATE_DISABLED=1, dev saja).");
  }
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
    state,

    isAuthed(req) {
      if (disabled) return true;
      if (!hasPassword) return false; // fail-closed
      return validSession(req);
    },

    async login(req, socketIp) {
      if (disabled) {
        return Response.json({ ok: true, gate: "disabled" });
      }
      if (!hasPassword) {
        return Response.json(
          { error: "gerbang_belum_siap" },
          { status: 503 },
        );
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
        opts.onAudit?.("auth.rate_limited", { ip });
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
        opts.onAudit?.("auth.login_fail", { ip });
        return Response.json({ error: "kata_sandi_salah" }, { status: 401 });
      }
      failures.delete(ip);
      const token = randomBytes(32).toString("hex");
      sessions.set(token, now + SESSION_TTL_MS);
      log(`[auth] login ok ip=${ip}`);
      opts.onAudit?.("auth.login_ok", { ip });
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
      opts.onAudit?.("auth.logout", {});
      return Response.json(
        { ok: true },
        { headers: { "set-cookie": sessionCookie("", req, 0) } },
      );
    },

    status(req) {
      return Response.json({
        gate: state,
        authed: disabled || (hasPassword && validSession(req)),
      });
    },
  };
}
