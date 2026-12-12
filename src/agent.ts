/**
 * Pi agent spawn (CONTRACTS.md section 2 + round-trip decision).
 *
 * One child process per task, max 2 concurrent, 600 s cap, 64 KiB
 * retained log tail. Runner is behind an interface:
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
 * size=128m,rw,nosuid,nodev) holding home/ (HOME, XDG_*), tmp/
 * (TMPDIR) and work/ (cwd). Env allowlist only: PATH, HOME/XDG/TMPDIR,
 * NINEROUTER_API_KEY, BRAIN_BASE_URL, BRAIN_MODEL — never
 * GEMINI_API_KEY or LUMA_ACCESS_PASSWORD. Detached spawn so Stop /
 * timeout kills the whole process group. Task dir wiped on finish;
 * output files collected first (regular files in work/, symlink /
 * traversal rejected, max 5 x 32 KiB).
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type AgentStatus =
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
  status: AgentStatus;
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
}

export interface AgentManagerOptions {
  log?: (line: string) => void;
  /** "pi" (default) or "mock" for local smoke/tests. */
  runner?: string;
  maxConcurrent?: number;
  maxRuntimeMs?: number;
  actionWaitMs?: number;
}

const LOG_TAIL_CAP = 64 * 1024;
const RESULT_CAP = 8000;
const FILE_CAP = 32 * 1024;
const MAX_FILES = 5;

export class AgentManager {
  readonly #log: (line: string) => void;
  readonly #runner: string;
  readonly #maxConcurrent: number;
  readonly #maxRuntimeMs: number;
  readonly #actionWaitMs: number;
  readonly #agents = new Map<string, AgentRecord>();

  constructor(options: AgentManagerOptions = {}) {
    this.#log = options.log ?? ((line) => console.log(line));
    this.#runner = options.runner ?? process.env.AGENT_RUNNER ?? "pi";
    this.#maxConcurrent = options.maxConcurrent ?? 2;
    this.#maxRuntimeMs = options.maxRuntimeMs ?? 600_000;
    this.#actionWaitMs = options.actionWaitMs ?? 60_000;
  }

  get activeCount(): number {
    let n = 0;
    for (const a of this.#agents.values()) {
      if (a.status === "menunggu" || a.status === "berjalan") n += 1;
    }
    return n;
  }

