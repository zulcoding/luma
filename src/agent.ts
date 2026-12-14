/**
 * Pi agent spawn (CONTRACTS.md section 2 + round-trip decision).
 *
 * One child process per task, max 4 concurrent by default
 * (AGENT_MAX_CONCURRENT), FIFO queue beyond that (status "antre",
 * AGENT_MAX_QUEUED cap), 600 s cap per run, 64 KiB retained log
 * tail. Runner is behind an interface:
 *  - PiRunner: `pi --mode rpc` (JSONL stdin/stdout), provider 9Router
 *    via per-task models.json whose apiKey is the env-var NAME
 *    "NINEROUTER_API_KEY" (pi resolves it; key never written to disk).
 *  - MockRunner: scripts/mock-pi.ts, same JSONL shape, for local
 *    smoke/tests (AGENT_RUNNER=mock). Never use in production.
 *
 * Action round-trip: luma-action blocks in agent output are parsed,
 * forwarded to the client as SSE {type:"action"} events, and the
 * client result (POST /api/agent/:id/action-result) is fed back to
 * the agent as a follow-up prompt. 60 s wait cap per action; on
 * timeout the agent is told the action failed (reason "timeout").
 *
 * Isolation: per-task dir /tmp/luma-agent-<id> (compose tmpfs
 * size=512m,rw,nosuid,nodev) holding home/ (HOME, XDG_*), tmp/
 * (TMPDIR) and work/ (cwd). Env allowlist only: PATH, HOME/XDG/TMPDIR,
 * NINEROUTER_API_KEY, BRAIN_BASE_URL, BRAIN_MODEL — never
 * GEMINI_API_KEY or LUMA_ACCESS_PASSWORD. Detached spawn so Stop /
 * timeout kills the whole process group. Task dir wiped on finish;
 * output files collected first (regular files in work/, symlink /
 * traversal rejected, max 5 x 32 KiB).
 *
 * Tool hardening (P1-02): Pi runs with --tools read,write,edit
 * allowlist (verified supported by pinned pi 0.73.1) — NO bash.
 * Host paths are stripped from brief/snapshot before prompting.
 *
 * OS isolation (probed once at first spawn; FAIL-CLOSED by
 * default, AGENT_REQUIRE_ISOLATION=1):
 *  1. unshare mount+pid namespace when the kernel/container allows
 *     it: only work/ (cwd) and home/ are bind-mounted into a fresh
 *     private tmpfs /tmp, /app + /home + /root are hidden under
 *     tmpfs, /proc is remounted for the pid namespace (tmpfs if
 *     that is masked), system dirs are bind-remounted read-only,
 *     then setpriv drops all capabilities + no-new-privs before
 *     exec'ing Pi. Network namespace is NOT unshared: Pi needs
 *     9Router. Non-root parent uses a user namespace mapping the
 *     container user to inner root for mount setup (caps dropped
 *     before Pi runs, so Pi cannot remount/unhide); root parent
 *     additionally setuids to nobody (65534) inside.
 *  2. Fallback when unshare is unavailable (e.g. Docker default
 *     seccomp / nested-userns restrictions — verified locally that
 *     unprivileged uid_map writes can be denied): root parent
 *     spawns Pi directly as nobody uid/gid with task dirs chowned
 *     (that still counts as isolation). Non-root parent
 *     (production container user "bun") cannot setuid, so the
 *     only fallback is same-user ("current-user", degraded):
 *     spawn is REFUSED (fail-closed) unless the operator
 *     explicitly opts in with LUMA_AGENT_ALLOW_DEGRADED=1 (or
 *     AGENT_REQUIRE_ISOLATION=0). docker-compose.yml carries that
 *     opt-in explicitly with a warning; remove it to fail closed
 *     in production (Pi spawns then fail until unshare works).
 *  Container mitigations always apply: non-root, read-only rootfs,
 *  tmpfs /tmp, cap_drop ALL, no-new-privileges, no host mounts,
 *  env allowlist. RESIDUAL RISK in fallback mode: read/write/edit
 *  can reach absolute paths readable by the container user.
 *  Treat Pi output as untrusted; destructive workspace actions
 *  still need user confirm.
 */

import {
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Pi tool allowlist: file tools only, never bash/shell (P1-02). */
export const PI_TOOL_ALLOWLIST = "read,write,edit";

/** Strip host filesystem paths from text sent to Pi (P1-02). */
export function stripHostPaths(text: string): string {
  return text
    .replace(
      /(?:\/(?:home|root|tmp|var|etc|usr|opt|proc|sys|mnt|srv|Users))(?:\/[\w.@%+=:,~-]+)+/g,
      "[path]",
    )
    .replace(/~\/[\w.@%+=:,~/-]*/g, "[path]")
    .replace(/[A-Za-z]:\\[\w.@%+=:,~\\-]+/g, "[path]");
}
import { randomUUID } from "node:crypto";

/** Identity of this relay process instance (Dot PR#5 P1). Stable
 * across restarts only if operator sets LUMA_INSTANCE_ID; otherwise
 * per-process. Written into every agent dir marker so startup
 * cleanup can prove ownership and detect a still-active owner. */
export const RELAY_INSTANCE_ID =
  process.env.LUMA_INSTANCE_ID?.trim() || randomUUID();

export interface ProcIdentity { cmdline: string; startTime: string; uid: number }

/**
 * /proc identity lookup, three-way (Dot PR#5 88):
 * - "present": identity fully read and parsed. Comparing it with a
 *   marker proves match or mismatch (pid reused by another process).
 * - "absent": procRoot exists but the pid entry does not — the
 *   process is verified gone.
 * - "unknown": entry exists (or procRoot itself is missing) but
 *   identity is unreadable/unparseable (permissions, hidepid, race
 *   mid-read, malformed fields, empty cmdline). Unknown proves
 *   nothing: callers must not signal and must not delete.
 */
export type ProcIdentityResult =
  | { kind: "present"; identity: ProcIdentity }
  | { kind: "absent" }
  | { kind: "unknown" };

export function readProcIdentityResult(
  pid: number,
  procRoot = "/proc",
): ProcIdentityResult {
  let stat: string;
  try {
    stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      // Absent only if /proc itself is there; a missing procRoot
      // (non-Linux, bad mount) is unknown, not proof of death.
      try { lstatSync(procRoot); return { kind: "absent" }; }
      catch { return { kind: "unknown" }; }
    }
    return { kind: "unknown" };
  }
  const close = stat.lastIndexOf(")");
  if (close < 0) return { kind: "unknown" };
  const fields = stat.slice(close + 2).split(" ");
  const startTime = fields[19]; // field 22 overall
  if (!startTime || !/^\d+$/.test(startTime)) return { kind: "unknown" };
  let status: string;
  let cmdline: string;
  try {
    status = readFileSync(join(procRoot, String(pid), "status"), "utf8");
    cmdline = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8")
      .split("\0").filter(Boolean).join(" ");
  } catch { return { kind: "unknown" }; }
  const uid = Number(/^Uid:\s*(\d+)/m.exec(status)?.[1]);
  if (!Number.isInteger(uid) || !cmdline) return { kind: "unknown" };
  return { kind: "present", identity: { cmdline, startTime, uid } };
}

