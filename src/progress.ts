/**
 * Progress for the long commands: one plain line per step with how long it took, and the
 * same steps kept for the JSON result and the history file.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "./context";
import { toFleetError } from "./errors";

export interface StepLabels {
  id: string;
  doing: string;
  done: string;
}

export interface StepRecord {
  step: string;
  ms: number;
  ok: boolean;
}

interface Live {
  labels: StepLabels;
  startedAt: number;
  shown: boolean;
}

const steps = new WeakMap<Context, StepRecord[]>();
const live = new WeakMap<Context, Live>();

const recorded = (ctx: Context) => {
  let list = steps.get(ctx);
  if (!list) {
    list = [];
    steps.set(ctx, list);
  }
  return list;
};

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (m < 60) return `${m}m ${pad(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

const CLEAR = "\r\x1b[2K";

/** Show the running step: rewritten in place in a terminal, printed once otherwise. */
export function tick(ctx: Context) {
  const now = live.get(ctx);
  if (!now || ctx.json) return;
  if (ctx.interactive) {
    const elapsed = formatDuration(Date.now() - now.startedAt);
    ctx.io.stderr(`${CLEAR}  … ${now.labels.doing} (${elapsed})`);
  } else if (!now.shown) {
    ctx.io.stderr(`  ${now.labels.doing}...\n`);
  }
  now.shown = true;
}

/** Run one step, print how it ended and record its duration. */
export async function step<T>(ctx: Context, labels: StepLabels, run: () => Promise<T>): Promise<T> {
  const state: Live = { labels, startedAt: Date.now(), shown: false };
  live.set(ctx, state);
  const end = (ok: boolean) => {
    const ms = Date.now() - state.startedAt;
    live.delete(ctx);
    recorded(ctx).push({ step: labels.id, ms, ok });
    if (ctx.json) return;
    const line = ok
      ? `  ✓ ${labels.done} (${formatDuration(ms)})`
      : `  ✗ ${labels.doing} did not finish (${formatDuration(ms)})`;
    ctx.io.stderr(`${ctx.interactive && state.shown ? CLEAR : ""}${line}\n`);
  };
  try {
    const value = await run();
    end(true);
    return value;
  } catch (error) {
    end(false);
    throw error;
  }
}

/**
 * Time a whole command, append it to state/history.jsonl whether it worked or not, and
 * return its result with the duration and steps.
 */
export async function timed<T extends object>(
  ctx: Context,
  command: string,
  name: string,
  run: () => Promise<T>,
): Promise<T & { durationMs: number; steps: StepRecord[] }> {
  const startedAt = new Date();
  const record = (ok: boolean, errorCode?: string) => {
    const durationMs = Date.now() - startedAt.getTime();
    const entry = {
      schema_version: 1,
      command,
      name,
      started_at: startedAt.toISOString(),
      duration_ms: durationMs,
      ok,
      ...(errorCode ? { error_code: errorCode } : {}),
      steps: recorded(ctx),
    };
    const dir = join(ctx.configDir, "state");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "history.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return durationMs;
  };
  try {
    const data = await run();
    return { ...data, durationMs: record(true), steps: [...recorded(ctx)] };
  } catch (error) {
    record(false, toFleetError(error).code);
    throw error;
  }
}
