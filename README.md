# Luma Relay — full Live conversation WebSocket relay

Thin server-side relay between the Luma client and a **Gemini Live**
session. Luma talks back: the client streams microphone audio to this
relay, Gemini Live replies with spoken audio, and both sides are
transcribed. The relay holds the Gemini API key in its own process
environment — **the key never reaches the client**; the client only
ever receives the relay `wss://` URL from the app server.

Runtime: **Bun + TypeScript** (matches the ihalotec/luma stack). No build
step, no runtime dependencies. Deployment is **Dockerized** (primary
path); a systemd unit is kept as an alternative.

> **Cost note:** full Live conversation bills continuous audio in *and*
> out for as long as a call is live (plus transcription). Don't leave
> sessions open idle — the client ends the session when the call ends,
> and the relay closes the upstream session on disconnect.

## Protocol

Connect to `ws://<host>:8787/ws` (production: `wss://…/ws` behind TLS).
The `Origin` header is validated against `ALLOWED_ORIGINS` (exact match)
**before** the upgrade is accepted; anything else gets HTTP 403. Empty
origin or empty allowlist rejects everything.

Client → server, JSON text frames:

| Message | Meaning |
|---|---|
| `{"type":"session.start","language":"id-ID","sampleRate":16000,"encoding":"pcm16"}` | Start the Live session (must precede audio) |
| `{"type":"session.stop"}` | Stop; server replies `session.closed` and closes cleanly (1000) |
| `{"type":"ping"}` | Liveness; server replies `{"type":"pong"}` |

Client → server, binary frames: raw **PCM16, 16 kHz, mono,
little-endian** microphone chunks (max 128 KiB/frame). Audio before
`session.start` is rejected with an error message.

Server → client, JSON text frames (user-facing text in Bahasa Indonesia):

| Message | Meaning |
|---|---|
| `{"type":"status","status":"siaga","label":"Siaga","message":"…"}` | Connected, waiting for `session.start` |
| `{"type":"status","status":"terhubung","label":"Terhubung","message":"…"}` | Live session up; audio accepted |
| `{"type":"transcript","speaker":"Anda"\|"Luma","text":"…","atSec":12,"final":false}` | Interim turn (`final:false` = sementara), then `final:true`; both speakers |
| `{"type":"interrupted"}` | User barged in over Luma — **flush the playback buffer now** |
| `{"type":"turn.complete"}` | Luma finished speaking the current turn |
| `{"type":"error","code":"…","message":"…"}` | e.g. `koneksi_terputus`, `relay_belum_siap` (client falls back to Simulasi) |
| `{"type":"session.closed","message":"…"}` | Session closed cleanly |

Server → client, binary frames: raw **PCM16, 24 kHz, mono,
little-endian** — Luma's spoken reply, streamed as it is generated.