/** Identity when present and parseable, else null. */
export function readProcIdentity(pid: number, procRoot = "/proc"): ProcIdentity | null {
  const result = readProcIdentityResult(pid, procRoot);
  return result.kind === "present" ? result.identity : null;
}

/**
 * Provenance of the pid/starttime numbers in a marker (Dot PR#5 89):
 * starttime is only comparable within one boot, and a pid is only
 * comparable within one pid namespace. The marker therefore records
 * the boot_id (/proc/sys/kernel/random/boot_id) and the pid
 * namespace inode (/proc/self/ns/pid -> "pid:[<inode>]") of the
 * relay that wrote it. Null = unknown (unreadable/unparseable):
 * cleanup must skip, never guess.
 */
export interface ProcProvenance { bootId: string; pidNsInode: string }

export function readProcProvenance(procRoot = "/proc"): ProcProvenance | null {
  try {
    const bootId = readFileSync(
      join(procRoot, "sys", "kernel", "random", "boot_id"), "utf8",
    ).trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bootId)) {
      return null;
    }
    const ns = readlinkSync(join(procRoot, "self", "ns", "pid"));
    const pidNsInode = /^pid:\[(\d+)\]$/.exec(ns)?.[1];
    if (!pidNsInode) return null;
    return { bootId, pidNsInode };
  } catch { return null; }
}

export interface AgentDirMarker {
  v: 1; instanceId: string;
  ownerPid: number; ownerStartTime: string; ownerUid: number;
  /** Provenance of ownerPid/ownerStartTime (Dot 89). Absent on
   *  markers written before this field existed: cleanup skips
   *  those (provenance unknown), it does not delete. */
  bootId?: string; pidNsInode?: string;
  agentPid?: number; agentStartTime?: string; agentUid?: number;
  agentCmdline?: string;
}

export function writeAgentDirMarker(
  dir: string,
  agentPid?: number,
  procRoot = "/proc",
): void {
  try {
    const self = readProcIdentity(process.pid, procRoot);
    const agent = agentPid ? readProcIdentity(agentPid, procRoot) : null;
    const provenance = readProcProvenance(procRoot);
    const marker: AgentDirMarker = {
      v: 1, instanceId: RELAY_INSTANCE_ID,
      ownerPid: process.pid,
      ownerStartTime: self?.startTime ?? "",
      ownerUid: self?.uid ?? (typeof process.getuid === "function" ? process.getuid() : -1),
      ...(provenance ? { bootId: provenance.bootId, pidNsInode: provenance.pidNsInode } : {}),
      ...(agentPid ? { agentPid } : {}),
      ...(agent ? { agentStartTime: agent.startTime, agentUid: agent.uid, agentCmdline: agent.cmdline } : {}),
    };
    writeFileSync(join(dir, "owner.json"), JSON.stringify(marker), { mode: 0o600 });
  } catch {}
}

/** nobody uid/gid used for Pi when the parent can drop privileges. */
export const PI_NOBODY_UID = 65534;
export const PI_NOBODY_GID = 65534;

export type PiIsolationMode =
  | "unshare-root"
  | "unshare-user"
  | "uid-drop"
  | "current-user";

export interface PiSpawnPlan {
  mode: PiIsolationMode;
  command: string;
  args: string[];
  uid?: number;
  gid?: number;
}

/**
 * Env allowlist for Pi: PATH, per-task HOME/XDG/TMPDIR, brain
 * endpoint/model, and the 9Router key. Never GEMINI_API_KEY or
 * LUMA_ACCESS_PASSWORD, whatever the parent env holds.
 */
export function buildPiEnv(input: {
  home: string;
  tmp: string;
  baseUrl: string;
  model: string;
  path?: string;
  nineRouterKey?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: input.path ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: input.home,
    XDG_CONFIG_HOME: join(input.home, ".config"),
    XDG_CACHE_HOME: join(input.home, ".cache"),
    TMPDIR: input.tmp,
    BRAIN_BASE_URL: input.baseUrl,
    BRAIN_MODEL: input.model,
  };
  if (input.nineRouterKey) env.NINEROUTER_API_KEY = input.nineRouterKey;
  return env;
}

/**
 * In-namespace setup (positional: work home piBin piArgs...).
 * Binds only work+home into a private tmpfs /tmp, hides app/home/
 * root, remounts proc for the pid ns, system dirs read-only, then
 * drops capabilities. Every mount is best-effort; if the binds
 * fail Pi still runs in the pid/mount namespace with cap drop.
 * No network namespace: Pi must reach 9Router.
 */
export const PI_ISOLATION_SCRIPT = [
  'work=$1; home=$2; pi=$3; shift 3',
  "mount --make-rprivate / 2>/dev/null",
  'if mount --bind "$work" /mnt 2>/dev/null && ' +
    'mount --bind "$home" /media 2>/dev/null; then',
  // mode=755 so nobody (root mode) can traverse to its 0700 binds;
  // the tmpfs itself is private to this mount namespace.
  "mount -t tmpfs -o mode=755 tmpfs /tmp 2>/dev/null",
  "mkdir -p /tmp/work /tmp/home /tmp/tmp",
  "chmod 700 /tmp/tmp 2>/dev/null; " +
    `chown ${PI_NOBODY_UID}:${PI_NOBODY_GID} /tmp/tmp 2>/dev/null`,
  "mount --bind /mnt /tmp/work 2>/dev/null",
  "mount --bind /media /tmp/home 2>/dev/null",
  "mount -t tmpfs tmpfs /app 2>/dev/null",
  "mount -t tmpfs tmpfs /home 2>/dev/null",
  "mount -t tmpfs tmpfs /root 2>/dev/null",
  "mount -t proc proc /proc 2>/dev/null || " +
    "mount -t tmpfs tmpfs /proc 2>/dev/null",
  'for d in /usr /etc /var /opt /sys; do mount --bind "$d" "$d" ' +
    '2>/dev/null; mount -o remount,ro,bind "$d" 2>/dev/null; done',
  "HOME=/tmp/home; XDG_CONFIG_HOME=/tmp/home/.config; " +
    "XDG_CACHE_HOME=/tmp/home/.cache; TMPDIR=/tmp/tmp",
  "export HOME XDG_CONFIG_HOME XDG_CACHE_HOME TMPDIR",
  'cd /tmp/work 2>/dev/null || cd "$work"',
  "else",
  'cd "$work"',
  "fi",
].join("\n");

