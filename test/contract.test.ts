import { describe, expect, test } from "bun:test";
import {
  canTransition,
  InvalidTransitionError,
  isAllowedOrigin,
  mapUpstreamTurn,
  parseAllowedOrigins,
  parseClientMessage,
  ProtocolError,
  SessionStateMachine,
  transition,
} from "../src/contract.ts";
import {
  buildGeminiSetupMessage,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_SYSTEM_INSTRUCTION,
  encodeGeminiAudioMessage,
  GeminiUpstreamConnector,
  parseGeminiServerEvents,
  parseGeminiServerMessage,
  resolveGeminiConfig,
} from "../src/gemini-upstream.ts";
import {
  MOCK_LUMA_AUDIO_FRAME_BYTES,
  MockUpstreamConnector,
} from "../src/upstream.ts";

describe("isAllowedOrigin", () => {
  const allowlist = "https://luma.example, https://aistudio.google.com";

  test("accepts an exact match", () => {
    expect(isAllowedOrigin("https://luma.example", allowlist)).toBe(true);
    expect(isAllowedOrigin("https://aistudio.google.com", allowlist)).toBe(true);
  });

  test("rejects empty / missing origin", () => {
    expect(isAllowedOrigin("", allowlist)).toBe(false);
    expect(isAllowedOrigin("   ", allowlist)).toBe(false);
    expect(isAllowedOrigin(null, allowlist)).toBe(false);
    expect(isAllowedOrigin(undefined, allowlist)).toBe(false);
  });

  test("rejects everything when the allowlist is empty", () => {
    expect(isAllowedOrigin("https://luma.example", "")).toBe(false);
    expect(isAllowedOrigin("https://luma.example", "  , ,")).toBe(false);
    expect(isAllowedOrigin("https://luma.example", [])).toBe(false);
    expect(isAllowedOrigin("https://luma.example", null)).toBe(false);
    expect(isAllowedOrigin("https://luma.example", undefined)).toBe(false);
  });

  test("rejects non-exact matches (scheme, port, suffix, case)", () => {
    expect(isAllowedOrigin("http://luma.example", allowlist)).toBe(false);
    expect(isAllowedOrigin("https://luma.example:8443", allowlist)).toBe(false);
    expect(isAllowedOrigin("https://evil-luma.example", allowlist)).toBe(false);
    expect(isAllowedOrigin("https://luma.example.evil.com", allowlist)).toBe(false);
    expect(isAllowedOrigin("HTTPS://luma.example", allowlist)).toBe(false);
    expect(isAllowedOrigin("https://luma.example/", allowlist)).toBe(false);
  });

  test("accepts a pre-parsed list", () => {
    expect(isAllowedOrigin("https://luma.example", ["https://luma.example"])).toBe(true);
  });
});

describe("parseAllowedOrigins", () => {
  test("splits, trims, drops empties", () => {
    expect(parseAllowedOrigins(" https://a.example ,, https://b.example ")).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(parseAllowedOrigins("")).toEqual([]);
    expect(parseAllowedOrigins(undefined)).toEqual([]);
  });
});

describe("session state machine", () => {
  test("happy path connecting -> active -> closing -> closed", () => {
    const machine = new SessionStateMachine();
    expect(machine.state).toBe("connecting");
    machine.transition("active");
    machine.transition("closing");
    machine.transition("closed");
    expect(machine.state).toBe("closed");
  });

  test("connecting -> closing -> closed (left before start)", () => {
    const machine = new SessionStateMachine();
    machine.transition("closing");
    machine.transition("closed");
    expect(machine.state).toBe("closed");
  });

  test("invalid transitions throw, never silently no-op", () => {
    const machine = new SessionStateMachine();
    expect(() => machine.transition("closed")).toThrow(InvalidTransitionError);
    expect(() => machine.transition("connecting")).toThrow(InvalidTransitionError);
    machine.transition("active");
    expect(() => machine.transition("active")).toThrow(InvalidTransitionError);
    expect(() => machine.transition("connecting")).toThrow(InvalidTransitionError);
    expect(() => machine.transition("closed")).toThrow(InvalidTransitionError);
    machine.transition("closing");
    expect(() => machine.transition("active")).toThrow(InvalidTransitionError);
    machine.transition("closed");
    expect(() => machine.transition("closing")).toThrow(InvalidTransitionError);
    // State is unchanged by failed transitions.
    expect(machine.state).toBe("closed");
  });

  test("canTransition / transition helpers agree", () => {
    expect(canTransition("connecting", "active")).toBe(true);
    expect(canTransition("active", "closed")).toBe(false);
    expect(transition("active", "closing")).toBe("closing");
    expect(() => transition("closed", "active")).toThrow(InvalidTransitionError);
  });
});

