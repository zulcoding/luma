/**
 * Luma full-Live voice relay — WebSocket server (Bun).
 *
 * - Validates the Origin header against ALLOWED_ORIGINS (exact match)
 *   before accepting the upgrade; unauthorized connections get HTTP 403.
 * - Client protocol: JSON control messages (session.start / session.stop
 *   / ping) + binary PCM16 16 kHz microphone frames. See src/contract.ts.
 * - Emits JSON status / transcript / interrupted / turn.complete / error
 *   messages plus binary PCM16 24 kHz frames of Luma's spoken replies;
 *   user-facing text is Bahasa Indonesia. Transcript content and
 *   credentials are never logged.
 * - Client disconnect or session.stop closes the upstream session
 *   cleanly; sessions are tracked and counted, never leaked. If an
 *   upstream GoAway cannot be resumed, the relay falls back cleanly.
 */

import {
  isAllowedOrigin,
  mapUpstreamTurn,
  parseAllowedOrigins,
  parseClientMessage,
  ProtocolError,
  SessionStateMachine,
  TurnIdAssigner,
  type ServerMessage,
} from "./contract.ts";
import type {
  UpstreamConnector,
  UpstreamSession,
  UpstreamToolCall,
  UpstreamToolResult,
} from "./upstream.ts";
import { APP_PAGE_HTML } from "./app-page.ts";
import { TEST_PAGE_HTML } from "./test-page.ts";
import { createAuthGate, parseCookies, SESSION_COOKIE } from "./auth.ts";
import { AgentManager } from "./agent.ts";
import { Telemetry } from "./telemetry.ts";
import { AuditLog } from "./audit.ts";
import { createHash, randomUUID } from "node:crypto";

/** 16 kHz mono PCM16 = 32,000 bytes/sec; cap a single frame at ~4 s. */
export const MAX_AUDIO_FRAME_BYTES = 128 * 1024;

export interface RelayServerOptions {
  port?: number;
  hostname?: string;
  /** Comma-separated string or list; exact-match Origin allowlist. */
  allowedOrigins: string | readonly string[];
  upstream: UpstreamConnector;
  /** Injectable logger (session counts only — never transcript/keys). */
  log?: (line: string) => void;
  /** Access-gate password; default env LUMA_ACCESS_PASSWORD. Unset =
   * FAIL-CLOSED deny (healthz gate:"not_configured") unless
   * gateDisabled / env LUMA_GATE_DISABLED=1 (local dev only). */
  accessPassword?: string;
  /** Explicit dev-only gate bypass; default env LUMA_GATE_DISABLED=1.
   * Honored only on loopback bind AND NODE_ENV=development/test
   * (both required); ignored (fail-closed + warning) otherwise. */
  gateDisabled?: boolean;
  /** NODE_ENV override for the gate-disable scope check (tests). */
  nodeEnv?: string;
  /** Agent runner override ("pi" | "mock"); default env AGENT_RUNNER. */
  agentRunner?: string;
  /** Parallel Pi agents; default env AGENT_MAX_CONCURRENT or 4. */
  agentMaxConcurrent?: number;
  /** FIFO queue cap beyond concurrency; default env AGENT_MAX_QUEUED or 32. */
  agentMaxQueued?: number;
  /** Voice idle close (env LUMA_VOICE_IDLE_MS, default 120s; 0=off). */
  voiceIdleMs?: number;
  /** Voice max duration / cost cap (env LUMA_VOICE_MAX_MS, default 15m; 0=off). */
  voiceMaxMs?: number;
  agentStuckMs?: number;
  /** Orphan agent dirs cleaned at startup (main.ts) -> telemetry. */
  orphansCleaned?: number;
}

export interface RelayStats {
  started: number;
  stopped: number;
  active: number;
}

interface SessionData {
  id: number;
  machine: SessionStateMachine;
  startedAtMs: number;
  upstream: UpstreamSession | null;
  upstreamClosePromise: Promise<void> | null;
  /** Voice-debugging counters (counts only — never content/keys). */
  audioChunksIn: number;
  audioBytesIn: number;
  /** Peak absolute PCM16 sample seen from the mic (0..32768). */
  micPeak: number;
  turnsOut: number;
  audioFramesOut: number;
  /** Per-session spoken-turn identity for transcript dedupe. */
  turnIds: TurnIdAssigner;
  /** Voice actions awaiting client action.result, by requestId. */
  pendingActions: Map<
    string,
    {
      resolve: (r: {
        ok: boolean;
        summary?: string;
        entityId?: string;
        reason?: string;
        data?: unknown;
      }) => void;
      timer: ReturnType<typeof setTimeout>;
      /** Gemini function-call id, for toolCallCancellation. */
      callId?: string;
      /** Confirm card shown client-side: hold the tool result longer. */
      extend: () => void;
      action: string;
      destructive: boolean;
    }
  >;
  /** Agent event subscriptions to drop when the socket closes. */
  agentUnsubs: Set<() => void>;
  /** Hash of the auth session token (never the token itself). */
  clientKey?: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
  lastUserTurnAtMs?: number;
  ws?: { send: (d: string) => void; close: (c?: number, r?: string) => void };
}

export interface RelayServer {
  port: number;
  hostname: string;
  stats: () => RelayStats;
  stop: () => Promise<void>;
}

/** Build identity for deploy verification: exact git SHA baked at
 * image build (Dockerfile ARG -> LUMA_BUILD_SHA_BAKED). When the
 * baked key is present (always, in the Docker image) it is the only
 * source — a stale runtime LUMA_BUILD_SHA from an env_file can
 * neither override a real baked SHA nor resurrect one when the
 * image was built without it ("unknown"). Non-Docker (systemd)
 * runs have no baked key and may set LUMA_BUILD_SHA at runtime.
 * Sanitized fail-closed: only a 7-40 char hex SHA is echoed on
 * unauthenticated healthz/readyz, anything else -> "unknown", so
 * no env value can leak through the probe endpoints. */