/**
 * Pure spawn-plan builder (unit-tested). unshareMode is the probed
 * capability: "root" (parent uid 0, mount+pid ns, setuid nobody
 * inside), "user" (user+mount+pid ns, inner root = container user,
 * caps dropped), or null (unavailable: uid-drop if root, else
 * current user).
 */
export function buildPiSpawnPlan(input: {
  piBin: string;
  piArgs: string[];
  work: string;
  home: string;
  currentUid: number;
  unshareMode: "root" | "user" | null;
}): PiSpawnPlan {
  const { piBin, piArgs, work, home, currentUid, unshareMode } = input;
  if (unshareMode) {
    const drop =
      unshareMode === "root"
        ? ` --reuid=${PI_NOBODY_UID} --regid=${PI_NOBODY_GID} --clear-groups`
        : "";
    const script =
      PI_ISOLATION_SCRIPT +
      `\nexec setpriv --bounding-set=-all --inh-caps=-all ` +
      `--no-new-privs${drop} "$pi" "$@"`;
    const nsArgs =
      unshareMode === "root"
        ? ["--mount", "--pid", "--fork"]
        : ["--user", "--map-root-user", "--mount", "--pid", "--fork"];
    return {
      mode: unshareMode === "root" ? "unshare-root" : "unshare-user",
      command: "unshare",
      args: [...nsArgs, "/bin/sh", "-c", script, "luma-pi", work, home, piBin, ...piArgs],
    };
  }
  if (currentUid === 0) {
    return {
      mode: "uid-drop",
      command: piBin,
      args: piArgs,
      uid: PI_NOBODY_UID,
      gid: PI_NOBODY_GID,
    };
  }
  return { mode: "current-user", command: piBin, args: piArgs };
}

/**
 * Fail-closed isolation policy. Namespace modes and the nobody
 * uid-drop count as isolation; "current-user" (same uid as the
 * relay, no namespace) is degraded and allowed only on explicit
 * operator opt-in. Defaults: require isolation, no degraded.
 */
export function piIsolationAllowed(
  mode: PiIsolationMode,
  opts: { requireIsolation?: boolean; allowDegraded?: boolean } = {},
): boolean {
  if (mode !== "current-user") return true;
  const requireIsolation = opts.requireIsolation ?? true;
  if (!requireIsolation) return true;
  return opts.allowDegraded === true;
}

/** Env parsing for the isolation policy (unit-tested). */
export function piIsolationPolicyFromEnv(
  env: Record<string, string | undefined>,
): { requireIsolation: boolean; allowDegraded: boolean } {
  return {
    // Default true; only explicit 0/false/no disables the requirement.
    requireIsolation: !/^(0|false|no)$/i.test(
      (env.AGENT_REQUIRE_ISOLATION ?? "").trim(),
    ),
    // Default false; only explicit 1/true/yes opts into degraded.
    allowDegraded: /^(1|true|yes)$/i.test(
      (env.LUMA_AGENT_ALLOW_DEGRADED ?? "").trim(),
    ),
  };
}

let isolationProbe: { uid: number; mode: "root" | "user" | null } | null =
  null;

/**
 * Probe unshare+setpriv capability once per uid. Verified locally:
 * root mount+pid ns + cap-drop works; unprivileged user-namespace
 * uid_map writes may be denied (nested container / seccomp), in
 * which case the fallback plan applies. Never throws.
 */
export function probePiIsolation(
  currentUid: number,
): "root" | "user" | null {
  if (isolationProbe && isolationProbe.uid === currentUid) {
    return isolationProbe.mode;
  }
  let mode: "root" | "user" | null = null;
  try {
    const nsArgs =
      currentUid === 0
        ? ["--mount", "--pid", "--fork"]
        : ["--user", "--map-root-user", "--mount", "--pid", "--fork"];
    const drop =
      currentUid === 0
        ? [`--reuid=${PI_NOBODY_UID}`, `--regid=${PI_NOBODY_GID}`, "--clear-groups"]
        : [];
    const res = spawnSync(
      "unshare",
      [
        ...nsArgs,
        "setpriv",
        "--bounding-set=-all",
        "--inh-caps=-all",
        "--no-new-privs",
        ...drop,
        "true",
      ],
      { timeout: 5000, stdio: "ignore" },
    );
    if (res.status === 0) mode = currentUid === 0 ? "root" : "user";
  } catch {}
  isolationProbe = { uid: currentUid, mode };
  return mode;
}

export type AgentStatus =
  | "antre"
  | "menunggu"
  | "berjalan"
  | "selesai"
  | "gagal"
  | "dihentikan";

export interface AgentAction {
  action: string;
  requestId: string;
  actor: "pi";
  params: Record<string, unknown>;
  baseRevision?: number;
}

export interface AgentEvent {
  id: number;
  type: "log" | "status" | "action" | "done";
  line?: string;
  status?: AgentStatus;
  action?: AgentAction;
  result?: string;
  error?: string;
}

export interface AgentFile {
  name: string;
  content: string;
}

interface PendingAction {
  action: AgentAction;
  timer: ReturnType<typeof setTimeout>;
}

interface AgentRecord {
  id: string;
  task: string;
  brief: string;
  snapshot?: unknown;
  status: AgentStatus;
  createdAt: number;
  queuedAt?: number;
  startedAt: number;
  endedAt?: number;
  logTail: string;
  result?: string;
  error?: string;
  files: AgentFile[];
  dir: string;
  child: ChildProcess | null;
  events: AgentEvent[];
  nextEventId: number;
  listeners: Set<(e: AgentEvent) => void>;
  pending: Map<string, PendingAction>;
  assistantText: string;
  seenActionBlocks: Set<string>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  finished: boolean;
  lastActivityAt: number;
}

