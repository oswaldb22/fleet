import type { Context } from "../context";
import { ExitCode, FleetError, usageError } from "../errors";
import { addAccount, listAccounts } from "../ops/accounts";
import { controllerDoctor } from "../ops/controller";
import { copy, STDIO } from "../ops/copy";
import { planCreate, renderPlan } from "../ops/create";
import { doctor, isWorkerAgent, renderDoctor, WORKER_AGENTS } from "../ops/doctor";
import { execOnHost } from "../ops/exec";
import { forward } from "../ops/forward";
import {
  addedText,
  addHost,
  listHosts,
  removeHost,
  rexHostNote,
  setHost,
  setText,
} from "../ops/hosts";
import { checklist, renderChecklist } from "../ops/init";
import { runJob, waitForJob } from "../ops/jobs";
import {
  destroyHost,
  importInstance,
  removeManaged,
  savePresetFrom,
  startHost,
  stopHost,
} from "../ops/lifecycle";
import { createPreset, renderPreset, showPreset } from "../ops/presets";
import { createHost } from "../ops/provision";
import { listSecretSets, listSecrets, setSecret } from "../ops/secrets";
import {
  closeSession,
  listSessions,
  openSession,
  readSession,
  sendToSession,
} from "../ops/sessions";
import { canOffer, setup } from "../ops/setup";
import { planSync, renderSync, sync } from "../ops/sync";
import { startWorker } from "../ops/worker";
import { formatDuration, timed } from "../progress";
import { providerFor } from "../providers";
import { loadHosts } from "../state/hosts";
import { VERSION } from "../version";
import type { ParsedCommand } from "./args";
import { type CommandResult, table } from "./output";

export type Handler = (ctx: Context, args: ParsedCommand) => Promise<CommandResult>;

const str = (args: ParsedCommand, name: string) => {
  const v = args.options[name];
  return typeof v === "string" ? v : undefined;
};

const strs = (args: ParsedCommand, name: string) => {
  const v = args.options[name];
  return Array.isArray(v) ? v : undefined;
};

const doctorCmd: Handler = async (ctx, args) => {
  const name = args.positionals[0];
  const worker = args.options.worker === true;
  if (worker && name === undefined)
    throw usageError("--worker checks a host and needs NAME.", "fleet doctor NAME --worker");
  const agent = str(args, "agent");
  if (agent !== undefined && !worker)
    throw usageError(
      "--agent narrows the worker checks and needs --worker.",
      "fleet doctor NAME --worker --agent AGENT",
    );
  if (agent !== undefined && !isWorkerAgent(agent))
    throw usageError(
      `--agent takes one of ${WORKER_AGENTS.join(", ")}, not ${agent}.`,
      `fleet doctor NAME --worker --agent ${WORKER_AGENTS.join("|")}`,
    );
  if (name !== undefined) {
    const { report: hostReport, failure } = await doctor(ctx, name, { worker, agent });
    if (!failure) return { data: hostReport, human: renderDoctor(hostReport) };
    // The checklist goes with the failure: in the JSON envelope, and on stdout for a human.
    if (!ctx.json) ctx.io.stdout(`${renderDoctor(hostReport)}\n`);
    throw new FleetError(failure.failureClass, failure.code, failure.message, {
      retryable: failure.retryable,
      remedy: failure.remedy,
      details: { ...failure.details, report: hostReport },
    });
  }
  const report = await controllerDoctor(ctx, VERSION);
  const rows = report.tools.map((t) => [
    t.program,
    t.version ?? `missing: ${t.error}`,
    t.path ?? "-",
  ]);
  const sshMissing = report.tools.find((t) => t.program === "ssh")?.path == null;
  return {
    data: report,
    human: `fleet ${report.fleetVersion} (bun ${report.bunVersion}, ${report.platform}-${report.arch})\nconfig: ${report.configDir}\n\n${table(["TOOL", "VERSION", "PATH"], rows)}`,
    exitCode: sshMissing ? ExitCode.unavailable : 0,
  };
};

