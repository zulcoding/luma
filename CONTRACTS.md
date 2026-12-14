# Luma Agent Contracts (design, 2026-12-12)

Approved direction: Pi agent spawn + workspace control (Gemini review
2026-12-12). Build order: 1 Pi in Docker, 2 /api/agent, 3 extended
luma-action + snapshot + conflicts + confirm/undo + voice hook,
4 access gate, 5 full E2E. Task C (AI Studio sync) after.

Gemini hardening notes folded in (2026-12-12): cookie HttpOnly;
Secure; SameSite=Lax; Path=/; timingSafeEqual; rate-limit IP from
trusted Traefik proxy only; POST /api/logout + GET /api/auth/status;
ws validates Origin+cookie together; SSE keepalive 15-20s + event
ids, GET recovery incl. pendingActions; tmpfs size=128m
rw,nosuid,nodev; output filter rejects symlink/traversal;
delete_group (destructive if non-empty); reorganize ops reuse
single-action types/validator/undo.
DECISION (Rizky 2026-12-12): action round-trip mid-run via
POST /api/agent/:id/action-result {requestId, ok, entityId?,
summary, reason?, data?}; Pi waits max 60s per action result,
timeout -> action failed reason="timeout", Pi continues/reports.
Read actions return data (search hits, summary, transcript).

## 1. Access gate (Step 4, required before agent live)

- `POST /api/login {password}` -> sets HttpOnly cookie `luma_session`
  (random 32-byte token, server-side session map, 7-day expiry).
  Password from env `LUMA_ACCESS_PASSWORD` (mode-600 env file).
  Rate limit: 5 attempts / 15 min / IP, then 429.
- `/api/chat`, `/api/agent*`, `/ws` require valid session cookie
  (WS: cookie on upgrade request). Origin allowlist still applies.
- `POST /api/logout` clears session. `GET /api/session` -> {ok}.
- Unauthenticated API call -> 401 {error:"belum_login"}.
  E2E must include unauthenticated rejection test.
- FAIL-CLOSED (P1-01): missing `LUMA_ACCESS_PASSWORD` denies all
  guarded routes (healthz gate:"not_configured", login 503, startup
  warning). `LUMA_GATE_DISABLED=1` opens the gate (healthz
  gate:"disabled") ONLY on a loopback bind AND with
  NODE_ENV=development/test (both required); otherwise it is
  ignored with a startup warning and the gate stays fail-closed.

## 2. /api/agent (Step 2)

All JSON, session required. One Pi process per task, max 4 concurrent
by default (env AGENT_MAX_CONCURRENT, clamp 1-16), FIFO queue beyond
that (status "antre", env AGENT_MAX_QUEUED default 32), max runtime
600s per run, output cap 64 KiB retained log tail. Queued agents
start automatically when a slot frees; Stop works for queued too.

- `POST /api/agent {task, brief?, snapshot?}`
  -> 202 {agentId, status:"berjalan"|"antre", queuePosition?}
  | 429 {error:"agent_antre_penuh"} (queue cap only)
- `GET /api/agent` -> {agents:[...live+recent], agentsActive,
  agentsQueued, agentsMaxConcurrent} (Tab Tugas agent list)
  `task`: user-facing title (<=120 chars). `brief`: scoped instruction
  for Pi (goal, constraints, expected output; <=4000 chars).
  `snapshot`: compact workspace index (section 4), optional.
- `GET /api/agent/:id` -> {agentId, task, brief, status, createdAt,
  queuedAt?, startedAt, endedAt?, queuePosition?, logTail, result?,
  error?, files, pendingActions}
  status: antre|menunggu|berjalan|selesai|gagal|dihentikan.
- `GET /healthz` also reports agentsActive (berjalan), agentsQueued
  (antre), agentsMaxConcurrent, telemetry summary.
- `GET /api/metrics` (login): counters only — sessions/reconnects,
  voice idle/max closes, queue-wait + turn-latency p95, errorsByCode.
- Voice guardrails: `LUMA_VOICE_IDLE_MS` (120s) / `LUMA_VOICE_MAX_MS`
  (15m) close with `sesi_idle` / `sesi_batas_waktu`.