export interface AgentManagerOptions {
  log?: (line: string) => void;
  /** "pi" (default) or "mock" for local smoke/tests. */
  runner?: string;
  maxConcurrent?: number;
  maxQueued?: number;
  maxRuntimeMs?: number;
  actionWaitMs?: number;
  /** Fail-closed Pi OS isolation (default env AGENT_REQUIRE_ISOLATION, true). */
  requireIsolation?: boolean;
  /** Explicit degraded same-user opt-in (default env LUMA_AGENT_ALLOW_DEGRADED). */
  allowDegraded?: boolean;
  /** Kill berjalan agent with no output/activity this long (env AGENT_STUCK_MS, default 180s; 0=off). */
  stuckMs?: number;
  watchdogMs?: number;
  onQueueWait?: (ms: number) => void;
  onStuckKilled?: () => void;
}

const LOG_TAIL_CAP = 64 * 1024;
const RESULT_CAP = 8000;
const FILE_CAP = 32 * 1024;
const MAX_FILES = 5;

export class AgentManager {
  readonly #log: (line: string) => void;
  readonly #runner: string;
  readonly #maxConcurrent: number;
  readonly #maxQueued: number;
  readonly #maxRuntimeMs: number;
  readonly #actionWaitMs: number;
  readonly #requireIsolation: boolean;
  readonly #allowDegraded: boolean;
  readonly #agents = new Map<string, AgentRecord>();
  readonly #queue: string[] = [];
  readonly #spawnKeys = new Map<string, { agentId: string; at: number }>();
  readonly #stuckMs: number;
  readonly #onQueueWait?: (ms: number) => void;
  readonly #onStuckKilled?: () => void;
  #watchdog?: ReturnType<typeof setInterval>;
  #shuttingDown = false;

