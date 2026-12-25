/**
 * Gemini upstream connector — FULL Live conversation session.
 *
 * Luma talks back: the client streams microphone audio (PCM16 16 kHz),
 * Gemini Live replies with spoken audio (PCM16 24 kHz), and both sides
 * are transcribed (input transcription -> Anda turns, output
 * transcription -> Luma turns). Interruption (barge-in) and
 * turn-complete signals are forwarded so the client can flush its
 * playback buffer and track speaking state.
 *
 * SECURITY: the API key is read from the server process environment
 * (GEMINI_API_KEY) only. It is never logged, never sent to the client,
 * and no key literal exists in this codebase. Session-resumption
 * handles stay in connector memory and are sent only in replacement
 * upstream setup messages; they are never logged.
 *
 * STATUS: voice path verified against the real Google endpoint
 * (setupComplete, greeting, two-way audio/transcription). Function
 * calling (tools in setup, toolCall parsing, toolResponse) follows
 * the documented Live shape but is NOT yet verified against the real
 * endpoint — confirm on first deploy E2E that the model emits
 * toolCall and accepts toolResponse. GoAway resumption is covered by
 * local relay tests and still needs real-endpoint verification.
 */

import type { UpstreamTurnInput } from "./contract.ts";
import type {
  UpstreamCallbacks,
  UpstreamConnector,
  UpstreamSession,
  UpstreamToolCall,
  UpstreamToolResult,
} from "./upstream.ts";

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.8-live";

export const DEFAULT_SYSTEM_INSTRUCTION =
  "Kamu adalah Luma, asisten suara pribadi. Jawab dalam Bahasa Indonesia " +
  "yang natural, hangat, dan ringkas — ini percakapan suara, bukan teks " +
  "panjang. Dengarkan sampai pengguna selesai bicara; jika pengguna " +
  "menyela, berhenti dan dengarkan. Jika tidak yakin, tanyakan dengan singkat.";

/**
 * Voice tool guidance, always appended in setup (even when the base
 * instruction is overridden) so function calling stays discoverable.
 */
export const TOOL_SYSTEM_INSTRUCTION =
  "Kamu punya alat (function) untuk benar-benar mengerjakan sesuatu, " +
  "bukan hanya mengobrol. Jika pengguna memintamu MENGERJAKAN tugas " +
  "(riset, menulis/menyusun konten, menganalisis, membuat dokumen/" +
  "rencana/kode, pekerjaan multi-langkah), panggil spawn_agent dengan " +
  "task singkat dan brief lengkap (tujuan, batasan, hasil yang " +
  "diharapkan), lalu konfirmasi singkat dengan suara bahwa tugas " +
  "sedang dikerjakan; hasil lengkapnya akan muncul di thread dan " +
  "kamu akan diberi tahu saat selesai untuk melaporkannya. Jika " +
  "pengguna meminta thread/percakapan baru, panggil create_thread. " +
  "DEFAULT: balas di chat/thread SAAT INI. create_thread HANYA bila pengguna secara eksplisit meminta thread/percakapan BARU. Permintaan seperti 'balas saya di chat', 'reply me in chat', 'jawab di sini' berarti jawab langsung / reply_thread thread saat ini — JANGAN pernah membuat thread baru untuk itu. " +
  "Jika pengguna meminta mengganti nama thread ini, panggil " +
  "rename_thread. Jika pengguna meminta menyematkan/melepas sematan " +
  "thread, panggil pin_thread/unpin_thread. Jika pengguna meminta " +
  "menghapus thread, panggil delete_thread lalu beri tahu bahwa " +
  "kartu konfirmasi muncul di layar dan kamu menunggu keputusan " +
  "pengguna; jangan mengklaim terhapus sebelum hasil alat kembali. " +
  "Jika pengguna meminta mencari di workspace/percakapan, panggil " +
  "search_workspace. Jika pengguna meminta dibuatkan tugas/catatan " +
  "tugas sederhana, panggil create_task. Jika pengguna meminta " +
  "membuka/menampilkan thread, space, grup, atau halaman aplikasi " +
  "(chat, riwayat, tugas, pengaturan, studio), panggil open_thread/" +
  "open_space/open_group/open_view agar tampilan berpindah; sebutkan " +
  "hasilnya singkat. Beberapa tugas agen bisa berjalan paralel; " +
  "bila antre, beri tahu pengguna tugasnya antre. Jangan panggil alat untuk " +
  "pertanyaan biasa yang bisa kamu jawab langsung. Jangan " +
  "mengarang hasil tugas sebelum agen selesai.";

