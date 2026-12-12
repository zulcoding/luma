/**
 * Luma full-Live voice relay — shared contract.
 *
 * This module implements the Task 6 relay contract as runnable code:
 * strict session state transitions, exact-match Origin allowlisting, and
 * upstream-turn mapping (empty text dropped, user/model -> Anda/Luma,
 * atSec computed from session start). Full Live conversation adds
 * Luma's spoken audio (binary PCM16 24 kHz server -> client) plus
 * interrupted / turn.complete control messages; the existing status,
 * transcript, error, and session.closed messages are unchanged.
 *
 * No credentials live here. The Gemini API key is read only by the
 * upstream connector from the server process environment.
 */

// ---------------------------------------------------------------------------
// Session state machine
// ---------------------------------------------------------------------------

export type RelaySessionState = "connecting" | "active" | "closing" | "closed";

/**
 * Allowed transitions. Anything not listed is an error, never a silent
 * no-op:
 *
 *   connecting -> active    (session.start accepted, upstream started)
 *   connecting -> closing   (client left / error before session.start)
 *   active     -> closing   (session.stop, disconnect, or fatal error)
 *   closing    -> closed    (upstream closed, socket closing)
 *   closed     -> (terminal)
 */
export const ALLOWED_TRANSITIONS: Readonly<
  Record<RelaySessionState, readonly RelaySessionState[]>
> = {
  connecting: ["active", "closing"],
  active: ["closing"],
  closing: ["closed"],
  closed: [],
};