const init: Handler = async (ctx) => {
  let data = await checklist(ctx);
  if (ctx.interactive && canOffer(data)) {
    ctx.io.stdout(`${renderChecklist(data)}\n\n`);
    data = await setup(ctx, data);
  }
  return { data, human: renderChecklist(data) };
};

const add: Handler = async (ctx, args) => {
  if (str(args, "account") || str(args, "id") || str(args, "region")) {
    if (str(args, "rex-host"))
      throw usageError("--rex-host does not apply to an imported instance.", "Drop --rex-host.");
    const data = await importInstance(ctx, {
      name: args.positionals[0] as string,
      account: str(args, "account"),
      id: str(args, "id"),
      region: str(args, "region"),
      ssh: str(args, "ssh"),
      sessions: str(args, "sessions"),
    });
    return {
      data,
      human: `${data.created ? "Imported" : "Already registered:"} ${data.name} (${data.host.resource_id}, ${data.ownership}, sessions: ${data.host.sessions})${rexHostNote(data.rexHostFound)}`,
    };
  }
  const result = await addHost(ctx, {
    name: args.positionals[0] as string,
    ssh: str(args, "ssh"),
    sessions: str(args, "sessions"),
    rexHost: str(args, "rex-host"),
  });
  return { data: result, human: addedText(result) };
};

const set: Handler = async (ctx, args) => {
  const data = await setHost(ctx, {
    name: args.positionals[0] as string,
    sessions: str(args, "sessions"),
    rexHost: str(args, "rex-host"),
  });
  return { data, human: setText(data) };
};

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${m}m` : `${m}m`;
}

const list: Handler = async (ctx) => {
  const rows = await listHosts(ctx);
  if (rows.length === 0) {
    return {
      data: { hosts: [] },
      human: "No hosts. Register one with fleet add NAME --ssh USER@HOST.",
    };
  }
  const text = table(
    ["NAME", "PROVIDER", "STATE", "UPTIME", "BACKEND", "SSH", "CHECKED"],
    rows.map((r) => [
      r.name,
      r.account ? `${r.provider}/${r.account}` : r.provider,
      r.state
        ? r.lifecycle && r.lifecycle !== "ready"
          ? `${r.state} (${r.lifecycle})`
          : r.state
        : "-",
      r.uptimeSeconds === null ? "-" : formatUptime(r.uptimeSeconds),
      r.backend,
      r.reachable ? "reachable" : `unreachable: ${r.reason}`,
      r.checkedAt,
    ]),
  );
  return { data: { hosts: rows }, human: text };
};

const remove: Handler = async (ctx, args) => {
  const name = args.positionals[0] as string;
  const provider = loadHosts(ctx)[name]?.provider;
  if (provider && provider !== "ssh") {
    const cloud = providerFor(provider).words.cloud;
    const data = await removeManaged(ctx, name, args.options.yes === true);
    const kept = data.retained.length
      ? ` Still in ${cloud} and billing: ${data.retained.join("; ")}. Re-add it with ${data.reAdd}`
      : "";
    return { data, human: `Removed ${name} from Fleet.${kept}` };
  }
  const result = await removeHost(ctx, name);
  return {
    data: result,
    human: `Removed ${result.name}. Nothing on ${result.removed.ssh_target} was changed.`,
  };
};

const exec: Handler = async (ctx, args) => {
  const data = await execOnHost(ctx, {
    name: args.positionals[0] as string,
    argv: args.rest,
    cwd: str(args, "cwd"),
    secrets: strs(args, "secrets"),
    maxOutput: str(args, "max-output"),
  });
  // Stream mode already wrote the program's output; only the status is left to report.
  return { data, exitCode: data.exitCode };
};

const open: Handler = async (ctx, args) => {
  const data = await openSession(ctx, {
    name: args.positionals[0],
    label: str(args, "session"),
    cwd: str(args, "cwd"),
    secrets: strs(args, "secrets"),
    start: args.options.start === true,
  });
  const lines = [
    `${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}${data.created ? ", created" : ""}`,
  ];
  if (data.secrets?.delivered) {
    lines.push(
      `In the session's environment: ${data.secrets.names.join(", ")} (from ${data.secrets.sets.join(", ")})`,
    );
  }
  if (typeof data.message === "string") lines.push(data.message);
  if (data.presentation === "none") lines.push(`Attach with: ${data.attach.join(" ")}`);
  return { data, human: lines.join("\n") };
};

