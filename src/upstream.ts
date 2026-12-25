/**
 * Pluggable upstream connector interface.
 *
 * Full Live conversation mode: the upstream is a Gemini Live session.
 * The client streams microphone audio (PCM16 16 kHz) up; the upstream
 * streams back transcript turns for both speakers (Anda / Luma), Luma's
 * spoken audio (PCM16 24 kHz), interruption signals (user barged in),
 * and turn-complete signals. The relay server depends only on this
 * interface, so the mock and the real Gemini connector are swappable
 * without touching the server or client protocol.
 */

import { LUMA_AUDIO_SAMPLE_RATE, type UpstreamTurnInput } from "./contract.ts";

/** One function call requested by the Live model (voice tool use). */
export interface UpstreamToolCall {
  /** Upstream call id; echoed back in the tool response. */
  id: string;
  /** Tool name as declared in setup (spawn_agent/create_thread/...). */
  name: string;
  /** Model-supplied arguments (untrusted; validate before use). */
  args: Record<string, unknown>;
}

/** Tool result sent back upstream; values must be JSON-serializable. */
export type UpstreamToolResult = Record<string, unknown>;

export interface UpstreamCallbacks {
  /** A transcript turn arrived from upstream (interim or final). */
  onTurn: (turn: UpstreamTurnInput) => void;
  /**
   * One chunk of Luma's spoken reply: raw PCM16, 24 kHz, mono,
   * little-endian. Forwarded to the client as a binary frame.
   */
  onAudio?: (chunk: Uint8Array) => void;
  /** User barged in over Luma; the client must flush playback. */
  onInterrupted?: () => void;
  /** Luma finished speaking the current turn. */
  onTurnComplete?: () => void;
  /**
   * Upstream announced a disconnect (Live GoAway) that the connector
   * could not resume. The relay closes the client session cleanly.
   * `timeLeft` is the upstream's own estimate (e.g. "5s"), when given.
   */
  onGoAway?: (timeLeft: string | undefined) => void;
  /**
   * Upstream sent a session-resumption update. Only metadata is passed
   * through — the resumption handle is private to the connector and
   * is only sent in the replacement upstream setup.
   */
  onSessionResumptionUpdate?: (info: {
    resumable: boolean | undefined;
    hasHandle: boolean;
  }) => void;
  /** Upstream failed; message must be safe to show (no credentials). */
  onError: (error: Error) => void;
  /** Upstream closed on its own (not via session.close()). */
  onClose: () => void;
  /**
   * Live model requested a function call (voice task execution).
   * Resolve with the tool result object; the connector sends it back
   * upstream as toolResponse so Luma can confirm by voice. Rejecting
   * or throwing yields a generic Indonesian failure result.
   */
  onToolCall?: (
    call: UpstreamToolCall,
  ) => Promise<UpstreamToolResult> | UpstreamToolResult;
  /** Upstream cancelled pending tool calls (ids only). */
  onToolCallCancellation?: (ids: string[]) => void;
}

export interface UpstreamSession {
  /** Forward one binary PCM16 16 kHz audio chunk. */
  sendAudio: (chunk: Uint8Array) => void;
  /**
   * Inject a text turn into the Live session (e.g. agent result to
   * report by voice). Optional; mock is a no-op.
   */
  sendText?: (text: string) => void;
  /** Close the upstream session cleanly. Must be idempotent. */
  close: () => Promise<void>;
}

export interface UpstreamConnector {
  readonly name: string;
  /** Readiness: required config present (never exposes the value).
   * Undefined = injected connector assumed ready (tests/custom). */
  readonly configured?: boolean;
  start: (callbacks: UpstreamCallbacks) => Promise<UpstreamSession>;
}

// ---------------------------------------------------------------------------
// Mock upstream (local tests / smoke test only — never for production)
// ---------------------------------------------------------------------------

export interface MockScriptStep {
  /** Emit this step once this many audio chunks have been received. */
  afterChunks: number;
  /** Transcript turn to emit (omit for control-only steps). */
  role?: string;
  text?: string;
  final?: boolean;
  /** Number of dummy Luma audio frames (PCM16 24 kHz) to emit. */
  audioFrames?: number;
  /** Emit an interruption (barge-in) signal. */
  interrupted?: boolean;
  /** Emit a turn-complete signal. */
  turnComplete?: boolean;
  /** Emit a GoAway signal (upstream about to disconnect). */
  goAway?: boolean;
  goAwayTimeLeft?: string;
  /** Emit a voice tool call (function calling) at this step. */
  toolCall?: UpstreamToolCall;
}

