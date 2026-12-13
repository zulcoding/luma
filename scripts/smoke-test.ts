/**
 * Smoke test (full Live conversation): starts the relay with the mock
 * upstream on an ephemeral port and verifies, over a real WebSocket:
 *   1. invalid Origin is rejected before the upgrade,
 *   2. valid Origin is accepted,
 *   3. session.start -> status "terhubung",
 *   4. dummy PCM16 16 kHz chunks are accepted,
 *   5. Anda interim -> final turns, then Luma interim turn + binary
 *      PCM16 24 kHz audio frames,
 *   6. barge-in -> {"type":"interrupted"},
 *   7. Luma final turn + {"type":"turn.complete"},
 *   8. session.stop -> session.closed and a clean socket close (1000),
 *   9. abrupt disconnect cleans up, no leaked sessions,
 *  10. upstream GoAway -> error + session.closed + clean close (1012).
 *
 * Run: bun run scripts/smoke-test.ts   (exit code 0 = pass)
 *
 * Against a running container instead (mock upstream assumed):
 *   RELAY_WS_URL=ws://127.0.0.1:8787/ws RELAY_ORIGIN=https://luma.example \
 *     bun run scripts/smoke-test.ts
 * (steps 9-stats and 10 need the in-process relay and are skipped then)
 */

import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MOCK_LUMA_AUDIO_FRAME_BYTES, MockUpstreamConnector } from "../src/upstream.ts";

const ALLOWED_ORIGIN = process.env.RELAY_ORIGIN ?? "https://luma.example";
const EXTERNAL_URL = process.env.RELAY_WS_URL;
const TIMEOUT_MS = 5_000;

function fail(message: string): never {
  console.error(`SMOKE FAIL: ${message}`);
  process.exit(1);
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for ${label}`)),
        TIMEOUT_MS,
      );
      // Don't keep the process alive just for the timeout.
      (timer as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

/** Connects with a given Origin; resolves "open" or "rejected". */
function connect(url: string, origin: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      // Bun-specific option to set the Origin header.
      headers: { Origin: origin },
    } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", () => reject(new Error("connection rejected")));
  });
}

interface Inbox {
  messages: Record<string, unknown>[];
  /** Byte lengths of binary (Luma audio) frames, in arrival order. */
  audioFrames: number[];
  waitFor: (
    predicate: (msg: Record<string, unknown>) => boolean,
    label: string,
  ) => Promise<Record<string, unknown>>;
  waitForAudioFrames: (count: number, label: string) => Promise<number[]>;
}

function inbox(ws: WebSocket): Inbox {
  const messages: Record<string, unknown>[] = [];
  const audioFrames: number[] = [];
  const waiters: {
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }[] = [];
  const audioWaiters: { count: number; resolve: (frames: number[]) => void }[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      const byteLength =
        event.data instanceof ArrayBuffer
          ? event.data.byteLength
          : (event.data as Uint8Array).byteLength;
      audioFrames.push(byteLength);
      for (let i = audioWaiters.length - 1; i >= 0; i--) {
        if (audioFrames.length >= audioWaiters[i]!.count) {
          audioWaiters[i]!.resolve([...audioFrames]);
          audioWaiters.splice(i, 1);
        }
      }
      return;
    }
    const msg = JSON.parse(event.data) as Record<string, unknown>;
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.predicate(msg)) {
        waiters[i]!.resolve(msg);
        waiters.splice(i, 1);
      }
    }
  });
  return {
    messages,
    audioFrames,
    waitFor: (predicate, label) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return withTimeout(
        new Promise<Record<string, unknown>>((resolve) =>
          waiters.push({ predicate, resolve }),
        ),
        label,
      );
    },
    waitForAudioFrames: (count, label) => {
      if (audioFrames.length >= count) {
        return Promise.resolve([...audioFrames]);
      }
      return withTimeout(
        new Promise<number[]>((resolve) =>
          audioWaiters.push({ count, resolve }),
        ),
        label,
      );
    },
  };
}

/** 100 ms of PCM16 16 kHz mono silence = 1600 samples = 3200 bytes. */
function pcmChunk(): Uint8Array {
  return new Uint8Array(3200);
}

let relay: RelayServer | undefined;
let url: string;
if (EXTERNAL_URL) {
  url = EXTERNAL_URL;
  console.log(`[smoke] testing external relay at ${url} (mock upstream assumed)`);
} else {
  relay = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ALLOWED_ORIGIN,
    upstream: new MockUpstreamConnector(),
    gateDisabled: true, // local smoke only (P1-01)
    nodeEnv: "test",
    log: (line) => console.log(line),
  });
  url = `ws://127.0.0.1:${relay.port}/ws`;
  console.log(`[smoke] relay listening on ${url} (mock upstream)`);
}