- Agent recovery: `AGENT_STUCK_MS` watchdog kills silent berjalan
  agents (`agent_macet`, pending client action exempt); shutdown
  kills all process groups; startup orphan-dir cleanup never
  signals by numeric pid (check/kill pid-reuse race, no pidfd
  binding): a dir is removed only when the marker provenance
  (boot_id + pid-namespace inode) matches this process and owner
  and agent are each proven dead — /proc identity verified absent
  or present with a different starttime (pid reused). Same
  pid+starttime with changed cmdline/uid is the same process
  (exec/setuid), not reuse. Provenance mismatch/unknown, unknown
  (unreadable/unparseable) identity, or a verified-live orphan
  agent keeps the dir for a later
  startup, the orphan exiting via RPC stdin EOF/timeouts.
- `GET /api/agent/:id/events` -> SSE stream of
  {type:"log", line} | {type:"status", status} |
  {type:"action", action} | {type:"done", result} .
  Client subtask card + Tab Tugas subscribe; polling GET is fallback.
- `POST /api/agent/:id/stop` -> kills process group, status
  dihen­tikan, {ok:true}. Idempotent.
- Pi environment: HOME/XDG_CONFIG_HOME/XDG_CACHE_HOME/TMPDIR under
  per-task tmpfs `/tmp/luma-agent-<id>` (wiped on finish), cwd there.
  Provider: 9Router internal http://9router:20128/v1, model
  glm/glm-5.3-flash, key env NINEROUTER_API_KEY only. No other env
  secrets passed (explicit allowlist). Process group kill on
  stop/timeout/error; no zombies.
- Tool hardening (P1-02): Pi runs `--tools read,write,edit`
  allowlist (no bash; verified on pinned pi 0.73.1), cwd = per-task
  tmp work dir only, env allowlist above, host paths stripped from
  brief/snapshot/action-result prompts.
- OS isolation (best-effort, probed once): unshare mount+pid
  namespace when allowed — only work/+home/ bind-mounted into a
  private tmpfs /tmp, /app+/home+/root hidden, /proc remounted,
  system dirs read-only, setpriv drops all capabilities +
  no-new-privs before Pi exec (root parent also setuids nobody
  65534; non-root parent maps container user to inner root for
  mount setup, caps dropped before Pi). Network namespace is NOT
  unshared (Pi needs 9Router). Fallback when unshare is denied
  (Docker seccomp / nested userns): root parent spawns Pi as
  nobody uid/gid (still isolation). Non-root container user
  cannot setuid, so same-user mode is DEGRADED and FAIL-CLOSED
  by default (AGENT_REQUIRE_ISOLATION=1): spawn refused with
  isolasi_os_tidak_tersedia unless operator explicitly opts in
  via LUMA_AGENT_ALLOW_DEGRADED=1 (docker-compose.yml carries
  that opt-in with a warning; remove it to fail closed in
  production). RESIDUAL RISK in degraded mode: file tools
  can reach absolute paths readable by the container user.
  Containment is also the container: non-root, read-only rootfs,
  tmpfs, cap_drop ALL, no host mounts. Pi output is untrusted;
  destructive actions still need user confirmation.
- Result: Pi final message text (<=8000 chars) + optional files
  (name + text content <=32 KiB each, max 5) for Studio attach.

## 3. luma-action contract (Step 3)

Brain/Pi/voice emit actions; client handler validates + executes
against luma_state_v1. Inline form (brain): fenced block
`luma-action` + JSON. Agent form: SSE {type:"action"} events, or
action blocks in Pi output parsed by server and forwarded.

Envelope (every action):
{
  "action": string,          // from list below
  "requestId": string,       // uuid; dedup/idempotency, client keeps
                             // last 200 processed ids
  "actor": "glm"|"pi"|"voice",
  "params": { ... },         // per action
  "baseRevision": number?    // entity revision actor saw (conflicts)
}
Result (client -> thread log / agent feedback):
{ "requestId", "ok": bool, "entityId"?, "summary": string,
  "reason"?: string }        // reason when ok=false (not_found,
                             // conflict, denied, invalid)

Entity matching: prefer *Id params; name fallback = exact then
case-insensitive unique match; ambiguous name -> ok=false
reason="ambiguous" with candidates in summary.

