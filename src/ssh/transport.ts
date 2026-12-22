/**
 * The one transport to hosts: the system ssh program, honoring the user's SSH config
 * and host-key checking. Every call has a deadline or is a foreground call the user ends.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Context } from "../context";
import { FleetError } from "../errors";
import type { RunOptions, RunResult } from "../process/runner";

/** Single-quote a word for a POSIX shell. */
export function shQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * Run a script through the remote user's login shell, non-interactively, so tools on
 * the login profile's PATH resolve. The script is one single-quoted word.
 */
export function loginShell(script: string): string {
  return `exec "\${SHELL:-/bin/sh}" -l -c ${shQuote(script)}`;
}

/** Marker printed by the exec wrapper when --cwd does not exist on the host. */
export const CWD_MISSING = "fleet: no such directory on host:";

/** Shell code that enters `cwd`, or exits 125 with the CWD_MISSING marker. */
export function cdOrFail(cwd: string): string {
  return `cd -- ${shQuote(cwd)} 2>/dev/null || { printf '%s %s\\n' ${shQuote(CWD_MISSING)} ${shQuote(cwd)} >&2; exit 125; }`;
}

/** Marker printed when the environment frame on stdin is malformed. */
export const ENV_DELIVERY_FAILED = "fleet: environment delivery failed";

/**
 * Shell code that reads a framed environment from stdin with builtins only and runs `store`
 * for each variable, with its name in $fleet_name and its value in $fleet_val.
 * Frame: a count line, then per variable a name line, a line count and that many lines.
 * `read` takes one byte at a time from a pipe, so the bytes after the frame stay on stdin,
 * untouched. No value appears in any argument list or file.
 */
export function envPrelude(store: string): string {
  return `fleet_fail() { printf '%s\\n' ${shQuote(ENV_DELIVERY_FAILED)} >&2; exit 125; }
IFS= read -r fleet_n || fleet_fail
case $fleet_n in ''|*[!0-9]*) fleet_fail ;; esac
while [ "$fleet_n" -gt 0 ]; do
  IFS= read -r fleet_name || fleet_fail
  case $fleet_name in ''|[0-9]*|*[!A-Z0-9_]*) fleet_fail ;; esac
  IFS= read -r fleet_lines || fleet_fail
  case $fleet_lines in ''|*[!0-9]*) fleet_fail ;; esac
  fleet_val=; fleet_i=0
  while [ "$fleet_i" -lt "$fleet_lines" ]; do
    IFS= read -r fleet_line || [ -n "$fleet_line" ] || fleet_fail
    if [ "$fleet_i" -eq 0 ]; then fleet_val=$fleet_line; else fleet_val="$fleet_val
$fleet_line"; fi
    fleet_i=$((fleet_i + 1))
  done
  ${store}
  fleet_n=$((fleet_n - 1))
done
unset fleet_n fleet_name fleet_lines fleet_val fleet_i fleet_line
unset -f fleet_fail`;
}

const ENV_PRELUDE = envPrelude('export "$fleet_name=$fleet_val"');

/** The frame envPrelude reads. Values never leave the process except on the child's stdin. */
export function envFrame(env: Record<string, string>): Uint8Array {
  const entries = Object.entries(env);
  let out = `${entries.length}\n`;
  for (const [name, value] of entries) {
    const lines = value.split("\n");
    out += `${name}\n${lines.length}\n${lines.join("\n")}\n`;
  }
  return new TextEncoder().encode(out);
}

/** The fixed exec wrapper: read any environment frame, change directory, then exec the program. */
export function execCommand(argv: string[], cwd?: string, withEnv = false): string {
  const run = `exec ${argv.map(shQuote).join(" ")}`;
  const steps = [withEnv ? ENV_PRELUDE : "", cwd === undefined ? "" : `${cdOrFail(cwd)};`, run];
  return loginShell(steps.filter(Boolean).join("\n"));
}

export function sshDeadlineMs(ctx: Context): number {
  return Number(ctx.env.FLEET_SSH_TIMEOUT_MS) || 30_000;
}

export function approvalDeadlineMs(ctx: Context): number {
  return Number(ctx.env.FLEET_APPROVAL_TIMEOUT_MS) || 300_000;
}

export function validateSshTarget(target: string): string {
  if (!target || target.startsWith("-") || /\s/.test(target)) {
    throw new FleetError(
      "invalidInput",
      "invalid_usage",
      `Invalid SSH target ${JSON.stringify(target)}.`,
      {
        remedy: "Pass USER@HOST or an alias from your SSH config.",
      },
    );
  }
  return target;
}

