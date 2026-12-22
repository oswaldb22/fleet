import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import type { RunOptions } from "../process/runner";
import {
  CWD_MISSING,
  ENV_DELIVERY_FAILED,
  envFrame,
  execCommand,
  ssh,
  sshFailure,
} from "../ssh/transport";
import { getHost, validateName } from "../state/hosts";
import { planSecretSets, resolveSecrets } from "./secrets";

export const DEFAULT_MAX_OUTPUT = 1024 * 1024;

export interface ExecRequest {
  name: string;
  argv: string[] | undefined;
  cwd?: string;
  /** Secret set names; their variables are merged. */
  secrets?: string[];
  maxOutput?: string;
}

export interface ExecData {
  host: string;
  sshTarget: string;
  cwd: string | null;
  exitCode: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

function parseMaxOutput(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MAX_OUTPUT;
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw usageError(
      `--max-output must be a positive number of bytes, not ${JSON.stringify(value)}.`,
      "Example: --max-output 4194304",
    );
  }
  return Number(value);
}

/**
 * Run a program over SSH in the foreground. The remote exit status is returned untouched;
 * every failure of Fleet or of the connection is thrown (and becomes exit 125).
 * In stream mode stdout and stderr go straight to Fleet's own; in JSON mode they are captured.
 */
export async function execOnHost(ctx: Context, req: ExecRequest): Promise<ExecData> {
  if (!req.argv || req.argv.length === 0) {
    throw usageError(
      "fleet exec needs a program after --.",
      "Usage: fleet exec NAME [--cwd PATH] -- PROGRAM ARG...",
    );
  }
  const maxOutput = parseMaxOutput(req.maxOutput);
  const name = validateName(req.name, "host name");
  const host = getHost(ctx, name);
  const target = host.ssh_target;
  // Resolved on the controller just before launch; any failure stops here, before ssh starts.
  const plan = req.secrets?.length ? planSecretSets(ctx, req.secrets) : undefined;
  const env = plan && (await resolveSecrets(ctx, plan));
  const stdin: RunOptions["stdin"] = env ? { prefix: envFrame(env), rest: "inherit" } : "inherit";

  const result = await ssh(ctx, {
    target,
    command: execCommand(req.argv, req.cwd, env !== undefined),
    phase: "exec",
    deadlineMs: null,
    run: ctx.json
      ? { stdin, captureLimit: maxOutput }
      : {
          stdin,
          stdout: "inherit",
          onStderr: (chunk) => ctx.io.stderr(chunk),
          // Enough to recognize ssh's own diagnostics; the stream itself is forwarded whole.
          captureLimit: 64 * 1024,
        },
  });

  const failure = sshFailure(target, result);
  if (failure) throw failure;
  if (result.exitCode === 125 && env !== undefined && result.stderr.includes(ENV_DELIVERY_FAILED)) {
    throw new FleetError(
      "other",
      "secret_delivery_failed",
      `The host's login shell did not accept the secret ${plan?.sets.length === 1 ? "set" : "sets"} ${plan?.sets.join(", ")}.`,
      {
        remedy: `Check that the login shell on ${name} is POSIX-compatible and that its profile does not read stdin.`,
        details: { host: name, sets: plan?.sets },
      },
    );
  }
  if (result.exitCode === 125 && req.cwd !== undefined && result.stderr.includes(CWD_MISSING)) {
    throw new FleetError(
      "invalidInput",
      "remote_cwd_missing",
      `Directory ${req.cwd} does not exist on ${name}.`,
      {
        remedy: `Create it first, e.g. fleet exec ${name} -- mkdir -p ${req.cwd}`,
        details: { host: name, cwd: req.cwd },
      },
    );
  }

  const data: ExecData = {
    host: name,
    sshTarget: target,
    cwd: req.cwd ?? null,
    exitCode: result.exitCode,
  };
  if (ctx.json) {
    data.stdout = result.stdout;
    data.stderr = result.stderr;
    data.stdoutTruncated = result.stdoutTruncated;
    data.stderrTruncated = result.stderrTruncated;
  }
  return data;
}
