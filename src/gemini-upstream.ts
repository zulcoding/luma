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
 * handles likewise never leave this module and are never logged.
 *
 * STATUS: voice path verified against the real Google endpoint
 * (setupComplete, greeting, two-way audio/transcription). Function
 * calling (tools in setup, toolCall parsing, toolResponse) follows
 * the documented Live shape but is NOT yet verified against the real
 * endpoint — confirm on first deploy E2E that the model emits
 * toolCall and accepts toolResponse. Session resumption is NOT
 * implemented: GoAway is surfaced for a clean session close,
 * resumption updates are noted (metadata only) and discarded.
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
   * Session-resumption update metadata. The handle itself is discarded
   * here and never exposed, logged, or stored (resumption unimplemented).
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
  const content =
    typeof root.serverContent === "object" && root.serverContent !== null
      ? (root.serverContent as Record<string, unknown>)
      : root;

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

  const resumption = (root.sessionResumptionUpdate ??
    content.sessionResumptionUpdate) as Record<string, unknown> | undefined;
  if (resumption && typeof resumption === "object") {
    events.sessionResumptionUpdate = {
      resumable:
        typeof resumption.resumable === "boolean"
          ? resumption.resumable
          : undefined,
      // Presence only — the handle value is deliberately discarded.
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

    // TODO (real-endpoint verification): confirm auth transport
    // (API-key header vs. ephemeral-token query parameter). The key
    // must never appear in logs; do not log the URL or headers.
    const socket = new WebSocket(endpoint, {
      // Bun-specific WebSocket option; ignored by spec-compliant clients.
      headers: { "x-goog-api-key": apiKey },
    } as unknown as string[]);

    let closed = false;
    let setupComplete = false;
    let upstreamMessages = 0;
    const pendingAudio: Uint8Array[] = [];
    const pendingTexts: string[] = [];

    const closeSocket = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      pendingAudio.length = 0;
      pendingTexts.length = 0;
      try {
        socket.close(1000, "session stop");
      } catch {
        // Already closed; nothing to leak.
      }
    };

    socket.addEventListener("open", () => {
      this.#log(`[gemini] upstream open, sending setup model=${model}`);
      socket.send(
        JSON.stringify(
          buildGeminiSetupMessage(model, { language, systemInstruction, voice }),
        ),
      );
      // Audio is buffered until setupComplete: sending realtimeInput
      // before the setup acknowledgement silently wedges the session
      // (verified 2026-12-12: setup alone gets setupComplete instantly,
      // setup + immediate audio gets zero messages back).
    });
    socket.addEventListener("message", (event) => {
      void (async () => {
        let text: string;
        try {
          if (typeof event.data === "string") {
            text = event.data;
          } else if (event.data instanceof Blob) {
            text = await event.data.text();
          } else if (event.data instanceof ArrayBuffer) {
            text = new TextDecoder().decode(event.data);
          } else if (event.data instanceof Uint8Array) {
            // Bun's WebSocket client delivers binary frames as
            // Uint8Array — this is the shape Gemini messages take.
            text = new TextDecoder().decode(event.data);
          } else {
            this.#log(
              `[gemini] upstream message unknown data shape: ${Object.prototype.toString.call(event.data)}`,
            );
            return;
          }
        } catch (error) {
          this.#log(
            `[gemini] upstream message read failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          this.#log("[gemini] upstream non-JSON frame");
          return; // Non-JSON upstream frame; nothing to forward.
        }
        upstreamMessages += 1;
        const keys =
          typeof parsed === "object" && parsed !== null
            ? Object.keys(parsed as Record<string, unknown>).join(",")
            : typeof parsed;
        if (upstreamMessages <= 5 || keys.includes("setupComplete")) {
          this.#log(`[gemini] upstream message #${upstreamMessages} keys=${keys}`);
        }
        if (
          !setupComplete &&
          typeof parsed === "object" &&
          parsed !== null &&
          "setupComplete" in (parsed as Record<string, unknown>)
        ) {
          setupComplete = true;
          this.#log(
            `[gemini] setupComplete; flushing ${pendingAudio.length} buffered chunks, sending greeting trigger`,
          );
          for (const chunk of pendingAudio.splice(0)) {
            socket.send(JSON.stringify(encodeGeminiAudioMessage(chunk)));
          }
          // Luma greets first — also proves the output path end-to-end
          // independent of microphone/VAD.
          socket.send(
            JSON.stringify(
              encodeGeminiTextMessage(
                "Sapa saya dengan singkat dalam Bahasa Indonesia dan tanyakan apa yang bisa kamu bantu.",
              ),
            ),
          );
          for (const text of pendingTexts.splice(0)) {
            socket.send(JSON.stringify(encodeGeminiTextMessage(text)));
          }
        }
        const events = parseGeminiServerEvents(parsed);
        for (const turn of events.turns) callbacks.onTurn(turn);
        for (const chunk of events.audio) callbacks.onAudio?.(chunk);
        if (events.interrupted) callbacks.onInterrupted?.();
        if (events.turnComplete) callbacks.onTurnComplete?.();
        if (events.toolCallCancellationIds.length > 0) {
          // Graceful: log count only, never crash, nothing to undo
          // server-side (spawned agents keep running; client is told
          // via agent.done as usual).
          this.#log(
            `[gemini] toolCallCancellation ids=${events.toolCallCancellationIds.length}`,
          );
          callbacks.onToolCallCancellation?.(events.toolCallCancellationIds);
        }
        for (const call of events.toolCalls) {
          this.#log(`[gemini] toolCall name=${call.name}`);
          let response: UpstreamToolResult;
          try {
            response = callbacks.onToolCall
              ? await callbacks.onToolCall(call)
              : {
                  status: "gagal",
                  pesan: "Alat belum tersedia di server.",
                };
          } catch {
            response = {
              status: "gagal",
              pesan: "Alat gagal dijalankan. Coba lagi sebentar.",
            };
          }
          if (!closed && socket.readyState === WebSocket.OPEN) {
            socket.send(
              JSON.stringify(
                buildGeminiToolResponseMessage([
                  { id: call.id, name: call.name, response },
                ]),
              ),
            );
          }
        }
        if (events.sessionResumptionUpdate) {
          // Metadata only; handle already discarded by the parser.
          callbacks.onSessionResumptionUpdate?.(events.sessionResumptionUpdate);
        }
        if (events.goAway) {
          if (callbacks.onGoAway) {
            // Server logs it and closes the session cleanly.
            callbacks.onGoAway(events.goAway.timeLeft);
          } else {
            await closeSocket();
          }
        }
      })();
    });
    socket.addEventListener("error", () => {
      this.#log("[gemini] upstream socket error");
      if (!closed) {
        callbacks.onError(new Error("Koneksi suara terputus."));
      }
    });
    socket.addEventListener("close", (event) => {
      this.#log(
        `[gemini] upstream close code=${event.code} reason=${event.reason || "(none)"} ` +
          `setupComplete=${setupComplete} messages=${upstreamMessages}`,
      );
      if (!closed) callbacks.onClose();
    });

    return {
      sendAudio: (chunk: Uint8Array) => {
        if (closed) return;
        if (setupComplete && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(encodeGeminiAudioMessage(chunk)));
        } else {
          pendingAudio.push(chunk);
          // Cap pre-setup buffer at ~5 s of audio; drop oldest.
          while (pendingAudio.length > 50) pendingAudio.shift();
        }
      },
      sendText: (text: string) => {
        if (closed || !text.trim()) return;
        if (setupComplete && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(encodeGeminiTextMessage(text)));
        } else {
          // Same pre-setup wedge as audio: queue until setupComplete.
          pendingTexts.push(text);
          while (pendingTexts.length > 5) pendingTexts.shift();
        }
      },
      close: closeSocket,
    };
  }
}