  constructor(options: AgentManagerOptions = {}) {
    this.#log = options.log ?? ((line) => console.log(line));
    this.#runner = options.runner ?? process.env.AGENT_RUNNER ?? "pi";
    this.#maxConcurrent = clampInt(
      options.maxConcurrent ?? envInt("AGENT_MAX_CONCURRENT"),
      4,
      1,
      16,
    );
    this.#maxQueued = clampInt(
      options.maxQueued ?? envInt("AGENT_MAX_QUEUED"),
      32,
      0,
      256,
    );
    this.#maxRuntimeMs = options.maxRuntimeMs ?? 600_000;
    this.#actionWaitMs = options.actionWaitMs ?? 60_000;
    const policy = piIsolationPolicyFromEnv(process.env);
    this.#requireIsolation = options.requireIsolation ?? policy.requireIsolation;
    this.#allowDegraded = options.allowDegraded ?? policy.allowDegraded;
    this.#stuckMs = options.stuckMs ?? envInt("AGENT_STUCK_MS") ?? 180_000;
    this.#onQueueWait = options.onQueueWait;
    this.#onStuckKilled = options.onStuckKilled;
    if (this.#stuckMs > 0) {
      this.#watchdog = setInterval(
        () => this.#checkStuck(),
        options.watchdogMs ?? Math.min(15_000, Math.max(250, this.#stuckMs / 4)),
      );
      this.#watchdog.unref?.();
    }
  }

  /** Stuck detection: berjalan, no pending client action, silent too long. */
  #checkStuck(now = Date.now()) {
    if (this.#shuttingDown) return;
    for (const a of [...this.#agents.values()]) {
      if (a.finished || a.status !== "berjalan" || a.pending.size > 0) continue;
      if (now - a.lastActivityAt < this.#stuckMs) continue;
      this.#appendLog(a, "[agent] terdeteksi macet (tanpa aktivitas), menghentikan");
      this.#onStuckKilled?.();
      this.#killGroup(a);
      this.#finish(a, "gagal", undefined, "agent_macet");
    }
  }

  /** SIGTERM/shutdown: kill every process group, drop queue, stop watchdog. */
  shutdown() {
    this.#shuttingDown = true;
    if (this.#watchdog) clearInterval(this.#watchdog);
    this.#queue.length = 0;
    for (const a of [...this.#agents.values()]) {
      if (a.finished) continue;
      this.#killGroup(a);
      this.#finish(a, "dihentikan", undefined, "server_berhenti");
    }
  }

  /** Agents actually running (berjalan). Queued agents are separate. */
  get activeCount(): number {
    let n = 0;
    for (const a of this.#agents.values()) {
      if (a.status === "berjalan" || a.status === "menunggu") n += 1;
    }
    return n;
  }

  get queuedCount(): number {
    return this.#queue.length;
  }

  get maxConcurrent(): number {
    return this.#maxConcurrent;
  }

  spawn(input: {
    task: string;
    brief?: string;
    snapshot?: unknown;
    idempotencyKey?: string;
  }):
    | {
        agentId: string;
        status: AgentStatus;
        queuePosition?: number;
        duplicate?: boolean;
        error?: string;
      }
    | { error: "agent_antre_penuh" } {
    const key = input.idempotencyKey?.slice(0, 200);
    if (key) {
      this.#pruneSpawnKeys();
      const prior = this.#spawnKeys.get(key);
      const existing = prior && this.#agents.get(prior.agentId);
      if (existing) {
        return {
          agentId: existing.id,
          status: existing.status,
          queuePosition:
            existing.status === "antre"
              ? this.#queue.indexOf(existing.id) + 1
              : undefined,
          duplicate: true,
          error: existing.error,
        };
      }
    }
    const willQueue = this.activeCount >= this.#maxConcurrent;
    if (willQueue && this.#queue.length >= this.#maxQueued) {
      return { error: "agent_antre_penuh" };
    }
    const id = randomUUID().slice(0, 8);
    const dir = `/tmp/luma-agent-${id}`;
    const now = Date.now();
    const record: AgentRecord = {
      id,
      task: input.task.slice(0, 120),
      brief: (input.brief ?? input.task).slice(0, 4000),
      snapshot: input.snapshot,
      status: "antre",
      createdAt: now,
      queuedAt: now,
      startedAt: now,
      logTail: "",
      files: [],
      dir,
      child: null,
      events: [],
      nextEventId: 1,
      listeners: new Set(),
      pending: new Map(),
      assistantText: "",
      seenActionBlocks: new Set(),
      finished: false,
      lastActivityAt: now,
    };
    this.#agents.set(id, record);
    if (key) this.#spawnKeys.set(key, { agentId: id, at: now });
    this.#queue.push(id);
    this.#emit(record, { type: "status", status: "antre" });
    this.#appendLog(
      record,
      willQueue
        ? `[agent] antre posisi ${this.#queue.length} (maks ${this.#maxConcurrent} bersamaan)`
        : "[agent] diterima, memulai",
    );
    this.#pumpQueue();
    // Synchronous spawn failure: report gagal, never antre position 0.
    if (record.finished) {
      return { agentId: id, status: record.status, error: record.error };
    }
    const status = record.status === "berjalan" ? "berjalan" : "antre";
    return {
      agentId: id,
      status,
      ...(status === "antre"
        ? { queuePosition: this.#queue.indexOf(id) + 1 }
        : {}),
    };
  }

  get(id: string) {
    const a = this.#agents.get(id);
    if (!a) return null;
    return this.#view(a);
  }

  /** Recent agents, live first — powers the Tab Tugas agent list. */
  list(limit = 50) {
    const rank: Record<AgentStatus, number> = {
      berjalan: 0,
      menunggu: 0,
      antre: 1,
      gagal: 2,
      dihentikan: 3,
      selesai: 4,
    } as Record<AgentStatus, number>;
    return [...this.#agents.values()]
      .sort(
        (x, y) =>
          rank[x.status] - rank[y.status] || y.createdAt - x.createdAt,
      )
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((a) => this.#view(a));
  }

  #view(a: AgentRecord) {
    return {
      agentId: a.id,
      task: a.task,
      brief: a.brief,
      status: a.status,
      createdAt: a.createdAt,
      queuedAt: a.queuedAt,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      queuePosition:
        a.status === "antre" ? this.#queue.indexOf(a.id) + 1 : undefined,
      logTail: a.logTail,
      result: a.result,
      error: a.error,
      files: a.files,
      pendingActions: [...a.pending.values()].map((p) => p.action),
    };
  }

  #pruneSpawnKeys() {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [k, v] of this.#spawnKeys) {
      if (v.at < cutoff) this.#spawnKeys.delete(k);
    }
    if (this.#spawnKeys.size > 500) {
      const oldest = [...this.#spawnKeys.entries()].sort(
        (a, b) => a[1].at - b[1].at,
      );
      for (const [k] of oldest.slice(0, this.#spawnKeys.size - 500)) {
        this.#spawnKeys.delete(k);
      }
    }
  }

  /**
   * Subscribe to events; replays buffered events with id > afterId
   * (SSE Last-Event-ID resume, no duplicate log replay). Returns unsub.
   */
  subscribe(
    id: string,
    listener: (e: AgentEvent) => void,
    afterId = 0,
  ): (() => void) | null {
    const a = this.#agents.get(id);
    if (!a) return null;
    for (const e of a.events) if (e.id > afterId) listener(e);
    a.listeners.add(listener);
    return () => a.listeners.delete(listener);
  }

  stop(id: string): boolean {
    const a = this.#agents.get(id);
    if (!a) return false;
    if (a.finished) return true; // idempotent
    // Queued agents have no process yet: drop from FIFO, never start.
    const qi = this.#queue.indexOf(id);
    if (qi >= 0) this.#queue.splice(qi, 1);
    this.#killGroup(a);
    this.#finish(a, "dihentikan");
    return true;
  }

  actionResult(
    id: string,
    result: {
      requestId: string;
      ok: boolean;
      entityId?: string;
      summary?: string;
      reason?: string;
      data?: unknown;
    },
  ): boolean {
    const a = this.#agents.get(id);
    if (!a) return false;
    const pending = a.pending.get(result.requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    a.pending.delete(result.requestId);
    this.#emit(a, {
      type: "log",
      line: `[aksi] ${pending.action.action} -> ${result.ok ? "ok" : `gagal (${result.reason ?? "?"})`}`,
    });
    this.#sendPrompt(
      a,
      `Hasil aksi luma-action ${result.requestId}: ${JSON.stringify(result)}. Lanjutkan tugasmu.`,
    );
    return true;
  }

  // ---- internals ----

  /** Start queued agents FIFO while a concurrency slot is free. */
  #pumpQueue() {
    if (this.#shuttingDown) return;
    while (this.activeCount < this.#maxConcurrent && this.#queue.length) {
      const id = this.#queue.shift() as string;
      const record = this.#agents.get(id);
      if (!record || record.finished || record.status !== "antre") continue;
      record.startedAt = Date.now();
      record.lastActivityAt = record.startedAt;
      this.#onQueueWait?.(record.startedAt - (record.queuedAt ?? record.createdAt));
      try {
        this.#start(record, record.brief, record.snapshot);
      } catch (error) {
        this.#finish(
          record,
          "gagal",
          undefined,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  #pruneFinished() {
    const finished = [...this.#agents.values()]
      .filter((a) => a.finished)
      .sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0));
    for (const a of finished.slice(100)) this.#agents.delete(a.id);
  }

  #emit(a: AgentRecord, event: Omit<AgentEvent, "id">) {
    const full: AgentEvent = { ...event, id: a.nextEventId++ };
    a.events.push(full);
    if (a.events.length > 500) a.events.splice(0, a.events.length - 500);
    for (const listener of a.listeners) {
      try {
        listener(full);
      } catch {}
    }
  }

  #appendLog(a: AgentRecord, line: string) {
    a.lastActivityAt = Date.now();
    a.logTail = (a.logTail + line + "\n").slice(-LOG_TAIL_CAP);
    this.#emit(a, { type: "log", line });
  }

  #start(a: AgentRecord, brief: string, snapshot: unknown) {
    const home = join(a.dir, "home");
    const tmp = join(a.dir, "tmp");
    const work = join(a.dir, "work");
    for (const d of [a.dir, home, tmp, work]) {
      mkdirSync(d, { recursive: true });
      try {
        chmodSync(d, 0o700); // private per-task dirs
      } catch {}
    }
    writeAgentDirMarker(a.dir);

    const baseUrl = process.env.BRAIN_BASE_URL ?? "http://9router:20128/v1";
    const model = process.env.BRAIN_MODEL ?? "glm/glm-5.3-flash";
    // pi provider config: apiKey is the env-var NAME, resolved by pi.
    const piDir = join(home, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "9router": {
            baseUrl,
            api: "openai-completions",
            apiKey: "NINEROUTER_API_KEY",
            compat: {
              supportsDeveloperRole: false,
              supportsReasoningEffort: false,
            },
            models: [{ id: model, name: model, reasoning: false }],
          },
        },
      }),
    );

    const env = buildPiEnv({
      home,
      tmp,
      baseUrl,
      model,
      path: process.env.PATH,
      nineRouterKey: process.env.NINEROUTER_API_KEY,
    });

    let command: string;
    let args: string[];
    if (this.#runner === "mock") {
      command = process.execPath;
      args = [join(import.meta.dir, "..", "scripts", "mock-pi.ts")];
    } else {
      command = process.env.AGENT_PI_BIN ?? "pi";
      args = [
        "--mode", "rpc",
        "--provider", "9router",
        "--model", model,
        "--no-session",
        "--tools", PI_TOOL_ALLOWLIST,
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--append-system-prompt",
        "Kamu agen eksekutor Luma. Kerjakan tugas di direktori kerja saat ini. " +
          "Untuk membaca/mengubah workspace Luma (thread/grup/space/tugas/studio), " +
          "keluarkan blok aksi persis: ```luma-action {\"action\":\"search_workspace\",\"requestId\":\"<unik>\",\"actor\":\"pi\",\"params\":{\"query\":\"...\"}} ``` " +
          "lalu berhenti dan tunggu hasil aksi dikirim sebagai pesan berikutnya. " +
          "Aksi tersedia: search_workspace{query}, summarize_thread{threadId?|threadName?}, read_transcript{threadId?|threadName?}, create_thread{title,spaceName?,groupName?,firstMessage?}, rename_thread{threadId?|threadName?,title}, pin_thread/unpin_thread{threadId?|threadName?}, move_thread{threadId?|threadName?,groupName?|null,spaceName?}, reply_thread{threadId?|threadName?,text}, create_group{name,spaceName?}, rename_group{groupName,name}, create_space{name}, rename_space{spaceName,name}, create_task{title,steps?}, update_task{taskId?|taskTitle?,stepIndex?,status,progress?}, cancel_task{taskId?|taskTitle?}, create_studio_doc{title,body}, edit_studio_doc{itemId?|itemTitle?,patch:{title?,body?}}, create_studio_item{kind,title,body}, edit_studio_item{kind,itemId?|itemTitle?,patch}, open_thread{threadId?|threadName?}, open_space{spaceId?|spaceName?}, open_group{groupId?|groupName?}, open_view{view:chat|riwayat|tugas|pengaturan|studio}. " +
          "Untuk membalas/mem-pin/mengkategorikan thread tertentu: search_workspace dulu bila belum tahu id-nya, hasil aksi berisi data.hits [{kind,id,title,snippet}], lalu reply_thread/pin_thread/move_thread dengan threadId dari hit. move_thread ke grup/space yang belum ada membuatnya otomatis. Contoh balas: ```luma-action {\"action\":\"reply_thread\",\"requestId\":\"<unik>\",\"actor\":\"pi\",\"params\":{\"threadId\":\"<id dari search/snapshot>\",\"text\":\"<isi balasan>\"}} ```. " +
          "DEFAULT: balas di chat/thread SAAT INI. create_thread HANYA bila pengguna secara eksplisit meminta thread/percakapan BARU. Permintaan seperti 'balas saya di chat', 'reply me in chat', 'jawab di sini' berarti jawab langsung / reply_thread thread saat ini — JANGAN pernah membuat thread baru untuk itu. Aksi destruktif delete_thread/delete_space/delete_group (grup berisi) menampilkan kartu konfirmasi ke pengguna dan bisa ditolak (reason denied); gunakan hanya bila tugas memintanya. " +
          "Sertakan baseRevision dari snapshot bila mengubah entitas yang ada; hasil conflict berarti pengguna mengubahnya duluan, jangan paksa. requestId harus unik per aksi. " +
          "Jawab akhir dalam Bahasa Indonesia, ringkas, sebut file yang dibuat.",
      ];
    }

    // OS isolation for real Pi (mock runner is local-only, plain).
    let plan: PiSpawnPlan = { mode: "current-user", command, args };
    if (this.#runner !== "mock") {
      const currentUid =
        typeof process.getuid === "function" ? process.getuid() : -1;
      plan = buildPiSpawnPlan({
        piBin: command,
        piArgs: args,
        work,
        home,
        currentUid,
        unshareMode: probePiIsolation(currentUid),
      });
      if (
        !piIsolationAllowed(plan.mode, {
          requireIsolation: this.#requireIsolation,
          allowDegraded: this.#allowDegraded,
        })
      ) {
        // Fail-closed: no namespace, no nobody-drop, no explicit
        // operator opt-in — refuse instead of running Pi as the
        // relay user. #pumpQueue turns this into status gagal.
        throw new Error(
          "isolasi_os_tidak_tersedia: namespace unshare tidak " +
            "tersedia dan proses non-root tidak bisa drop ke nobody; " +
            "spawn Pi ditolak (fail-closed). Atur " +
            "LUMA_AGENT_ALLOW_DEGRADED=1 hanya bila operator sadar " +
            "menerima mode degradasi same-user.",
        );
      }
      if (plan.mode === "current-user") {
        this.#log(
          `[agent] PERINGATAN: Pi berjalan DEGRADED same-user ` +
            `(tanpa namespace/nobody-drop) task=${a.task} — ` +
            `opt-in operator LUMA_AGENT_ALLOW_DEGRADED/AGENT_REQUIRE_ISOLATION=0`,
        );
      }
      if (currentUid === 0) {
        // Pi runs as nobody (uid-drop or inside unshare-root):
        // hand it the private task tree, nothing else.
        for (const d of [a.dir, home, tmp, work, piDir]) {
          try {
            chownSync(d, PI_NOBODY_UID, PI_NOBODY_GID);
          } catch {}
        }
        try {
          chownSync(join(piDir, "models.json"), PI_NOBODY_UID, PI_NOBODY_GID);
        } catch {}
      }
    }
    const child = spawn(plan.command, plan.args, {
      cwd: work,
      env,
      detached: true, // own process group; Stop kills -pid
      stdio: ["pipe", "pipe", "pipe"],
      ...(plan.uid !== undefined ? { uid: plan.uid, gid: plan.gid } : {}),
    });
    a.child = child;
    a.lastActivityAt = Date.now();
    try { writeFileSync(join(a.dir, "pid"), String(child.pid ?? "")); } catch {}
    if (child.pid) writeAgentDirMarker(a.dir, child.pid);
    a.status = "berjalan";
    this.#emit(a, { type: "status", status: a.status });
    this.#log(
      `[agent] ${a.id} started runner=${this.#runner} ` +
        `isolation=${plan.mode} task=${a.task}`,
    );

    a.timeoutTimer = setTimeout(() => {
      this.#appendLog(a, "[agent] batas waktu tercapai, menghentikan");
      this.#killGroup(a);
      this.#finish(a, "gagal", undefined, "batas_waktu");
    }, this.#maxRuntimeMs);

    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (line.trim()) this.#handleLine(a, line);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) this.#appendLog(a, `[stderr] ${line.slice(0, 300)}`);
      }
    });
    child.on("error", (error) => {
      this.#finish(a, "gagal", undefined, `spawn_gagal: ${error.message}`);
    });
    child.on("exit", (code) => {
      if (a.finished) return;
      // A dead child can never receive the action result: finish now
      // (#finish cancels pending timers) instead of leaking the slot
      // until the runtime cap.
      if (a.pending.size > 0) {
        this.#finish(
          a,
          "gagal",
          undefined,
          `exit_${code ?? "signal"}_saat_menunggu_aksi`,
        );
        return;
      }
      const text = this.#resultText(a);
      if (code === 0 && text) this.#finish(a, "selesai", text);
      else if (code === 0) this.#finish(a, "selesai", text || "(tanpa hasil teks)");
      else this.#finish(a, "gagal", undefined, `exit_${code ?? "signal"}`);
    });

    const prompt = stripHostPaths(
      brief.slice(0, 4000) +
        (snapshot
          ? `\n\nSnapshot workspace Luma (indeks ringkas): ${JSON.stringify(snapshot).slice(0, 6000)}`
          : ""),
    );
    this.#sendPrompt(a, prompt);
  }

  #sendPrompt(a: AgentRecord, message: string) {
    try {
      a.child?.stdin?.write(
        JSON.stringify({ type: "prompt", message: stripHostPaths(message) }) +
          "\n",
      );
    } catch {}
  }

  #handleLine(a: AgentRecord, line: string) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Plain-text output line (mock / non-RPC): log + scan actions.
      this.#appendLog(a, line.slice(0, 500));
      a.assistantText += line + "\n";
      this.#scanActions(a);
      return;
    }
    const type = parsed.type as string | undefined;
    if (type === "message_update" || type === "message_end") {
      const text = extractText(parsed);
      if (text) {
        if (type === "message_end") a.assistantText = text;
        else a.assistantText += text;
        this.#scanActions(a);
      }
    } else if (type === "tool_execution_start") {
      this.#appendLog(a, `[tool] ${String(parsed.toolName ?? "tool")} mulai`);
    } else if (type === "tool_execution_end") {
      this.#appendLog(a, `[tool] ${String(parsed.toolName ?? "tool")} selesai`);
    } else if (type === "agent_end") {
      const text = extractText(parsed);
      if (text) a.assistantText = text;
      this.#scanActions(a);
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const lastAssistant = [...messages]
        .reverse()
        .find(
          (m) =>
            m && typeof m === "object" &&
            (m as Record<string, unknown>).role === "assistant",
        ) as Record<string, unknown> | undefined;
      if (lastAssistant?.stopReason === "error") {
        const detail = String(lastAssistant.errorMessage ?? "provider_error")
          .slice(0, 200);
        this.#appendLog(a, `[agent] provider error: ${detail}`);
        if (a.pending.size === 0 && !a.finished) {
          this.#finish(a, "gagal", undefined, `provider_error: ${detail}`);
          this.#killGroup(a);
        }
        return;
      }
      if (a.pending.size === 0 && !a.finished) {
        this.#finish(a, "selesai", this.#resultText(a) || "(tanpa hasil teks)");
        this.#killGroup(a);
      }
      // else: hold completion until action result resumes the agent.
    } else if (type === "response" && parsed.success === false) {
      this.#appendLog(a, `[agent] prompt ditolak: ${String(parsed.error ?? "")}`.slice(0, 300));
    }
  }

  #scanActions(a: AgentRecord) {
    const re = /```luma-action\s*(\{[\s\S]*?\})\s*```/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(a.assistantText)) !== null) {
      const raw = match[1] as string;
      if (a.seenActionBlocks.has(raw)) continue;
      a.seenActionBlocks.add(raw);
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      const action: AgentAction = {
        action: String(obj.action ?? ""),
        requestId: String(obj.requestId ?? randomUUID()),
        actor: "pi",
        params:
          obj.params && typeof obj.params === "object"
            ? (obj.params as Record<string, unknown>)
            : // Flat brain-style params ({action,title}) also accepted.
              Object.fromEntries(
                Object.entries(obj).filter(
                  ([k]) => !["action", "requestId", "actor"].includes(k),
                ),
              ),
        baseRevision:
          typeof obj.baseRevision === "number" ? obj.baseRevision : undefined,
      };
      if (!action.action || a.pending.has(action.requestId)) continue;
      const timer = setTimeout(() => {
        if (!a.pending.delete(action.requestId)) return;
        this.#emit(a, {
          type: "log",
          line: `[aksi] ${action.action} -> timeout`,
        });
        this.#sendPrompt(
          a,
          `Hasil aksi luma-action ${action.requestId}: ${JSON.stringify({ requestId: action.requestId, ok: false, reason: "timeout", summary: "Client tidak merespons dalam batas waktu." })}. Lanjutkan tugasmu.`,
        );
      }, this.#actionWaitMs);
      a.pending.set(action.requestId, { action, timer });
      this.#emit(a, { type: "action", action });
      this.#appendLog(a, `[aksi] ${action.action} menunggu hasil client`);
    }
  }

  #resultText(a: AgentRecord): string {
    return a.assistantText
      .replace(/```luma-action\s*\{[\s\S]*?\}\s*```/g, "")
      .trim()
      .slice(0, RESULT_CAP);
  }

  #killGroup(a: AgentRecord) {
    const pid = a.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }, 3000).unref?.();
  }

  #collectFiles(a: AgentRecord): AgentFile[] {
    const work = join(a.dir, "work");
    const files: AgentFile[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(work);
    } catch {
      return files;
    }
    const workReal = (() => {
      try {
        return realpathSync(work);
      } catch {
        return work;
      }
    })();
    for (const name of names) {
      if (files.length >= MAX_FILES) break;
      if (name.startsWith(".")) continue;
      const path = join(work, name);
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink() || !st.isFile()) continue; // reject symlink
        if (st.size > FILE_CAP) continue;
        const real = realpathSync(path);
        if (!real.startsWith(workReal + "/")) continue; // traversal
        files.push({ name, content: readFileSync(path, "utf8") });
      } catch {}
    }
    return files;
  }

  #finish(
    a: AgentRecord,
    status: AgentStatus,
    result?: string,
    error?: string,
  ) {
    if (a.finished) return;
    a.finished = true;
    a.status = status;
    a.endedAt = Date.now();
    a.result = result;
    a.error = error;
    if (a.timeoutTimer) clearTimeout(a.timeoutTimer);
    for (const p of a.pending.values()) clearTimeout(p.timer);
    a.pending.clear();
    a.files = this.#collectFiles(a);
    this.#emit(a, { type: "status", status });
    this.#emit(a, { type: "done", result, error, status });
    this.#log(
      `[agent] ${a.id} ${status} files=${a.files.length}` +
        (error ? ` error=${error}` : ""),
    );
    // Wipe per-task dir (tmpfs) after collecting output files.
    try {
      rmSync(a.dir, { recursive: true, force: true });
    } catch {}
    this.#pruneFinished();
    // A slot freed (or a queued agent was stopped): start the next.
    this.#pumpQueue();
  }
}