/** Function declarations declared in Live setup (voice task execution). */
export const LUMA_LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "spawn_agent",
        description:
          "Jalankan agen Pi untuk mengerjakan tugas nyata: riset, menulis, menganalisis, membuat konten/dokumen/kode, pekerjaan multi-langkah. Hasil muncul di thread; pengguna diberi tahu saat selesai.",
        parameters: {
          type: "OBJECT",
          properties: {
            task: {
              type: "STRING",
              description: "Judul tugas singkat untuk ditampilkan.",
            },
            brief: {
              type: "STRING",
              description:
                "Instruksi lengkap untuk agen: tujuan, batasan, dan hasil yang diharapkan.",
            },
          },
          required: ["task", "brief"],
        },
      },
      {
        name: "create_thread",
        description: "Buat thread percakapan BARU. Hanya bila pengguna eksplisit meminta thread baru; untuk membalas di chat saat ini jangan pakai alat ini, jawab langsung saja.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: {
              type: "STRING",
              description: "Judul thread baru.",
            },
          },
          required: ["title"],
        },
      },
      {
        name: "rename_thread",
        description: "Ganti nama thread percakapan yang sedang aktif.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: {
              type: "STRING",
              description: "Judul baru untuk thread aktif.",
            },
          },
          required: ["title"],
        },
      },
      {
        name: "pin_thread",
        description:
          "Sematkan thread percakapan agar selalu di atas. Tanpa threadName berarti thread aktif.",
        parameters: {
          type: "OBJECT",
          properties: {
            threadName: {
              type: "STRING",
              description: "Judul thread yang disematkan (opsional).",
            },
          },
        },
      },
      {
        name: "unpin_thread",
        description:
          "Lepas sematan thread percakapan. Tanpa threadName berarti thread aktif.",
        parameters: {
          type: "OBJECT",
          properties: {
            threadName: {
              type: "STRING",
              description: "Judul thread yang dilepas sematannya (opsional).",
            },
          },
        },
      },
      {
        name: "delete_thread",
        description:
          "Hapus thread percakapan. DESTRUKTIF: aplikasi menampilkan kartu konfirmasi di layar; pengguna harus menyetujui sebelum terhapus.",
        parameters: {
          type: "OBJECT",
          properties: {
            threadName: {
              type: "STRING",
              description:
                "Judul thread yang dihapus; kosongkan untuk thread aktif.",
            },
          },
        },
      },
      {
        name: "search_workspace",
        description:
          "Cari thread, dokumen Studio, dan tugas di workspace Luma berdasarkan kata kunci.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Kata kunci pencarian.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "create_task",
        description:
          "Buat tugas di tab Tugas dengan langkah-langkahnya (tanpa menjalankan agen).",
        parameters: {
          type: "OBJECT",
          properties: {
            title: {
              type: "STRING",
              description: "Judul tugas.",
            },
            steps: {
              type: "ARRAY",
              description: "Judul langkah-langkah tugas (opsional).",
              items: { type: "STRING" },
            },
          },
          required: ["title"],
        },
      },
      {
        name: "open_thread",
        description:
          "Buka/tampilkan thread percakapan tertentu di aplikasi (navigasi suara).",
        parameters: {
          type: "OBJECT",
          properties: {
            threadName: {
              type: "STRING",
              description: "Judul thread yang dibuka.",
            },
          },
          required: ["threadName"],
        },
      },
      {
        name: "open_space",
        description: "Buka/tampilkan space tertentu di aplikasi.",
        parameters: {
          type: "OBJECT",
          properties: {
            spaceName: {
              type: "STRING",
              description: "Nama space yang dibuka.",
            },
          },
          required: ["spaceName"],
        },
      },
      {
        name: "open_group",
        description: "Buka/tampilkan grup thread tertentu di aplikasi.",
        parameters: {
          type: "OBJECT",
          properties: {
            groupName: {
              type: "STRING",
              description: "Nama grup yang dibuka.",
            },
          },
          required: ["groupName"],
        },
      },
      {
        name: "open_view",
        description:
          "Buka halaman aplikasi: chat, riwayat, tugas, pengaturan, atau studio.",
        parameters: {
          type: "OBJECT",
          properties: {
            view: {
              type: "STRING",
              description:
                "Halaman tujuan: chat | riwayat | tugas | pengaturan | studio.",
              enum: ["chat", "riwayat", "tugas", "pengaturan", "studio"],
            },
          },
          required: ["view"],
        },
      },
      {
        name: "reply_thread",
        description:
          "Kirim balasan teks ke chat/thread SAAT INI (default) atau thread bernama. Pakai ini bila pengguna meminta dibalas di chat; jangan buat thread baru.",
        parameters: {
          type: "OBJECT",
          properties: {
            text: {
              type: "STRING",
              description: "Isi balasan teks yang dikirim ke chat.",
            },
            threadName: {
              type: "STRING",
              description:
                "Nama thread tujuan (opsional; kosong = thread panggilan saat ini).",
            },
          },
          required: ["text"],
        },
      },
    ],
  },
] as const;

