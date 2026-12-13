/**
 * Voice task execution tests: Gemini Live function calling
 * (spawn_agent / create_thread / rename_thread), toolCall parsing,
 * toolResponse shape, and the server round-trip with mock Pi runner.
 * Real Gemini tool-call E2E is only possible post-deploy.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  buildGeminiSetupMessage,
  buildGeminiToolResponseMessage,
  parseGeminiServerEvents,
} from "../src/gemini-upstream.ts";
import { parseClientMessage, ProtocolError } from "../src/contract.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import type {
  UpstreamCallbacks,
  UpstreamConnector,
  UpstreamToolResult,
} from "../src/upstream.ts";

describe("Live setup declares voice tools", () => {
  test("tools + instruction present, no credential material", () => {
    const setup = buildGeminiSetupMessage();
    const decls = setup.setup.tools[0]!.functionDeclarations;
    expect(decls.map((d) => d.name)).toEqual([
      "spawn_agent",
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
    const spawn = decls[0]!;
    expect(spawn.parameters.required).toEqual(["task", "brief"]);
    expect(Object.keys(spawn.parameters.properties)).toEqual([
      "task",
      "brief",
    ]);
    const text = setup.setup.systemInstruction.parts[0]!.text;
    expect(text).toContain("spawn_agent");
    expect(text).toContain("create_thread");
    expect(text).toContain("rename_thread");
    expect(text).toContain("delete_thread");
    expect(text).toContain("kartu konfirmasi");
    expect(text).toContain("open_thread");
    expect(text).toContain("open_view");
    expect(text).toContain("paralel");
    expect(JSON.stringify(setup)).not.toContain("key");
  });
});

describe("toolCall parsing", () => {
  test("functionCalls extracted with id/name/args", () => {
    const events = parseGeminiServerEvents({
      toolCall: {
        functionCalls: [
          {
            id: "call-1",
            name: "spawn_agent",
            args: { task: "Riset kafe", brief: "Cari kafe tenang" },
          },
          { id: "call-2", name: "create_thread", args: { title: "Liburan" } },
          { name: "rename_thread" },
          { id: "bad" },
          "nope",
        ],
      },
    });
    expect(events.toolCalls).toEqual([
      {
        id: "call-1",
        name: "spawn_agent",
        args: { task: "Riset kafe", brief: "Cari kafe tenang" },
      },
      { id: "call-2", name: "create_thread", args: { title: "Liburan" } },
      { id: "", name: "rename_thread", args: {} },
    ]);
    expect(events.toolCallCancellationIds).toEqual([]);
  });

  test("toolCallCancellation ids extracted, malformed tolerated", () => {
    const events = parseGeminiServerEvents({
      toolCallCancellation: { ids: ["a", "b", 42, null] },
    });
    expect(events.toolCallCancellationIds).toEqual(["a", "b"]);
    expect(parseGeminiServerEvents({ toolCall: "x" }).toolCalls).toEqual([]);
    expect(parseGeminiServerEvents(null).toolCalls).toEqual([]);
  });

  test("toolResponse message shape", () => {
    expect(
      buildGeminiToolResponseMessage([
        {
          id: "call-1",
          name: "spawn_agent",
          response: { status: "dimulai", agentId: "abc123" },
        },
      ]),
    ).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "call-1",
            name: "spawn_agent",
            response: { status: "dimulai", agentId: "abc123" },
          },
        ],
      },
    });
  });

  test("client action.result protocol parsing", () => {
    expect(
      parseClientMessage(
        JSON.stringify({
          type: "action.result",
          requestId: "r1",
          ok: true,
          summary: "Thread dibuat",
          entityId: "th-1",
        }),
      ),
    ).toEqual({
      type: "action.result",
      requestId: "r1",
      ok: true,
      summary: "Thread dibuat",
      entityId: "th-1",
      reason: undefined,
    });
    expect(() =>
      parseClientMessage(JSON.stringify({ type: "action.result", ok: true })),
    ).toThrow(ProtocolError);
  });
});

// ---------------------------------------------------------------------------
// Server integration: fake Live upstream emitting tool calls, mock Pi.
// ---------------------------------------------------------------------------

const ORIGIN = "https://luma.example";
const servers: RelayServer[] = [];

class ToolUpstream implements UpstreamConnector {
  readonly name = "tool-test";
  callbacks: UpstreamCallbacks | null = null;
  texts: string[] = [];

  async start(callbacks: UpstreamCallbacks) {
    this.callbacks = callbacks;
    return {
      sendAudio: (_chunk: Uint8Array) => {},
      sendText: (text: string) => {
        this.texts.push(text);
      },
      close: async () => {},
    };
  }

  async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<UpstreamToolResult> {
    if (!this.callbacks?.onToolCall) throw new Error("no onToolCall");
    return this.callbacks.onToolCall({ id: `call-${name}`, name, args });
  }
}

function startServer(
  upstream: ToolUpstream,
  password?: string,
  opts: { failClosed?: boolean } = {},
) {
  const server = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: ORIGIN,
    upstream,
    log: () => {},
    accessPassword: password,
    // Ungated test servers opt in explicitly (P1-01 fail-closed);
    // failClosed exercises the missing-password deny path.
    gateDisabled: !password && !opts.failClosed,
    nodeEnv: "test",
    agentRunner: "mock",
  });
  servers.push(server);
  return server;
}

afterAll(async () => {
  for (const s of servers) await s.stop();
});

async function loginCookie(base: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

interface WsClient {
  messages: Record<string, unknown>[];
  send: (obj: unknown) => void;
  waitFor: (
    pred: (m: Record<string, unknown>) => boolean,
    label: string,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}

async function connectClient(
  port: number,
  cookie?: string,
): Promise<WsClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
  } as unknown as string[]);
  const messages: Record<string, unknown>[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      try {
        messages.push(JSON.parse(event.data));
      } catch {}
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws error")), {
      once: true,
    });
  });
  const waitFor: WsClient["waitFor"] = async (pred, label) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const found = messages.find(pred);
      if (found) return found;
      await Bun.sleep(25);
    }
    throw new Error(
      `timeout waiting ${label}; got ${JSON.stringify(messages)}`,
    );
  };
  return {
    messages,
    send: (obj) => ws.send(JSON.stringify(obj)),
    waitFor,
    close: () => {
      try {
        ws.close();
      } catch {}
    },
  };
}

async function startSession(client: WsClient) {
  await client.waitFor((m) => m.type === "status" && m.status === "siaga", "siaga");
  client.send({
    type: "session.start",
    language: "id-ID",
    sampleRate: 16000,
    encoding: "pcm16",
  });
  await client.waitFor(
    (m) => m.type === "status" && m.status === "terhubung",
    "terhubung",
  );
}

describe("voice tool calls via server (mock Pi)", () => {
  test("spawn_agent -> agent.started/done + spoken-report injection", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const result = await upstream.call("spawn_agent", {
        task: "Tugas suara",
        brief: "Kerjakan tugas dari suara",
      });
      expect(result.status).toBe("dimulai");
      expect(typeof result.agentId).toBe("string");

      const started = await client.waitFor(
        (m) => m.type === "agent.started",
        "agent.started",
      );
      expect(started.agentId).toBe(result.agentId);
      expect(started.task).toBe("Tugas suara");

      const done = await client.waitFor(
        (m) => m.type === "agent.done",
        "agent.done",
      );
      expect(done.agentId).toBe(result.agentId);
      expect(done.status).toBe("selesai");
      expect(String(done.result)).toContain("Tugas mock selesai");

      // Agent result injected into the Live session for spoken report.
      expect(upstream.texts.length).toBe(1);
      expect(upstream.texts[0]).toContain("Tugas mock selesai");
      expect(upstream.texts[0]).toContain("Bahasa Indonesia");
    } finally {
      client.close();
    }
  });

  test("create_thread forwarded to client, action.result round-trip", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const resultPromise = upstream.call("create_thread", {
        title: "Rencana Liburan",
      });
      const actionMsg = await client.waitFor(
        (m) => m.type === "action",
        "action",
      );
      const action = actionMsg.action as Record<string, unknown>;
      expect(action.action).toBe("create_thread");
      expect(action.actor).toBe("voice");
      expect((action.params as Record<string, unknown>).title).toBe(
        "Rencana Liburan",
      );
      client.send({
        type: "action.result",
        requestId: action.requestId,
        ok: true,
        summary: "Thread 'Rencana Liburan' dibuat",
        entityId: "th-baru",
      });
      const result = await resultPromise;
      expect(result.status).toBe("selesai");
      expect(result.pesan).toContain("Rencana Liburan");
      expect(result.entityId).toBe("th-baru");
    } finally {
      client.close();
    }
  });


  test("delete_thread waits for confirm card (action.pending), denied result spoken", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const resultPromise = upstream.call("delete_thread", {
        threadName: "Jadwal hari ini",
      });
      const actionMsg = await client.waitFor(
        (m) => m.type === "action",
        "action delete",
      );
      const action = actionMsg.action as Record<string, unknown>;
      expect(action.action).toBe("delete_thread");
      expect((action.params as Record<string, unknown>).threadName).toBe(
        "Jadwal hari ini",
      );
      // Client shows confirm card first, then user denies.
      client.send({
        type: "action.pending",
        requestId: action.requestId,
        summary: "Menunggu konfirmasi pengguna di layar.",
      });
      await Bun.sleep(50);
      client.send({
        type: "action.result",
        requestId: action.requestId,
        ok: false,
        reason: "denied",
        summary: "Aksi dibatalkan pengguna.",
      });
      const result = await resultPromise;
      expect(result.status).toBe("gagal");
      expect(String(result.pesan)).toContain("membatalkan");
    } finally {
      client.close();
    }
  });

  test("search_workspace + create_task forwarded, data returns to voice", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const searchPromise = upstream.call("search_workspace", {
        query: "jadwal",
      });
      const searchMsg = await client.waitFor(
        (m) =>
          m.type === "action" &&
          (m.action as Record<string, unknown>).action === "search_workspace",
        "action search",
      );
      const searchAction = searchMsg.action as Record<string, unknown>;
      client.send({
        type: "action.result",
        requestId: searchAction.requestId,
        ok: true,
        summary: "1 hasil ditemukan",
        data: { hits: [{ kind: "thread", id: "t1", title: "Jadwal" }] },
      });
      const searchResult = await searchPromise;
      expect(searchResult.status).toBe("selesai");
      expect(
        (searchResult.data as { hits: unknown[] }).hits.length,
      ).toBe(1);

      const taskPromise = upstream.call("create_task", {
        title: "Belanja",
        steps: ["Buat daftar", "Pergi ke pasar"],
      });
      const taskMsg = await client.waitFor(
        (m) =>
          m.type === "action" &&
          (m.action as Record<string, unknown>).action === "create_task",
        "action create_task",
      );
      const taskAction = taskMsg.action as Record<string, unknown>;
      expect((taskAction.params as Record<string, unknown>).steps).toEqual([
        "Buat daftar",
        "Pergi ke pasar",
      ]);
      client.send({
        type: "action.result",
        requestId: taskAction.requestId,
        ok: true,
        summary: "Tugas 'Belanja' dibuat",
        entityId: "task-1",
      });
      const taskResult = await taskPromise;
      expect(taskResult.status).toBe("selesai");
      expect(taskResult.entityId).toBe("task-1");
    } finally {
      client.close();
    }
  });

  test("navigation tools forwarded to client, summary spoken", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const cases: [string, Record<string, unknown>, string][] = [
        ["open_thread", { threadName: "Belanja mingguan" }, "Thread 'Belanja mingguan' dibuka."],
        ["open_space", { spaceName: "Kerja" }, "Space 'Kerja' dibuka."],
        ["open_group", { groupName: "Rencana" }, "Grup 'Rencana' dibuka."],
        ["open_view", { view: "tugas" }, "Tampilan Tugas dibuka."],
      ];
      for (const [name, args, summary] of cases) {
        const before = client.messages.length;
        const promise = upstream.call(name, args);
        const deadline = Date.now() + 8000;
        let actionMsg: Record<string, unknown> | undefined;
        while (Date.now() < deadline && !actionMsg) {
          actionMsg = client.messages
            .slice(before)
            .find(
              (m) =>
                m.type === "action" &&
                (m.action as Record<string, unknown>).action === name,
            );
          if (!actionMsg) await Bun.sleep(25);
        }
        expect(actionMsg).toBeDefined();
        const action = actionMsg!.action as Record<string, unknown>;
        expect(action.actor).toBe("voice");
        expect(action.params).toEqual(args);
        client.send({
          type: "action.result",
          requestId: action.requestId,
          ok: true,
          summary,
          data: { view: "tugas" },
        });
        const result = await promise;
        expect(result.status).toBe("selesai");
        expect(result.pesan).toBe(summary);
      }
      const badView = await upstream.call("open_view", { view: "dapur" });
      expect(badView.status).toBe("gagal");
      const emptyThread = await upstream.call("open_thread", {
        threadName: "  ",
      });
      expect(emptyThread.status).toBe("gagal");
    } finally {
      client.close();
    }
  });

  test("fail-closed: no password denies WS entirely (P1-01)", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, undefined, { failClosed: true });
    // Stronger than the old spawn refusal: the voice socket itself
    // is rejected, so spawn_agent can never be reached ungated.
    await expect(connectClient(server.port)).rejects.toThrow();
    const health = await (
      await fetch(`http://127.0.0.1:${server.port}/healthz`)
    ).json();
    expect(health.gate).toBe("not_configured");
  });

  test("unknown tool + empty title fail in Indonesian, no crash", async () => {
    const upstream = new ToolUpstream();
    const server = startServer(upstream, "kata-sandi-uji");
    const base = `http://127.0.0.1:${server.port}`;
    const cookie = await loginCookie(base, "kata-sandi-uji");
    const client = await connectClient(server.port, cookie);
    try {
      await startSession(client);
      const unknown = await upstream.call("hapus_semua", {});
      expect(unknown.status).toBe("gagal");
      const empty = await upstream.call("rename_thread", { title: "  " });
      expect(empty.status).toBe("gagal");
    } finally {
      client.close();
    }
  });
});