Actions:
- create_thread {title, spaceId?|spaceName?, groupId?|groupName?,
  firstMessage?}
- rename_thread {threadId?|threadName?, title}  (default: active)
- pin_thread {threadId?|threadName?, pinned: bool}
- move_thread {threadId?|threadName?, groupId?|groupName?|null,
  spaceId?|spaceName?}
- reply_thread {threadId?|threadName?, text}  // non-active thread
- delete_thread {threadId?|threadName?}        // DESTRUCTIVE
- create_group {name, spaceId?|spaceName?}
- rename_group {groupId?|groupName?, name}
- create_space {name}
- rename_space {spaceId?|spaceName?, name}
- delete_space {spaceId?|spaceName?}          // DESTRUCTIVE
- reorganize_workspace {ops: [action, ...]}   // explicit sequence;
  // >5 ops or any delete inside = DESTRUCTIVE (confirm once,
  // impact summary lists all ops)
- create_task {title, steps: [{title, detail?}]}
- update_task {taskId, stepIndex?, status:
  menunggu|berjalan|selesai|gagal|dihentikan, progress?: 0..100}
- cancel_task {taskId}
- create_studio_item {kind:"doc"|"slides"|"visual", title, body}
- edit_studio_item {itemId, patch: {title?, body?}}
- search_workspace {query}        // read-only
- summarize_thread {threadId?|threadName?}  // read-only
- read_transcript {threadId?|threadName?}   // read-only
- spawn_agent {task, brief}       // brain -> /api/agent (section 2)
- open_thread {threadId?|threadName?}  // NAVIGATE: switch thread+space, view chat
- open_space {spaceId?|spaceName?}     // NAVIGATE: switch space, view riwayat
- open_group {groupId?|groupName?}     // NAVIGATE: space+riwayat, group uncollapsed
- open_view {view:chat|riwayat|tugas|pengaturan|studio}  // NAVIGATE;
  // studio opens the drawer, prefs.view unchanged. No undo toast.

Safety tiers:
- DESTRUCTIVE: delete_thread, delete_space, reorganize >5 ops or
  containing delete. Requires tap-to-confirm card with impact
  summary (what, how many messages/threads affected). Voice-origin
  destructive still requires the card. Denied -> result ok=false
  reason="denied".
- Non-destructive: execute immediately + undo toast (10s) restoring
  before-content of affected entities; rev/_fieldRev advance
  monotonically beyond before/after/current (undo is a new
  revision, never a rewind to a recycled rev). Guarded:
  entities edited since are skipped (user value kept), and a
  created entity is never removed while a surviving thread/group/
  prefs still references it — undo never leaves orphan
  group/thread/space references.
- Read-only: no toast, result returned to actor/thread.
- Agent mutates only via this handler; no direct state access.

Conflicts:
- Each thread/group/space/task/studio item carries `rev` (int,
  incremented on every mutation) + `updatedAt`.
- Action with baseRevision != current rev: if params still apply
  cleanly (e.g. rename vs pin), apply + note in summary; if same
  field changed by user meanwhile, ok=false reason="conflict",
  report to user, never silently overwrite.
- User input and Stop always win over agent actions.

## 4. Workspace snapshot (compact index)

Sent in spawn_agent brief / POST /api/agent. Never raw state,
never Temporary Chat, never message bodies.
{
  "spaces": [{"id","name"}],
  "groups": [{"id","name","spaceId"}],
  "threads": [{"id","title","spaceId","groupId","pinned","rev",
               "updatedAt","messageCount"}],
  "activeTasks": [{"id","title","statusSummary"}],
  "studio": [{"id","kind","title"}],
  "activeThreadId": string
}
Detail pulled via read actions (search/summarize/read_transcript)
only when needed.

## 5. Voice hook

Gemini Live tool/function or transcript command parsing emits same
envelope with actor="voice". Destructive -> confirm card (section 3).
Spoken feedback = action result summary, short.

## 6. E2E acceptance (Step 5)

1. Login gate: unauthenticated /api/chat + /api/agent -> 401;
   wrong password rate-limited; login -> works.