Session lifecycle is a strict state machine — `connecting → active →
closing → closed` (plus `connecting → closing` if the client leaves
before starting). Invalid transitions are errors, never silent no-ops.
Client disconnect or `session.stop` closes the upstream Live session.
On **GoAway**, the Gemini connector uses its latest resumable checkpoint
to open a replacement socket. It buffers audio and text in arrival order
until the replacement acknowledges setup, then switches sockets without
restarting the client session or replaying the greeting. Any update that
isn't resumable or doesn't include a nonempty handle discards the previous
checkpoint rather than rolling back to it. The relay falls back to Simulasi
with an error and `session.closed` (close code 1012) if there's no current
checkpoint, no time left, an unsettled tool call, or setup fails or times
out (at most five seconds). A tool already running may finish, but the
connector does not retry it. Session start/stop counts are logged;
transcript content, resumption handles, and credentials never are.
`GET /healthz` returns
`{"ok":true,"activeSessions":n,"upstream":"mock"|"gemini",...}` plus
brain/gate status and agent counts (`agentsActive` running,
`agentsQueued` antre, `agentsMaxConcurrent`) plus a telemetry summary
(sessions started/stopped, reconnects, errors total).
`GET /readyz` is readiness (healthz is liveness): 200 only when
brain, access gate, and upstream are all configured, else 503 with
per-check `configured`/`not_configured` states — never secret values.
`GET /api/metrics` (login required) returns structured counters:
sessions/reconnects, voice idle/max closes, agent queue-wait and
turn-latency p50/p95/max, errors by code — counts only, never
transcript/secrets. `GET /api/audit?limit=N` (login required,
no-store) returns the bounded (500) in-memory audit ring: auth
login ok/fail/rate-limited/logout, agent spawns (source/agentId/
status), and destructive voice-action confirm shown/result —
allowlist fields only, never passwords, tokens, task/brief text,
transcript, or summaries. Voice cost guardrails: idle close
(`LUMA_VOICE_IDLE_MS`, default 120s, audible frames/turns reset it)
and max duration (`LUMA_VOICE_MAX_MS`, default 15m). Pi crash
recovery: stuck watchdog (`AGENT_STUCK_MS`, default 180s silent =
killed `agent_macet`), shutdown kills all process groups, startup
cleans orphan `/tmp/luma-agent-*` dirs only when the `owner.json`
instance marker provenance (boot_id + pid-namespace inode) matches
this process and owner and agent are each proven dead (/proc
identity verified absent, or present with a different starttime =
pid reused; same pid+starttime with changed cmdline/uid is the same
process, not reuse). Cleanup never signals by numeric pid — even a
full identity match races with pid reuse before a kill — so a
verified-live orphan keeps its dir and exits via RPC stdin EOF /
timeouts; provenance mismatch/unknown, unknown
(unreadable/unparseable) identity, and active other instances also
keep the dir.
Mock soak: `bun scripts/soak-test.ts [seconds] [concurrency]`.

### Client-side implications

- **Playback queue:** binary frames are a continuous 24 kHz PCM16
  stream. Queue them into an `AudioContext` (resample 24 kHz → device
  rate) in arrival order; don't wait for `turn.complete` to start
  playing.
- **Barge-in flush:** on `{"type":"interrupted"}`, immediately stop
  and discard everything queued/scheduled — the user is talking over
  Luma and the rest of that reply is stale.
- **Mic stays live during playback:** keep capturing and sending
  16 kHz mic audio while Luma speaks, or barge-in can't be detected.
  Echo handling (headphones, `echoCancellation` in `getUserMedia`,
  ducking) is a client concern — the relay forwards what it receives.
- **Fallback:** `relay_belum_siap` / `koneksi_terputus` / socket close
  ⇒ fall back to the Simulasi engine, as before. Transcript turns
  (Anda + Luma, interim → final) feed the Transkrip Panggilan card
  exactly as in transcription mode.

## Configuration (server environment only)

| Variable | Meaning |
|---|---|
| `PORT` / `HOST` | Bind address (default `8787` / `127.0.0.1`; compose overrides HOST inside the container) |
| `ALLOWED_ORIGINS` | Comma-separated exact-match Origin allowlist (required) |
| `UPSTREAM` | `mock` (local tests) or `gemini` (production) |
| `GEMINI_API_KEY` | Server-side only; never logged, never sent to the client |
| `GEMINI_LIVE_MODEL` | Default `gemini-3.8-live` (GA); e.g. `gemini-4-live` preview is env-configurable. Explicitly empty ⇒ sessions refuse to start |
| `GEMINI_LIVE_VOICE` | Optional prebuilt voice name; empty = model default |
| `LUMA_SYSTEM_INSTRUCTION` | Optional override; built-in Bahasa Indonesia default otherwise |
| `GEMINI_UPSTREAM_URL` | Optional endpoint override (confirm on first real connect) |
| `LUMA_ACCESS_PASSWORD` | Access-gate password. Missing = FAIL-CLOSED: all guarded routes denied |
| `LUMA_GATE_DISABLED` | `1` opens the gate without a password — honored only on loopback bind AND `NODE_ENV=development/test` (both required); ignored (fail-closed + warning) otherwise |
| `NINEROUTER_API_KEY` / `BRAIN_BASE_URL` / `BRAIN_MODEL` | Text brain + Pi provider (server-side only) |
| `AGENT_MAX_CONCURRENT` | Parallel Pi agents (default `4`, clamp 1–16); beyond this, spawns queue FIFO with status `antre` |
| `AGENT_MAX_QUEUED` | Queue cap (default `32`); beyond this, spawn returns 429 `agent_antre_penuh` |
| `AGENT_RUNNER` | `pi` in production; `mock` is local smoke only |
| `AGENT_REQUIRE_ISOLATION` | Default `1` (fail-closed): Pi spawn refused when no unshare namespace and no nobody uid-drop |
| `LUMA_AGENT_ALLOW_DEGRADED` | `1` = explicit operator opt-in to degraded same-user Pi; compose sets it with a warning, remove to fail closed |