const DEFAULT_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export interface GeminiUpstreamOptions {
  /** Defaults to process.env.GEMINI_API_KEY. Server environment only. */
  apiKey?: string;
  /**
   * Defaults to process.env.GEMINI_LIVE_MODEL (legacy
   * GEMINI_TRANSCRIPTION_MODEL still honored), else
   * DEFAULT_GEMINI_LIVE_MODEL. An explicitly empty value refuses start.
   */
  model?: string;
  /** Defaults to process.env.GEMINI_UPSTREAM_URL. */
  endpoint?: string;
  /** Defaults to process.env.GEMINI_LIVE_VOICE; empty = model default voice. */
  voice?: string;
  /** Defaults to process.env.LUMA_SYSTEM_INSTRUCTION, else the default above. */
  systemInstruction?: string;
  language?: string;
  /** Diagnostic logger (event names/codes only — never content/keys). */
  log?: (line: string) => void;
}

export interface ResolvedGeminiConfig {
  apiKey: string | undefined;
  /** Undefined only when explicitly configured empty -> start refuses. */
  model: string | undefined;
  endpoint: string;
  voice: string | undefined;
  systemInstruction: string;
  language: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolves connector configuration from explicit options over an env
 * map. Pure function — unit-tested without touching process.env.
 * Note: an explicitly empty model stays empty (start refuses); only a
 * completely unset model falls back to the default.
 */
export function resolveGeminiConfig(
  options: GeminiUpstreamOptions = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedGeminiConfig {
  const configuredModel =
    options.model ?? env.GEMINI_LIVE_MODEL ?? env.GEMINI_TRANSCRIPTION_MODEL;
  return {
    apiKey: nonEmpty(options.apiKey ?? env.GEMINI_API_KEY),
    model:
      configuredModel === undefined
        ? DEFAULT_GEMINI_LIVE_MODEL
        : nonEmpty(configuredModel),
    endpoint: nonEmpty(options.endpoint ?? env.GEMINI_UPSTREAM_URL) ?? DEFAULT_ENDPOINT,
    voice: nonEmpty(options.voice ?? env.GEMINI_LIVE_VOICE),
    systemInstruction:
      nonEmpty(options.systemInstruction ?? env.LUMA_SYSTEM_INSTRUCTION) ??
      DEFAULT_SYSTEM_INSTRUCTION,
    language: nonEmpty(options.language) ?? "id-ID",
  };
}

export interface GeminiSetupOptions {
  language?: string;
  systemInstruction?: string;
  voice?: string;
}

/**
 * Setup message for a full Live session: AUDIO responses, input and
 * output transcription enabled, Bahasa Indonesia system instruction,
 * optional prebuilt voice. Contains no credentials.
 */
export function buildGeminiSetupMessage(
  model: string = DEFAULT_GEMINI_LIVE_MODEL,
  options: string | GeminiSetupOptions = {},
) {
  const opts: GeminiSetupOptions =
    typeof options === "string" ? { language: options } : options;
  const language = nonEmpty(opts.language) ?? "id-ID";
  const instruction =
    nonEmpty(opts.systemInstruction) ?? DEFAULT_SYSTEM_INSTRUCTION;
  const voice = nonEmpty(opts.voice);
  const sessionResumption: { handle?: string } = {};

  return {
    setup: {
      model: model.startsWith("models/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        ...(voice
          ? {
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: voice },
                },
              },
            }
          : {}),
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption,
      tools: LUMA_LIVE_TOOLS,
      systemInstruction: {
        parts: [
          {
            text: `${instruction}\n${TOOL_SYSTEM_INSTRUCTION}\nBahasa utama percakapan: ${language}.`,
          },
        ],
      },
    },
  };
}

