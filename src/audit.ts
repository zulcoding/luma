/**
 * Structured audit log: bounded in-memory ring buffer.
 * Allowlist fields only — never passwords, session tokens, task/brief
 * text, transcript, action summaries, or entity names. Action/agent
 * identifiers are charset-clamped; free text has no field to land in.
 * The ip field must parse as an IPv4/IPv6 address or it is recorded
 * as "unknown" — a proxy-header token must never pose as an address.
 */
import { isIP } from "node:net";

export const AUDIT_MAX = 500;

export type AuditType =
  | "auth.login_ok"
  | "auth.login_fail"
  | "auth.rate_limited"
  | "auth.logout"
  | "agent.spawn"
  | "action.confirm_shown"
  | "action.confirm_result";

export interface AuditEvent {
  seq: number;
  ts: string;
  type: AuditType;
  outcome?: string;
  source?: string;
  agentId?: string;
  action?: string;
  ip?: string;
}

const clampId = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  // Reject (don't mangle) anything outside the identifier charset:
  // free text smuggled into an id field is dropped whole.
  if (!/^[A-Za-z0-9._:-]+$/.test(v)) return undefined;
  return v.slice(0, 64);
};

const clampIp = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return "unknown";
  // Drop any IPv6 zone id ("%eth0"): isIP accepts arbitrary zone text,
  // which would smuggle free text into the audit trail.
  const addr = v.split("%")[0]!;
  return isIP(addr) ? addr : "unknown";
};

export class AuditLog {
  readonly #events: AuditEvent[] = [];
  #seq = 0;
  constructor(readonly max: number = AUDIT_MAX) {}

  record(
    type: AuditType,
    fields: {
      outcome?: string;
      source?: string;
      agentId?: string;
      action?: string;
      ip?: string;
    } = {},
  ): AuditEvent {
    const event: AuditEvent = {
      seq: ++this.#seq,
      ts: new Date().toISOString(),
      type,
      outcome: clampId(fields.outcome),
      source: clampId(fields.source),
      agentId: clampId(fields.agentId),
      action: clampId(fields.action),
      ip: clampIp(fields.ip),
    };
    for (const k of Object.keys(event) as (keyof AuditEvent)[]) {
      if (event[k] === undefined) delete event[k];
    }
    this.#events.push(event);
    if (this.#events.length > this.max) {
      this.#events.splice(0, this.#events.length - this.max);
    }
    return event;
  }

  /** Most recent `limit` events, chronological. */
  list(limit = 100): AuditEvent[] {
    const n = Math.max(1, Math.min(this.max, Math.floor(limit) || 100));
    return this.#events.slice(-n).map((e) => ({ ...e }));
  }

  get size(): number {
    return this.#events.length;
  }
}
