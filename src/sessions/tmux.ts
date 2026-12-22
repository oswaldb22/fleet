/**
 * The tmux backend. Every tmux command runs over SSH. The session name is the label and the ID.
 * Sessions are created detached and addressed with an exact-name target (=NAME).
 */
import { FleetError } from "../errors";
import {
  CWD_MISSING,
  ENV_DELIVERY_FAILED,
  envFrame,
  envPrelude,
  loginShell,
  reuseOptions,
  shQuote,
  sshCheck,
} from "../ssh/transport";
import {
  ambiguousLabel,
  cwdMissing,
  type Ensured,
  type HostRef,
  matchLabel,
  type SessionBackend,
  type SessionInfo,
  type SessionKey,
} from "./backend";
import {
  JOB_RUNNING,
  jobCwdMissing,
  jobDir,
  jobRunning,
  jobWrapperScript,
  newJobRecordScript,
  waitForJobRecord,
} from "./jobs";

/** Each line carries a literal prefix so output from the login profile is never mistaken for a session. */
const FORMAT = "fleet-session\t#{session_name}\t#{session_attached}\t#{session_path}";

/** List sessions; "no server running" means none. */
const LIST_SCRIPT = `out=$(tmux list-sessions -F ${shQuote(FORMAT)} 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  case "$out" in *"no server running"*|*"error connecting"*|*"No such file or directory"*) exit 0 ;; esac
  printf '%s\\n' "$out" >&2; exit $rc
fi
printf '%s\\n' "$out"`;

function parse(stdout: string): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("fleet-session\t")) continue;
    const [name, attached, path] = line.slice("fleet-session\t".length).split("\t");
    if (!name) continue;
    sessions.push({
      id: name,
      label: name,
      state: Number(attached) > 0 ? "attached" : "detached",
      path,
    });
  }
  return sessions;
}

function tmuxFailure(host: HostRef, what: string, stderr: string, exitCode: number): FleetError {
  const message = stderr.trim().split("\n").pop() ?? "";
  if (exitCode === 127 || /command not found|not found/.test(message)) {
    return new FleetError(
      "unavailable",
      "backend_missing",
      `tmux is not available on ${host.name}.`,
      {
        remedy: `Install tmux on the host (for example: sudo apt install tmux). fleet doctor ${host.name} checks it.`,
        details: { host: host.name, backend: "tmux" },
      },
    );
  }
  return new FleetError(
    "other",
    "backend_failed",
    `tmux ${what} failed on ${host.name}: ${message}`,
    {
      details: { host: host.name, backend: "tmux", exitCode, stderr: message },
    },
  );
}

/** argv that attaches to a session; the name is quoted when it is not a plain word. */
export function tmuxAttachArgv(target: string, id: string): string[] {
  if (/^[A-Za-z0-9._-]+$/.test(id))
    return ["ssh", "-t", target, "tmux", "attach-session", "-t", `=${id}`];
  return ["ssh", "-t", target, `tmux attach-session -t ${shQuote(`=${id}`)}`];
}

const SESSION_EXISTS = "fleet: session exists";

const TMUX_KEYS: Record<SessionKey, string> = {
  enter: "Enter",
  escape: "Escape",
  tab: "Tab",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  backspace: "BSpace",
  space: "Space",
  "ctrl-c": "C-c",
  "ctrl-d": "C-d",
};

const activePaneOfExactSession = (id: string) => shQuote(`=${id}:`);

/**
 * Shell code that types the text it reads on stdin into the pane, literally. The text reaches
 * tmux as one quoted argument of a remote command and never passes through eval; the x keeps
 * trailing newlines that $(...) would strip.
 */
export function sendTextScript(id: string, enter: boolean): string {
  const t = activePaneOfExactSession(id);
  return `fleet_text=$(cat; printf x) || exit 125
fleet_text=\${fleet_text%x}
if [ -n "$fleet_text" ]; then tmux send-keys -t ${t} -l -- "$fleet_text" || exit $?; fi${
    enter ? `\ntmux send-keys -t ${t} Enter` : ""
  }`;
}

function tmuxQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The stdin frame secretSessionScript reads: each value as one tmux-quoted line. */
export function secretSessionFrame(env: Record<string, string>): Uint8Array {
  return envFrame(Object.fromEntries(Object.entries(env).map(([n, v]) => [n, tmuxQuote(v)])));
}