function extractText(obj: Record<string, unknown>): string {
  // pi RPC: message_end {message:{content:[{type:"text",text}]}},
  // message_update {assistantMessageEvent:{delta}} or {message:...},
  // agent_end {messages:[...]} (last assistant message wins).
  const fromMessage = (msg: unknown): string => {
    if (!msg || typeof msg !== "object") return "";
    // pi emits message_start/end for the user prompt too; only
    // assistant text counts as agent output.
    if ((msg as Record<string, unknown>).role !== "assistant") return "";
    const content = (msg as Record<string, unknown>).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter(
          (c) =>
            c && typeof c === "object" &&
            (c as Record<string, unknown>).type === "text",
        )
        .map((c) => String((c as Record<string, unknown>).text ?? ""))
        .join("");
    }
    return "";
  };
  if (obj.type === "agent_end" && Array.isArray(obj.messages)) {
    for (let i = obj.messages.length - 1; i >= 0; i--) {
      const msg = obj.messages[i] as Record<string, unknown>;
      if (msg?.role === "assistant") {
        const text = fromMessage(msg);
        if (text) return text;
      }
    }
    return "";
  }
  const delta = (
    obj.assistantMessageEvent as Record<string, unknown> | undefined
  )?.delta;
  if (typeof delta === "string") return delta;
  return fromMessage(obj.message);
}

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Startup orphan cleanup (Dot PR#5 — fail-safe, no-signal):
 * - Only dirs with a valid owner.json marker are touched; unmarked
 *   or malformed dirs are left alone (ownership unproven).
 * - Provenance first (Dot 89): the marker's boot_id + pid-namespace
 *   inode must match this process's. Mismatch or unknown (marker
 *   predates provenance, current provenance unreadable) = skip:
 *   pid/starttime from another boot or pid namespace are not
 *   comparable, so nothing is proven either way.
 * - Process incarnation is pid+starttime ONLY. Same pid+starttime
 *   with a changed cmdline or uid is the SAME process (exec /
 *   setuid), not pid reuse — keep the dir. A process is proven
 *   dead only when its identity is verified "absent", or "present"
 *   with a DIFFERENT starttime (pid verified reused). Identity
 *   "unknown" (unreadable/unparseable /proc) proves nothing — skip:
 *   no signal, no delete. Retried next startup.
 * - Cleanup NEVER signals by numeric pid. Even a fully verified
 *   identity match races with pid reuse between check and kill
 *   (no pidfd binding here), so signalling is removed entirely:
 *   a verified-live orphan agent keeps its dir and is left to exit
 *   on its own (RPC stdin EOF when the relay died, provider/run
 *   timeouts); a later startup removes the dir once owner and
 *   agent are each proven absent or starttime-reused. An
 *   incomplete agent marker also keeps the dir.
 * Returns dirs cleaned.
 */