Parallel agents: `POST /api/agent` returns `202 {agentId,
status:"berjalan"|"antre", queuePosition?}`; queued agents start
automatically when a slot frees, and Stop works for queued agents
too. `GET /api/agent` lists live + recent agents (Tab Tugas "Agen
langsung" list: status, elapsed, live log, brief/result, per-agent
Stop); chat subtask cards link into that detail. Voice navigation
tools (`open_thread`/`open_space`/`open_group`/`open_view`) plus
brain actions and local commands (`buka thread X`, `buka tugas`, …)
move the app UI by voice/chat.

See `.env.example`. If the key is missing or the model is explicitly
empty, session start fails cleanly with `relay_belum_siap` and the
client stays on Simulasi.

## Run locally

```bash
cd luma-relay
bun test                       # unit tests (origin, state machine, turns, Live parsing, …)
bun run scripts/smoke-test.ts  # end-to-end smoke test with the mock upstream

# Run the relay itself with the scripted mock Live exchange:
ALLOWED_ORIGINS=https://luma.example UPSTREAM=mock bun run src/main.ts
```

The mock upstream scripts a full exchange as chunks arrive: Anda
interim → final, Luma interim + 24 kHz audio frames, a barge-in
(`interrupted`), then Luma final + audio + `turn.complete`. Local
tests only — never production.

## Deploy (halotec, Docker — primary path)

1. Copy this directory to the server (e.g. `/opt/luma-relay`).
2. Create the host env file — secrets live here, mode 600, never in
   the image or the compose file:

   ```bash
   cp .env.example luma-relay.env
   chmod 600 luma-relay.env
   # Edit ON THE SERVER: real ALLOWED_ORIGINS, UPSTREAM=gemini,
   # GEMINI_API_KEY pasted directly there — never through chat,
   # the repo, or the client bundle.
   ```
3. Build and start, baking the exact commit into the image so
   `/healthz` + `/readyz` report it as `buildSha` (omitting
   `LUMA_BUILD_SHA` reports `"unknown"` — never a stale runtime
   env value; do not set it in `luma-relay.env`):

   ```bash
   LUMA_BUILD_SHA="$(git rev-parse HEAD)" docker compose up -d --build
   docker compose ps
   # Verify BOTH endpoints report the full expected SHA:
   git rev-parse HEAD
   curl -s http://127.0.0.1:8787/healthz
   curl -s http://127.0.0.1:8787/readyz
   ```
4. Smoke-test against the container. First with `UPSTREAM=mock` in the
   env file (scripted exchange, no Google call, no key needed):

   ```bash
   RELAY_WS_URL=ws://127.0.0.1:8787/ws RELAY_ORIGIN=https://luma.example \
     bun run scripts/smoke-test.ts
   ```

   (`RELAY_ORIGIN` must be one of the `ALLOWED_ORIGINS` values.) Then
   set `UPSTREAM=gemini` + the real key in the env file and
   `docker compose up -d` again for the real-endpoint check.
5. **TLS reverse proxy for `wss://`.** Compose publishes the relay on
   `127.0.0.1:8787` only; terminate TLS in front of it
   (Caddy/nginx/Traefik) and proxy WebSocket upgrades to
   `127.0.0.1:8787`, e.g. Caddy:

   ```
   relay.example.com {
       reverse_proxy 127.0.0.1:8787
   }
   ```

   Then point the app server's `LUMA_RELAY_WS_URL` at
   `wss://relay.example.com/ws` so `transcriptionStatus` can return
   `{relayConfigured:true, relayUrl:"wss://…", mode:"live", label:"Terhubung"}`.
   Plain `ws://` is only acceptable for `localhost` development.