  spawn(input: {
    task: string;
    brief?: string;
    snapshot?: unknown;
  }): { agentId: string } | { error: "agent_penuh" } {
    if (this.activeCount >= this.#maxConcurrent) {
      return { error: "agent_penuh" };
    }
    const id = randomUUID().slice(0, 8);
    const dir = `/tmp/luma-agent-${id}`;
    const record: AgentRecord = {
      id,
      task: input.task.slice(0, 120),
      status: "menunggu",
      startedAt: Date.now(),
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
    };
    this.#agents.set(id, record);
    try {
      this.#start(record, input.brief ?? input.task, input.snapshot);
    } catch (error) {
      this.#finish(
        record,
        "gagal",
        undefined,
        error instanceof Error ? error.message : String(error),
      );
    }
    return { agentId: id };
  }

  get(id: string) {
    const a = this.#agents.get(id);
    if (!a) return null;
    return {
      agentId: a.id,
      task: a.task,
      status: a.status,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      logTail: a.logTail,
      result: a.result,
      error: a.error,
      files: a.files,
      pendingActions: [...a.pending.values()].map((p) => p.action),
    };
  }

  /** Subscribe to events; replays buffered events first. Returns unsub. */
  subscribe(id: string, listener: (e: AgentEvent) => void): (() => void) | null {
    const a = this.#agents.get(id);
    if (!a) return null;
    for (const e of a.events) listener(e);
    a.listeners.add(listener);
    return () => a.listeners.delete(listener);
  }

  stop(id: string): boolean {
    const a = this.#agents.get(id);
    if (!a) return false;
    if (a.finished) return true; // idempotent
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
    a.logTail = (a.logTail + line + "\n").slice(-LOG_TAIL_CAP);
    this.#emit(a, { type: "log", line });
  }

  #start(a: AgentRecord, brief: string, snapshot: unknown) {
    const home = join(a.dir, "home");
    const tmp = join(a.dir, "tmp");
    const work = join(a.dir, "work");
    for (const d of [home, tmp, work]) mkdirSync(d, { recursive: true });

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

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      TMPDIR: tmp,
      BRAIN_BASE_URL: baseUrl,
      BRAIN_MODEL: model,
    };
    if (process.env.NINEROUTER_API_KEY) {
      env.NINEROUTER_API_KEY = process.env.NINEROUTER_API_KEY;
    }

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
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--append-system-prompt",
        "Kamu agen eksekutor Luma. Kerjakan tugas di direktori kerja saat ini. " +
          "Untuk membaca/mengubah workspace Luma (thread/grup/space/tugas/studio), " +
          "keluarkan blok aksi persis: ```luma-action {\"action\":\"search_workspace\",\"requestId\":\"<unik>\",\"actor\":\"pi\",\"params\":{\"query\":\"...\"}} ``` " +
          "lalu berhenti dan tunggu hasil aksi dikirim sebagai pesan berikutnya. " +
          "Aksi tersedia: search_workspace{query}, summarize_thread{threadId?|threadName?}, read_transcript{threadId?|threadName?}, create_thread{title,spaceName?,groupName?,firstMessage?}, rename_thread{threadId?|threadName?,title}, pin_thread/unpin_thread{threadId?|threadName?}, move_thread{threadId?|threadName?,groupName?|null,spaceName?}, reply_thread{threadId?|threadName?,text}, create_group{name,spaceName?}, rename_group{groupName,name}, create_space{name}, rename_space{spaceName,name}, create_task{title,steps?}, update_task{taskId?|taskTitle?,stepIndex?,status,progress?}, cancel_task{taskId?|taskTitle?}, create_studio_doc{title,body}, edit_studio_doc{itemId?|itemTitle?,patch:{title?,body?}}, create_studio_item{kind,title,body}, edit_studio_item{kind,itemId?|itemTitle?,patch}. " +
          "Untuk membalas/mem-pin/mengkategorikan thread tertentu: search_workspace dulu bila belum tahu id-nya, hasil aksi berisi data.hits [{kind,id,title,snippet}], lalu reply_thread/pin_thread/move_thread dengan threadId dari hit. move_thread ke grup/space yang belum ada membuatnya otomatis. Contoh balas: ```luma-action {\"action\":\"reply_thread\",\"requestId\":\"<unik>\",\"actor\":\"pi\",\"params\":{\"threadId\":\"<id dari search/snapshot>\",\"text\":\"<isi balasan>\"}} ```. " +
          "Aksi destruktif delete_thread/delete_space/delete_group (grup berisi) menampilkan kartu konfirmasi ke pengguna dan bisa ditolak (reason denied); gunakan hanya bila tugas memintanya. " +
          "Sertakan baseRevision dari snapshot bila mengubah entitas yang ada; hasil conflict berarti pengguna mengubahnya duluan, jangan paksa. requestId harus unik per aksi. " +
          "Jawab akhir dalam Bahasa Indonesia, ringkas, sebut file yang dibuat.",
      ];
    }

    const child = spawn(command, args, {
      cwd: work,
      env,
      detached: true, // own process group; Stop kills -pid
      stdio: ["pipe", "pipe", "pipe"],
    });
    a.child = child;
    a.status = "berjalan";
    this.#emit(a, { type: "status", status: a.status });
    this.#log(`[agent] ${a.id} started runner=${this.#runner} task=${a.task}`);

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
      if (a.pending.size > 0) return; // waiting on action round-trip
      const text = this.#resultText(a);
      if (code === 0 && text) this.#finish(a, "selesai", text);
      else if (code === 0) this.#finish(a, "selesai", text || "(tanpa hasil teks)");
      else this.#finish(a, "gagal", undefined, `exit_${code ?? "signal"}`);
    });

    const prompt =
      brief.slice(0, 4000) +
      (snapshot
        ? `\n\nSnapshot workspace Luma (indeks ringkas): ${JSON.stringify(snapshot).slice(0, 6000)}`
        : "");
    this.#sendPrompt(a, prompt);
  }

  #sendPrompt(a: AgentRecord, message: string) {
    try {
      a.child?.stdin?.write(
        JSON.stringify({ type: "prompt", message }) + "\n",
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