2. Chat: "buatkan thread Rencana Liburan lalu pindahkan ke grup
   Pribadi" -> create+move executed, undo toast restores.
3. Destructive: "hapus thread X" -> confirm card; deny = no change;
   confirm = deleted.
4. Agent: spawn real Pi task -> subtask Berjalan with live log ->
   Selesai, result in thread, file attached to Studio.
5. Stop mid-agent -> process group dead, status Dihentikan, tmpfs
   wiped.
6. Conflict: user renames thread while agent acts on old rev ->
   conflict reported, user value kept.
7. Voice: spoken rename executes; spoken delete shows confirm card.

## Implementation status (Step 1, local, 2026-12-12)

Built locally, NOT deployed: src/auth.ts (gate), src/agent.ts
(AgentManager + Pi RPC runner + mock runner), /api/agent routes +
guards in src/server.ts, login UI + spawn_agent client in
src/app-page.ts, Pi 0.73.1 pinned in Dockerfile (apk nodejs/npm),
compose tmpfs /tmp:size=128m,rw,nosuid,nodev. Tests 33 pass
(27 existing + 6 gate/agent), scripts/smoke-agent.ts SMOKE PASS.
Real Pi binary verified locally: RPC prompt accepted, clean
provider_error failure (9router only reachable on Docker network).
Docker image build NOT verified (no Docker in dev VM).
Before halotec deploy: set LUMA_ACCESS_PASSWORD in env file
(agent spawn returns 503 until gate configured; chat/voice keep
working ungated), rebuild image, E2E per section 6.
Client Pi-action execution currently: search_workspace,
create_thread, rename_thread; destructive denied (confirm card is
Step 3 scope with full action set).

## Voice task execution (local, 2026-12-12, NOT deployed)

Gemini Live function calling so voice can DO tasks, not only chat:
setup declares tools spawn_agent {task,brief}, create_thread
{title}, rename_thread {title} + tool guidance appended to system
instruction (greeting unchanged). gemini-upstream parses
toolCall.functionCalls + toolCallCancellation (log/callback, no
crash), sends toolResponse {functionResponses:[{id,name,response}]},
UpstreamSession.sendText injects clientContent turns (queued until
setupComplete; mock no-op).
Server handleVoiceToolCall: spawn_agent -> AgentManager (same
max-2; gate must be configured else Indonesian failure; full ->
"penuh" result), immediate {status:"dimulai",agentId} tool result,
WS agent.started/agent.done to client, agent result injected via
sendText for spoken report only while call active. create/rename
thread forwarded as WS action {actor:"voice",requestId}, await
client action.result 15 s cap. Client: subtask Berjalan->terminal
+ result in call thread + Tab Tugas entry, 5 s poll fallback if
call ends first, voice actions via shared executeWorkspaceAction
(rename targets call thread).
Tests: test/voice-tools.test.ts (setup tools, toolCall/cancel
parsing, toolResponse shape, action.result protocol, server
integration with mock Pi: spawn->started/done+injection,
create_thread round-trip, gate-off refusal, unknown tool). Suite
44 pass incl. client-syntax; smoke-agent SMOKE PASS.
NOT verified: real Gemini emitting toolCall / accepting
toolResponse — only provable in post-deploy E2E (call Luma, ask
her to do a task, confirm spoken start + subtask + spoken result;
ask create/rename thread by voice). Deploy: sync src/, rebuild,
recreate, Traefik wait, visual UI confirm, then voice E2E.

## Step 3 workspace actions (local, 2026-12-12, NOT deployed)