try {
  // 1. Invalid origin must be rejected before the upgrade.
  let invalidOpened = false;
  try {
    const bad = await withTimeout(connect(url, "https://evil.example"), "invalid origin");
    invalidOpened = true;
    bad.close();
  } catch {
    // Expected: handshake rejected (HTTP 403).
  }
  if (invalidOpened) fail("invalid origin was accepted");
  console.log("[smoke] PASS invalid origin rejected");

  // 2. Valid origin accepted; server greets with status siaga.
  const ws = await withTimeout(connect(url, ALLOWED_ORIGIN), "valid origin");
  const box = inbox(ws);
  const siaga = await box.waitFor(
    (m) => m.type === "status" && m.status === "siaga",
    "status siaga",
  );
  console.log(`[smoke] PASS valid origin accepted (status=${String(siaga.status)})`);

  // Audio before session.start is rejected with a Bahasa Indonesia error.
  ws.send(pcmChunk());
  const earlyError = await box.waitFor(
    (m) => m.type === "error" && m.code === "sesi_belum_dimulai",
    "audio-before-start error",
  );
  console.log(
    `[smoke] PASS audio before session.start rejected (${String(earlyError.message)})`,
  );

  // 3. session.start -> status terhubung.
  ws.send(
    JSON.stringify({
      type: "session.start",
      language: "id-ID",
      sampleRate: 16000,
      encoding: "pcm16",
    }),
  );
  await box.waitFor(
    (m) => m.type === "status" && m.status === "terhubung",
    "status terhubung",
  );
  console.log("[smoke] PASS session.start -> Terhubung");

  // 4+5. Dummy PCM16 chunks -> Anda interim, Anda final.
  ws.send(pcmChunk());
  const interim = await box.waitFor(
    (m) => m.type === "transcript" && m.speaker === "Anda" && m.final === false,
    "Anda interim turn",
  );
  console.log(
    `[smoke] PASS Anda interim turn atSec=${String(interim.atSec)} text="${String(interim.text)}"`,
  );

  ws.send(pcmChunk());
  const andaFinal = await box.waitFor(
    (m) =>
      m.type === "transcript" &&
      m.speaker === "Anda" &&
      m.final === true &&
      String(m.text).includes("jadwal"),
    "Anda final turn",
  );
  console.log(
    `[smoke] PASS Anda final turn atSec=${String(andaFinal.atSec)} text="${String(andaFinal.text)}"`,
  );

  // Luma interim turn + binary PCM16 24 kHz audio frames.
  ws.send(pcmChunk());
  const lumaInterim = await box.waitFor(
    (m) => m.type === "transcript" && m.speaker === "Luma" && m.final === false,
    "Luma interim turn",
  );
  const frames = await box.waitForAudioFrames(2, "Luma audio frames");
  if (frames.some((n) => n !== MOCK_LUMA_AUDIO_FRAME_BYTES)) {
    fail(`Luma audio frame sizes=${JSON.stringify(frames)}`);
  }
  console.log(
    `[smoke] PASS Luma interim turn text="${String(lumaInterim.text)}" + ${frames.length} audio frames (${frames[0]} bytes each, PCM16 24 kHz)`,
  );

  // 6. Barge-in -> interrupted control (client flushes playback).
  ws.send(pcmChunk());
  await box.waitFor((m) => m.type === "interrupted", "interrupted");
  console.log("[smoke] PASS barge-in -> interrupted");

  // 7. Luma final turn + turn.complete + one more audio frame.
  ws.send(pcmChunk());
  const lumaFinal = await box.waitFor(
    (m) => m.type === "transcript" && m.speaker === "Luma" && m.final === true,
    "Luma final turn",
  );
  await box.waitFor((m) => m.type === "turn.complete", "turn.complete");
  const allFrames = await box.waitForAudioFrames(3, "third Luma audio frame");
  console.log(
    `[smoke] PASS Luma final turn text="${String(lumaFinal.text)}" + turn.complete (${allFrames.length} audio frames total)`,
  );

  // 8. session.stop -> session.closed + clean close (code 1000).
  const closed = withTimeout(
    new Promise<number>((resolve) =>
      ws.addEventListener("close", (event) => resolve(event.code)),
    ),
    "socket close",
  );
  ws.send(JSON.stringify({ type: "session.stop" }));
  await box.waitFor((m) => m.type === "session.closed", "session.closed");
  const code = await closed;
  if (code !== 1000) fail(`close code=${code}, expected 1000`);
  console.log("[smoke] PASS session.stop -> session.closed, clean close 1000");

  // 9. Abrupt disconnect mid-session also closes upstream, no leak.
  const ws2 = await withTimeout(connect(url, ALLOWED_ORIGIN), "second valid origin");
  const box2 = inbox(ws2);
  ws2.send(JSON.stringify({ type: "session.start" }));
  await box2.waitFor(
    (m) => m.type === "status" && m.status === "terhubung",
    "second status terhubung",
  );
  ws2.close(); // no session.stop — abrupt client disconnect
  console.log("[smoke] PASS abrupt disconnect sent (checking cleanup)");

  if (relay) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stats = relay.stats();
    if (stats.started !== 2 || stats.stopped !== 2 || stats.active !== 0) {
      fail(`stats=${JSON.stringify(stats)}, expected started=2 stopped=2 active=0`);
    }
    console.log(`[smoke] PASS stats ${JSON.stringify(stats)} (no leaked sessions)`);

    // 10. Upstream GoAway -> error + session.closed + clean close (1012).
    const goAwayRelay = createRelayServer({
      port: 0,
      hostname: "127.0.0.1",
      allowedOrigins: ALLOWED_ORIGIN,
      upstream: new MockUpstreamConnector([
        { afterChunks: 1, goAway: true, goAwayTimeLeft: "5s" },
      ]),
      gateDisabled: true, // local smoke only (P1-01)
    nodeEnv: "test",
      log: (line) => console.log(line),
    });
    try {
      const ws3 = await withTimeout(
        connect(`ws://127.0.0.1:${goAwayRelay.port}/ws`, ALLOWED_ORIGIN),
        "goAway relay origin",
      );
      const box3 = inbox(ws3);
      const goAwayClosed = withTimeout(
        new Promise<number>((resolve) =>
          ws3.addEventListener("close", (event) => resolve(event.code)),
        ),
        "goAway socket close",
      );
      ws3.send(JSON.stringify({ type: "session.start" }));
      await box3.waitFor(
        (m) => m.type === "status" && m.status === "terhubung",
        "goAway status terhubung",
      );
      ws3.send(pcmChunk());
      const goAwayError = await box3.waitFor(
        (m) => m.type === "error" && m.code === "koneksi_terputus",
        "goAway error",
      );
      await box3.waitFor((m) => m.type === "session.closed", "goAway session.closed");
      const goAwayCode = await goAwayClosed;
      if (goAwayCode !== 1012) fail(`goAway close code=${goAwayCode}, expected 1012`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const goAwayStats = goAwayRelay.stats();
      if (goAwayStats.active !== 0 || goAwayStats.started !== goAwayStats.stopped) {
        fail(`goAway stats=${JSON.stringify(goAwayStats)} (leaked session)`);
      }
      console.log(
        `[smoke] PASS upstream GoAway -> error (${String(goAwayError.code)}) + session.closed, clean close 1012, stats ${JSON.stringify(goAwayStats)}`,
      );
    } finally {
      await goAwayRelay.stop();
    }
  } else {
    console.log("[smoke] SKIP stats + GoAway checks (external relay)");
  }

  console.log("SMOKE PASS");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await relay?.stop();
}