const sessions: Handler = async (ctx, args) => {
  const rows = await listSessions(ctx, args.positionals[0]);
  if (rows.length === 0) return { data: { sessions: [] }, human: "No sessions." };
  const text = table(
    ["HOST", "BACKEND", "SESSION ID", "LABEL", "STATE"],
    rows.map((r) => [
      r.host,
      r.backend,
      r.sessionId ?? "-",
      r.label ?? "-",
      r.reason ? `${r.state}: ${r.reason}` : r.state,
    ]),
  );
  return { data: { sessions: rows }, human: text };
};

const close: Handler = async (ctx, args) => {
  const data = await closeSession(ctx, {
    name: args.positionals[0] as string,
    label: str(args, "session"),
    yes: args.options.yes === true,
  });
  return {
    data,
    human: `Ended ${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}.`,
  };
};

function textPositionalOrAfterDoubleDash(args: ParsedCommand): string | undefined {
  if (args.rest === undefined) return args.positionals[1];
  if (args.rest.length !== 1 || args.positionals[1] !== undefined) {
    throw usageError(
      "fleet send takes one TEXT; quote it as one argument.",
      "Usage: fleet send NAME --session LABEL [--] TEXT [--no-enter]",
    );
  }
  return args.rest[0];
}

const send: Handler = async (ctx, args) => {
  const data = await sendToSession(ctx, {
    name: args.positionals[0] as string,
    label: str(args, "session"),
    text: textPositionalOrAfterDoubleDash(args),
    key: str(args, "key"),
    noEnter: args.options["no-enter"] === true,
  });
  return {
    data,
    human: `Sent ${data.sent === "text" ? "text" : `key ${data.sent}`} to ${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}.`,
  };
};

const read: Handler = async (ctx, args) => {
  const data = await readSession(ctx, {
    name: args.positionals[0] as string,
    label: str(args, "session"),
    lines: str(args, "lines"),
  });
  if (!ctx.json) {
    ctx.io.stderr(
      `${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}, last ${data.lines} lines:\n`,
    );
  }
  return { data, human: data.text };
};

const run: Handler = async (ctx, args) => {
  const data = await runJob(ctx, {
    name: args.positionals[0] as string,
    label: str(args, "session"),
    argv: args.rest,
    cwd: str(args, "cwd"),
    secrets: strs(args, "secrets"),
  });
  return {
    data,
    human: `Started ${data.argv[0]} in ${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}${data.created ? ", created" : ""}.\nWait for it with: fleet wait ${data.host} --session ${data.label}`,
  };
};

const wait: Handler = async (ctx, args) => {
  const data = await waitForJob(ctx, {
    name: args.positionals[0] as string,
    label: str(args, "session"),
    timeout: str(args, "timeout"),
    lines: str(args, "lines"),
  });
  if (!ctx.json) {
    ctx.io.stderr(
      `Job in ${data.backend} session ${data.label} (${data.sessionId}) on ${data.host} exited ${data.exitCode} after ${data.durationSeconds} s; last ${data.lines} lines:\n`,
    );
  }
  // As exec does: the job's status is Fleet's.
  return { data, human: data.text, exitCode: data.exitCode };
};

