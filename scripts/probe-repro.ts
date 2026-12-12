/**
 * Minimal repro: does running Bun.serve in the same process break a
 * client WebSocket to Gemini Live (setupComplete never arrives)?
 * Reads GEMINI_API_KEY from env; never logs it.
 */
import { buildGeminiSetupMessage } from "../src/gemini-upstream.ts";

const key = process.env.GEMINI_API_KEY!;
const withServer = process.env.WITH_SERVER === "1";

if (withServer) {
  Bun.serve({
    port: 18788,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("ok");
    },
    websocket: {
      open() {},
      message() {},
    },
  });
  console.log("[repro] Bun.serve running");
}

const ws = new WebSocket(
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  { headers: { "x-goog-api-key": key } } as unknown as string[],
);
const timer = setTimeout(() => {
  console.log("[repro] TIMEOUT no message in 8s");
  process.exit(0);
}, 8000);
ws.addEventListener("open", () => {
  console.log("[repro] open, sending setup");
  ws.send(JSON.stringify(buildGeminiSetupMessage("gemini-3.8-live", {})));
});
ws.addEventListener("message", async (event) => {
  clearTimeout(timer);
  const text =
    typeof event.data === "string"
      ? event.data
      : event.data instanceof Blob
        ? await event.data.text()
        : new TextDecoder().decode(event.data as ArrayBuffer);
  console.log("[repro] MESSAGE", Object.keys(JSON.parse(text)).join(","));
  ws.close();
  process.exit(0);
});
ws.addEventListener("error", () => console.log("[repro] ERROR"));
ws.addEventListener("close", (e) =>
  console.log(`[repro] CLOSE code=${e.code} reason=${e.reason || "(none)"}`),
);