function resolvedCwd(cwd: string | undefined): { resolveStep: string; newSessionArg: string } {
  if (cwd === undefined) return { resolveStep: "", newSessionArg: "" };
  return {
    resolveStep: `d=$(cd -- ${shQuote(cwd)} 2>/dev/null && pwd) || { printf '%s %s\\n' ${shQuote(CWD_MISSING)} ${shQuote(cwd)} >&2; exit 125; }; `,
    newSessionArg: ' -c "$d"',
  };
}

/**
 * Shell code that creates the session through a control-mode client fed on its stdin, so the
 * values reach tmux without entering an argument list. The frame on stdin carries each value
 * already quoted for tmux, so the shell only joins text with builtins. The variables stay
 * unexported: a client that starts the tmux server hands it its own environment, which
 * becomes tmux's global environment. The control client's output never leaves the host.
 */
export function secretSessionScript(label: string, cwd?: string): string {
  const target = `=${label}`;
  const dir = resolvedCwd(cwd);
  const store = `[ "$fleet_lines" -eq 1 ] || fleet_fail
  case $fleet_val in "'"*"'") ;; *) fleet_fail ;; esac
  fleet_cmds="\${fleet_cmds}set-environment -t ${target} $fleet_name $fleet_val
"`;
  return `set +a
${dir.resolveStep}fleet_cmds=
${envPrelude(store)}
fleet_out=$({ printf '%s' "$fleet_cmds"; printf '%s\\n' ${shQuote(`respawn-pane -k -t ${target}:`)} detach; } | tmux -C new-session -s ${shQuote(label)}${dir.newSessionArg} 2>&1); fleet_rc=$?
unset fleet_cmds
[ "$fleet_rc" -eq 127 ] && exit 127
fleet_nl='
'
case "$fleet_nl$fleet_out" in
  *"\${fleet_nl}duplicate session"*) printf '%s\\n' ${shQuote(SESSION_EXISTS)} >&2; exit 125 ;;
  *"$fleet_nl%error"*) fleet_rc=1 ;;
esac
[ "$fleet_rc" -eq 0 ] && exit 0
tmux kill-session -t ${shQuote(target)} >/dev/null 2>&1
printf '%s\\n' ${shQuote(ENV_DELIVERY_FAILED)} >&2; exit 125`;
}

/**
 * Shell code that starts the job in a new window of the session, unless a job still runs
 * there. The wrapper arrives on stdin, so the program's arguments never enter an argument list.
 */
export function startJobScript(id: string, cwd?: string): string {
  const window = `exec /bin/sh ${jobDir(id)}/run`;
  return `${newJobRecordScript(id, cwd)}
fleet_pid=$(tmux new-window -t ${shQuote(`=${id}:`)} -n run -P -F '#{pane_pid}'${resolvedCwd(cwd).newSessionArg} ${shQuote(window)}) || { fleet_rc=$?; rm -rf "$fleet_job"; exit $fleet_rc; }
printf '%s\\n' "$fleet_pid" > "$fleet_job/pid"`;
}

function deliveryFailed(host: HostRef, label: string, problem: string): FleetError {
  return new FleetError("other", "secret_delivery_failed", problem, {
    remedy: `No session named ${label} was left on ${host.name}. Check fleet doctor ${host.name}, then retry.`,
    details: { host: host.name, backend: "tmux", label },
  });
}