export function cleanupOrphanAgentDirs(
  baseDir = "/tmp",
  opts: {
    procRoot?: string;
    selfPid?: number;
  } = {},
): number {
  const procRoot = opts.procRoot ?? "/proc";
  const selfPid = opts.selfPid ?? process.pid;
  let names: string[] = [];
  try { names = readdirSync(baseDir); } catch { return 0; }
  const provenance = readProcProvenance(procRoot);
  if (!provenance) return 0; // provenance unknown — delete nothing
  // Proven dead iff absent, or present with a different starttime.
  // Same starttime = same incarnation however cmdline/uid changed.
  const provenDead = (result: ProcIdentityResult, startTime: string) =>
    result.kind === "absent" ||
    (result.kind === "present" && result.identity.startTime !== startTime);
  let cleaned = 0;
  for (const name of names) {
    if (!name.startsWith("luma-agent-")) continue;
    const dir = join(baseDir, name);
    let marker: AgentDirMarker;
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      marker = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
    } catch { continue; }
    if (
      marker?.v !== 1 || !marker.instanceId ||
      !Number.isInteger(marker.ownerPid) || marker.ownerPid <= 1 ||
      !marker.ownerStartTime
    ) continue; // ownership unproven / uncertain
    if (
      marker.bootId !== provenance.bootId ||
      marker.pidNsInode !== provenance.pidNsInode
    ) continue; // provenance mismatch/unknown — not comparable
    if (marker.ownerPid === selfPid) continue; // our own active dir
    const owner = readProcIdentityResult(marker.ownerPid, procRoot);
    if (!provenDead(owner, marker.ownerStartTime)) continue;
    // Owner proven dead (absent, or pid starttime verified reused).
    if (marker.agentPid !== undefined) {
      const pid = marker.agentPid;
      if (
        !Number.isInteger(pid) || pid <= 1 || pid === selfPid ||
        !marker.agentStartTime
      ) continue; // incomplete agent marker — identity unproven
      const agent = readProcIdentityResult(pid, procRoot);
      if (!provenDead(agent, marker.agentStartTime)) continue;
      // Agent absent or pid starttime verified reused — remove dir.
    }
    try { rmSync(dir, { recursive: true, force: true }); cleaned += 1; } catch {}
  }
  return cleaned;
}
