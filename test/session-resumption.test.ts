import { describe, expect, test } from "bun:test";
import { GeminiUpstreamConnector } from "../src/gemini-upstream.ts";
import { createRelayServer } from "../src/server.ts";
import type { UpstreamCallbacks } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const FIRST_HANDLE = "mock-first-checkpoint";
const LATEST_HANDLE = "mock-latest-checkpoint";
const AUDIO = new Uint8Array([1, 2, 3, 4]);

interface UpstreamFrame {
  setup?: { sessionResumption?: { handle?: string } };
  realtimeInput?: { audio: { data: string } };
  clientContent?: { turns: { parts: { text: string }[] }[] };
  toolResponse?: {
    functionResponses: { id: string; name: string; response: Record<string, unknown> }[];
  };
}

interface ClientFrame {
  type: string;
  status?: string;
  code?: string;
  text?: string;
  action?: { action: string; requestId: string };
}

interface MockConnection {
  frames: UpstreamFrame[];
  send: (message: unknown) => void;
  close: (code: number, reason: string) => void;
  closed?: number;
}

async function waitFor<Value>(label: string, read: () => Value | undefined): Promise<Value> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function mockGemini() {
  const connections: MockConnection[] = [];
  const upstream = Bun.serve<MockConnection>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const connection: MockConnection = { frames: [], send: () => {}, close: () => {} };
      if (server.upgrade(req, { data: connection })) return;
      return new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        ws.data.send = (message) => ws.send(new TextEncoder().encode(JSON.stringify(message)));
        ws.data.close = (code, reason) => ws.close(code, reason);
        connections.push(ws.data);
      },
      message(ws, raw) {
        ws.data.frames.push(JSON.parse(raw.toString()));
      },
      close(ws, code) {
        ws.data.closed = code;
      },
    },
  });
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const connector = new GeminiUpstreamConnector({
    apiKey: "fake-test-key",
    model: "test-live",
    endpoint: `ws://127.0.0.1:${upstream.port}`,
    log,
  });
  const setup = async (index: number) => {
    const connection = await waitFor(`connection ${index}`, () => connections[index]);
    const frame = await waitFor("setup", () => connection.frames.find((item) => item.setup));
    return { connection, resumption: frame.setup!.sessionResumption };
  };
  const ready = async () => {
    const { connection, resumption } = await setup(0);
    expect(resumption).toEqual({});
    connection.send({ setupComplete: {} });
    await waitFor("greeting", () => connection.frames.find((frame) => frame.clientContent));
    update(connection, FIRST_HANDLE);
    update(connection, LATEST_HANDLE);
    return connection;
  };
  return { connections, connector, logs, log, setup, ready, stop: () => upstream.stop(true) };
}