describe("mapUpstreamTurn", () => {
  const start = 1_000_000;

  test("maps user -> Anda and model -> Luma", () => {
    expect(mapUpstreamTurn({ role: "user", text: "halo", final: true }, start, start)).toEqual({
      type: "transcript",
      speaker: "Anda",
      text: "halo",
      atSec: 0,
      final: true,
    });
    expect(
      mapUpstreamTurn({ role: "model", text: "hai", final: false }, start, start + 5_400),
    ).toEqual({
      type: "transcript",
      speaker: "Luma",
      text: "hai",
      atSec: 5,
      final: false,
    });
  });

  test("drops empty / whitespace text", () => {
    expect(mapUpstreamTurn({ role: "user", text: "" }, start)).toBeNull();
    expect(mapUpstreamTurn({ role: "user", text: "   \n " }, start)).toBeNull();
  });

  test("drops unknown roles", () => {
    expect(mapUpstreamTurn({ role: "system", text: "halo" }, start)).toBeNull();
  });

  test("trims text and defaults final to false", () => {
    const turn = mapUpstreamTurn({ role: "user", text: "  halo  " }, start, start);
    expect(turn?.text).toBe("halo");
    expect(turn?.final).toBe(false);
  });

  test("atSec from explicit offset wins; never negative", () => {
    expect(mapUpstreamTurn({ role: "user", text: "x", atSec: 42.9 }, start)?.atSec).toBe(42);
    expect(mapUpstreamTurn({ role: "user", text: "x", atSec: -3 }, start)?.atSec).toBe(0);
    expect(
      mapUpstreamTurn({ role: "user", text: "x" }, start, start - 10_000)?.atSec,
    ).toBe(0);
  });
});

describe("parseClientMessage", () => {
  test("accepts session.start / session.stop / ping", () => {
    expect(parseClientMessage('{"type":"session.start"}')).toEqual({
      type: "session.start",
      language: undefined,
      sampleRate: 16000,
      encoding: "pcm16",
    });
    expect(parseClientMessage('{"type":"session.stop"}')).toEqual({
      type: "session.stop",
    });
    expect(parseClientMessage('{"type":"ping"}')).toEqual({ type: "ping" });
  });

  test("rejects wrong audio format and unknown/invalid messages", () => {
    expect(() =>
      parseClientMessage('{"type":"session.start","sampleRate":44100}'),
    ).toThrow(ProtocolError);
    expect(() =>
      parseClientMessage('{"type":"session.start","encoding":"opus"}'),
    ).toThrow(ProtocolError);
    expect(() => parseClientMessage('{"type":"nope"}')).toThrow(ProtocolError);
    expect(() => parseClientMessage("not json")).toThrow(ProtocolError);
    expect(() => parseClientMessage("42")).toThrow(ProtocolError);
  });
});