Full luma-action set implemented. Pure executor src/action-core.ts
(ACTION_CORE_JS embedded verbatim into the client, unit-tested by
evaluation): pin/unpin/move/reply/delete thread, create/rename/
delete group (destructive only when non-empty), create/rename/
delete space, create/update/cancel task, create/edit studio doc +
item (doc/slides/visual), search/summarize/read_transcript,
reorganize_workspace ops. Envelope requestId idempotency (ledger
last 200 in state, denied results stay denied on replay), actor
glm|pi|voice|user, baseRevision optimistic conflict via per-entity
rev + _fieldRev (same-field stale = conflict, user value kept;
different field applies). ID matching + exact/case-insensitive
unique name fallback, ambiguous -> reason ambiguous.
Client wrapper: destructive -> confirm card with impact counts
(queued, modal z-100 above call overlay), non-destructive -> undo
toast 8 s restoring before-content with monotonic rev advance
(ledger preserved across
undo). Brain prompt lists full set; client executes via same
executor. Voice tools added: pin_thread, unpin_thread,
delete_thread (confirm card; client sends action.pending, server
extends tool deadline to 120 s, denied spoken), search_workspace
(data returned), create_task. Pi prompt lists full set incl.
destructive-confirm + baseRevision; Pi destructive also confirm
card via same client path. Snapshot now carries rev for
spaces/groups/tasks/studio too. Thread row-action icons: 30px hit
target, higher-contrast --icon token dark+light.
Tests: 66 pass (44 existing + 20 action-core + 2 voice), client-
syntax green, bun build --target bun ok, smoke-agent SMOKE PASS,
local boot healthz + GET / 200 with confirm card code present.
NOT verified: real Gemini emitting new tools, browser visual of
confirm card/undo toast/icon contrast, brain emitting full-set
actions. Deploy: sync src/, rebuild, recreate, Traefik wait,
visual UI confirm (desktop+mobile, dark+light), then E2E section 6
items 2/3/6/7 + voice pin/search/create_task/delete-confirm.

## Parallel agents + visible subtasks + voice navigation (local, 2026-12-12, NOT deployed/pushed)

Rizky 13:18 WIB: agents run in parallel, visible subtasks like
Muse, Luma navigates its own app by voice. Workflow: Gemini
mailbox review BEFORE push/deploy, then Rizky approval.

- AgentManager: max concurrent 2 -> 4 (env AGENT_MAX_CONCURRENT,
  clamp 1-16); FIFO queue status "antre" (env AGENT_MAX_QUEUED
  default 32, 429 agent_antre_penuh only at cap); queued auto-start
  on finish/stop; Stop queued removes from FIFO, never starts;
  600 s cap per run unchanged; gate still required. POST returns
  status berjalan|antre + queuePosition; GET /api/agent list;
  healthz agentsActive/agentsQueued/agentsMaxConcurrent; agent view
  carries brief/createdAt/queuedAt/queuePosition; finished records
  pruned to last 100.
- Client: liveAgents registry (SSE per agent + 2.5 s GET /api/agent
  poll/discovery; only owned agents execute Pi action round-trips).
  Tab Tugas "Agen langsung": every running/queued/recent agent with
  status, elapsed (1 s tick in Tugas), queue position, last log
  lines, expandable full log tail + brief + result/error/files,
  per-agent Stop, Buka thread. Chat subtask cards show live
  status/elapsed/position, log detail, "Lihat di Tugas" + Stop.
  Bottom-nav Tugas badge counts live agents (linked tasks not
  double-counted). Composer frees after spawn (generatingJobs per
  message) so parallel spawns from chat do not stall each other.
- Voice navigation: Gemini Live tools open_thread{threadName},
  open_space{spaceName}, open_group{groupName},
  open_view{view enum} forwarded WS action actor=voice, summary
  spoken. Brain actions + Pi prompt list same set. Local commands:
  buka thread/space/grup X, buka chat|riwayat|tugas|pengaturan|studio.
  Action-core tier "navigate" (prefs-only, no undo); client side
  effects: studio drawer open/close, group uncollapse, mobile
  sidebar close, bottom-nav sync via render, scroll on chat.
- Tests: 83 pass (74 existing + queue FIFO/cap/stop-queued/auto-start,
  server queue+healthz+list, navigation core, voice nav forwarding,
  client markers). bun build --target bun ok.
NOT verified: real Gemini emitting navigation tools / parallel
voice spawns, browser visual of Agen langsung list + subtask cards
(desktop+mobile), elapsed tick rendering. Deploy only after Gemini
mailbox review + Rizky approval; then visual UI/UX confirm
(desktop+mobile, dark+light): spawn 2+ agents, queue a 5th (or set
AGENT_MAX_CONCURRENT=2 temporarily), Tugas list live logs + Stop
queued, chat card link, voice "buka tugas" / "buka thread X".