export const tmuxBackend: SessionBackend = {
  name: "tmux",
  sessionSecrets: true,

  async list(ctx, host) {
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(LIST_SCRIPT),
      phase: "tmux session listing",
    });
    if (result.exitCode !== 0)
      throw tmuxFailure(host, "list-sessions", result.stderr, result.exitCode);
    return parse(result.stdout);
  },

  async ensure(ctx, host, label, cwd, resolveEnv): Promise<Ensured> {
    const existing = matchLabel(await this.list(ctx, host), label);
    if (existing.length > 1) throw ambiguousLabel(host.name, label, existing);
    if (existing[0]) return { session: existing[0], created: false };

    const env = await resolveEnv?.();
    const dir = resolvedCwd(cwd);
    const multiline = Object.keys(env ?? {}).find((name) => /[\r\n\0]/.test(env?.[name] ?? ""));
    if (multiline) {
      throw deliveryFailed(
        host,
        label,
        `${multiline} spans more than one line, which a session's environment cannot carry.`,
      );
    }
    const script =
      env === undefined
        ? `${dir.resolveStep}tmux new-session -d -s ${shQuote(label)}${dir.newSessionArg}`
        : secretSessionScript(label, cwd);
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(script),
      phase: "tmux session creation",
      run: env && { stdin: secretSessionFrame(env) },
    });
    if (result.exitCode === 125 && result.stderr.includes(CWD_MISSING)) {
      throw cwdMissing(host.name, cwd ?? "");
    }
    if (env !== undefined && result.exitCode !== 0) {
      if (result.exitCode === 125 && result.stderr.includes(SESSION_EXISTS)) {
        const raced = matchLabel(await this.list(ctx, host), label);
        if (raced.length === 1 && raced[0]) return { session: raced[0], created: false };
      }
      if (result.exitCode === 127) throw tmuxFailure(host, "new-session", "", 127);
      throw deliveryFailed(
        host,
        label,
        `The secrets were not delivered to a new tmux session ${label} on ${host.name}.`,
      );
    }
    if (result.exitCode !== 0) {
      // Someone created it outside Fleet between our listing and creation: use theirs.
      if (/duplicate session/.test(result.stderr)) {
        const raced = matchLabel(await this.list(ctx, host), label);
        if (raced.length === 1 && raced[0]) return { session: raced[0], created: false };
      }
      throw tmuxFailure(host, "new-session", result.stderr, result.exitCode);
    }
    const created = matchLabel(await this.list(ctx, host), label);
    if (created.length !== 1 || !created[0]) {
      throw new FleetError(
        "other",
        "backend_failed",
        `tmux created ${label} on ${host.name} but it is not listed.`,
        {
          details: { host: host.name, backend: "tmux", label },
        },
      );
    }
    return { session: created[0], created: true };
  },

  presentation(_ctx, host, session) {
    return { attach: tmuxAttachArgv(host.record.ssh_target, session.id) };
  },

  async present(ctx, host, session) {
    const [program, ...args] = tmuxAttachArgv(host.record.ssh_target, session.id);
    const reuse = reuseOptions(ctx);
    // Replaces the Fleet process: the attach owns this terminal from here on.
    ctx.runner.replace(program as string, reuse.length ? ["-a", "-x", ...reuse, ...args] : args);
    return { presentation: "attached" };
  },

  async send(ctx, host, session, input) {
    const script =
      "key" in input
        ? `tmux send-keys -t ${activePaneOfExactSession(session.id)} ${TMUX_KEYS[input.key]}`
        : sendTextScript(session.id, input.enter);
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(script),
      phase: "tmux send-keys",
      run: "text" in input ? { stdin: new TextEncoder().encode(input.text) } : undefined,
    });
    if (result.exitCode !== 0) throw tmuxFailure(host, "send-keys", result.stderr, result.exitCode);
  },

  async capture(ctx, host, session, lines) {
    // -S -N starts N lines into the history, so the visible screen's blank tail cannot crowd
    // out the lines asked for; the caller keeps the last N.
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(
        `tmux capture-pane -p -J -t ${activePaneOfExactSession(session.id)} -S -${lines}`,
      ),
      phase: "tmux capture-pane",
    });
    if (result.exitCode !== 0)
      throw tmuxFailure(host, "capture-pane", result.stderr, result.exitCode);
    return result.stdout;
  },

  async close(ctx, host, session) {
    // The job's record goes with its session, so a new session with the label has no job.
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(
        `tmux kill-session -t ${shQuote(`=${session.id}`)} || exit $?\nrm -rf ${jobDir(session.id)}`,
      ),
      phase: "tmux session close",
    });
    if (result.exitCode !== 0)
      throw tmuxFailure(host, "kill-session", result.stderr, result.exitCode);
  },

  async startJob(ctx, host, session, job) {
    const result = await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(startJobScript(session.id, job.cwd)),
      phase: "tmux job start",
      run: { stdin: new TextEncoder().encode(jobWrapperScript(session.id, job.argv)) },
    });
    if (result.exitCode === 125 && result.stderr.includes(CWD_MISSING)) {
      throw jobCwdMissing(host, job.cwd);
    }
    if (result.exitCode === 125 && result.stderr.includes(JOB_RUNNING)) {
      throw jobRunning(host, session, "tmux");
    }
    if (result.exitCode !== 0)
      throw tmuxFailure(host, "new-window", result.stderr, result.exitCode);
  },

  waitJob(ctx, host, session, wait) {
    return waitForJobRecord(ctx, host, session, "tmux", wait, (stderr, exitCode) =>
      tmuxFailure(host, "job wait", stderr, exitCode),
    );
  },
};
