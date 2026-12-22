/**
 * The Rex backend. Fleet drives the local rex CLI, always with an explicit -S selector,
 * and never installs, updates, restarts or reconfigures a Rex server or app.
 */
import type { Context } from "../context";
import { type FailureClass, FleetError } from "../errors";
import { CWD_MISSING, loginShell, shQuote, sshCheck, sshDeadlineMs } from "../ssh/transport";
import type { HostRecord } from "../state/hosts";
import {
  ambiguousLabel,
  cwdMissing,
  type HostRef,
  matchLabel,
  type SessionBackend,
  type SessionInfo,
  type SessionKey,
  secretsUnsupported,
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

export const REX_FEATURES = {
  create: "session.create",
  list: "session.list",
  clients: "client.list",
  destroy: "session.destroy",
  run: "session.new_window",
} as const;
export type RexFeature = keyof typeof REX_FEATURES;

/**
 * Showing a session is an action of the Rex app, not a server method: `rex api list` never
 * names it, and `rex -C CLIENT actions` does.
 */
export const REX_APP_ACTION = "session.select";

/** The -S selector: the saved host label, or an ssh:// address built from the SSH target. */
export function rexSelector(record: HostRecord): string {
  return record.rex_host ?? `ssh://${record.ssh_target}`;
}

export function rexUpdateCommand(record: HostRecord): string {
  return `rex server install ssh://${record.ssh_target}`;
}

/** The Rex CLI's own statuses 1-4, mapped to Fleet's classes. */
const REX_EXIT: Record<number, [FailureClass, string]> = {
  1: ["other", "rex_failed"],
  2: ["other", "rex_invalid_command"],
  3: ["unknownTarget", "rex_target_not_found"],
  4: ["unavailable", "rex_server_unreachable"],
};

export function rexFailure(
  selector: string,
  args: string[],
  exitCode: number,
  stderr: string,
): FleetError {
  const [failureClass, code] = REX_EXIT[exitCode] ?? ["other", "rex_failed"];
  const message = stderr.trim().split("\n").pop() || `exit ${exitCode}`;
  return new FleetError(
    failureClass,
    code,
    `rex ${args[0] ?? ""} on ${selector} failed: ${message}`,
    {
      retryable: exitCode === 4,
      remedy:
        exitCode === 4
          ? `Check that the Rex server on ${selector} is running and reachable.`
          : undefined,
      details: { selector, rexExitCode: exitCode, stderr: message },
    },
  );
}

interface RexResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function rexRaw(
  ctx: Context,
  selector: string,
  args: string[],
  client?: string,
  stdin?: Uint8Array,
): Promise<RexResult> {
  const full = ["-S", selector, ...(client ? ["-C", client] : []), ...args];
  return ctx.runner.run("rex", full, {
    deadlineMs: sshDeadlineMs(ctx),
    phase: `rex ${args[0]} on ${selector}`,
    ...(stdin ? { stdin } : {}),
  });
}

async function rexOk(ctx: Context, selector: string, args: string[], stdin?: Uint8Array) {
  const result = await rexRaw(ctx, selector, args, undefined, stdin);
  if (result.exitCode !== 0) throw rexFailure(selector, args, result.exitCode, result.stderr);
  return result;
}

const REX_KEYS: Record<SessionKey, string> = {
  enter: "enter",
  escape: "escape",
  tab: "tab",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  backspace: "backspace",
  space: "space",
  "ctrl-c": "ctrl+c",
  "ctrl-d": "ctrl+d",
};

async function rexJson(
  ctx: Context,
  selector: string,
  args: string[],
  client?: string,
): Promise<unknown> {
  const result = await rexRaw(ctx, selector, args, client);
  if (result.exitCode !== 0) throw rexFailure(selector, args, result.exitCode, result.stderr);
  try {
    return JSON.parse(result.stdout || "null");
  } catch {
    throw new FleetError(
      "other",
      "rex_bad_output",
      `rex ${args[0]} on ${selector} printed something other than JSON.`,
      {
        details: { selector, stdout: result.stdout.slice(0, 500) },
      },
    );
  }
}

/** The labels of the hosts this controller's Rex has stored (`rex hosts`). Reads only. */
export async function storedRexHosts(ctx: Context): Promise<string[]> {
  const args = ["hosts", "list", "--json"];
  const result = await ctx.runner.run("rex", args, {
    deadlineMs: sshDeadlineMs(ctx),
    phase: "rex hosts list",
  });
  const unreadable = (why: string) =>
    new FleetError("other", "rex_hosts_unreadable", `rex hosts list failed: ${why}`);
  if (result.exitCode !== 0) {
    throw unreadable(result.stderr.trim().split("\n").pop() || `exit ${result.exitCode}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(result.stdout);
  } catch {
    throw unreadable("it printed something other than JSON");
  }
  return [...new Set(asList(doc, "hosts").flatMap((h) => str(h, "label") ?? []))];
}

const featureCache = new Map<string, Set<string>>();

/** Which of the server's API methods exist, from `rex api list -q` (no side effects). */
export async function rexMethods(ctx: Context, selector: string): Promise<Set<string>> {
  const cached = featureCache.get(selector);
  if (cached) return cached;
  const result = await rexRaw(ctx, selector, ["api", "list", "-q"]);
  if (result.exitCode !== 0) throw rexFailure(selector, ["api"], result.exitCode, result.stderr);
  const methods = new Set(
    result.stdout
      .split("\n")
      .map((l) => l.trim().split(/\s+/)[0] ?? "")
      .filter(Boolean),
  );
  featureCache.set(selector, methods);
  return methods;
}

export async function missingRexFeatures(ctx: Context, record: HostRecord): Promise<RexFeature[]> {
  const methods = await rexMethods(ctx, rexSelector(record));
  return (Object.keys(REX_FEATURES) as RexFeature[]).filter((f) => !methods.has(REX_FEATURES[f]));
}

async function requireFeatures(ctx: Context, host: HostRef, ...features: RexFeature[]) {
  const missing = (await missingRexFeatures(ctx, host.record)).filter((f) => features.includes(f));
  if (missing.length === 0) return;
  const names = missing.map((f) => REX_FEATURES[f]);
  throw new FleetError(
    "unsupported",
    "rex_feature_missing",
    `The Rex server on ${host.name} lacks ${names.join(", ")}.`,
    {
      remedy: `Update Rex on the host: ${rexUpdateCommand(host.record)} (Fleet never does this itself). fleet doctor ${host.name} lists every missing feature.`,
      details: { host: host.name, missing: names },
    },
  );
}

type Json = Record<string, unknown>;
const asList = (doc: unknown, key: string): Json[] => {
  if (Array.isArray(doc)) return doc as Json[];
  const inner = (doc as Json | null)?.[key];
  return Array.isArray(inner) ? (inner as Json[]) : [];
};
const str = (o: Json, ...keys: string[]) => {
  for (const k of keys) if (typeof o[k] === "string") return o[k] as string;
  return undefined;
};

function parseSessions(doc: unknown): SessionInfo[] {
  return asList(doc, "sessions").flatMap((s) => {
    const id = str(s, "session_id", "id");
    return id ? [{ id, label: str(s, "label", "name") ?? "", state: "available" }] : [];
  });
}

function appClients(doc: unknown): { id: string; label: string }[] {
  return asList(doc, "clients").flatMap((c) => {
    const id = str(c, "client_id");
    if (!id || typeof c.info !== "object" || c.info === null) return [];
    const info = c.info as Json;
    return str(info, "kind") === "app" && str(c, "connection_state") === "connected"
      ? [{ id, label: str(info, "label") ?? id }]
      : [];
  });
}

export async function rexAppAction(
  ctx: Context,
  record: HostRecord,
): Promise<{ label: string; offers: boolean } | null> {
  const selector = rexSelector(record);
  const client = appClients(await rexJson(ctx, selector, ["client", "ls", "--json"]))[0];
  if (!client) return null;
  const doc = await rexJson(ctx, selector, ["actions", "--json"], client.id);
  const offers = asList(doc, "actions").some((a) => str(a, "name") === REX_APP_ACTION);
  return { label: client.label, offers };
}

const JOB_NOT_STARTED = "fleet: job not started";
/** How long startJob waits for the new block's wrapper to record its process ID. */
const JOB_START_TENTHS = 100;

/** Shell code that makes the job's record and prints where it is, and the resolved --cwd. */
function rexJobRecordScript(id: string, cwd?: string): string {
  return `${newJobRecordScript(id, cwd)}
printf 'fleet-job-dir:%s\\n' "$fleet_job"${cwd === undefined ? "" : `\nprintf 'fleet-job-cwd:%s\\n' "$d"`}`;
}

/** Shell code that waits until the wrapper has recorded its process ID, so the job has begun. */
function rexJobStartedScript(id: string): string {
  return `fleet_job=${jobDir(id)}
fleet_n=0
while [ ! -f "$fleet_job/pid" ]; do
  fleet_n=$((fleet_n + 1))
  [ "$fleet_n" -le ${JOB_START_TENTHS} ] || { rm -rf "$fleet_job"; printf '%s\\n' ${shQuote(JOB_NOT_STARTED)} >&2; exit 125; }
  sleep 0.1
done`;
}

function jobRecordFailure(host: HostRef, what: string, stderr: string, exitCode: number) {
  const message = stderr.trim().split("\n").pop() || `exit ${exitCode}`;
  return new FleetError(
    "other",
    "backend_failed",
    `The job record ${what} failed on ${host.name}: ${message}`,
    { details: { host: host.name, backend: "rex", exitCode, stderr: message } },
  );
}

async function removeJobRecord(ctx: Context, host: HostRef, session: SessionInfo) {
  try {
    await sshCheck(ctx, {
      target: host.record.ssh_target,
      command: loginShell(`rm -rf ${jobDir(session.id)}`),
      phase: "rex job record removal",
    });
  } catch {}
}

export const rexBackend: SessionBackend = {
  name: "rex",
  sessionSecrets: false,

  async list(ctx, host) {
    await requireFeatures(ctx, host, "list");
    return parseSessions(await rexJson(ctx, rexSelector(host.record), ["ls", "--json"]));
  },

  async ensure(ctx, host, label, cwd, env) {
    if (env !== undefined) throw secretsUnsupported(host);
    await requireFeatures(ctx, host, "list", "create");
    const selector = rexSelector(host.record);
    const existing = matchLabel(
      parseSessions(await rexJson(ctx, selector, ["ls", "--json"])),
      label,
    );
    if (existing.length > 1) throw ambiguousLabel(host.name, label, existing);
    if (existing[0]) return { session: existing[0], created: false };

    const args = ["new", label];
    if (cwd !== undefined) {
      // Rex silently uses the home directory for a missing -c, so check over SSH first.
      const result = await sshCheck(ctx, {
        target: host.record.ssh_target,
        command: loginShell(
          `cd -- ${shQuote(cwd)} 2>/dev/null && echo "fleet-cwd:$(pwd)" || { printf '%s %s\\n' ${shQuote(CWD_MISSING)} ${shQuote(cwd)} >&2; exit 125; }`,
        ),
        phase: "cwd check",
      });
      const dir = result.stdout.match(/^fleet-cwd:(.*)$/m)?.[1];
      if (!dir) throw cwdMissing(host.name, cwd);
      args.push("-c", dir);
    }
    args.push("--json");
    const created = (await rexJson(ctx, selector, args)) as Json | null;
    const id = created ? str(created, "session_id", "id") : undefined;
    if (!id) {
      throw new FleetError(
        "other",
        "rex_bad_output",
        `rex new on ${selector} returned no session_id.`,
        {
          details: { selector },
        },
      );
    }
    return { session: { id, label, state: "available" }, created: true };
  },

  async closeCheck(ctx, host) {
    await requireFeatures(ctx, host, "list", "destroy");
  },

  async close(ctx, host, session) {
    // rex kill calls session.destroy; the ID, never the label, names the session.
    await rexOk(ctx, rexSelector(host.record), ["kill", session.id]);
    // The session is gone and its ID is never reused, so a record that cannot be removed
    // (SSH not answering) is only a leftover file: the close has still succeeded.
    await removeJobRecord(ctx, host, session);
  },

  async jobCheck(ctx, host) {
    await requireFeatures(ctx, host, "list", "create", "run");
  },

  /**
   * Rex starts the program: rex run opens a block for it in the session. Rex keeps no status
   * once that block has closed, so the wrapper records it on the host, as on tmux. The
   * argument list of rex run names the wrapper's path only.
   */
  async startJob(ctx, host, session, job) {
    const target = host.record.ssh_target;
    const record = await sshCheck(ctx, {
      target,
      command: loginShell(rexJobRecordScript(session.id, job.cwd)),
      phase: "rex job record",
      run: { stdin: new TextEncoder().encode(jobWrapperScript(session.id, job.argv, true)) },
    });
    if (record.exitCode === 125 && record.stderr.includes(CWD_MISSING)) {
      throw jobCwdMissing(host, job.cwd);
    }
    if (record.exitCode === 125 && record.stderr.includes(JOB_RUNNING)) {
      throw jobRunning(host, session, "rex");
    }
    const dir = record.stdout.match(/^fleet-job-dir:(.+)$/m)?.[1];
    const cwd = record.stdout.match(/^fleet-job-cwd:(.+)$/m)?.[1];
    if (record.exitCode !== 0 || !dir || (job.cwd !== undefined && !cwd)) {
      throw jobRecordFailure(host, "creation", record.stderr, record.exitCode);
    }
    const selector = rexSelector(host.record);
    const args = ["run", "-s", session.id, ...(cwd ? ["-c", cwd] : []), "--label", "run"];
    args.push("--json", "--", "/bin/sh", `${dir}/run`);
    const started = await rexRaw(ctx, selector, args);
    if (started.exitCode !== 0) {
      await removeJobRecord(ctx, host, session);
      throw rexFailure(selector, args, started.exitCode, started.stderr);
    }
    const begun = await sshCheck(ctx, {
      target,
      command: loginShell(rexJobStartedScript(session.id)),
      phase: "rex job start",
    });
    if (begun.exitCode === 125 && begun.stderr.includes(JOB_NOT_STARTED)) {
      throw new FleetError(
        "other",
        "job_not_started",
        `rex run was accepted, but the job did not begin in rex session ${session.label} on ${host.name} within ${JOB_START_TENTHS / 10} s.`,
        {
          remedy: `Look at the session with fleet read ${host.name} --session ${session.label}, then run it again.`,
          details: { host: host.name, backend: "rex", sessionId: session.id, label: session.label },
        },
      );
    }
    if (begun.exitCode !== 0) throw jobRecordFailure(host, "check", begun.stderr, begun.exitCode);
  },

  waitJob(ctx, host, session, wait) {
    return waitForJobRecord(ctx, host, session, "rex", wait, (stderr, exitCode) =>
      jobRecordFailure(host, "wait", stderr, exitCode),
    );
  },

  async send(ctx, host, session, input) {
    const selector = rexSelector(host.record);
    if ("key" in input) {
      await rexOk(ctx, selector, ["send-key", "-s", session.id, REX_KEYS[input.key]]);
      return;
    }
    // With no TEXT argument, rex send types what it reads on stdin, exactly as given.
    if (input.text !== "") {
      await rexOk(ctx, selector, ["send", "-s", session.id], new TextEncoder().encode(input.text));
    }
    if (input.enter) await rexOk(ctx, selector, ["send-key", "-s", session.id, REX_KEYS.enter]);
  },

  async capture(ctx, host, session) {
    const selector = rexSelector(host.record);
    return (await rexOk(ctx, selector, ["capture", "-s", session.id, "--trim", "--unwrap"])).stdout;
  },

  presentation(_ctx, host, session) {
    return {
      attach: ["fleet", "open", host.name, "--session", session.label],
      extra: { rexServer: rexSelector(host.record) },
    };
  },

  async present(ctx, host, session) {
    await requireFeatures(ctx, host, "clients");
    const selector = rexSelector(host.record);
    const manual = (why: string) => ({
      presentation: "manual" as const,
      message: `${why}\nTo open it by hand: in the Rex app, connect to ${selector} and choose session "${session.label}" (${session.id}) on ${host.name}.`,
    });
    const clients = appClients(await rexJson(ctx, selector, ["client", "ls", "--json"]));
    const client = clients[0];
    if (!client) return manual(`No Rex app is connected to ${selector}.`);
    const args = ["do", REX_APP_ACTION, `session_id=${session.id}`];
    const result = await rexRaw(ctx, selector, args, client.id);
    if (result.exitCode === 0) {
      return {
        presentation: "app",
        message: `Asked the Rex app (${client.label}) to show the session.`,
      };
    }
    if (result.exitCode === 1 || result.exitCode === 3) {
      const why = result.stderr.trim().split("\n").pop() ?? "";
      if (/does not offer/i.test(why)) {
        return manual(
          `The Rex app (${client.label}) has no "Go to Session" action (${REX_APP_ACTION}); update the Rex app on this Mac.`,
        );
      }
      return manual(
        `The Rex app did not switch (${why || `exit ${result.exitCode}`}); Remote Control may be off.`,
      );
    }
    throw rexFailure(selector, args, result.exitCode, result.stderr);
  },
};
