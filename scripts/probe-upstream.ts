/**
 * Upstream variant probe: which endpoint/auth/model combination gets a
 * setupComplete from Gemini Live? Reads GEMINI_API_KEY from env (server
 * only), never logs the key or any URL containing it.
 * Run inside a throwaway container with the relay env file.
 */
import { buildGeminiSetupMessage } from "../src/gemini-upstream.ts";

const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("GEMINI_API_KEY not set");
  process.exit(1);
}

const BASE =
  "generativelanguage.googleapis.com/ws/google.ai.generativelanguage";

interface Variant {
  name: string;
  url: string;
  headers?: Record<string, string>;
  model: string;
}

const models = (process.env.PROBE_MODELS ?? "gemini-3.8-live,gemini-4-live")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const variants: Variant[] = [];
for (const model of models) {
  variants.push({
    name: `v1beta ?key= ${model}`,
    url: `wss://${BASE}.v1beta.GenerativeService.BidiGenerateContent?key=${key}`,
    model,
  });
  variants.push({
    name: `v1beta header ${model}`,
    url: `wss://${BASE}.v1beta.GenerativeService.BidiGenerateContent`,
    headers: { "x-goog-api-key": key },
    model,
  });
  variants.push({
    name: `v1alpha ?key= ${model}`,
    url: `wss://${BASE}.v1alpha.GenerativeService.BidiGenerateContent?key=${key}`,
    model,
  });
}

async function tryVariant(v: Variant): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(v.url, {
      headers: v.headers ?? {},
    } as unknown as string[]);
    let done = false;
    const finish = (result: string) => {
      if (done) return;
      done = true;
      try {
        ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish("TIMEOUT no message in 8s"), 8000);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(buildGeminiSetupMessage(v.model, {})));
    });
    ws.addEventListener("message", async (event) => {
      clearTimeout(timer);
      let text: string;
      if (typeof event.data === "string") text = event.data;
      else if (event.data instanceof Blob) text = await event.data.text();
      else text = new TextDecoder().decode(event.data as ArrayBuffer);
      let keys = text.slice(0, 120);
      try {
        keys = Object.keys(JSON.parse(text)).join(",");
      } catch {}
      finish(`MESSAGE keys=${keys}`);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      finish("ERROR event");
    });
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      finish(`CLOSE code=${event.code} reason=${event.reason || "(none)"}`);
    });
  });
}

for (const v of variants) {
  const result = await tryVariant(v);
  console.log(`[variant] ${v.name}: ${result}`);
}
