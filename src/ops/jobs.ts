import type { Context } from "../context";
import { usageError } from "../errors";
import type { Backend } from "../state/hosts";
import { withLock } from "../state/lock";
import { resolveSecrets } from "./secrets";
import {
  DEFAULT_READ_LINES,
  hostBackendAndLabel,
  planSecretsBeforeAnyRemoteCall,
  resolveSession,
} from "./sessions";

const RUN_USAGE =
  "fleet run NAME --session LABEL [--cwd PATH] [--secrets SET]... -- PROGRAM ARG...";
const WAIT_USAGE = "fleet wait NAME --session LABEL [--timeout SECONDS] [--lines N]";

export interface RunRequest {
  name: string;
  label?: string;
  argv: string[] | undefined;
  cwd?: string;
  /** Secret sets placed in the environment of a session this call creates, as open does. */
  secrets?: string[];
}

export interface RunData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  /** Whether this call created the session. */
  created: boolean;
  argv: string[];
  cwd: string | null;
  /** Present when --secrets was passed. Names only, never a value. */
  secrets?: { sets: string[]; names: string[]; delivered: boolean; reason?: "session_exists" };
}

/**
 * Start a program as the session's one job and return at once, creating the session as open
 * does. Under the host lock, so the busy check and the start are one step. Never starts a machine.
 */
export async function runJob(ctx: Context, req: RunRequest): Promise<RunData> {
  const target = hostBackendAndLabel(ctx, "run", RUN_USAGE, req.name, req.label);
  const { host, label, backend } = target;
  if (!req.argv || req.argv.length === 0) {
    throw usageError("fleet run needs a program after --.", `Usage: ${RUN_USAGE}`);
  }
  const argv = req.argv;
  const plan = planSecretsBeforeAnyRemoteCall(ctx, host, req.secrets);
  await backend.jobCheck?.(ctx, host);
  const { session, created } = await withLock(ctx, `host-${host.name}`, async () => {
    const ensured = await backend.ensure(
      ctx,
      host,
      label,
      req.cwd,
      plan && (() => resolveSecrets(ctx, plan)),
    );
    await backend.startJob(ctx, host, ensured.session, { argv, cwd: req.cwd });
    return ensured;
  });
  const secrets = plan && {
    sets: plan.sets,
    names: plan.names,
    delivered: created,
    ...(created ? {} : { reason: "session_exists" as const }),
  };
  if (secrets && !created && !ctx.json) {
    ctx.io.stderr(`Session ${session.label} already exists; secrets were not sent.\n`);
  }
  return {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    created,
    argv,
    cwd: req.cwd ?? null,
    ...(secrets ? { secrets } : {}),
  };
}

export interface WaitRequest {
  name: string;
  label?: string;
  timeout?: string;
  lines?: string;
}

export interface WaitData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  exitCode: number;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  lines: number;
  text: string;
}

function wholeNumber(value: string, flag: string, min: number): number {
  if (!/^\d+$/.test(value) || Number(value) < min) {
    throw usageError(
      `${flag} must be a ${min === 0 ? "whole" : "positive"} number, not ${JSON.stringify(value)}.`,
      `Usage: ${WAIT_USAGE}`,
    );
  }
  return Number(value);
}

/**
 * Block until the session's job ends and return how it ended, from the record on the host.
 * A job that already ended answers at once. Never takes the host lock, prompts or starts a machine.
 */
export async function waitForJob(ctx: Context, req: WaitRequest): Promise<WaitData> {
  const target = hostBackendAndLabel(ctx, "wait", WAIT_USAGE, req.name, req.label);
  const { host, label, backend } = target;
  const lines = req.lines === undefined ? DEFAULT_READ_LINES : wholeNumber(req.lines, "--lines", 1);
  const timeoutSeconds =
    req.timeout === undefined ? undefined : wholeNumber(req.timeout, "--timeout", 0);
  const session = await resolveSession(ctx, backend, host, label);
  const result = await backend.waitJob(ctx, host, session, { timeoutSeconds, lines });
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  return {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    exitCode: result.exitCode,
    startedAt: iso(result.startedAt),
    endedAt: iso(result.endedAt),
    durationSeconds: Math.max(0, result.endedAt - result.startedAt),
    lines,
    text: result.text,
  };
}