function fixture(onToolCall?: UpstreamCallbacks["onToolCall"]) {
  const upstream = mockGemini();
  const relay = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ORIGIN,
    accessPassword: "",
    gateDisabled: true,
    nodeEnv: "test",
    voiceIdleMs: 0,
    voiceMaxMs: 0,
    agentRunner: "mock",
    log: upstream.log,
    upstream: onToolCall ? {
      name: upstream.connector.name,
      start: (callbacks) => upstream.connector.start({ ...callbacks, onToolCall }),
    } : upstream.connector,
  });
  const client = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`, {
    headers: { origin: ORIGIN },
  } as unknown as string[]);
  client.binaryType = "arraybuffer";
  const frames: ClientFrame[] = [];
  const audio: number[][] = [];
  let clientClosed: number | undefined;
  const send = (message: unknown) => client.send(JSON.stringify(message));
  client.addEventListener("message", ({ data }) => {
    if (typeof data === "string") frames.push(JSON.parse(data));
    else audio.push(Array.from(new Uint8Array(data)));
  });
  client.addEventListener("close", (event) => { clientClosed = event.code; });

  const waitFrame = (type: string) => waitFor(type, () => frames.find((frame) => frame.type === type));
  const start = async () => {
    await waitFor("siaga", () => frames.find((frame) => frame.status === "siaga"));
    send({ type: "session.start", language: "id-ID", sampleRate: 16000, encoding: "pcm16" });
    return upstream.ready();
  };
  const expectPrivate = () => {
    const output = JSON.stringify({ frames, audio, logs: upstream.logs });
    expect(output.includes(FIRST_HANDLE) || output.includes(LATEST_HANDLE)).toBe(false);
  };
  const stop = async () => {
    await relay.stop();
    upstream.stop();
  };
  return {
    client, connections: upstream.connections, frames, audio, send, waitFrame,
    setup: upstream.setup, start, expectPrivate, stop,
    stats: relay.stats,
    waitClosed: () => waitFor("client close", () => clientClosed),
  };
}

function update(connection: MockConnection, newHandle: string) {
  connection.send({ sessionResumptionUpdate: { resumable: true, newHandle } });
}

test("resumption drains bounded audio and text in arrival order", async () => {
  const mock = mockGemini();
  const session = await mock.connector.start({ onTurn: () => {}, onError: () => {}, onClose: () => {} });
  try {
    const previous = await mock.ready();
    previous.send({ goAway: { timeLeft: "5s" } });
    const { connection: resumed } = await mock.setup(1);
    const nextAudio = new Uint8Array([5, 6]);
    const base64 = (chunk: Uint8Array) => Buffer.from(chunk).toString("base64");
    session.sendAudio(new Uint8Array([0, 0]));
    session.sendText!("evicted text");
    session.sendAudio(AUDIO);
    session.sendText!("first text");
    session.sendAudio(nextAudio);
    session.sendText!("second text");
    for (let index = 0; index < 48; index += 1) session.sendAudio(AUDIO);
    for (const text of ["third text", "fourth text", "fifth text"]) session.sendText!(text);
    resumed.send({ setupComplete: {} });
    await waitFor("buffer drain", () => resumed.frames[55]);
    expect(resumed.frames.slice(1).map((frame) =>
      frame.realtimeInput?.audio.data ?? frame.clientContent?.turns[0]?.parts[0]?.text,
    )).toEqual([
      base64(AUDIO), "first text", base64(nextAudio), "second text",
      ...Array(48).fill(base64(AUDIO)), "third text", "fourth text", "fifth text",
    ]);
    expect(previous.frames).toHaveLength(2);
  } finally {
    await session.close();
    mock.stop();
  }
});

describe("Gemini Live GoAway through the relay", () => {
  test.each(["still open", "expired during setup"])("resumes when the old socket is %s", async (oldSocket) => {
    const live = fixture();
    try {
      const previous = await live.start();
      previous.send({ goAway: { timeLeft: "5s" } });
      const { connection: resumed, resumption } = await live.setup(1);
      expect(resumption?.handle === LATEST_HANDLE).toBe(true);
      expect(previous.closed).toBeUndefined();

      previous.send({ serverContent: { outputTranscription: { text: "stale output" } } });
      live.client.send(AUDIO);
      live.send({ type: "ping" });
      await live.waitFrame("pong");
      expect(resumed.frames.map((frame) => Object.keys(frame))).toEqual([["setup"]]);
      expect(previous.frames.some((frame) => frame.realtimeInput)).toBe(false);
      if (oldSocket === "expired during setup") {
        previous.close(1011, LATEST_HANDLE);
        await waitFor("old socket close", () => previous.closed);
      }

      resumed.send({ setupComplete: {} });
      const before = await waitFor("buffered audio", () => resumed.frames[1]?.realtimeInput);
      expect(before.audio.data).toBe(Buffer.from(AUDIO).toString("base64"));
      expect(await waitFor("old socket close", () => previous.closed)).toBe(
        oldSocket === "still open" ? 1000 : 1011,
      );
      const nextAudio = new Uint8Array([5, 6]);
      live.client.send(nextAudio);
      const after = await waitFor("live audio", () => resumed.frames[2]?.realtimeInput);
      expect(after.audio.data).toBe(Buffer.from(nextAudio).toString("base64"));

      resumed.send({ serverContent: {
        modelTurn: { parts: [{ inlineData: { data: Buffer.from(AUDIO).toString("base64") } }] },
        outputTranscription: { text: "continued output" },
        turnComplete: true,
      } });
      expect((await live.waitFrame("transcript")).text).toBe("continued output");
      await live.waitFrame("turn.complete");
      expect(await waitFor("voice output", () => live.audio[0])).toEqual(Array.from(AUDIO));

      resumed.send({ toolCall: { functionCalls: [
        { id: "resumed-call", name: "open_view", args: { view: "tugas" } },
      ] } });
      const { action } = await live.waitFrame("action");
      expect(action?.action).toBe("open_view");
      live.send({ type: "action.result", requestId: action?.requestId, ok: true });
      const result = await waitFor("tool response", () => resumed.frames[3]?.toolResponse);
      expect(result.functionResponses[0]).toMatchObject({
        id: "resumed-call", name: "open_view", response: { status: "selesai" },
      });
      expect(live.frames.map((frame) => frame.type)).not.toContain("error");
      expect(live.stats()).toEqual({ started: 1, stopped: 0, active: 1 });
      live.send({ type: "session.stop" });
      expect(await live.waitClosed()).toBe(1000);
      expect(await waitFor("resumed socket close", () => resumed.closed)).toBe(1000);
      live.expectPrivate();
    } finally {
      await live.stop();
    }
  });

  test.each([
    "setup rejected", "setup timed out", "checkpoint invalidated", "resumable update has no handle", "timeLeft is 0s",
  ])("falls back when %s", async (failure) => {
    const live = fixture();
    try {
      const previous = await live.start();
      if (failure === "checkpoint invalidated") {
        previous.send({ sessionResumptionUpdate: { resumable: false, newHandle: "" } });
      } else if (failure === "resumable update has no handle") {
        previous.send({ sessionResumptionUpdate: { resumable: true } });
      }
      const timeLeft = failure === "setup timed out" ? "0.5s" : failure === "timeLeft is 0s" ? "0s" : "5s";
      const attemptsResume = failure === "setup rejected" || failure === "setup timed out";
      previous.send({ goAway: { timeLeft } });
      if (attemptsResume) {
        const { connection, resumption } = await live.setup(1);
        expect(resumption?.handle === LATEST_HANDLE).toBe(true);
        if (failure === "setup rejected") connection.close(1008, LATEST_HANDLE);
        else expect(await waitFor("timed-out socket close", () => connection.closed)).toBe(1000);
      }

      expect((await live.waitFrame("error")).code).toBe("koneksi_terputus");
      await live.waitFrame("session.closed");
      expect(await live.waitClosed()).toBe(1012);
      expect(await waitFor("old socket close", () => previous.closed)).toBe(1000);
      expect(live.frames.filter((frame) => frame.type === "error")).toHaveLength(1);
      expect(live.connections).toHaveLength(attemptsResume ? 2 : 1);
      live.expectPrivate();
    } finally {
      await live.stop();
    }
  });

  test("falls back with an unsettled tool without retrying its effect", async () => {
    const release = Promise.withResolvers<void>();
    let calls = 0;
    let effects = 0;
    const live = fixture(async () => {
      calls += 1;
      await release.promise;
      effects += 1;
      return { status: "selesai" };
    });
    try {
      const previous = await live.start();
      previous.send({ toolCall: { functionCalls: [
        { id: "delayed-call", name: "open_view", args: { view: "tugas" } },
      ] } });
      expect(await waitFor("tool callback", () => calls || undefined)).toBe(1);
      previous.send({ goAway: { timeLeft: "5s" } });

      expect((await live.waitFrame("error")).code).toBe("koneksi_terputus");
      await live.waitFrame("session.closed");
      expect(await live.waitClosed()).toBe(1012);
      expect(await waitFor("old socket close", () => previous.closed)).toBe(1000);
      expect(effects).toBe(0);
      release.resolve();
      expect(await waitFor("tool effect", () => effects || undefined)).toBe(1);
      expect(calls).toBe(1);
      expect(live.connections).toHaveLength(1);
      expect(previous.frames.some((frame) => frame.toolResponse)).toBe(false);
      live.expectPrivate();
    } finally {
      release.resolve();
      await live.stop();
    }
  });

  test("stopping during handoff closes both upstream sockets", async () => {
    const live = fixture();
    try {
      const previous = await live.start();
      previous.send({ goAway: { timeLeft: "5s" } });
      const { connection: replacement } = await live.setup(1);
      live.send({ type: "session.stop" });
      await live.waitFrame("session.closed");
      expect(await live.waitClosed()).toBe(1000);
      expect(await waitFor("old socket close", () => previous.closed)).toBe(1000);
      expect(await waitFor("replacement socket close", () => replacement.closed)).toBe(1000);
      expect(live.frames.some((frame) => frame.type === "error")).toBe(false);
      live.expectPrivate();
    } finally {
      await live.stop();
    }
  });
});