/** Encodes one PCM16 16 kHz chunk as a realtimeInput audio message. */
export function encodeGeminiAudioMessage(chunk: Uint8Array) {
  return {
    realtimeInput: {
      audio: {
        data: Buffer.from(chunk).toString("base64"),
        mimeType: "audio/pcm;rate=16000",
      },
    },
  };
}

/** Encodes a text turn injection (greeting / agent-result report). */
export function encodeGeminiTextMessage(text: string) {
  return {
    clientContent: {
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: true,
    },
  };
}

/**
 * Encodes tool results back upstream. Gemini Live expects
 * {toolResponse:{functionResponses:[{id,name,response}]}} where
 * response is a JSON object (Struct).
 */
export function buildGeminiToolResponseMessage(
  results: readonly {
    id: string;
    name: string;
    response: UpstreamToolResult;
  }[],
) {
  return {
    toolResponse: {
      functionResponses: results.map((r) => ({
        id: r.id,
        name: r.name,
        response: r.response,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Server-message parsing (pure, unit-tested, no network)
// ---------------------------------------------------------------------------

export interface GeminiServerEvents {
  /** Transcript turns, both speakers (Anda from input, Luma from output). */
  turns: UpstreamTurnInput[];
  /** Luma spoken-audio chunks: raw PCM16 24 kHz mono little-endian. */
  audio: Uint8Array[];
  /** User barged in; client must flush playback. */
  interrupted: boolean;
  /** Luma finished speaking the current turn. */
  turnComplete: boolean;
  /** Upstream will disconnect soon; timeLeft is its estimate, if given. */
  goAway: { timeLeft: string | undefined } | undefined;
  /**
   * Session-resumption update metadata. The parser result never exposes
   * the handle itself.
   */
  sessionResumptionUpdate:
    | { resumable: boolean | undefined; hasHandle: boolean }
    | undefined;
  /** Function calls requested by the model (voice task execution). */
  toolCalls: UpstreamToolCall[];
  /** Ids of tool calls the upstream cancelled before completion. */
  toolCallCancellationIds: string[];
}

interface TranscriptionPart {
  text?: unknown;
  finished?: unknown;
}

function toTurn(
  role: string,
  part: TranscriptionPart | undefined,
  finalWhenTurnComplete: boolean,
  turnComplete: boolean,
): UpstreamTurnInput | null {
  if (!part || typeof part.text !== "string") return null;
  return {
    role,
    text: part.text,
    final: part.finished === true || (finalWhenTurnComplete && turnComplete),
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function getServerContent(root: Record<string, unknown>): Record<string, unknown> {
  const content = root.serverContent;
  return typeof content === "object" && content !== null
    ? content as Record<string, unknown>
    : root;
}

function getResumptionUpdate(root: Record<string, unknown>) {
  const update = root.sessionResumptionUpdate ?? getServerContent(root).sessionResumptionUpdate;
  return typeof update === "object" && update !== null
    ? update as Record<string, unknown>
    : undefined;
}

function decodeAudioPart(part: Record<string, unknown>): Uint8Array | null {
  const inline =
    (part.inlineData as Record<string, unknown> | undefined) ??
    (part.inline_data as Record<string, unknown> | undefined);
  if (!inline || typeof inline.data !== "string") return null;
  const mimeType = inline.mimeType ?? inline.mime_type;
  if (typeof mimeType === "string" && !mimeType.startsWith("audio/pcm")) {
    return null;
  }
  const data = inline.data.trim();
  if (data.length === 0 || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    return null;
  }
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  // PCM16 frames are whole samples; drop a trailing odd byte defensively.
  return bytes.byteLength % 2 === 0 ? bytes : bytes.subarray(0, bytes.byteLength - 1);
}

/**
 * Parses one upstream JSON message into full-Live events: transcript
 * turns (input -> Anda, output -> Luma), model audio parts
 * (serverContent.modelTurn.parts[].inlineData, PCM16 24 kHz),
 * interruption, turn-complete, GoAway, and session-resumption updates.
 * Also tolerates a flat { inputTranscription, outputTranscription }
 * shape. Unknown messages yield empty events. Pure function.
 */
export function parseGeminiServerEvents(data: unknown): GeminiServerEvents {
  const events: GeminiServerEvents = {
    turns: [],
    audio: [],
    interrupted: false,
    turnComplete: false,
    goAway: undefined,
    sessionResumptionUpdate: undefined,
    toolCalls: [],
    toolCallCancellationIds: [],
  };
  if (typeof data !== "object" || data === null) return events;
  const root = data as Record<string, unknown>;
  const content = getServerContent(root);

  events.turnComplete = content.turnComplete === true;
  events.interrupted = content.interrupted === true;

  const input = toTurn(
    "user",
    content.inputTranscription as TranscriptionPart | undefined,
    false,
    events.turnComplete,
  );
  if (input) events.turns.push(input);
  const output = toTurn(
    "model",
    content.outputTranscription as TranscriptionPart | undefined,
    true,
    events.turnComplete,
  );
  if (output) events.turns.push(output);

  const modelTurn = content.modelTurn as Record<string, unknown> | undefined;
  const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) continue;
    const audio = decodeAudioPart(part as Record<string, unknown>);
    if (audio && audio.byteLength > 0) events.audio.push(audio);
  }

  const goAway = (root.goAway ?? content.goAway) as
    | Record<string, unknown>
    | undefined;
  if (goAway && typeof goAway === "object") {
    events.goAway = {
      timeLeft: typeof goAway.timeLeft === "string" ? goAway.timeLeft : undefined,
    };
  }

  const resumption = getResumptionUpdate(root);
  if (resumption) {
    events.sessionResumptionUpdate = {
      resumable:
        typeof resumption.resumable === "boolean"
          ? resumption.resumable
          : undefined,
      hasHandle:
        typeof resumption.newHandle === "string" &&
        resumption.newHandle.length > 0,
    };
  }

  // Function calling: {toolCall:{functionCalls:[{id,name,args}]}}.
  const toolCall = root.toolCall as Record<string, unknown> | undefined;
  const functionCalls = Array.isArray(toolCall?.functionCalls)
    ? toolCall.functionCalls
    : [];
  for (const fc of functionCalls) {
    if (typeof fc !== "object" || fc === null) continue;
    const call = fc as Record<string, unknown>;
    if (typeof call.name !== "string" || call.name.length === 0) continue;
    events.toolCalls.push({
      id: typeof call.id === "string" ? call.id : "",
      name: call.name,
      args:
        typeof call.args === "object" && call.args !== null
          ? (call.args as Record<string, unknown>)
          : {},
    });
  }

  // {toolCallCancellation:{ids:[...]}} — ids only, nothing to execute.
  const cancellation = root.toolCallCancellation as
    | Record<string, unknown>
    | undefined;
  if (Array.isArray(cancellation?.ids)) {
    events.toolCallCancellationIds = cancellation.ids.filter(
      (id): id is string => typeof id === "string",
    );
  }

  return events;
}

/** Transcript turns only (back-compat helper over parseGeminiServerEvents). */
export function parseGeminiServerMessage(data: unknown): UpstreamTurnInput[] {
  return parseGeminiServerEvents(data).turns;
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

const RESUMPTION_TIMEOUT_MS = 5_000;

type PendingInput =
  | { type: "audio"; chunk: Uint8Array }
  | { type: "text"; text: string };

interface GeminiConnection {
  socket: WebSocket;
  ready: boolean;
}

export class GeminiUpstreamConnector implements UpstreamConnector {
  readonly name = "gemini";
  readonly #config: ResolvedGeminiConfig;
  readonly #log: (line: string) => void;

  constructor(options: GeminiUpstreamOptions = {}) {
    // Environment is read here, on the server, at construction time.
    // The key is stored privately and never logged or exposed.
    this.#config = resolveGeminiConfig(options);
    this.#log = options.log ?? ((line) => console.log(line));
  }

  /** Ready only when start() would not refuse for missing config. */
  get configured(): boolean {
    return Boolean(this.#config.apiKey && this.#config.model);
  }

  async start(callbacks: UpstreamCallbacks): Promise<UpstreamSession> {
    const { apiKey, model, endpoint, voice, systemInstruction, language } =
      this.#config;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY belum diatur di lingkungan server relay.",
      );
    }
    if (!model) {
      throw new Error(
        "GEMINI_LIVE_MODEL kosong; atur model Live di lingkungan server relay.",
      );
    }

    let closed = false;
    let active: GeminiConnection;
    let replacement: GeminiConnection | undefined;
    let latestHandle: string | undefined;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let unsettledToolBatches = 0;
    const pendingInputs: PendingInput[] = [];

    const sendInput = (socket: WebSocket, input: PendingInput) => {
      const message = input.type === "audio"
        ? encodeGeminiAudioMessage(input.chunk)
        : encodeGeminiTextMessage(input.text);
      socket.send(JSON.stringify(message));
    };

    const forwardInput = (input: PendingInput) => {
      if (closed) return;
      if (!replacement && active.ready && active.socket.readyState === WebSocket.OPEN) {
        sendInput(active.socket, input);
        return;
      }
      const limit = input.type === "audio" ? 50 : 5;
      const sameType = (pending: PendingInput) => pending.type === input.type;
      if (pendingInputs.filter(sameType).length === limit) {
        pendingInputs.splice(pendingInputs.findIndex(sameType), 1);
      }
      pendingInputs.push(input);
    };

    const closeConnection = (connection: GeminiConnection) => {
      try {
        connection.socket.close(1000, "session stop");
      } catch {
        // Already closed; nothing to leak.
      }
    };

    const close = async () => {
      if (closed) return;
      closed = true;
      latestHandle = undefined;
      clearTimeout(resumeTimer);
      pendingInputs.length = 0;
      if (replacement) closeConnection(replacement);
      replacement = undefined;
      closeConnection(active);
    };

    const isActive = (connection: GeminiConnection) =>
      !closed && !replacement && active === connection;

    const fallBack = (timeLeft: string | undefined) => {
      void close();
      callbacks.onGoAway?.(timeLeft);
    };

    const resume = (timeLeft: string | undefined) => {
      if (unsettledToolBatches > 0) {
        this.#log("[gemini] upstream resumption skipped: unsettled tool calls");
        fallBack(timeLeft);
        return;
      }
      const handle = latestHandle;
      if (!handle) {
        fallBack(timeLeft);
        return;
      }
      const remaining = timeLeft && /^\d+(\.\d{1,9})?s$/.test(timeLeft)
        ? Number(timeLeft.slice(0, -1)) * 1_000
        : RESUMPTION_TIMEOUT_MS;
      if (remaining === 0) {
        this.#log("[gemini] upstream resumption skipped: no time left");
        fallBack(timeLeft);
        return;
      }
      latestHandle = undefined;
      try {
        replacement = connect(handle, timeLeft);
      } catch {
        this.#log("[gemini] upstream resumption failed to connect");
        fallBack(timeLeft);
        return;
      }
      this.#log("[gemini] upstream resumption started");
      resumeTimer = setTimeout(() => {
        this.#log("[gemini] upstream resumption setup timed out");
        fallBack(timeLeft);
      }, Math.min(remaining, RESUMPTION_TIMEOUT_MS));
      resumeTimer.unref?.();
    };

    const sendToolResults = async (connection: GeminiConnection, calls: UpstreamToolCall[]) => {
      unsettledToolBatches += 1;
      try {
        for (const call of calls) {
          if (!isActive(connection)) return;
          let response: UpstreamToolResult;
          try {
            response = callbacks.onToolCall
              ? await callbacks.onToolCall(call)
              : { status: "gagal", pesan: "Alat belum tersedia di server." };
          } catch {
            response = {
              status: "gagal",
              pesan: "Alat gagal dijalankan. Coba lagi sebentar.",
            };
          }
          if (!isActive(connection) || connection.socket.readyState !== WebSocket.OPEN) return;
          connection.socket.send(JSON.stringify(buildGeminiToolResponseMessage([
            { id: call.id, name: call.name, response },
          ])));
        }
      } finally {
        unsettledToolBatches -= 1;
      }
    };

    const connect = (handle?: string, timeLeft?: string): GeminiConnection => {
      const socket = new WebSocket(endpoint, {
        headers: { "x-goog-api-key": apiKey },
      } as unknown as string[]);
      socket.binaryType = "arraybuffer";
      const connection: GeminiConnection = { socket, ready: false };
      const failed = (event: "error" | "close") => {
        if (closed) return;
        if (replacement === connection) {
          this.#log("[gemini] upstream resumption setup failed");
          fallBack(timeLeft);
        } else if (isActive(connection)) {
          if (event === "close") callbacks.onClose();
          else callbacks.onError(new Error("Koneksi suara terputus."));
        }
      };

      socket.addEventListener("open", () => {
        const setupHandle = handle;
        handle = undefined;
        if (closed) return;
        this.#log(`[gemini] upstream open, sending setup model=${model}`);
        const message = buildGeminiSetupMessage(model, { language, systemInstruction, voice });
        if (setupHandle !== undefined) message.setup.sessionResumption.handle = setupHandle;
        try {
          socket.send(JSON.stringify(message));
        } catch {
          failed("error");
        }
      }, { once: true });

      socket.addEventListener("message", (event) => {
        if (!isActive(connection) && (closed || replacement !== connection)) return;
        const data = event.data;
        let parsed: unknown;
        try {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data);
          parsed = JSON.parse(text);
        } catch {
          this.#log("[gemini] upstream unreadable frame");
          return;
        }
        if (typeof parsed !== "object" || parsed === null) return;
        const root = parsed as Record<string, unknown>;
        if (!connection.ready && typeof root.setupComplete === "object" && root.setupComplete !== null) {
          const resumed = replacement === connection;
          try {
            for (const input of pendingInputs.splice(0)) sendInput(socket, input);
            if (!resumed) {
              socket.send(JSON.stringify(encodeGeminiTextMessage(
                "Sapa saya dengan singkat dalam Bahasa Indonesia dan tanyakan apa yang bisa kamu bantu.",
              )));
            }
          } catch {
            failed("error");
            return;
          }
          connection.ready = true;
          if (resumed) {
            const previous = active;
            active = connection;
            replacement = undefined;
            clearTimeout(resumeTimer);
            closeConnection(previous);
            this.#log("[gemini] upstream resumption complete");
          } else {
            this.#log("[gemini] upstream setupComplete; sent greeting trigger");
          }
        }

        const events = parseGeminiServerEvents(root);
        if (events.goAway && !connection.ready) {
          if (replacement === connection) failed("close");
          else fallBack(events.goAway.timeLeft);
          return;
        }
        if (!connection.ready) return;
        if (events.sessionResumptionUpdate) {
          const update = getResumptionUpdate(root);
          latestHandle = update?.resumable === true && typeof update.newHandle === "string"
            ? update.newHandle || undefined
            : undefined;
          callbacks.onSessionResumptionUpdate?.(events.sessionResumptionUpdate);
        }
        for (const turn of events.turns) callbacks.onTurn(turn);
        for (const chunk of events.audio) callbacks.onAudio?.(chunk);
        if (events.interrupted) callbacks.onInterrupted?.();
        if (events.turnComplete) callbacks.onTurnComplete?.();
        if (events.toolCallCancellationIds.length > 0) {
          this.#log(`[gemini] toolCallCancellation ids=${events.toolCallCancellationIds.length}`);
          callbacks.onToolCallCancellation?.(events.toolCallCancellationIds);
        }
        if (events.goAway) {
          resume(events.goAway.timeLeft);
          return;
        }
        if (events.toolCalls.length > 0) {
          this.#log(`[gemini] toolCalls count=${events.toolCalls.length}`);
          void sendToolResults(connection, events.toolCalls);
        }
      });
      socket.addEventListener("error", () => failed("error"));
      socket.addEventListener("close", (event) => {
        handle = undefined;
        this.#log(`[gemini] upstream close code=${event.code} setupComplete=${connection.ready}`);
        failed("close");
      });
      return connection;
    };

    active = connect();
    return {
      sendAudio: (chunk: Uint8Array) => forwardInput({ type: "audio", chunk }),
      sendText: (text: string) => {
        if (text.trim()) forwardInput({ type: "text", text });
      },
      close,
    };
  }
}
