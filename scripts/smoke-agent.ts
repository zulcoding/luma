/**
 * Step 1 smoke: access gate + agent spawn (mock runner), local only.
 * Starts relay on an ephemeral port with a throwaway password and
 * AGENT_RUNNER=mock; checks unauth 401, login, rate limit, agent
 * spawn/SSE/action round-trip, stop kill, tmp cleanup, WS guard.
 * Run: bun run scripts/smoke-agent.ts
 */
import { existsSync } from "node:fs";
import { createRelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const ORIGIN = "https://luma.example";
const server = createRelayServer({
  port: 0,
  hostname: "127.0.0.1",
  allowedOrigins: ORIGIN,
  upstream: new MockUpstreamConnector(),
  accessPassword: "smoke-password",
  agentRunner: "mock",
});
const base = `http://127.0.0.1:${server.port}`;
let failures = 0;
function check(name: string, ok: boolean, extra = "") {
  console.log(`[smoke] ${ok ? "PASS" : "FAIL"} ${name}${extra ? " " + extra : ""}`);
  if (!ok) failures += 1;
}

// Unauthenticated rejections.
let res = await fetch(`${base}/api/chat`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ messages: [{ role: "user", content: "halo" }] }),
});
check("unauth /api/chat 401", res.status === 401);
res = await fetch(`${base}/api/agent`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ task: "uji" }),
});
check("unauth /api/agent 401", res.status === 401);
const wsStatus = await new Promise<number>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { origin: ORIGIN },
  } as unknown as string[]);
  ws.onopen = () => resolve(101);
  ws.onerror = () => resolve(401);
  setTimeout(() => resolve(0), 3000);
});
check("unauth /ws rejected", wsStatus === 401, `status=${wsStatus}`);

// Wrong password + rate limit (separate server state via XFF).
for (let i = 0; i < 5; i++) {
  res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "x-forwarded-for": "203.0.113.9",
    },
    body: JSON.stringify({ password: "salah" }),
  });
}
check("wrong password 401", res.status === 401);
res = await fetch(`${base}/api/login`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    origin: ORIGIN,
    "x-forwarded-for": "203.0.113.9",
  },
  body: JSON.stringify({ password: "smoke-password" }),
});
check("rate limit 429 after 5 failures", res.status === 429);

// Login ok.
res = await fetch(`${base}/api/login`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ password: "smoke-password" }),
});
const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
check("login ok + cookie", res.status === 200 && cookie.startsWith("luma_session="));
check(
  "cookie HttpOnly/SameSite/Path",
  (res.headers.get("set-cookie") ?? "").includes("HttpOnly") &&
    (res.headers.get("set-cookie") ?? "").includes("SameSite=Lax"),
);

// Agent spawn + SSE + action round-trip.
res = await fetch(`${base}/api/agent`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN, cookie },
  body: JSON.stringify({ task: "AKSI cari", brief: "AKSI cari liburan" }),
});
check("agent spawn 202", res.status === 202);
const { agentId } = await res.json();
const events = await fetch(`${base}/api/agent/${agentId}/events`, {
  headers: { cookie },
});
const reader = events.body!.getReader();
const decoder = new TextDecoder();
let sse = "";
let answered = false;
while (!sse.includes('"type":"done"')) {
  const { value, done } = await reader.read();
  if (done) break;
  sse += decoder.decode(value);
  if (!answered && sse.includes('"type":"action"')) {
    answered = true;
    await fetch(`${base}/api/agent/${agentId}/action-result`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({
        requestId: "mock-req-1",
        ok: true,
        summary: "1 thread ditemukan",
        data: { hits: [] },
      }),
    });
  }
}
reader.cancel().catch(() => {});
check("SSE action event + done", answered && sse.includes('"type":"done"'));
const info = await (
  await fetch(`${base}/api/agent/${agentId}`, { headers: { cookie } })
).json();
check("agent selesai + result", info.status === "selesai" && String(info.result).includes("Hasil aksi diterima"));
check("agent file collected", info.files?.some((f: { name: string }) => f.name === "hasil.md"));
check("tmp dir wiped", !existsSync(`/tmp/luma-agent-${agentId}`));

// Stop kills long agent.
res = await fetch(`${base}/api/agent`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN, cookie },
  body: JSON.stringify({ task: "LAMA", brief: "LAMA sekali" }),
});
const longId = (await res.json()).agentId;
await Bun.sleep(300);
res = await fetch(`${base}/api/agent/${longId}/stop`, {
  method: "POST",
  headers: { cookie },
});
const longInfo = await (
  await fetch(`${base}/api/agent/${longId}`, { headers: { cookie } })
).json();
check("stop -> dihen­tikan + wiped", longInfo.status === "dihentikan" && !existsSync(`/tmp/luma-agent-${longId}`));

const health = await (await fetch(`${base}/healthz`)).json();
check("healthz gate configured", health.gate === "configured");

await server.stop();
console.log(failures === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
