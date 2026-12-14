/**
 * Structured in-process telemetry counters (Gemini Neon P1).
 * Counts and latency samples only — never transcript content,
 * task/brief text, credentials, or identifiers beyond error codes.
 */

const MAX_SAMPLES = 200;

export class Telemetry {
  readonly startedAt = Date.now();
  sessionsStarted = 0;
  sessionsStopped = 0;
  /** WS sessions opened after at least one prior session closed. */
  reconnects = 0;
  voiceSessionsStarted = 0;
  voiceIdleCloses = 0;
  voiceMaxCloses = 0;
  agentsSpawned = 0;
  agentsStuckKilled = 0;
  orphansCleaned = 0;
  readonly #errors = new Map<string, number>();
  readonly #turnLatencyMs: number[] = [];
  readonly #queueWaitMs: number[] = [];

  recordError(code: string) {
    const key = code.slice(0, 64) || "unknown";
    this.#errors.set(key, (this.#errors.get(key) ?? 0) + 1);
  }

  recordTurnLatency(ms: number) {
    if (Number.isFinite(ms) && ms >= 0) pushSample(this.#turnLatencyMs, ms);
  }

  recordQueueWait(ms: number) {
    if (Number.isFinite(ms) && ms >= 0) pushSample(this.#queueWaitMs, ms);
  }

  get errorsTotal(): number {
    let n = 0;
    for (const v of this.#errors.values()) n += v;
    return n;
  }

  snapshot(extra: Record<string, unknown> = {}) {
    return {
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      sessions: {
        started: this.sessionsStarted,
        stopped: this.sessionsStopped,
        reconnects: this.reconnects,
        voiceStarted: this.voiceSessionsStarted,
        voiceIdleCloses: this.voiceIdleCloses,
        voiceMaxCloses: this.voiceMaxCloses,
      },
      agents: {
        spawned: this.agentsSpawned,
        stuckKilled: this.agentsStuckKilled,
        orphansCleaned: this.orphansCleaned,
        queueWaitMs: summarize(this.#queueWaitMs),
      },
      turnLatencyMs: summarize(this.#turnLatencyMs),
      errorsByCode: Object.fromEntries(this.#errors),
      errorsTotal: this.errorsTotal,
      ...extra,
    };
  }
}

function pushSample(samples: number[], value: number) {
  samples.push(Math.round(value));
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

export function percentile95(samples: readonly number[]): number | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? null;
}

function summarize(samples: readonly number[]) {
  if (!samples.length) return { count: 0, p50: null, p95: null, max: null };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.floor(sorted.length / 2)] ?? null,
    p95: percentile95(sorted),
    max: sorted[sorted.length - 1] ?? null,
  };
}