describe("MockUpstreamConnector (full Live script)", () => {
  test("emits Anda turns, Luma turn + audio, interruption, turn-complete", async () => {
    const turns: unknown[] = [];
    const audio: Uint8Array[] = [];
    let interrupted = 0;
    let turnComplete = 0;
    const session = await new MockUpstreamConnector().start({
      onTurn: (turn) => turns.push(turn),
      onAudio: (chunk) => audio.push(chunk),
      onInterrupted: () => interrupted++,
      onTurnComplete: () => turnComplete++,
      onError: () => {},
      onClose: () => {},
    });

    session.sendAudio(new Uint8Array(3200));
    expect(turns).toEqual([{ role: "user", text: "Halo Luma", final: false }]);
    session.sendAudio(new Uint8Array(3200));
    expect(turns[1]).toEqual({
      role: "user",
      text: "Halo Luma, cek jadwal hari ini",
      final: true,
    });

    // Chunk 3: Luma interim turn + spoken audio frames (PCM16 24 kHz).
    session.sendAudio(new Uint8Array(3200));
    expect(turns[2]).toEqual({
      role: "model",
      text: "Baik, saya cek jadwal hari ini",
      final: false,
    });
    expect(audio.length).toBe(2);
    for (const frame of audio) {
      expect(frame.byteLength).toBe(MOCK_LUMA_AUDIO_FRAME_BYTES);
      expect(frame.byteLength % 2).toBe(0);
    }
    expect(MOCK_LUMA_AUDIO_FRAME_BYTES).toBe(4800); // 100 ms @ 24 kHz PCM16

    // Chunk 4: Anda barges in — final Anda turn + interruption.
    session.sendAudio(new Uint8Array(3200));
    expect(turns[3]).toEqual({ role: "user", text: "Tunggu sebentar", final: true });
    expect(interrupted).toBe(1);

    // Chunk 5: Luma final acknowledgement + audio + turn-complete.
    session.sendAudio(new Uint8Array(3200));
    expect(turns[4]).toEqual({
      role: "model",
      text: "Baik, saya berhenti di situ.",
      final: true,
    });
    expect(audio.length).toBe(3);
    expect(turnComplete).toBe(1);

    await session.close();
    session.sendAudio(new Uint8Array(3200));
    expect(turns.length).toBe(5);
    expect(audio.length).toBe(3);
  });

  test("custom script can emit GoAway", async () => {
    const goAways: (string | undefined)[] = [];
    const session = await new MockUpstreamConnector([
      { afterChunks: 1, goAway: true, goAwayTimeLeft: "5s" },
    ]).start({
      onTurn: () => {},
      onGoAway: (timeLeft) => goAways.push(timeLeft),
      onError: () => {},
      onClose: () => {},
    });
    session.sendAudio(new Uint8Array(3200));
    expect(goAways).toEqual(["5s"]);
    await session.close();
  });
});

describe("Gemini full-Live setup + config (no network, no key)", () => {
  test("setup defaults: AUDIO modality, both transcriptions, BI instruction", () => {
    const setup = buildGeminiSetupMessage();
    expect(setup.setup.model).toBe(`models/${DEFAULT_GEMINI_LIVE_MODEL}`);
    expect(DEFAULT_GEMINI_LIVE_MODEL).toBe("gemini-3.8-live");
    expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setup.setup.inputAudioTranscription).toEqual({});
    expect(setup.setup.outputAudioTranscription).toEqual({});
    const text = setup.setup.systemInstruction.parts[0]!.text;
    expect(text).toContain(DEFAULT_SYSTEM_INSTRUCTION);
    expect(text).toContain("Bahasa Indonesia");
    expect(text).toContain("id-ID");
    // No voice config unless a voice is chosen; no credentials anywhere.
    expect(setup.setup.generationConfig).not.toHaveProperty("speechConfig");
    expect(JSON.stringify(setup)).not.toContain("key");
  });

  test("setup honors model prefix, voice, instruction, language overrides", () => {
    const setup = buildGeminiSetupMessage("models/custom-live", {
      voice: "SuaraUji",
      systemInstruction: "Instruksi khusus.",
      language: "id-ID",
    });
    expect(setup.setup.model).toBe("models/custom-live");
    expect(setup.setup.generationConfig.speechConfig).toEqual({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: "SuaraUji" } },
    });
    expect(setup.setup.systemInstruction.parts[0]!.text).toContain(
      "Instruksi khusus.",
    );
    // Back-compat: bare model + language string still works.
    expect(buildGeminiSetupMessage("m", "en-US").setup.model).toBe("models/m");
  });

  test("config resolution: defaults, env overrides, explicit-empty model", () => {
    const defaults = resolveGeminiConfig({}, {});
    expect(defaults.model).toBe("gemini-3.8-live");
    expect(defaults.apiKey).toBeUndefined();
    expect(defaults.voice).toBeUndefined();
    expect(defaults.systemInstruction).toBe(DEFAULT_SYSTEM_INSTRUCTION);

    const fromEnv = resolveGeminiConfig(
      {},
      {
        GEMINI_LIVE_MODEL: "gemini-4-live",
        GEMINI_LIVE_VOICE: "SuaraUji",
        LUMA_SYSTEM_INSTRUCTION: "Instruksi dari env.",
      },
    );
    expect(fromEnv.model).toBe("gemini-4-live");
    expect(fromEnv.voice).toBe("SuaraUji");
    expect(fromEnv.systemInstruction).toBe("Instruksi dari env.");

    // Legacy env name still honored; explicit empty model refuses later.
    expect(
      resolveGeminiConfig({}, { GEMINI_TRANSCRIPTION_MODEL: "legacy" }).model,
    ).toBe("legacy");
    expect(resolveGeminiConfig({ model: "" }, {}).model).toBeUndefined();
    expect(
      resolveGeminiConfig({}, { GEMINI_LIVE_MODEL: "  " }).model,
    ).toBeUndefined();
  });

  test("audio message is base64 PCM16 16 kHz", () => {
    const msg = encodeGeminiAudioMessage(new Uint8Array([0, 0, 255, 127]));
    expect(msg.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(Buffer.from(msg.realtimeInput.audio.data, "base64")).toEqual(
      Buffer.from([0, 0, 255, 127]),
    );
  });
});

