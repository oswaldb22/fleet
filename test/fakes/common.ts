/**
 * Shared plumbing for the fake programs. Each fake records how it was called
 * in $FLEET_FAKE_LOG and can be scripted through $FLEET_FAKE_DIR/<program>.json.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const FAKE_RSYNC_PROTOCOL_BYTES = 100;

export interface Rule {
  /** Matches when the call's argv starts with these arguments. */
  args: string[];
  /** Only for fake ssh: match the destination host. */
  host?: string;
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** Sleep before answering; a large value simulates a hang. */
  sleepMs?: number;
  /** Sleep after the output and before exiting, as a prompt that waits does. */
  holdMs?: number;
}

export interface Scenario {
  rules?: Rule[];
  [key: string]: unknown;
}

export const fakeDir = () => process.env.FLEET_FAKE_DIR ?? "/nonexistent";

export function readStdinBytes(): Buffer {
  try {
    return readFileSync(0);
  } catch {
    return Buffer.alloc(0);
  }
}

export function readStdinSync(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function record(program: string, argv: string[], extra: Record<string, unknown> = {}) {
  const log = process.env.FLEET_FAKE_LOG;
  if (!log) return;
  appendFileSync(
    log,
    `${JSON.stringify({ program, argv, cwd: process.cwd(), host: process.env.FAKE_HOST, ...extra })}\n`,
  );
}

export function scenario(program: string): Scenario {
  const file = join(fakeDir(), `${program}.json`);
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Scenario;
}

/** Apply the first matching rule, if any. Exits the process when one matches. */
export async function applyRules(program: string, argv: string[], host?: string) {
  for (const rule of scenario(program).rules ?? []) {
    if (rule.host !== undefined && rule.host !== host) continue;
    if (!rule.args.every((a, i) => argv[i] === a)) continue;
    if (rule.sleepMs) await Bun.sleep(rule.sleepMs);
    if (rule.stdout) process.stdout.write(rule.stdout);
    if (rule.stderr) process.stderr.write(rule.stderr);
    if (rule.holdMs) await Bun.sleep(rule.holdMs);
    process.exit(rule.exit ?? 0);
  }
}

export function loadState<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function saveState(file: string, state: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
}

/** Directory holding one fake remote host's home and state. */
export function hostDir(host: string): string {
  return join(fakeDir(), "remote", host.replace(/[^A-Za-z0-9@._-]/g, "_"));
}