const workerStart: Handler = async (ctx, args) => {
  const data = await startWorker(ctx, {
    name: args.positionals[0] as string,
    repo: str(args, "repo"),
    branch: str(args, "branch"),
    brief: str(args, "brief"),
    agent: str(args, "agent"),
    base: str(args, "base"),
    secrets: strs(args, "secrets"),
    install: str(args, "install"),
  });
  const lines = [
    `Started ${data.agent} in ${data.backend} session ${data.label} (${data.sessionId}) on ${data.host}.`,
    `Worktree ${data.worktree} on branch ${data.branch} from ${data.base}, brief in ${data.brief}.`,
    `Typed: ${data.launch}`,
  ];
  if (data.secrets) {
    lines.push(
      `In the session's environment: ${data.secrets.names.join(", ")} (from ${data.secrets.sets.join(", ")})`,
    );
  }
  if (data.accountCheck)
    lines.push(`Account check failed, which a worker does not need: ${data.accountCheck.message}`);
  lines.push(`Watch it with: fleet read ${data.host} --session ${data.label} --lines 40`);
  return { data, human: lines.join("\n") };
};

const copyCmd: Handler = async (ctx, args) => {
  const data = await copy(ctx, {
    src: args.positionals[0] as string,
    dst: args.positionals[1] as string,
    overwrite: args.options.overwrite === true,
  });
  // The file itself went to stdout; nothing else may follow it there.
  if (data.destination === STDIO) return { data };
  return {
    data,
    human: `Copied ${data.kind} ${data.source === STDIO ? "from stdin" : data.source} to ${data.destination} (${data.bytes} bytes${data.overwritten ? ", replaced the old one" : ""})`,
  };
};

const syncCmd: Handler = async (ctx, args) => {
  const exclude = args.options.exclude;
  const plan = planSync({
    src: args.positionals[0] as string,
    dst: args.positionals[1] as string,
    delete: args.options.delete === true,
    dryRun: args.options["dry-run"] === true,
    exclude: Array.isArray(exclude) ? exclude : [],
  });
  const data = await timed(ctx, "sync", plan.host, () => sync(ctx, plan));
  return { data, human: renderSync(data) };
};

const forwardCmd: Handler = async (ctx, args) => {
  await forward(ctx, args.positionals[0] as string, args.positionals[1] as string);
  return { data: null };
};

const accountAdd: Handler = async (ctx, args) => {
  const data = await addAccount(ctx, {
    alias: args.positionals[0] as string,
    provider: str(args, "provider"),
    profile: str(args, "profile"),
    makeDefault: args.options.default === true,
  });
  const account = data.accountId ? `account ${data.accountId}` : "account not resolved yet";
  if (data.warning && !ctx.json) ctx.io.stderr(`warning: ${data.warning}\n`);
  return {
    data,
    human: `Added account ${data.alias} (${data.provider === "aws" ? "aws profile" : `${data.provider} subscription`} ${data.profile}, ${account})${data.default ? ", the default" : ""}`,
  };
};

const accountList: Handler = async (ctx) => {
  const data = listAccounts(ctx);
  const rows = data.accounts.map((a) => [
    a.alias,
    a.provider,
    a.profile,
    a.accountId ?? "-",
    a.default ? "yes" : "",
  ]);
  return {
    data,
    human: rows.length
      ? table(["ALIAS", "PROVIDER", "PROFILE", "ACCOUNT", "DEFAULT"], rows)
      : "No accounts. Add one with fleet account add ALIAS --provider aws --profile PROFILE.",
  };
};

const presetCreate: Handler = async (ctx, args) => {
  const data = await createPreset(
    ctx,
    args.positionals[0] as string,
    str(args, "from-file"),
    str(args, "account"),
  );
  return { data, human: `Saved ${renderPreset(data)}` };
};

const presetShow: Handler = async (ctx, args) => {
  const data = showPreset(ctx, args.positionals[0] as string);
  return { data, human: renderPreset(data) };
};

const create: Handler = async (ctx, args) => {
  const input = {
    name: args.positionals[0] as string,
    preset: str(args, "preset"),
    account: str(args, "account"),
    sessions: str(args, "sessions"),
    authKeyFile: str(args, "tailscale-auth-key-file"),
    dryRun: args.options["dry-run"] === true,
  };
  if (!input.dryRun) {
    const data = await timed(ctx, "create", input.name, () => createHost(ctx, input));
    return {
      data,
      human: data.created
        ? `Created ${data.name} in ${formatDuration(data.durationMs)}: ${data.instanceId} in ${data.region}, ${data.state}${data.resumed ? ` (resumed operation ${data.operationId})` : ""}. Open it with fleet open ${data.name}.`
        : `${data.name} already exists: ${data.instanceId} in ${data.region}, ${data.state}. Nothing new was created.`,
    };
  }
  const plan = await planCreate(ctx, input);
  return { data: plan, human: renderPlan(plan) };
};