describe("Gemini server-message parsing (full Live events)", () => {
  test("input/output transcription -> Anda/Luma turns with final semantics", () => {
    const events = parseGeminiServerEvents({
      serverContent: {
        inputTranscription: { text: "halo", finished: true },
        outputTranscription: { text: "hai juga" },
        turnComplete: false,
      },
    });
    expect(events.turns).toEqual([
      { role: "user", text: "halo", final: true },
      { role: "model", text: "hai juga", final: false },
    ]);
    // turnComplete finalizes the Luma turn; Anda needs its finished flag.
    const done = parseGeminiServerEvents({
      serverContent: {
        inputTranscription: { text: "halo" },
        outputTranscription: { text: "hai juga" },
        turnComplete: true,
      },
    });
    expect(done.turns).toEqual([
      { role: "user", text: "halo", final: false },
      { role: "model", text: "hai juga", final: true },
    ]);
    expect(done.turnComplete).toBe(true);
    expect(parseGeminiServerMessage({ setupComplete: {} })).toEqual([]);
    expect(parseGeminiServerEvents("nope").turns).toEqual([]);
    expect(parseGeminiServerEvents(null).audio).toEqual([]);
  });

  test("model audio parts decode to PCM16 24 kHz bytes; junk skipped", () => {
    const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
    const events = parseGeminiServerEvents({
      serverContent: {
        modelTurn: {
          parts: [
            { text: "bukan audio" },
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: Buffer.from(pcm).toString("base64"),
              },
            },
            { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "!!!" } },
            { inline_data: { mime_type: "audio/pcm", data: "AAAA" } },
          ],
        },
      },
    });
    expect(events.audio.length).toBe(2);
    expect(events.audio[0]).toEqual(pcm);
    expect(events.audio[1]).toEqual(new Uint8Array([0, 0])); // odd byte dropped
  });

  test("interruption, GoAway, resumption update (handle discarded)", () => {
    const interrupted = parseGeminiServerEvents({
      serverContent: { interrupted: true },
    });
    expect(interrupted.interrupted).toBe(true);

    const goAway = parseGeminiServerEvents({ goAway: { timeLeft: "5s" } });
    expect(goAway.goAway).toEqual({ timeLeft: "5s" });

    const resumption = parseGeminiServerEvents({
      sessionResumptionUpdate: { newHandle: "handle-rahasia", resumable: true },
    });
    expect(resumption.sessionResumptionUpdate).toEqual({
      resumable: true,
      hasHandle: true,
    });
    // The handle value must not survive parsing anywhere.
    expect(JSON.stringify(resumption)).not.toContain("handle-rahasia");
  });

  test("start refuses without key or model (no network attempted)", async () => {
    const callbacks = { onTurn: () => {}, onError: () => {}, onClose: () => {} };
    await expect(
      new GeminiUpstreamConnector({ apiKey: "", model: "m" }).start(callbacks),
    ).rejects.toThrow("GEMINI_API_KEY");
    await expect(
      new GeminiUpstreamConnector({ apiKey: "x", model: "" }).start(callbacks),
    ).rejects.toThrow("GEMINI_LIVE_MODEL");
  });
});
