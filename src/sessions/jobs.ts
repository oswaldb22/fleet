/**
 * The record of a session's job, kept on the host in ~/.fleet/jobs/ID/ by both backends:
 * the wrapper (run), the start time (started), the wrapper's process ID (pid), the combined
 * output (output) and, once all output is in, the exit status and end time (result).
 * A backend starts the wrapper in its own way; the record is read over SSH.
 */
import type { Context } from "../context";
import { FleetError } from "../errors";
import { CWD_MISSING, loginShell, shQuote, sshCheck } from "../ssh/transport";
import type { Backend } from "../state/hosts";
import { type HostRef, type JobResult, lastLines, type SessionInfo } from "./backend";

/** A session's job directory on the host, as shell code: its files outlive the controller. */
export const jobDir = (id: string) => `"$HOME/.fleet/jobs/"${shQuote(id)}`;

export const JOB_RUNNING = "fleet: job running";
const NO_JOB = "fleet: no job";
const JOB_LOST = "fleet: job lost";
const WAIT_TIMED_OUT = "fleet: wait timed out";
const JOB_HEADER = "fleet-job";

/**
 * The script a job's window or block runs. The program goes through the login shell, as exec
 * does. Its output shows on the screen and is copied to the job's output file; the result
 * file, with the status and the end time, appears only once all output is in. With
 * `recordsOwnPid` the script writes its process ID itself, for a backend that does not report it.
 */
export function jobWrapperScript(id: string, argv: string[], recordsOwnPid = false): string {
  const program = `exec ${argv.map(shQuote).join(" ")}`;
  const ownPid = recordsOwnPid ? `printf '%s\\n' "$$" > "$fleet_job/pid"\n` : "";
  return `fleet_job=${jobDir(id)}
${ownPid}{ "\${SHELL:-/bin/sh}" -l -c ${shQuote(program)}; printf '%s\\n' "$?" > "$fleet_job/status"; } 2>&1 | tee "$fleet_job/output"
fleet_rc=125
[ -f "$fleet_job/status" ] && read -r fleet_rc < "$fleet_job/status"
printf '%s %s\\n' "$fleet_rc" "$(date +%s)" > "$fleet_job/result.tmp" && mv -f "$fleet_job/result.tmp" "$fleet_job/result"
`;
}

/**
 * Shell code that replaces the session's job record with a new one, unless a job still runs
 * there: it resolves `cwd` into $d, then reads the wrapper from stdin, so the program's
 * arguments never enter an argument list.
 */
export function newJobRecordScript(id: string, cwd?: string): string {
  const resolve =
    cwd === undefined
      ? ""
      : `d=$(cd -- ${shQuote(cwd)} 2>/dev/null && pwd) || { printf '%s %s\\n' ${shQuote(CWD_MISSING)} ${shQuote(cwd)} >&2; exit 125; }; `;
  return `umask 077
fleet_job=${jobDir(id)}
${resolve}if [ -f "$fleet_job/pid" ] && [ ! -f "$fleet_job/result" ] && kill -0 "$(cat "$fleet_job/pid")" 2>/dev/null; then
  printf '%s\\n' ${shQuote(JOB_RUNNING)} >&2; exit 125
fi
rm -rf "$fleet_job" && mkdir -p "$fleet_job" && cat > "$fleet_job/run" && date +%s > "$fleet_job/started" || exit 1`;
}

/**
 * Shell code that waits on the host until the job's result file appears, then prints a header
 * line and the tail of the output. A job whose process is gone without a result is lost.
 */
export function waitJobScript(id: string, lines: number, timeoutSeconds?: number): string {
  const timed = timeoutSeconds !== undefined;
  const deadline = timed ? `fleet_deadline=$(($(date +%s) + ${timeoutSeconds}))\n` : "";
  const giveUp = timed
    ? `  [ "$(date +%s)" -lt "$fleet_deadline" ] || { printf '%s\\n' ${shQuote(WAIT_TIMED_OUT)} >&2; exit 125; }\n`
    : "";
  return `fleet_job=${jobDir(id)}
[ -f "$fleet_job/started" ] || { printf '%s\\n' ${shQuote(NO_JOB)} >&2; exit 125; }
${deadline}while [ ! -f "$fleet_job/result" ]; do
  if [ -f "$fleet_job/pid" ] && ! kill -0 "$(cat "$fleet_job/pid")" 2>/dev/null; then
    [ -f "$fleet_job/result" ] && break
    printf '%s\\n' ${shQuote(JOB_LOST)} >&2; exit 125
  fi
${giveUp}  sleep 1
done
read -r fleet_rc fleet_ended < "$fleet_job/result"
read -r fleet_started < "$fleet_job/started"
printf '${JOB_HEADER}\\t%s\\t%s\\t%s\\n' "$fleet_rc" "$fleet_started" "$fleet_ended"
tail -n ${lines} "$fleet_job/output" 2>/dev/null
exit 0`;
}