/**
 * Scripted full-Live exchange:
 *   1. Anda interim, 2. Anda final,
 *   3. Luma interim + spoken audio frames,
 *   4. Anda barges in (final Anda turn + interruption),
 *   5. Luma final acknowledgement + audio + turn-complete.
 */
export const DEFAULT_MOCK_SCRIPT: readonly MockScriptStep[] = [
  { afterChunks: 1, role: "user", text: "Halo Luma", final: false },
  { afterChunks: 2, role: "user", text: "Halo Luma, cek jadwal hari ini", final: true },
  {
    afterChunks: 3,
    role: "model",
    text: "Baik, saya cek jadwal hari ini",
    final: false,
    audioFrames: 2,
  },
  { afterChunks: 4, role: "user", text: "Tunggu sebentar", final: true, interrupted: true },
  {
    afterChunks: 5,
    role: "model",
    text: "Baik, saya berhenti di situ.",
    final: true,
    audioFrames: 1,
    turnComplete: true,
  },
];

/** 100 ms of PCM16 24 kHz mono = 2400 samples = 4800 bytes. */
export const MOCK_LUMA_AUDIO_FRAME_BYTES = (LUMA_AUDIO_SAMPLE_RATE / 10) * 2;

/**
 * One dummy Luma audio frame: a quiet 440 Hz sine, PCM16 24 kHz mono
 * little-endian. Deterministic, no network, no credentials.
 */
export function mockLumaAudioFrame(frameIndex = 0): Uint8Array {
  const samples = MOCK_LUMA_AUDIO_FRAME_BYTES / 2;
  const frame = new Uint8Array(MOCK_LUMA_AUDIO_FRAME_BYTES);
  const view = new DataView(frame.buffer);
  for (let i = 0; i < samples; i++) {
    const t = (frameIndex * samples + i) / LUMA_AUDIO_SAMPLE_RATE;
    const value = Math.round(Math.sin(2 * Math.PI * 440 * t) * 4000);
    view.setInt16(i * 2, value, true);
  }
  return frame;
}

/**
 * Turns received audio chunks into the scripted full-Live exchange
 * above (turns both speakers, Luma audio, interruption, turn-complete).
 * Deterministic, no network, no credentials.
 */
export class MockUpstreamConnector implements UpstreamConnector {
  readonly name = "mock";
  readonly configured = true;
  readonly #script: readonly MockScriptStep[];

  constructor(script: readonly MockScriptStep[] = DEFAULT_MOCK_SCRIPT) {
    this.#script = script;
  }

  async start(callbacks: UpstreamCallbacks): Promise<UpstreamSession> {
    let chunks = 0;
    let audioFramesSent = 0;
    let closed = false;
    const emitted = new Set<number>();

    return {
      sendAudio: (_chunk: Uint8Array) => {
        if (closed) return;
        chunks += 1;
        this.#script.forEach((step, index) => {
          if (emitted.has(index) || chunks < step.afterChunks) return;
          emitted.add(index);
          if (step.role !== undefined && step.text !== undefined) {
            callbacks.onTurn({
              role: step.role,
              text: step.text,
              final: step.final === true,
            });
          }
          for (let i = 0; i < (step.audioFrames ?? 0); i++) {
            callbacks.onAudio?.(mockLumaAudioFrame(audioFramesSent++));
          }
          if (step.interrupted) callbacks.onInterrupted?.();
          if (step.turnComplete) callbacks.onTurnComplete?.();
          if (step.goAway) callbacks.onGoAway?.(step.goAwayTimeLeft);
          if (step.toolCall) {
            // Fire and forget; result handling is the server's job.
            void Promise.resolve(callbacks.onToolCall?.(step.toolCall)).catch(
              () => {},
            );
          }
        });
      },
      sendText: (_text: string) => {
        // Mock has no Live session to inject into; no-op by design.
      },
      close: async () => {
        closed = true;
      },
    };
  }
}