export interface SshCall {
  target: string;
  /** Remote command line, already quoted. Omit for a login session. */
  command?: string;
  phase: string;
  /** Default: the SSH deadline. Pass null for a foreground call that runs until done. */
  deadlineMs?: number | null;
  tty?: boolean;
  /** Extra ssh options placed before the target, e.g. ["-N", "-L", "3000:localhost:3000"]. */
  sshOptions?: string[];
  /** Open a connection of its own, which ends with the call, instead of sharing the kept one. */
  ownConnection?: boolean;
  /** How to treat an approval prompt. Default: wait when interactive, else fail. */
  approval?: "wait" | "fail";
  run?: Pick<RunOptions, "stdin" | "stdout" | "stderr" | "onStdout" | "onStderr" | "captureLimit">;
}

const APPROVAL_LINE = /additional check|to authenticate, visit/i;
const URL = /https:\/\/\S+/;

// ssh replaces %C with a 40-character hash. A kept connection first listens on that path plus
// a 17-byte temporary suffix, and macOS allows a socket path 103 bytes.
const CONTROL_HASH_LENGTH = 40;
const SOCKET_PATH_MAX = 103 - 17;

function controlPathWhenReusable(ctx: Context): string | undefined {
  if (ctx.env.FLEET_SSH_REUSE === "0") return undefined;
  const dir = resolve(ctx.configDir, "state", "ssh");
  if (Buffer.byteLength(dir) + 1 + CONTROL_HASH_LENGTH > SOCKET_PATH_MAX || /[\s"]/.test(dir))
    return undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch {
    return undefined;
  }
  return join(dir.replaceAll("%", "%%"), "%C");
}

/** Options that make a call share one kept connection per host. Empty when reuse is off. */
export function reuseOptions(ctx: Context): string[] {
  const path = controlPathWhenReusable(ctx);
  if (!path) return [];
  const persist = ctx.env.FLEET_SSH_PERSIST ?? "";
  return [
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPersist=${/^[1-9]\d*$/.test(persist) ? persist : "600"}`,
    "-o",
    `ControlPath=${path}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
}

export function sshOptionArgs(
  ctx: Context,
  call: Pick<SshCall, "tty" | "sshOptions" | "ownConnection">,
): string[] {
  const args = ["-o", "ConnectTimeout=10", "-a", "-x"];
  args.push(...(call.ownConnection ? ["-o", "ControlPath=none"] : reuseOptions(ctx)));
  if (!ctx.interactive) args.push("-o", "BatchMode=yes");
  args.push(call.tty ? "-t" : "-T");
  if (call.sshOptions) args.push(...call.sshOptions);
  return args;
}

export function sshArgs(ctx: Context, call: SshCall): string[] {
  const args = [...sshOptionArgs(ctx, call), call.target];
  if (call.command !== undefined) args.push(call.command);
  return args;
}

/**
 * Close the kept connection to a host whose power or binding changed, so the next call does
 * not wait on a dead one. Having none to close is the usual case; nothing here fails the caller.
 */
export async function closeConnection(ctx: Context, target: string): Promise<void> {
  const path = controlPathWhenReusable(ctx);
  if (!path) return;
  try {
    await ctx.runner.run("ssh", ["-o", `ControlPath=${path}`, "-O", "exit", target], {
      deadlineMs: 2_000,
      phase: "ssh -O exit",
    });
  } catch {}
}

/**
 * Run one ssh call. An approval prompt fails at once with ssh_approval_required unless
 * approval is "wait", in which case the link is shown and the call waits until the approval deadline.
 */
export async function ssh(ctx: Context, call: SshCall): Promise<RunResult> {
  const policy = call.approval ?? (ctx.interactive ? "wait" : "fail");
  const abort = new AbortController();
  let approvalSeen = false;
  let link: string | undefined;
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  let approvalTimedOut = false;

  const onStderrLine = (line: string): "kill" | undefined => {
    if (APPROVAL_LINE.test(line)) approvalSeen = true;
    if (approvalSeen && !link) link = line.match(URL)?.[0];
    if (!approvalSeen) return undefined;
    if (policy === "fail") return link ? "kill" : undefined;
    if (link && !approvalTimer) {
      if (!call.run?.onStderr) ctx.io.stderr(`${line}\n`);
      approvalTimer = setTimeout(() => {
        approvalTimedOut = true;
        abort.abort();
      }, approvalDeadlineMs(ctx));
    } else if (!call.run?.onStderr) {
      ctx.io.stderr(`${line}\n`);
    }
    return undefined;
  };

  const deadline = call.deadlineMs === undefined ? sshDeadlineMs(ctx) : call.deadlineMs;
  let result: RunResult;
  try {
    result = await ctx.runner.run("ssh", sshArgs(ctx, call), {
      ...call.run,
      deadlineMs: deadline ?? undefined,
      phase: `${call.phase} on ${call.target}`,
      onStderrLine,
      signal: abort.signal,
    });
  } finally {
    if (approvalTimer) clearTimeout(approvalTimer);
  }

  if ((result.killedByWatcher || approvalTimedOut) && link) {
    throw approvalRequired(call.target, link, approvalTimedOut);
  }
  return result;
}

export function approvalWatcher() {
  let seen = false;
  let link: string | undefined;
  return {
    promptSeenAfter(line: string): boolean {
      if (APPROVAL_LINE.test(line)) seen = true;
      if (seen && !link) link = line.match(URL)?.[0];
      return seen;
    },
    get link() {
      return link;
    },
  };
}

export function approvalRequired(target: string, link: string, timedOut = false): FleetError {
  return new FleetError(
    "access",
    "ssh_approval_required",
    timedOut
      ? `SSH login to ${target} was not approved before the deadline.`
      : `SSH login to ${target} needs interactive approval.`,
    {
      remedy: `Open ${link} to approve, then retry.`,
      details: { target, link },
    },
  );
}

const PATTERNS: { re: RegExp; make: (target: string, line: string) => FleetError }[] = [
  {
    re: /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .* host key is known/i,
    make: (target, line) =>
      new FleetError(
        "access",
        "host_key_verification_failed",
        `Host key verification failed for ${target}.`,
        {
          remedy: `Check the host's identity, then fix the entry in ~/.ssh/known_hosts (ssh-keygen -R HOST).`,
          details: { target, ssh: line },
        },
      ),
  },
  {
    re: /Permission denied|Too many authentication failures/i,
    make: (target, line) =>
      new FleetError("access", "ssh_auth_failed", `SSH login to ${target} was refused.`, {
        remedy: `Check that ssh ${target} works with your key and SSH config.`,
        details: { target, ssh: line },
      }),
  },
  {
    re: /Could not resolve hostname|Name or service not known|nodename nor servname/i,
    make: (target, line) =>
      new FleetError(
        "unavailable",
        "name_resolution_failed",
        `Cannot resolve the host name of ${target}.`,
        {
          retryable: true,
          remedy: "Check that Tailscale is connected on this Mac (MagicDNS) and the name is right.",
          details: { target, ssh: line },
        },
      ),
  },
  {
    re: /timed out|Connection refused|No route to host|Network is unreachable|Connection closed by|Connection reset|kex_exchange_identification/i,
    make: (target, line) =>
      new FleetError("unavailable", "host_unreachable", `Cannot reach ${target} over SSH.`, {
        retryable: true,
        remedy: `Check that the host is powered on and on the tailnet, then retry. fleet doctor can help.`,
        details: { target, ssh: line },
      }),
  },
];

/**
 * When ssh itself failed, the FleetError for it. ssh exits 255 for its own failures, and a
 * remote program may also exit 255: Fleet treats 255 as ssh's only when stderr carries one of
 * ssh's own diagnostics.
 */
export function sshFailure(target: string, result: RunResult): FleetError | undefined {
  if (result.exitCode !== 255) return undefined;
  const lines = result.stderr.split("\n");
  for (const { re, make } of PATTERNS) {
    const line = lines.find((l) => re.test(l));
    if (line) return make(target, line.trim());
  }
  const sshLine = lines.find((l) => /^ssh: /.test(l));
  if (sshLine) {
    return new FleetError(
      "unavailable",
      "ssh_failed",
      `ssh to ${target} failed: ${sshLine.trim()}`,
      {
        retryable: true,
        details: { target, ssh: sshLine.trim() },
      },
    );
  }
  return undefined;
}

/** Run a short command that must succeed, turning every failure into a FleetError. */
export async function sshCheck(ctx: Context, call: SshCall): Promise<RunResult> {
  const result = await ssh(ctx, call);
  const failure = sshFailure(call.target, result);
  if (failure) throw failure;
  return result;
}