/** The header line and the output after it; a login profile may print before both. */
function parseJobResult(stdout: string, lines: number): JobResult | undefined {
  const header = `${JOB_HEADER}\t`;
  const at = stdout.startsWith(header) ? 0 : stdout.indexOf(`\n${header}`) + 1;
  if (at === 0 && !stdout.startsWith(header)) return undefined;
  const end = stdout.indexOf("\n", at);
  const fields = stdout.slice(at + header.length, end < 0 ? undefined : end).split("\t");
  const [exitCode, startedAt, endedAt] = fields.map(Number);
  if (fields.length !== 3 || [exitCode, startedAt, endedAt].some((n) => !Number.isInteger(n)))
    return undefined;
  return {
    exitCode: exitCode as number,
    startedAt: startedAt as number,
    endedAt: endedAt as number,
    text: lastLines(end < 0 ? "" : stdout.slice(end + 1), lines),
  };
}

export function jobCwdMissing(host: HostRef, cwd: string | undefined): FleetError {
  return new FleetError(
    "invalidInput",
    "remote_cwd_missing",
    `Directory ${cwd} does not exist on ${host.name}; nothing was started.`,
    {
      remedy: `Create it first (fleet exec ${host.name} -- mkdir -p ${cwd}), or drop --cwd.`,
      details: { host: host.name, cwd },
    },
  );
}

export function jobRunning(host: HostRef, session: SessionInfo, backend: Backend): FleetError {
  return new FleetError(
    "conflict",
    "job_running",
    `A job is still running in ${backend} session ${session.label} on ${host.name}; nothing was started.`,
    {
      remedy: `Wait for it with fleet wait ${host.name} --session ${session.label}, or end it with its session: fleet close ${host.name} --session ${session.label} --yes.`,
      details: { host: host.name, backend, sessionId: session.id, label: session.label },
    },
  );
}

/**
 * Wait over SSH for the job's record to hold a result. `failure` names any other ending in
 * the backend's own terms.
 */
export async function waitForJobRecord(
  ctx: Context,
  host: HostRef,
  session: SessionInfo,
  backend: Backend,
  wait: { timeoutSeconds?: number; lines: number },
  failure: (stderr: string, exitCode: number) => FleetError,
): Promise<JobResult> {
  const result = await sshCheck(ctx, {
    target: host.record.ssh_target,
    command: loginShell(waitJobScript(session.id, wait.lines, wait.timeoutSeconds)),
    phase: `${backend} job wait`,
    deadlineMs: null,
  });
  const details = { host: host.name, backend, sessionId: session.id, label: session.label };
  const where = `${backend} session ${session.label} on ${host.name}`;
  if (result.exitCode === 125 && result.stderr.includes(NO_JOB)) {
    throw new FleetError("unknownTarget", "no_job", `${where} has no job to wait for.`, {
      remedy: `Start one with fleet run ${host.name} --session ${session.label} -- PROGRAM ARG...`,
      details,
    });
  }
  if (result.exitCode === 125 && result.stderr.includes(WAIT_TIMED_OUT)) {
    throw new FleetError(
      "unavailable",
      "job_wait_timeout",
      `The job in ${where} was still running after ${wait.timeoutSeconds} s.`,
      {
        retryable: true,
        remedy: `It keeps running. Wait again with fleet wait ${host.name} --session ${session.label}.`,
        details: { ...details, timeoutSeconds: wait.timeoutSeconds },
      },
    );
  }
  if (result.exitCode === 125 && result.stderr.includes(JOB_LOST)) {
    throw new FleetError(
      "other",
      "job_lost",
      `The job in ${where} ended without recording its exit status.`,
      {
        remedy: `Something outside Fleet ended it, or the host restarted. Start it again with fleet run ${host.name} --session ${session.label} -- PROGRAM ARG...`,
        details,
      },
    );
  }
  const parsed = result.exitCode === 0 ? parseJobResult(result.stdout, wait.lines) : undefined;
  if (!parsed) throw failure(result.stderr, result.exitCode);
  return parsed;
}