const start: Handler = async (ctx, args) => {
  const name = args.positionals[0] as string;
  const data = await timed(ctx, "start", name, () => startHost(ctx, name));
  const ready = data.ready ? "SSH ready" : `SSH not ready: ${data.readinessReason}`;
  return {
    data,
    human: `${data.name} (${data.instanceId}): ${data.changed ? `started in ${formatDuration(data.durationMs)}, ` : "already "}${data.providerState}; ${ready}`,
    exitCode: data.ready ? 0 : ExitCode.unavailable,
  };
};

const stop: Handler = async (ctx, args) => {
  const name = args.positionals[0] as string;
  const data = await timed(ctx, "stop", name, () => stopHost(ctx, name, args.options.yes === true));
  return {
    data,
    human: `${data.name} (${data.instanceId}): ${data.changed ? `stopped in ${formatDuration(data.durationMs)}` : "already stopped"}. ${data.note}`,
  };
};

const destroy: Handler = async (ctx, args) => {
  const name = args.positionals[0] as string;
  const data = await timed(ctx, "destroy", name, () =>
    destroyHost(ctx, name, str(args, "confirm")),
  );
  return {
    data,
    human: [
      `Destroyed ${data.name} in ${formatDuration(data.durationMs)}: instance ${data.instanceId} terminated, root volume ${data.volumeId ?? "-"} deleted, binding removed.`,
      `Removed ${data.removed.knownHostsEntries} known_hosts entr${data.removed.knownHostsEntries === 1 ? "y" : "ies"}${data.removed.rexHost ? ` and Rex host ${data.removed.rexHost}` : ""}.`,
      "Left for you:",
      ...data.leftovers.map((l) => `  ${l}`),
    ].join("\n"),
  };
};

const presetSave: Handler = async (ctx, args) => {
  const data = await savePresetFrom(ctx, args.positionals[0] as string, str(args, "from"));
  return {
    data,
    human: `Saved preset ${data.name} from ${data.from} (${data.instanceId}) to ${data.file}`,
  };
};

const secretsSet: Handler = async (ctx, args) => {
  const data = await setSecret(ctx, args.positionals[0] as string, args.positionals[1] as string);
  return { data, human: `Stored ${data.name} in set ${data.set} (${data.reference}).` };
};

const secretsList: Handler = async (ctx, args) => {
  if (args.positionals[0] === undefined) {
    const all = listSecretSets(ctx);
    return {
      data: all,
      human: all.sets.length
        ? all.sets
            .map((s) => `${s.set}: ${s.names.length ? s.names.join(", ") : "(no names)"}`)
            .join("\n")
        : "No secret sets.",
    };
  }
  const data = listSecrets(ctx, args.positionals[0]);
  return {
    data,
    human: data.names.length
      ? table(
          ["NAME", "REFERENCE"],
          data.names.map((n, i) => [n, data.references[i] as string]),
        )
      : `Set ${data.set} has no names.`,
  };
};

/** Commands that are built. Every other command in the contract exits 7. */
export const HANDLERS: Record<string, Handler> = {
  init,
  doctor: doctorCmd,
  add,
  set,
  list,
  remove,
  exec,
  open,
  sessions,
  close,
  send,
  read,
  run,
  wait,
  copy: copyCmd,
  sync: syncCmd,
  forward: forwardCmd,
  "account add": accountAdd,
  "account list": accountList,
  "preset create": presetCreate,
  "preset show": presetShow,
  create,
  start,
  stop,
  destroy,
  "preset save": presetSave,
  "secrets set": secretsSet,
  "secrets list": secretsList,
  "worker start": workerStart,
};
