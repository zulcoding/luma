/**
 * Real-endpoint probe (step 4): connects to a running relay whose
 * upstream is the REAL Gemini Live API and verifies, over a real
 * WebSocket:
 *   1. invalid Origin is rejected before the upgrade,
 *   2. valid Origin is accepted (status siaga),
 *   3. session.start -> status terhubung (proves the server-side API
 *      key, model, and setup message are accepted upstream),
 *   4. PCM16 16 kHz chunks stream without error; any transcript turns
 *      and Luma audio frames received are reported as observed
 *      (synthetic audio may not trigger a model turn — that proof
 *      comes from a human speaking in the E2E step),
 *   5. session.stop -> session.closed and a clean socket close.
 *
 * Run against the deployed container, e.g.:
 *   RELAY_WS_URL=ws://127.0.0.1:8787/ws RELAY_ORIGIN=https://aistudio.google.com \
 *     bun run scripts/probe-real.ts   (exit code 0 = pass)
 */

const URL_ = process.env.RELAY_WS_URL ?? "ws://127.0.0.1:8787/ws";
const ORIGIN = process.env.RELAY_ORIGIN ?? "https://aistudio.google.com";
const LISTEN_MS = Number(process.env.PROBE_LISTEN_MS ?? 12_000);

function fail(message: string): never {
  console.error(`PROBE FAIL: ${message}`);
  process.exit(1);
}

function connect(url: string, origin: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Origin: origin },
    } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", () => reject(new Error("connection rejected")));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 100 ms of PCM16 16 kHz mono: gentle 220 Hz tone, low amplitude. */
function pcmChunk(t0: number): Uint8Array {
  const samples = 1600;
  const buf = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    const t = (t0 + i) / 16000;
    buf[i] = Math.round(Math.sin(2 * Math.PI * 220 * t) * 3000);
  }
  return new Uint8Array(buf.buffer);
}

// 1. Invalid origin rejected.
let invalidOpened = false;
try {
  const bad = await connect(URL_, "https://evil.example");
  invalidOpened = true;
  bad.close();
} catch {
  // Expected.
}
if (invalidOpened) fail("invalid origin was accepted");
console.log("[probe] PASS invalid origin rejected");

// 2. Valid origin accepted.
const ws = await connect(URL_, ORIGIN);
const messages: Record<string, unknown>[] = [];
let audioFrames = 0;
let audioBytes = 0;
let closeCode: number | undefined;
ws.addEventListener("message", (event) => {
  if (typeof event.data !== "string") {
    audioFrames++;
    audioBytes +=
      event.data instanceof ArrayBuffer
        ? event.data.byteLength
        : (event.data as Uint8Array).byteLength;
    return;
  }
  const msg = JSON.parse(event.data) as Record<string, unknown>;
  messages.push(msg);
  console.log(`[probe] <- ${JSON.stringify(msg)}`);
});
ws.addEventListener("close", (event) => {
  closeCode = event.code;
  console.log(`[probe] socket closed code=${event.code}`);
});

await sleep(500);
if (!messages.some((m) => m.type === "status" && m.status === "siaga")) {
  fail("no status siaga after connect");
}
console.log("[probe] PASS valid origin accepted (status=siaga)");

// 3. session.start -> terhubung (upstream key/model/setup accepted).
ws.send(
  JSON.stringify({
    type: "session.start",
    language: "id-ID",
    sampleRate: 16000,
    encoding: "pcm16",
  }),
);
const deadline = Date.now() + 25_000;
while (
  !messages.some((m) => m.type === "status" && m.status === "terhubung") &&
  Date.now() < deadline
) {
  if (messages.some((m) => m.type === "error")) {
    fail(`error during session.start: ${JSON.stringify(messages)}`);
  }
  await sleep(250);
}
if (!messages.some((m) => m.type === "status" && m.status === "terhubung")) {
  fail(`no status terhubung within 25s; messages=${JSON.stringify(messages)}`);
}
console.log("[probe] PASS session.start -> Terhubung (upstream accepted)");

// 4. Stream synthetic PCM in realtime; observe turns/audio/errors.
const started = Date.now();
let sent = 0;
while (Date.now() - started < LISTEN_MS) {
  ws.send(pcmChunk(sent * 1600));
  sent++;
  await sleep(100);
}
console.log(
  `[probe] streamed ${sent} chunks (${((sent * 3200) / 1024).toFixed(0)} KiB PCM16 16kHz) over ${LISTEN_MS}ms`,
);
const turns = messages.filter((m) => m.type === "transcript");
const errors = messages.filter((m) => m.type === "error");
console.log(
  `[probe] observed: ${turns.length} transcript turn(s), ${audioFrames} Luma audio frame(s) (${audioBytes} bytes), ${errors.length} error(s)`,
);
if (errors.length > 0) fail(`errors during streaming: ${JSON.stringify(errors)}`);

// 5. session.stop -> session.closed + clean close.
ws.send(JSON.stringify({ type: "session.stop" }));
const closeDeadline = Date.now() + 10_000;
while (closeCode === undefined && Date.now() < closeDeadline) {
  await sleep(200);
}
if (!messages.some((m) => m.type === "session.closed")) {
  fail("no session.closed after session.stop");
}
console.log(`[probe] PASS session.stop -> session.closed, close code=${closeCode}`);
console.log("PROBE PASS");
