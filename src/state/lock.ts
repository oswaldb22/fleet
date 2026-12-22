import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context";
import { FleetError } from "../errors";
import { ensureDir } from "./files";

/** When this process started, in ms since the epoch. Written into every lock it holds. */
const START_TIME = Math.round(performance.timeOrigin);

interface LockOwner {
  pid: number;
  startTime: number;
}

export function lockDeadlineMs(ctx: Context): number {
  return Number(ctx.env.FLEET_LOCK_TIMEOUT_MS) || 30_000;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(path: string): LockOwner | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockOwner;
  } catch {
    return undefined;
  }
}

function tryAcquire(path: string): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, JSON.stringify({ pid: process.pid, startTime: START_TIME }));
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

/**
 * Hold the named lock while fn runs. A lock whose owner process is gone is stale and is taken over.
 * Waiting for a live owner ends at the deadline with exit 6.
 */
export async function withLock<T>(ctx: Context, name: string, fn: () => Promise<T>): Promise<T> {
  const dir = join(ctx.configDir, "state", "locks");
  ensureDir(dir);
  const path = join(dir, `${name}.lock`);
  const deadline = Date.now() + lockDeadlineMs(ctx);
  for (;;) {
    if (tryAcquire(path)) break;
    const owner = readOwner(path);
    // An unreadable lock may be mid-write by its owner; give it until the next poll.
    if (owner && !alive(owner.pid)) {
      rmSync(path, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new FleetError(
        "unavailable",
        "lock_timeout",
        `Timed out waiting for lock ${name}, held by process ${owner?.pid ?? "unknown"}.`,
        {
          retryable: true,
          remedy: `Wait for the other fleet command to finish. If no fleet process ${owner?.pid ?? ""} is running, delete ${path}.`,
          details: { phase: `waiting for lock ${name}`, lock: path, ownerPid: owner?.pid },
        },
      );
    }
    await Bun.sleep(50);
  }
  try {
    return await fn();
  } finally {
    const owner = readOwner(path);
    if (owner?.pid === process.pid) rmSync(path, { force: true });
  }
}
