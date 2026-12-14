/**
 * Luma relay entry point (full Live conversation). Configuration comes
 * from the server environment only (see .env.example):
 *
 *   PORT                    default 8787
 *   HOST                    default 127.0.0.1 (TLS reverse proxy in front;
 *                           in Docker, compose sets 0.0.0.0 inside the
 *                           container and publishes 127.0.0.1 on the host)
 *   ALLOWED_ORIGINS         comma-separated exact-match Origin allowlist (required)
 *   UPSTREAM                "mock" (local tests) or "gemini" (production)
 *   GEMINI_API_KEY          server environment only; never logged or sent out
 *   GEMINI_LIVE_MODEL       default "gemini-3.8-live"
 *   GEMINI_LIVE_VOICE       optional prebuilt voice name
 *   LUMA_SYSTEM_INSTRUCTION optional; Bahasa Indonesia default in code
 */

import { GeminiUpstreamConnector } from "./gemini-upstream.ts";
import { createRelayServer } from "./server.ts";
import { cleanupOrphanAgentDirs } from "./agent.ts";
import { MockUpstreamConnector, type UpstreamConnector } from "./upstream.ts";

const port = Number(process.env.PORT ?? "8787");
const hostname = process.env.HOST ?? "127.0.0.1";
const allowedOrigins = process.env.ALLOWED_ORIGINS ?? "";
const upstreamName = (process.env.UPSTREAM ?? "mock").toLowerCase();

if (!allowedOrigins.trim()) {
  console.error(
    "[relay] ALLOWED_ORIGINS belum diatur; semua koneksi akan ditolak.",
  );
}

let upstream: UpstreamConnector;
if (upstreamName === "gemini") {
  upstream = new GeminiUpstreamConnector();
} else if (upstreamName === "mock") {
  upstream = new MockUpstreamConnector();
  console.warn(
    "[relay] UPSTREAM=mock — percakapan skrip untuk pengujian lokal, bukan produksi.",
  );
} else {
  console.error(`[relay] UPSTREAM tidak dikenal: ${upstreamName}`);
  process.exit(1);
}

const orphans = cleanupOrphanAgentDirs();
if (orphans) console.log(`[relay] orphan agent dirs cleaned=${orphans}`);
const relay = createRelayServer({ port, hostname, allowedOrigins, upstream, orphansCleaned: orphans });
console.log(
  `[relay] listening on ws://${relay.hostname}:${relay.port}/ws upstream=${upstream.name}`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[relay] ${signal} diterima, menutup sesi...`);
    void relay.stop().then(() => process.exit(0));
  });
}
