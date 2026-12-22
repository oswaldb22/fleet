import { homedir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "./process/runner";

export interface Clock {
  now(): Date;
}

export interface Io {
  stdout(text: string | Uint8Array): void;
  stderr(text: string | Uint8Array): void;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  /** One line a human typed, or null at end of input. Defaults to reading stdin. */
  readLine?: () => Promise<string | null>;
  /** One line typed without echo, or null at end of input. Defaults to raw-mode stdin. */
  readHidden?: () => Promise<string | null>;
}

/** Everything a command needs from the outside world, injected so tests can replace it. */
export interface Context {
  env: Record<string, string | undefined>;
  home: string;
  configDir: string;
  runner: ProcessRunner;
  clock: Clock;
  io: Io;
  json: boolean;
  /** True only when a human can answer: no --json, no --non-interactive, and a TTY on stdin and stdout. */
  interactive: boolean;
}

export function resolveHome(env: Record<string, string | undefined>): string {
  return env.HOME || homedir();
}

/** `--config-dir` wins over FLEET_CONFIG_DIR, which wins over ~/.config/fleet. */
export function resolveConfigDir(
  flag: string | undefined,
  env: Record<string, string | undefined>,
): string {
  if (flag) return expandHome(flag, env);
  if (env.FLEET_CONFIG_DIR) return expandHome(env.FLEET_CONFIG_DIR, env);
  return join(resolveHome(env), ".config", "fleet");
}

export function expandHome(path: string, env: Record<string, string | undefined>): string {
  if (path === "~") return resolveHome(env);
  if (path.startsWith("~/")) return join(resolveHome(env), path.slice(2));
  return path;
}

export const systemClock: Clock = { now: () => new Date() };