export function canTransition(
  from: RelaySessionState,
  to: RelaySessionState,
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  readonly from: RelaySessionState;
  readonly to: RelaySessionState;
  constructor(from: RelaySessionState, to: RelaySessionState) {
    super(`Transisi sesi tidak valid: ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Returns `to` when the transition is legal; throws otherwise. */
export function transition(
  from: RelaySessionState,
  to: RelaySessionState,
): RelaySessionState {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
  return to;
}

export class SessionStateMachine {
  #state: RelaySessionState = "connecting";

  get state(): RelaySessionState {
    return this.#state;
  }

  can(to: RelaySessionState): boolean {
    return canTransition(this.#state, to);
  }

  /** Throws InvalidTransitionError on an illegal transition. */
  transition(to: RelaySessionState): RelaySessionState {
    this.#state = transition(this.#state, to);
    return this.#state;
  }
}

// ---------------------------------------------------------------------------
// Origin allowlist
// ---------------------------------------------------------------------------

/** Parses a comma-separated ALLOWED_ORIGINS value into trimmed entries. */
export function parseAllowedOrigins(
  value: string | readonly string[] | null | undefined,
): string[] {
  if (!value) return [];
  const entries = typeof value === "string" ? value.split(",") : value;
  return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/**
 * Exact-match Origin check.
 *
 * Rejects: missing/empty Origin, empty allowlist, and any Origin that is
 * not character-for-character equal to an allowlist entry (no wildcards,
 * no suffix matching, no scheme/port guessing).
 */
export function isAllowedOrigin(
  origin: string | null | undefined,
  allowlist: string | readonly string[] | null | undefined,
): boolean {
  if (!origin || origin.trim().length === 0) return false;
  const allowed = parseAllowedOrigins(allowlist);
  if (allowed.length === 0) return false;
  return allowed.includes(origin);
}

// ---------------------------------------------------------------------------
// Transcript turns
// ---------------------------------------------------------------------------

export type Speaker = "Anda" | "Luma";

export interface TranscriptTurn {
  type: "transcript";
  speaker: Speaker;
  text: string;
  /** Whole seconds from session start to this turn. */
  atSec: number;
  /** false = interim (sementara), true = final. */
  final: boolean;
  /**
   * Identity of the spoken turn this event belongs to. Interim updates
   * and the closing final of one utterance share a turnId; a separate
   * utterance gets a fresh one even when the text is identical. Clients
   * dedupe replays by turnId, never by text.
   */
  turnId?: string;
}

/** Shape an upstream connector hands to the relay before mapping. */
export interface UpstreamTurnInput {
  /** "user" -> Anda, "model"/"assistant" -> Luma. Anything else is dropped. */
  role: string;
  text: string;
  final?: boolean;
  /** Optional explicit offset; wins over the computed value when finite. */
  atSec?: number;
  /** Optional upstream timestamp (ms epoch); used when atSec is absent. */
  timestampMs?: number;
}

export function mapSpeaker(role: string): Speaker | null {
  switch (role) {
    case "user":
    case "Anda":
      return "Anda";
    case "model":
    case "assistant":
    case "Luma":
      return "Luma";
    default:
      return null;
  }
}

/**
 * Maps an upstream turn to the client turn format.
 * Returns null (drop the turn) for empty/whitespace text or unknown role.
 */
export function mapUpstreamTurn(
  input: UpstreamTurnInput,
  sessionStartedAtMs: number,
  nowMs: number = Date.now(),
): TranscriptTurn | null {
  const text = input.text?.trim() ?? "";
  if (text.length === 0) return null;

  const speaker = mapSpeaker(input.role);
  if (!speaker) return null;

  let atSec: number;
  if (typeof input.atSec === "number" && Number.isFinite(input.atSec)) {
    atSec = Math.max(0, Math.floor(input.atSec));
  } else {
    const atMs =
      typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
        ? input.timestampMs
        : nowMs;
    atSec = Math.max(0, Math.floor((atMs - sessionStartedAtMs) / 1000));
  }

  return { type: "transcript", speaker, text, atSec, final: input.final === true };
}

/**
 * Assigns turn identity per speaker for one session. An interim event
 * opens a turn; later interims and the final reuse its id, and the
 * final closes it. A final with no open turn is a complete utterance
 * of its own and always gets a fresh id — so two separate "iya"
 * finals are two turns, while a replayed final event (same turnId)
 * can be deduped by the client without dropping real speech.
 */
export class TurnIdAssigner {
  #seq = 0;
  #open = new Map<Speaker, string>();

  assign(speaker: Speaker, final: boolean): string {
    let id = this.#open.get(speaker);
    if (!id) {
      this.#seq += 1;
      id = `turn-${this.#seq}`;
      if (!final) this.#open.set(speaker, id);
      return id;
    }
    if (final) this.#open.delete(speaker);
    return id;
  }
}

// ---------------------------------------------------------------------------
// Client protocol (JSON control messages; audio is binary PCM16)
// ---------------------------------------------------------------------------

/** Client microphone audio: PCM16, 16 kHz, mono, little-endian. */
export const CLIENT_AUDIO_SAMPLE_RATE = 16000;
/** Luma spoken replies: PCM16, 24 kHz, mono, little-endian. */
export const LUMA_AUDIO_SAMPLE_RATE = 24000;

/**
 * Client -> server control messages (JSON text frames):
 *   {"type":"session.start","language":"id-ID","sampleRate":16000,"encoding":"pcm16"}
 *   {"type":"session.stop"}
 *   {"type":"ping"}
 *   {"type":"action.result","requestId":"...","ok":true,"summary":"..."}
 *     (result of a server-forwarded voice action, actor="voice";
 *     read actions may carry data, e.g. search hits)
 *   {"type":"action.pending","requestId":"...","summary":"..."}
 *     (destructive voice action is showing its confirm card; the
 *     server extends the tool-result deadline while user decides)
 *
 * Client -> server audio: binary frames of raw PCM16, 16 kHz, mono,
 * little-endian (microphone). Audio sent before session.start is
 * rejected with an error message.
 *
 * Server -> client messages (JSON text frames):
 *   {"type":"status","status":"siaga","label":"Siaga","message":"..."}
 *   {"type":"status","status":"terhubung","label":"Terhubung","message":"..."}
 *   {"type":"transcript","speaker":"Anda"|"Luma","text":"...","atSec":0,"final":false}
 *   {"type":"interrupted"}   (user barged in — flush playback buffer now)
 *   {"type":"turn.complete"} (Luma finished speaking this turn)
 *   {"type":"error","code":"...","message":"<Bahasa Indonesia>"}
 *   {"type":"session.closed","message":"..."}
 *   {"type":"pong"}
 *   {"type":"agent.started","agentId":"...","task":"...","status":"berjalan"|"antre"}
 *   {"type":"agent.done","agentId":"...","status":"selesai","result":"..."}
 *   {"type":"action","action":{"action":"create_thread","requestId":"...",
 *     "actor":"voice","params":{"title":"..."}}}
 *     (voice tool call forwarded for client execution; client replies
 *     with action.result above)
 *
 * Server -> client audio: binary frames of raw PCM16, 24 kHz, mono,
 * little-endian (Luma's spoken reply). The client queues these for
 * playback and discards the queue on {"type":"interrupted"}.
 */
export type ClientMessage =
  | {
      type: "session.start";
      language?: string;
      sampleRate?: number;
      encoding?: string;
    }
  | { type: "session.stop" }
  | { type: "ping" }
  | {
      type: "action.result";
      requestId: string;
      ok: boolean;
      summary?: string;
      entityId?: string;
      reason?: string;
      data?: unknown;
    }
  | { type: "action.pending"; requestId: string; summary?: string };

export class ProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

export function parseClientMessage(raw: string): ClientMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError("pesan_tidak_valid", "Pesan kontrol tidak valid.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ProtocolError("pesan_tidak_valid", "Pesan kontrol tidak valid.");
  }
  const msg = parsed as Record<string, unknown>;
  switch (msg.type) {
    case "session.start": {
      if (msg.sampleRate !== undefined && msg.sampleRate !== 16000) {
        throw new ProtocolError(
          "format_audio_tidak_didukung",
          "Format audio tidak didukung. Gunakan PCM16 16 kHz.",
        );
      }
      if (msg.encoding !== undefined && msg.encoding !== "pcm16") {
        throw new ProtocolError(
          "format_audio_tidak_didukung",
          "Format audio tidak didukung. Gunakan PCM16 16 kHz.",
        );
      }
      return {
        type: "session.start",
        language: typeof msg.language === "string" ? msg.language : undefined,
        sampleRate: 16000,
        encoding: "pcm16",
      };
    }
    case "session.stop":
      return { type: "session.stop" };
    case "ping":
      return { type: "ping" };
    case "action.result": {
      if (typeof msg.requestId !== "string" || msg.requestId.length === 0) {
        throw new ProtocolError(
          "pesan_tidak_valid",
          "Hasil aksi tanpa requestId.",
        );
      }
      return {
        type: "action.result",
        requestId: msg.requestId,
        ok: msg.ok === true,
        summary: typeof msg.summary === "string" ? msg.summary : undefined,
        entityId: typeof msg.entityId === "string" ? msg.entityId : undefined,
        reason: typeof msg.reason === "string" ? msg.reason : undefined,
        data: msg.data,
      };
    }
    case "action.pending": {
      if (typeof msg.requestId !== "string" || msg.requestId.length === 0) {
        throw new ProtocolError(
          "pesan_tidak_valid",
          "Aksi pending tanpa requestId.",
        );
      }
      return {
        type: "action.pending",
        requestId: msg.requestId,
        summary: typeof msg.summary === "string" ? msg.summary : undefined,
      };
    }
    default:
      throw new ProtocolError("pesan_tidak_dikenal", "Jenis pesan tidak dikenal.");
  }
}

export type ServerMessage =
  | { type: "status"; status: "siaga" | "terhubung"; label: string; message: string }
  | TranscriptTurn
  /** User barged in over Luma: client must flush its playback buffer. */
  | { type: "interrupted" }
  /** Luma finished speaking the current turn. */
  | { type: "turn.complete" }
  | { type: "error"; code: string; message: string }
  | { type: "session.closed"; message: string }
  | { type: "pong" }
  /** Voice spawn_agent accepted; Pi agent running or queued (antre). */
  | {
      type: "agent.started";
      agentId: string;
      task: string;
      status?: "berjalan" | "antre";
      queuePosition?: number;
    }
  /** Voice-spawned Pi agent finished (any terminal status). */
  | {
      type: "agent.done";
      agentId: string;
      status: "selesai" | "gagal" | "dihentikan";
      result?: string;
      error?: string;
    }
  /** Voice tool call forwarded for client-side execution. */
  | {
      type: "action";
      action: {
        action: string;
        requestId: string;
        actor: "voice";
        params: Record<string, unknown>;
      };
    };