export function buildSha(env: Record<string, string | undefined> = process.env): string {
  const raw = "LUMA_BUILD_SHA_BAKED" in env ? env.LUMA_BUILD_SHA_BAKED : env.LUMA_BUILD_SHA;
  const v = (raw ?? "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(v) ? v : "unknown";
}

export function createRelayServer(options: RelayServerOptions): RelayServer {
  const log = options.log ?? ((line: string) => console.log(line));
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins);
  const audit = new AuditLog();
  const gate = createAuthGate(
    options.accessPassword ?? process.env.LUMA_ACCESS_PASSWORD,
    log,
    {
      disabled:
        options.gateDisabled ??
        process.env.LUMA_GATE_DISABLED === "1",
      host: options.hostname ?? process.env.HOST ?? "127.0.0.1",
      nodeEnv: options.nodeEnv ?? process.env.NODE_ENV,
      onAudit: (type, fields) => audit.record(type, fields),
    },
  );
  const telemetry = new Telemetry();
  telemetry.orphansCleaned = Math.max(0, Math.floor(options.orphansCleaned ?? 0));
  // True-reconnect tracking (Dot PR#5 P3): per auth-session-token
  // hash, count a reconnect only when the SAME token returns after
  // its previous socket closed. New/different clients never count.
  const clientSessions = new Map<string, { active: number; stopped: boolean }>();
  const voiceIdleMs = options.voiceIdleMs ?? envMs("LUMA_VOICE_IDLE_MS", 120_000);
  const voiceMaxMs = options.voiceMaxMs ?? envMs("LUMA_VOICE_MAX_MS", 900_000);
  const agents = new AgentManager({
    log,
    runner: options.agentRunner,
    maxConcurrent: options.agentMaxConcurrent,
    maxQueued: options.agentMaxQueued,
    stuckMs: options.agentStuckMs,
    onQueueWait: (ms) => telemetry.recordQueueWait(ms),
    onStuckKilled: () => { telemetry.agentsStuckKilled += 1; telemetry.recordError("agent_macet"); },
  });
  const sessions = new Set<SessionData>();
  let nextId = 1;
  let startedCount = 0;
  let stoppedCount = 0;

  function send(ws: { send: (data: string) => void }, message: ServerMessage) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket already gone; the close handler does the cleanup.
    }
  }

  /** Luma spoken audio: binary PCM16 24 kHz frame to the client. */
  function sendAudio(
    ws: { send: (data: Uint8Array) => void },
    chunk: Uint8Array,
  ) {
    try {
      ws.send(chunk);
    } catch {
      // Socket already gone; the close handler does the cleanup.
    }
  }

  function sendError(
    ws: { send: (data: string) => void },
    code: string,
    message: string,
  ) {
    telemetry.recordError(code);
    send(ws, { type: "error", code, message });
  }

  function clearVoiceTimers(session: SessionData) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.maxTimer) clearTimeout(session.maxTimer);
    session.idleTimer = session.maxTimer = undefined;
  }

  /** Cost guardrail: idle (no speech/turn/tool) or max-duration close. */
  function armVoiceTimers(session: SessionData) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (voiceIdleMs > 0) {
      session.idleTimer = setTimeout(() => void closeVoice(session, "idle"), voiceIdleMs);
      session.idleTimer.unref?.();
    }
  }
  function armVoiceTimersIfAudible(session: SessionData, chunk: Uint8Array) {
    const samples = new Int16Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 2));
    for (let i = 0; i < samples.length; i += 16) {
      if (Math.abs(samples[i]!) > 300) { armVoiceTimers(session); return; }
    }
  }
  async function closeVoice(session: SessionData, why: "idle" | "max") {
    if (session.machine.state !== "active" || !session.ws) return;
    if (why === "idle") telemetry.voiceIdleCloses += 1; else telemetry.voiceMaxCloses += 1;
    log(`[relay] session ${session.id} voice ${why} timeout, closing (cost guardrail)`);
    sendError(session.ws, why === "idle" ? "sesi_idle" : "sesi_batas_waktu",
      why === "idle" ? "Sesi suara ditutup karena tidak ada aktivitas." : "Sesi suara mencapai batas durasi. Mulai panggilan baru bila perlu.");
    await beginClose(session);
    send(session.ws, { type: "session.closed", message: "Sesi suara ditutup." });
    try { session.ws.close(1000, why === "idle" ? "voice idle" : "voice max duration"); } catch {}
  }

  /** Idempotent upstream close; safe to call from stop + close paths. */
  function closeUpstream(session: SessionData): Promise<void> {
    if (!session.upstreamClosePromise) {
      const upstream = session.upstream;
      session.upstream = null;
      session.upstreamClosePromise = upstream
        ? upstream.close().catch(() => {})
        : Promise.resolve();
    }
    return session.upstreamClosePromise;
  }

  /**
   * Moves a session toward closed from any non-terminal state, closing
   * the upstream exactly once. Returns false if already closed.
   */
  async function beginClose(session: SessionData): Promise<boolean> {
    if (session.machine.state === "closed") return false;
    if (session.machine.state !== "closing") {
      session.machine.transition("closing");
    }
    await closeUpstream(session);
    return true;
  }

  function finalizeClose(session: SessionData) {
    if (session.machine.state === "closing") {
      session.machine.transition("closed");
    }
    clearVoiceTimers(session);
    if (sessions.delete(session)) {
      telemetry.sessionsStopped += 1;
      if (session.clientKey) {
        const entry = clientSessions.get(session.clientKey);
        if (entry) { entry.active = Math.max(0, entry.active - 1); entry.stopped = true; }
      }
      stoppedCount += 1;
      log(
        `[relay] session ${session.id} stopped (started=${startedCount} stopped=${stoppedCount} active=${sessions.size}) ` +
          `audioChunksIn=${session.audioChunksIn} audioBytesIn=${session.audioBytesIn} micPeak=${session.micPeak} ` +
          `turnsOut=${session.turnsOut} audioFramesOut=${session.audioFramesOut}`,
      );
    }
  }

  /** Resolve every pending voice action as failed (socket going away). */
  function failPendingActions(session: SessionData, reason: string) {
    for (const [requestId, pending] of session.pendingActions) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, reason });
      session.pendingActions.delete(requestId);
    }
  }

  /**
   * Voice tool calls from Gemini Live (function calling). spawn_agent
   * starts a Pi agent through the same manager as /api/agent and
   * returns immediately so Luma can confirm by voice; completion is
   * pushed to the client (agent.done) and, if the call is still
   * active, injected into the Live session for a spoken report.
   * create_thread/rename_thread are forwarded to the client for
   * execution (actor "voice") and await action.result (15 s cap).
   */
  async function handleVoiceToolCall(
    ws: { send: (data: string) => void },
    session: SessionData,
    call: UpstreamToolCall,
  ): Promise<UpstreamToolResult> {
    const argText = (key: string): string =>
      typeof call.args[key] === "string" ? (call.args[key] as string).trim() : "";

    if (call.name === "spawn_agent") {
      const task = (argText("task") || argText("brief").slice(0, 120)).slice(0, 120);
      const brief = argText("brief") || argText("task");
      if (!task || !brief) {
        return {
          status: "gagal",
          pesan: "Tugasnya kosong. Minta pengguna menjelaskan tugasnya.",
        };
      }
      if (!gate.configured) {
        // Same rule as /api/agent: never spawn on an ungated app.
        return {
          status: "gagal",
          pesan:
            "Gerbang akses belum diatur di server, agen belum bisa dijalankan.",
        };
      }
      const spawned = agents.spawn({
        task,
        brief: brief.slice(0, 4000),
        idempotencyKey: call.id ? `voice:${session.id}:${call.id}` : undefined,
      });
      if ("error" in spawned && !("agentId" in spawned)) {
        return {
          status: "penuh",
          pesan: "Antrean agen sedang penuh. Coba lagi sebentar.",
        };
      }
      if (spawned.status === "gagal" || spawned.status === "dihentikan") {
        return {
          status: "gagal",
          agentId: spawned.agentId,
          pesan: "Agen gagal dimulai. Coba lagi sebentar.",
        };
      }
      telemetry.agentsSpawned += 1;
      audit.record("agent.spawn", {
        source: "voice",
        agentId: spawned.agentId,
        outcome: spawned.status,
      });
      const agentId = spawned.agentId;
      log(
        `[relay] session ${session.id} voice spawn_agent agent=${agentId} status=${spawned.status}`,
      );
      send(ws, {
        type: "agent.started",
        agentId,
        task,
        status: spawned.status,
        queuePosition: spawned.queuePosition,
      });
      let notified = false;
      const unsub = agents.subscribe(agentId, (event) => {
        if (event.type !== "done" || notified) return;
        notified = true;
        const info = agents.get(agentId);
        const status =
          event.status === "selesai" || event.status === "dihentikan"
            ? event.status
            : "gagal";
        const result = info?.result ?? event.result;
        const error = info?.error ?? event.error;
        // Delivered whenever the socket is still open (send() is
        // fail-safe); spoken report only while the call is active.
        send(ws, { type: "agent.done", agentId, status, result, error });
        if (session.machine.state === "active" && session.upstream?.sendText) {
          const detail = (result ?? error ?? "tanpa hasil teks").slice(0, 1500);
          session.upstream.sendText(
            status === "selesai"
              ? `Catatan sistem: tugas agen "${task}" sudah selesai. Hasilnya: ${detail} ` +
                  "Sampaikan ringkasan hasil itu kepada pengguna dengan singkat dalam Bahasa Indonesia sekarang."
              : `Catatan sistem: tugas agen "${task}" ${status}. Keterangan: ${detail} ` +
                  "Beritahu pengguna dengan singkat dalam Bahasa Indonesia sekarang.",
          );
        }
        session.agentUnsubs.delete(unsub);
        unsub();
      });
      if (unsub) session.agentUnsubs.add(unsub);
      return spawned.status === "antre"
        ? {
            status: "antre",
            agentId,
            pesan:
              `Tugas "${task}" masuk antrean posisi ${spawned.queuePosition ?? ""} ` +
              "karena agen lain sedang berjalan paralel. Tugas ini mulai otomatis " +
              "saat ada slot kosong; hasilnya muncul di thread.",
          }
        : {
            status: "dimulai",
            agentId,
            pesan: `Tugas "${task}" dimulai dan sedang dikerjakan agen. Hasilnya muncul di thread.`,
          };
    }

    const VOICE_FORWARD = new Set([
      "create_thread",
      "rename_thread",
      "pin_thread",
      "unpin_thread",
      "delete_thread",
      "search_workspace",
      "create_task",
      "open_thread",
      "open_space",
      "open_group",
      "open_view",
      "reply_thread",
    ]);
    if (VOICE_FORWARD.has(call.name)) {
      const params: Record<string, unknown> = {};
      const title = argText("title").slice(0, 80);
      const threadName = argText("threadName").slice(0, 80);
      const query = argText("query").slice(0, 120);
      const spaceName = argText("spaceName").slice(0, 80);
      const groupName = argText("groupName").slice(0, 80);
      const view = argText("view").toLowerCase();
      if (call.name === "create_thread" || call.name === "rename_thread") {
        if (!title) return { status: "gagal", pesan: "Judul thread kosong." };
        params.title = title;
      } else if (call.name === "search_workspace") {
        if (!query)
          return { status: "gagal", pesan: "Kata kunci pencarian kosong." };
        params.query = query;
      } else if (call.name === "create_task") {
        if (!title) return { status: "gagal", pesan: "Judul tugas kosong." };
        params.title = title;
        if (Array.isArray(call.args.steps)) {
          params.steps = call.args.steps
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.slice(0, 120))
            .slice(0, 12);
        }
      } else if (call.name === "open_thread") {
        if (!threadName)
          return { status: "gagal", pesan: "Nama thread kosong." };
        params.threadName = threadName;
      } else if (call.name === "open_space") {
        if (!spaceName) return { status: "gagal", pesan: "Nama space kosong." };
        params.spaceName = spaceName;
      } else if (call.name === "open_group") {
        if (!groupName) return { status: "gagal", pesan: "Nama grup kosong." };
        params.groupName = groupName;
      } else if (call.name === "open_view") {
        if (!["chat", "riwayat", "tugas", "pengaturan", "studio"].includes(view))
          return {
            status: "gagal",
            pesan:
              "Halaman tidak dikenal. Pilihan: chat, riwayat, tugas, pengaturan, studio.",
          };
        params.view = view;
      } else if (call.name === "reply_thread") {
        const text = argText("text").slice(0, 4000);
        if (!text) return { status: "gagal", pesan: "Isi balasan kosong." };
        params.text = text;
        if (threadName) params.threadName = threadName;
      } else if (threadName) {
        params.threadName = threadName;
      }
      const destructive = call.name === "delete_thread";
      const requestId = randomUUID();
      const result = await new Promise<{
        ok: boolean;
        summary?: string;
        entityId?: string;
        reason?: string;
        data?: unknown;
      }>((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const arm = (ms: number) => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            session.pendingActions.delete(requestId);
            resolve({ ok: false, reason: "timeout" });
          }, ms);
          const entry = session.pendingActions.get(requestId);
          if (entry) entry.timer = timer;
        };
        // Destructive: confirm card may take a while; action.pending
        // from the client re-arms this to the long deadline.
        timer = setTimeout(() => {}, 0);
        session.pendingActions.set(requestId, {
          resolve,
          timer,
          callId: call.id || undefined,
          extend: () => arm(120_000),
          action: call.name,
          destructive,
        });
        arm(destructive ? 120_000 : 15_000);
        send(ws, {
          type: "action",
          action: { action: call.name, requestId, actor: "voice", params },
        });
      });
      log(
        `[relay] session ${session.id} voice ${call.name} ok=${result.ok}` +
          (result.reason ? ` reason=${result.reason}` : ""),
      );
      return result.ok
        ? {
            status: "selesai",
            pesan: result.summary ?? "Selesai.",
            ...(result.entityId ? { entityId: result.entityId } : {}),
            ...(result.data !== undefined ? { data: result.data } : {}),
          }
        : {
            status: "gagal",
            pesan:
              result.reason === "timeout"
                ? "Aplikasi tidak merespons. Coba lagi sebentar."
                : result.reason === "denied"
                  ? "Pengguna membatalkan aksi di kartu konfirmasi."
                  : (result.summary ?? "Aksi gagal dijalankan."),
          };
    }

    return { status: "gagal", pesan: "Alat tidak dikenal." };
  }

  const server = Bun.serve({
    port: options.port ?? 8787,
    hostname: options.hostname ?? "127.0.0.1",

    fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/healthz") {
        return Response.json({
          ok: true,
          buildSha: buildSha(),
          activeSessions: sessions.size,
          upstream: options.upstream.name,
          brain: process.env.NINEROUTER_API_KEY ? "configured" : "not_configured",
          brainModel: process.env.BRAIN_MODEL ?? "glm/glm-5.3-flash",
          gate: gate.state,
          agentsActive: agents.activeCount,
          agentsQueued: agents.queuedCount,
          agentsMaxConcurrent: agents.maxConcurrent,
          telemetry: {
            sessionsStarted: telemetry.sessionsStarted,
            sessionsStopped: telemetry.sessionsStopped,
            reconnects: telemetry.reconnects,
            orphansCleaned: telemetry.orphansCleaned,
            errorsTotal: telemetry.errorsTotal,
          },
        });
      }

      // Readiness (vs healthz liveness): 200 only when brain, gate
      // and upstream are all configured; 503 otherwise. States only,
      // never secret values or model/key material. No auth: load
      // balancers/orchestrators probe it before any login exists.
      if (req.method === "GET" && url.pathname === "/readyz") {
        const checks = {
          brain: process.env.NINEROUTER_API_KEY
            ? "configured"
            : "not_configured",
          gate: gate.state,
          upstream:
            options.upstream.configured === false
              ? "not_configured"
              : "configured",
        } as const;
        const ready =
          checks.brain === "configured" &&
          gate.configured &&
          checks.upstream === "configured";
        return Response.json(
          { ok: ready, ready, checks, buildSha: buildSha() },
          {
            status: ready ? 200 : 503,
            headers: { "cache-control": "no-store" },
          },
        );
      }

      // Detailed metrics: auth required, counters only.
      if (req.method === "GET" && url.pathname === "/api/metrics") {
        if (!gate.configured) return Response.json({ error: "gerbang_belum_siap" }, { status: 503 });
        if (!gate.isAuthed(req)) return Response.json({ error: "belum_login" }, { status: 401 });
        return Response.json(telemetry.snapshot({
          activeSessions: sessions.size,
          agentsActive: agents.activeCount,
          agentsQueued: agents.queuedCount,
          agentsMaxConcurrent: agents.maxConcurrent,
          voiceIdleMs, voiceMaxMs,
        }));
      }

      // Audit log: auth required, allowlist fields only (audit.ts).
      if (req.method === "GET" && url.pathname === "/api/audit") {
        if (!gate.configured) return Response.json({ error: "gerbang_belum_siap" }, { status: 503 });
        if (!gate.isAuthed(req)) return Response.json({ error: "belum_login" }, { status: 401 });
        const limit = Number(url.searchParams.get("limit") ?? "100");
        return Response.json(
          { events: audit.list(Number.isFinite(limit) ? limit : 100) },
          { headers: { "cache-control": "no-store" } },
        );
      }

      // Access gate (CONTRACTS.md section 1). Login/status/logout are
      // reachable unauthenticated; everything else API/WS is guarded.
      if (req.method === "POST" && url.pathname === "/api/login") {
        return gate.login(req, srv.requestIP(req)?.address);
      }
      if (req.method === "POST" && url.pathname === "/api/logout") {
        return gate.logout(req);
      }
      if (req.method === "GET" && url.pathname === "/api/auth/status") {
        return gate.status(req);
      }

      // Pi agent spawn (CONTRACTS.md section 2). Requires login AND a
      // configured gate: never spawn agents on a public ungated app.
      if (url.pathname === "/api/agent" || url.pathname.startsWith("/api/agent/")) {
        if (!gate.configured) {
          return Response.json({ error: "gerbang_belum_siap" }, { status: 503 });
        }
        if (!gate.isAuthed(req)) {
          return Response.json({ error: "belum_login" }, { status: 401 });
        }
        const origin = req.headers.get("origin");
        // POSTs are state-changing: missing Origin is rejected too
        // (CSRF), matching /api/chat. GET list/events stay readable
        // for same-origin fetch/EventSource behind the login gate.
        if (
          (req.method === "POST" || origin) &&
          !isAllowedOrigin(origin, allowedOrigins)
        ) {
          return Response.json(
            { error: "origin_tidak_diizinkan" },
            { status: 403 },
          );
        }
        return handleAgent(req, url);
      }

      async function handleAgent(req: Request, url: URL): Promise<Response> {
        if (req.method === "GET" && url.pathname === "/api/agent") {
          // Live agent list for Tab Tugas (running + queued + recent).
          return Response.json({
            agents: agents.list(),
            agentsActive: agents.activeCount,
            agentsQueued: agents.queuedCount,
            agentsMaxConcurrent: agents.maxConcurrent,
          });
        }
        if (req.method === "POST" && url.pathname === "/api/agent") {
          let body: {
            task?: unknown;
            brief?: unknown;
            snapshot?: unknown;
            idempotencyKey?: unknown;
          };
          try {
            body = (await req.json()) as typeof body;
          } catch {
            return Response.json({ error: "json_tidak_valid" }, { status: 400 });
          }
          const task = typeof body.task === "string" ? body.task.trim() : "";
          if (!task) {
            return Response.json({ error: "tugas_kosong" }, { status: 400 });
          }
          const idempotencyKey =
            req.headers.get("idempotency-key") ??
            (typeof body.idempotencyKey === "string"
              ? body.idempotencyKey
              : undefined);
          const spawned = agents.spawn({
            task,
            brief: typeof body.brief === "string" ? body.brief : undefined,
            snapshot: body.snapshot,
            idempotencyKey,
          });
          if ("error" in spawned && !("agentId" in spawned)) {
            telemetry.recordError(spawned.error);
            return Response.json({ error: spawned.error }, { status: 429 });
          }
          if (!spawned.duplicate) {
            telemetry.agentsSpawned += 1;
            audit.record("agent.spawn", {
              source: "http",
              agentId: spawned.agentId,
              outcome: spawned.status,
            });
          }
          if (spawned.status === "gagal" && !spawned.duplicate) {
            return Response.json(
              {
                agentId: spawned.agentId,
                status: spawned.status,
                error: spawned.error ?? "spawn_gagal",
              },
              { status: 502 },
            );
          }
          return Response.json(
            {
              agentId: spawned.agentId,
              status: spawned.status,
              queuePosition: spawned.queuePosition,
              duplicate: spawned.duplicate ?? false,
            },
            { status: 202 },
          );
        }
        const match = url.pathname.match(
          /^\/api\/agent\/([\w-]+)(\/events|\/stop|\/action-result)?$/,
        );
        if (!match) {
          return Response.json({ error: "tidak_ditemukan" }, { status: 404 });
        }
        const [, agentId, sub] = match as unknown as [string, string, string?];
        if (req.method === "GET" && !sub) {
          const info = agents.get(agentId);
          if (!info) {
            return Response.json({ error: "tidak_ditemukan" }, { status: 404 });
          }
          return Response.json(info);
        }
        if (req.method === "GET" && sub === "/events") {
          if (!agents.get(agentId)) {
            return Response.json({ error: "tidak_ditemukan" }, { status: 404 });
          }
          const encoder = new TextEncoder();
          const lastEventId = Number(
            req.headers.get("last-event-id") ?? "0",
          );
          let unsub: (() => void) | null = null;
          let keepalive: ReturnType<typeof setInterval> | undefined;
          const stream = new ReadableStream({
            start(controller) {
              const send = (chunk: string) => {
                try {
                  controller.enqueue(encoder.encode(chunk));
                } catch {}
              };
              // Interval first: subscribe() replays synchronously, and
              // a replayed "done" must be able to clear it (leak fix).
              keepalive = setInterval(() => send(": keepalive\n\n"), 15_000);
              unsub = agents.subscribe(
                agentId,
                (event) => {
                  send(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
                  if (event.type === "done") {
                    if (keepalive) clearInterval(keepalive);
                    unsub?.();
                    try {
                      controller.close();
                    } catch {}
                  }
                },
                Number.isFinite(lastEventId) ? lastEventId : 0,
              );
              if (!unsub) {
                if (keepalive) clearInterval(keepalive);
                try {
                  controller.close();
                } catch {}
              }
            },
            cancel() {
              if (keepalive) clearInterval(keepalive);
              unsub?.();
            },
          });
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              // No connection header: invalid on HTTP/2 (Traefik).
              "x-accel-buffering": "no",
            },
          });
        }
        if (req.method === "POST" && sub === "/stop") {
          if (!agents.stop(agentId)) {
            return Response.json({ error: "tidak_ditemukan" }, { status: 404 });
          }
          return Response.json({ ok: true });
        }
        if (req.method === "POST" && sub === "/action-result") {
          let body: {
            requestId?: unknown;
            ok?: unknown;
            entityId?: string;
            summary?: string;
            reason?: string;
            data?: unknown;
          };
          try {
            body = (await req.json()) as typeof body;
          } catch {
            return Response.json({ error: "json_tidak_valid" }, { status: 400 });
          }
          if (typeof body.requestId !== "string") {
            return Response.json({ error: "request_id_kosong" }, { status: 400 });
          }
          const accepted = agents.actionResult(agentId, {
            requestId: body.requestId,
            ok: body.ok === true,
            entityId: body.entityId,
            summary: body.summary,
            reason: body.reason,
            data: body.data,
          });
          if (!accepted) {
            return Response.json({ error: "aksi_tidak_ditemukan" }, { status: 404 });
          }
          return Response.json({ ok: true });
        }
        return Response.json({ error: "tidak_ditemukan" }, { status: 404 });
      }

      // Text brain: POST /api/chat {messages:[{role,content}]}
      // Proxies to 9Router (OpenAI-compatible) server-side; the API
      // key lives only in the server env. Same Origin allowlist.
      if (req.method === "POST" && url.pathname === "/api/chat") {
        if (!gate.isAuthed(req)) {
          return Response.json({ error: "belum_login" }, { status: 401 });
        }
        const origin = req.headers.get("origin");
        if (!isAllowedOrigin(origin, allowedOrigins)) {
          return Response.json(
            { error: "origin_tidak_diizinkan" },
            { status: 403 },
          );
        }
        const apiKey = process.env.NINEROUTER_API_KEY;
        if (!apiKey) {
          return Response.json(
            { error: "brain_belum_siap" },
            { status: 503 },
          );
        }
        return (async () => {
          let body: { messages?: { role: string; content: string }[] };
          try {
            body = (await req.json()) as typeof body;
          } catch {
            return Response.json({ error: "json_tidak_valid" }, { status: 400 });
          }
          const history = (body.messages ?? [])
            .filter(
              (m) =>
                (m.role === "user" || m.role === "assistant") &&
                typeof m.content === "string" &&
                m.content.trim(),
            )
            .slice(-12)
            .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
          if (history.length === 0) {
            return Response.json({ error: "pesan_kosong" }, { status: 400 });
          }
          const base =
            process.env.BRAIN_BASE_URL ?? "http://9router:20128/v1";
          const model = process.env.BRAIN_MODEL ?? "glm/glm-5.3-flash";
          try {
            const res = await fetch(`${base}/chat/completions`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
              },
              body: JSON.stringify({
                model,
                stream: false,
                messages: [
                  {
                    role: "system",
                    content:
                      "Kamu adalah Luma, asisten pribadi. Jawab dalam Bahasa Indonesia yang natural, hangat, dan ringkas. Jika pengguna meminta dibuatkan sesuatu (dokumen, slide, visual, tugas), jelaskan singkat apa yang kamu siapkan. " +
                      "Kamu bisa melakukan aksi di aplikasi dengan menyertakan SATU blok aksi JSON di akhir jawaban, format persis: ```luma-action {\"action\":\"<nama>\",\"params\":{...}} ```. Aksi yang tersedia: create_thread{title,spaceName?,groupName?,firstMessage?}, rename_thread{threadName?,title}, pin_thread/unpin_thread{threadName?}, move_thread{threadName?,groupName?|null,spaceName?}, reply_thread{threadName?,text}, delete_thread{threadName?} (destruktif, aplikasi meminta konfirmasi pengguna), create_group{name,spaceName?}, rename_group{groupName,name}, delete_group{groupName}, create_space{name}, rename_space{spaceName,name}, delete_space{spaceName} (destruktif, konfirmasi), create_task{title,steps?:[judul langkah]}, update_task{taskTitle,stepIndex?,status,progress?}, cancel_task{taskTitle}, create_studio_doc{title,body}, edit_studio_doc{itemTitle,patch:{title?,body?}}, search_workspace{query}, summarize_thread{threadName?}, read_transcript{threadName?}, open_thread{threadName}, open_space{spaceName}, open_group{groupName}, open_view{view:chat|riwayat|tugas|pengaturan|studio} (navigasi: pengguna meminta membuka/menampilkan thread/space/grup/halaman). Tanpa threadName berarti thread saat ini. DEFAULT: balas di chat/thread SAAT INI. create_thread HANYA bila pengguna secara eksplisit meminta thread/percakapan BARU. Permintaan seperti 'balas saya di chat', 'reply me in chat', 'jawab di sini' berarti jawab langsung / reply_thread thread saat ini — JANGAN pernah membuat thread baru untuk itu. Untuk membalas thread lain, threadName boleh nama sebagian yang unik. move_thread ke grup/space yang belum ada akan membuatnya otomatis (kategorisasi satu aksi). Nama harus persis seperti yang disebut pengguna. Setiap permintaan aksi dari pengguna WAJIB menyertakan blok aksi, termasuk bila permintaan yang sama pernah muncul sebelumnya — jangan pernah menjawab seolah aksi sudah terkirim tanpa blok. Jangan pernah meminta klarifikasi nama thread/grup/space yang mirip atau ambigu — selalu emit blok aksi dengan nama persis seperti disebut pengguna, aplikasi yang menyelesaikan pencocokan (prefix/parsial). " +
                      "Untuk pekerjaan agentik yang butuh eksekusi nyata (riset mendalam, menulis/mengolah file atau kode, analisis multi-langkah), gunakan ```luma-action {\"action\":\"spawn_agent\",\"task\":\"Judul tugas singkat\",\"brief\":\"Instruksi lengkap: tujuan, batasan, hasil yang diharapkan\"} ``` — agen Pi akan mengerjakannya dan hasilnya muncul di thread ini. Gunakan spawn_agent hanya bila benar-benar perlu eksekusi, bukan untuk pertanyaan biasa. Beberapa agen bisa berjalan paralel (maks 4, sisanya antre otomatis), jadi tugas terpisah boleh di-spawn terpisah. " +
                      "Gunakan aksi hanya jika pengguna memintanya atau jelas menginginkannya. Teks di luar blok adalah jawaban yang dibaca pengguna; jangan sebut blok aksi dalam teks.",
                  },
                  ...history,
                ],
              }),
              signal: AbortSignal.timeout(90_000),
            });
            if (!res.ok) {
              log(`[brain] upstream status=${res.status} model=${model}`);
              return Response.json(
                { error: "brain_error", status: res.status },
                { status: 502 },
              );
            }
            // 9Router labels the body text/event-stream even for
            // non-streaming JSON; parse text manually.
            const raw = await res.text();
            let data: {
              choices?: { message?: { content?: string } }[];
              model?: string;
            };
            try {
              data = JSON.parse(raw) as typeof data;
            } catch {
              // SSE fallback: last data: line carrying choices.
              const lines = raw
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trim())
                .filter((l) => l && l !== "[DONE]");
              let content = "";
              for (const line of lines) {
                try {
                  const chunk = JSON.parse(line) as {
                    choices?: {
                      delta?: { content?: string };
                      message?: { content?: string };
                    }[];
                  };
                  content +=
                    chunk.choices?.[0]?.delta?.content ??
                    chunk.choices?.[0]?.message?.content ??
                    "";
                } catch {}
              }
              if (!content.trim()) {
                log(`[brain] unparseable upstream body len=${raw.length}`);
                return Response.json({ error: "brain_kosong" }, { status: 502 });
              }
              data = { choices: [{ message: { content } }], model };
            }
            const text = data.choices?.[0]?.message?.content?.trim();
            if (!text) {
              return Response.json({ error: "brain_kosong" }, { status: 502 });
            }
            log(`[brain] reply ok model=${data.model ?? model} chars=${text.length}`);
            return Response.json({ text, model: data.model ?? model });
          } catch (error) {
            log(
              `[brain] request failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return Response.json({ error: "brain_tidak_terjangkau" }, { status: 502 });
          }
        })();
      }

      // Full Luma web UI at GET / (same-origin client for the relay,
      // so its Origin is this host and can be allowlisted); the
      // minimal voice test page lives at GET /test.
      const isUpgrade = (req.headers.get("upgrade") ?? "")
        .toLowerCase()
        .includes("websocket");
      if (req.method === "GET" && !isUpgrade && url.pathname === "/") {
        return new Response(APP_PAGE_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (req.method === "GET" && !isUpgrade && url.pathname === "/test") {
        return new Response(TEST_PAGE_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname !== "/ws" && url.pathname !== "/") {
        return new Response("Tidak ditemukan.", { status: 404 });
      }

      // Origin + session cookie are validated together BEFORE upgrade.
      const origin = req.headers.get("origin");
      if (!isAllowedOrigin(origin, allowedOrigins)) {
        log(
          `[relay] rejected connection: origin not allowed (origin=${origin ?? "(none)"})`,
        );
        return new Response("Origin tidak diizinkan.", { status: 403 });
      }
      if (!gate.isAuthed(req)) {
        log("[relay] rejected connection: belum login");
        return new Response("Belum login.", { status: 401 });
      }

      const rawToken = parseCookies(req)[SESSION_COOKIE];
      const session: SessionData = {
        id: nextId++,
        clientKey: rawToken
          ? createHash("sha256").update(rawToken).digest("hex")
          : undefined,
        machine: new SessionStateMachine(),
        startedAtMs: Date.now(),
        upstream: null,
        upstreamClosePromise: null,
        audioChunksIn: 0,
        audioBytesIn: 0,
        micPeak: 0,
        turnsOut: 0,
        audioFramesOut: 0,
        turnIds: new TurnIdAssigner(),
        pendingActions: new Map(),
        agentUnsubs: new Set(),
      };

      if (srv.upgrade(req, { data: session })) {
        return undefined;
      }
      return new Response("Upgrade WebSocket gagal.", { status: 426 });
    },

    websocket: {
      open(ws) {
        const session = ws.data as SessionData;
        sessions.add(session);
        session.ws = ws as SessionData["ws"];
        if (session.clientKey) {
          const entry = clientSessions.get(session.clientKey) ??
            { active: 0, stopped: false };
          if (entry.stopped && entry.active === 0) telemetry.reconnects += 1;
          entry.active += 1;
          clientSessions.set(session.clientKey, entry);
          if (clientSessions.size > 1000) {
            for (const [k, v] of clientSessions) {
              if (v.active === 0) clientSessions.delete(k);
              if (clientSessions.size <= 1000) break;
            }
          }
        }
        telemetry.sessionsStarted += 1;
        startedCount += 1;
        log(
          `[relay] session ${session.id} connected (started=${startedCount} stopped=${stoppedCount} active=${sessions.size})`,
        );
        send(ws, {
          type: "status",
          status: "siaga",
          label: "Siaga",
          message: "Siaga. Kirim session.start untuk mulai percakapan suara.",
        });
      },

      async message(ws, raw) {
        const session = ws.data as SessionData;

        // Binary frame = PCM16 16 kHz audio.
        if (typeof raw !== "string") {
          const chunk =
            raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
          if (session.machine.state !== "active" || !session.upstream) {
            sendError(
              ws,
              "sesi_belum_dimulai",
              "Sesi belum dimulai. Kirim session.start terlebih dahulu.",
            );
            return;
          }
          if (chunk.byteLength === 0 || chunk.byteLength % 2 !== 0) {
            sendError(
              ws,
              "audio_tidak_valid",
              "Frame audio tidak valid. Gunakan PCM16 16 kHz.",
            );
            return;
          }
          if (chunk.byteLength > MAX_AUDIO_FRAME_BYTES) {
            sendError(ws, "audio_terlalu_besar", "Frame audio terlalu besar.");
            return;
          }
          session.audioChunksIn += 1;
          session.audioBytesIn += chunk.byteLength;
          // Peak level only (diagnoses silent mic vs upstream silence).
          const samples = new Int16Array(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength / 2,
          );
          for (let i = 0; i < samples.length; i += 16) {
            const v = Math.abs(samples[i]!);
            if (v > session.micPeak) session.micPeak = v;
          }
          // Reset idle only on audible frames in this chunk:
          armVoiceTimersIfAudible(session, chunk);
          session.upstream.sendAudio(chunk);
          return;
        }

        // Text frame = JSON control message.
        let message;
        try {
          message = parseClientMessage(raw);
        } catch (error) {
          if (error instanceof ProtocolError) {
            sendError(ws, error.code, error.message);
          } else {
            sendError(ws, "pesan_tidak_valid", "Pesan kontrol tidak valid.");
          }
          return;
        }

        switch (message.type) {
          case "ping": {
            send(ws, { type: "pong" });
            return;
          }

          case "action.result": {
            const pending = session.pendingActions.get(message.requestId);
            if (pending) {
              if (pending.destructive) {
                audit.record("action.confirm_result", {
                  source: "voice",
                  action: pending.action,
                  outcome: message.ok
                    ? "confirmed"
                    : message.reason === "denied"
                      ? "denied"
                      : "failed",
                });
              }
              clearTimeout(pending.timer);
              session.pendingActions.delete(message.requestId);
              pending.resolve({
                ok: message.ok,
                summary: message.summary,
                entityId: message.entityId,
                reason: message.reason,
                data: message.data,
              });
            }
            return;
          }

          case "action.pending": {
            // Destructive voice action: confirm card is on screen,
            // hold the Gemini tool result while the user decides.
            const pending = session.pendingActions.get(message.requestId);
            if (pending) {
              pending.extend();
              if (pending.destructive) {
                audit.record("action.confirm_shown", {
                  source: "voice",
                  action: pending.action,
                });
              }
              log(
                `[relay] session ${session.id} voice action pending konfirmasi`,
              );
            }
            return;
          }

          case "session.start": {
            if (session.machine.state !== "connecting") {
              sendError(ws, "sesi_sudah_berjalan", "Sesi sudah berjalan.");
              return;
            }
            try {
              session.upstream = await options.upstream.start({
                onTurn: (turn) => {
                  const mapped = mapUpstreamTurn(turn, session.startedAtMs);
                  if (mapped) {
                    mapped.turnId = session.turnIds.assign(
                      mapped.speaker,
                      mapped.final,
                    );
                    session.turnsOut += 1;
                    armVoiceTimers(session);
                    if (mapped.speaker === "Anda" && mapped.final) {
                      session.lastUserTurnAtMs = Date.now();
                    } else if (mapped.speaker === "Luma" && session.lastUserTurnAtMs) {
                      telemetry.recordTurnLatency(Date.now() - session.lastUserTurnAtMs);
                      session.lastUserTurnAtMs = undefined;
                    }
                    send(ws, mapped);
                  }
                },
                onAudio: (chunk) => {
                  if (session.machine.state === "active") {
                    session.audioFramesOut += 1;
                    sendAudio(ws, chunk);
                  }
                },
                onInterrupted: () => {
                  if (session.machine.state === "active") {
                    send(ws, { type: "interrupted" });
                  }
                },
                onTurnComplete: () => {
                  if (session.machine.state === "active") {
                    send(ws, { type: "turn.complete" });
                  }
                },
                onGoAway: () => {
                  log(
                    `[relay] session ${session.id} upstream goAway could not resume; closing cleanly`,
                  );
                  if (session.machine.state !== "active") return;
                  void (async () => {
                    sendError(
                      ws,
                      "koneksi_terputus",
                      "Koneksi suara terputus. Mode simulasi digunakan.",
                    );
                    await beginClose(session);
                    send(ws, {
                      type: "session.closed",
                      message: "Sesi suara ditutup.",
                    });
                    try {
                      ws.close(1012, "upstream goAway");
                    } catch {
                      // Socket already gone; close handler cleans up.
                    }
                  })();
                },
                onSessionResumptionUpdate: (info) => {
                  // Metadata only — the handle never reaches this layer.
                  log(
                    `[relay] session ${session.id} resumption update ` +
                      `resumable=${String(info.resumable)} hasHandle=${info.hasHandle}`,
                  );
                },
                onToolCall: (call) => handleVoiceToolCall(ws, session, call),
                onToolCallCancellation: (ids) => {
                  log(
                    `[relay] session ${session.id} toolCallCancellation ids=${ids.length}`,
                  );
                  // Cancel matching pending voice actions so a stale
                  // confirm card cannot execute after Gemini moved on.
                  for (const [requestId, pending] of session.pendingActions) {
                    if (!pending.callId || !ids.includes(pending.callId)) continue;
                    clearTimeout(pending.timer);
                    session.pendingActions.delete(requestId);
                    send(ws, { type: "action.cancel", requestId });
                    pending.resolve({ ok: false, reason: "cancelled" });
                  }
                },
                onError: () => {
                  // Session id + counters only — no content, no keys.
                  log(
                    `[relay] session ${session.id} upstream error ` +
                      `audioChunksIn=${session.audioChunksIn} turnsOut=${session.turnsOut} ` +
                      `audioFramesOut=${session.audioFramesOut}`,
                  );
                  sendError(ws, "koneksi_terputus", "Koneksi suara terputus.");
                },
                onClose: () => {
                  log(
                    `[relay] session ${session.id} upstream closed ` +
                      `audioChunksIn=${session.audioChunksIn} turnsOut=${session.turnsOut} ` +
                      `audioFramesOut=${session.audioFramesOut}`,
                  );
                  if (session.machine.state === "active") {
                    sendError(ws, "koneksi_terputus", "Koneksi suara terputus.");
                  }
                },
              });
            } catch {
              // Upstream failed to start (e.g. key/model not configured).
              // The error detail stays server-side; the client only gets
              // a generic Bahasa Indonesia message.
              log(`[relay] session ${session.id} upstream failed to start`);
              sendError(
                ws,
                "relay_belum_siap",
                "Relay suara belum siap. Mode simulasi digunakan.",
              );
              await beginClose(session);
              ws.close(1011, "upstream unavailable");
              return;
            }
            // Client may have disconnected while upstream was starting.
            if (session.machine.state !== "connecting") {
              await closeUpstream(session);
              return;
            }
            session.startedAtMs = Date.now();
            session.machine.transition("active");
            telemetry.voiceSessionsStarted += 1;
            armVoiceTimers(session);
            if (voiceMaxMs > 0) {
              session.maxTimer = setTimeout(() => void closeVoice(session, "max"), voiceMaxMs);
              session.maxTimer.unref?.();
            }
            send(ws, {
              type: "status",
              status: "terhubung",
              label: "Terhubung",
              message: "Terhubung. Percakapan suara langsung berjalan.",
            });
            return;
          }

          case "session.stop": {
            if (session.machine.state === "closed") return;
            await beginClose(session);
            send(ws, {
              type: "session.closed",
              message: "Sesi suara ditutup.",
            });
            ws.close(1000, "session stop");
            return;
          }
        }
      },

      close(ws) {
        const session = ws.data as SessionData;
        // Unblock any voice action awaiting this client, and stop
        // forwarding agent events to a gone socket. Spawned agents
        // keep running server-side; result stays fetchable via API.
        failPendingActions(session, "koneksi_terputus");
        for (const unsub of session.agentUnsubs) unsub();
        session.agentUnsubs.clear();
        // Abrupt disconnect: close upstream cleanly, then finalize.
        void beginClose(session)
          .catch(() => {})
          .finally(() => finalizeClose(session));
      },
    },
  });

  return {
    port: server.port ?? options.port ?? 8787,
    hostname: options.hostname ?? "127.0.0.1",
    stats: () => ({
      started: startedCount,
      stopped: stoppedCount,
      active: sessions.size,
    }),
    stop: async () => {
      agents.shutdown();
      for (const session of [...sessions]) {
        await beginClose(session).catch(() => {});
        finalizeClose(session);
      }
      server.stop(true);
    },
  };
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