The image (`Dockerfile`, pinned `oven/bun:1.5.0-alpine`) copies only
`package.json` + `src/`, runs as the non-root `bun` user, exposes
8787, and healthchecks `GET /healthz`. Compose adds
`restart: unless-stopped`, a read-only filesystem with `tmpfs /tmp`,
`cap_drop: ALL`, and `no-new-privileges`.

### Alternative: systemd (no Docker)

1. Copy this directory to the server, e.g. `/opt/luma-relay`
   (`src/`, `package.json` are enough at runtime).
2. Create the service user and env file:

   ```bash
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin luma-relay
   sudo mkdir -p /etc/luma-relay
   sudo cp .env.example /etc/luma-relay/luma-relay.env
   sudo chmod 600 /etc/luma-relay/luma-relay.env
   sudo chown root:luma-relay /etc/luma-relay/luma-relay.env
   # Edit the env file on the server (same rules as above).
   ```
3. Install and enable the unit (check the `bun` path in `ExecStart`
   with `which bun` first):

   ```bash
   sudo cp luma-relay.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now luma-relay
   systemctl status luma-relay
   curl -s http://127.0.0.1:8787/healthz
   ```
4. Same TLS reverse-proxy step as Docker above.

## Security notes

- `GEMINI_API_KEY` lives only in the relay's server environment
  (mode-600 host env file). It is never logged, never sent to the
  client, never baked into the Docker image, and no key literal exists
  in this codebase.
- Origin allowlist is exact-match with no wildcards; an empty allowlist
  rejects every connection. Keep it to the real Luma origins only.
- The client must take the relay URL only from the app server — **no
  localStorage URL override** (removed in Task 6; keep it removed).
  Client-side URL validation accepts `wss://` anywhere and `ws://` only
  for localhost.
- If the relay is unreachable or the mic is denied, the client falls
  back to the Simulasi engine; this relay returning `relay_belum_siap`
  or `koneksi_terputus` is a normal, handled path, not a crash.

## What remains to verify (real Google endpoint)

The Gemini connector (`src/gemini-upstream.ts`) implements the full
Live session shape — setup (`responseModalities:["AUDIO"]`, input +
output transcription, Bahasa Indonesia system instruction, optional
voice), `realtimeInput` PCM16 16 kHz audio, and parsing of input/output
transcription, model audio parts (PCM16 24 kHz), interruption,
turn-complete, GoAway, and session-resumption updates — all unit-tested
as pure functions against the mock. It has **not** been verified
against the real Google endpoint; no network call to Google has been
made from this code. On first real connection, confirm:

- **Endpoint URL** (`GEMINI_UPSTREAM_URL` default) and **auth
  transport** (API-key header vs. ephemeral token),
- **model availability** for the account/region (`gemini-3.8-live`
  default; `gemini-4-live` preview via env),
- setup-message acceptance (modalities / transcription flags / voice
  name / language pinning),
- interim/final transcription semantics and audio chunking/rate,
- interruption + turn-complete signalling in practice,
- **session resumption** — the [Live WebSocket API reference](https://ai.google.dev/api/live)
  documents `setup.sessionResumption: {}` to opt in, `newHandle` in
  resumable updates, and `setup.sessionResumption.handle` to reconnect.
  The relay tests this against a local mock. Verify on a real call past
  10 minutes that context, audio, transcription, and tools survive GoAway.
  Context window compression stays off: it changes retained context and
  is separate from reconnecting the socket. Existing voice limits still apply.
- then run the E2E scenarios: Terhubung → Anda/Luma interim/final +
  spoken reply → barge-in flush → Koneksi terputus / fallback Simulasi
  → transcript card persists across reload.

The Docker image build is likewise unverified until it is built on
halotec (no Docker in the authoring VM); the compose file and
Dockerfile are syntax-checked only.
