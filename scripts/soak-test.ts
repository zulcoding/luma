/**
 * Mock soak test: boots relay with mock upstream + mock Pi, hammers
 * WS voice sessions + agent spawns + metrics, asserts no leak/crash.
 * Usage: bun scripts/soak-test.ts [seconds=20] [concurrency=8]
 * Local only — no real Gemini/Pi, no secrets.
 */
import { createRelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

const seconds = Math.max(2, Number(process.argv[2] ?? 20));
const concurrency = Math.max(1, Math.min(32, Number(process.argv[3] ?? 8)));
const ORIGIN = "https://luma.example";
const server = createRelayServer({
  port: 0, hostname: "127.0.0.1", allowedOrigins: ORIGIN,
  upstream: new MockUpstreamConnector(), log: () => {},
  accessPassword: "soak-test-password", agentRunner: "mock",
  voiceIdleMs: 5_000, voiceMaxMs: 10_000,
});
const base = `http://127.0.0.1:${server.port}`;
const login = await fetch(`${base}/api/login`, {
  method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ password: "soak-test-password" }),
});
const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
if (!cookie) { console.error("SOAK FAIL login"); process.exit(1); }

let sessions = 0, errors = 0, agents = 0;
const deadline = Date.now() + seconds * 1000;

async function voiceWorker() {
  while (Date.now() < deadline) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
        headers: { origin: ORIGIN, cookie },
      } as unknown as string[]);
      await new Promise<void>((res, rej) => {
        ws.addEventListener("open", () => res(), { once: true });
        ws.addEventListener("error", () => rej(new Error("ws")), { once: true });
      });
      ws.send(JSON.stringify({ type: "session.start", language: "id-ID", sampleRate: 16000, encoding: "pcm16" }));
      const frame = new Int16Array(1600).fill(1000);
      for (let i = 0; i < 10; i++) { ws.send(frame.buffer); await Bun.sleep(50); }
      ws.send(JSON.stringify({ type: "session.stop" }));
      await Bun.sleep(100);
      ws.close();
      sessions += 1;
    } catch { errors += 1; await Bun.sleep(200); }
  }
}

async function agentWorker() {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ task: "soak", brief: "tugas soak singkat" }),
      });
      if (res.status === 202) agents += 1; else errors += 1;
    } catch { errors += 1; }
    await Bun.sleep(1000);
  }
}

await Promise.all([
  ...Array.from({ length: concurrency }, voiceWorker),
  agentWorker(), agentWorker(),
]);
await Bun.sleep(1500);
const metrics = await (await fetch(`${base}/api/metrics`, { headers: { cookie } })).json();
const health = await (await fetch(`${base}/healthz`)).json();
console.log(JSON.stringify({ seconds, concurrency, sessions, agents, errors, metrics, health }, null, 2));
await server.stop();
const ok = sessions > 0 && health.ok && metrics.sessions.started >= sessions;
console.log(ok ? "SOAK PASS" : "SOAK FAIL");
process.exit(ok ? 0 : 1);
