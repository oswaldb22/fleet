import { confirm } from "../cli/prompt";
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import {
  ambiguousLabel,
  type HostRef,
  lastLines,
  matchLabel,
  SESSION_KEYS,
  type SendInput,
  type SessionBackend,
  type SessionInfo,
  type SessionKey,
  secretsUnsupported,
} from "../sessions/backend";
import { rexBackend } from "../sessions/rex";
import { tmuxBackend } from "../sessions/tmux";
import { type Backend, getHost, loadHosts, validateName } from "../state/hosts";
import { withLock } from "../state/lock";
import { LIST_CONCURRENCY, mapLimit } from "./hosts";
import { isStopped, providerState, startHost } from "./lifecycle";
import { planSecretSets, resolveSecrets, type SecretPlan } from "./secrets";

export const DEFAULT_LABEL = "main";

const BACKENDS: Partial<Record<Backend, SessionBackend>> = { tmux: tmuxBackend, rex: rexBackend };

export function backendFor(host: HostRef): SessionBackend {
  const backend = BACKENDS[host.record.sessions];
  if (!backend) {
    throw new FleetError(
      "unsupported",
      "backend_not_built",
      `${host.name} uses the ${host.record.sessions} backend, which Fleet cannot drive yet.`,
      {
        remedy: "Rex sessions arrive with ticket 1b.1.",
        details: { host: host.name, backend: host.record.sessions },
      },
    );
  }
  return backend;
}

export function hostRef(ctx: Context, name: string): HostRef {
  const valid = validateName(name, "host name");
  try {
    return { name: valid, record: getHost(ctx, valid) };
  } catch (error) {
    const e = toFleetError(error);
    if (e.code !== "unknown_host") throw e;
    throw new FleetError("unknownTarget", "unknown_host", `No host named ${valid}.`, {
      remedy: `Register it with fleet add ${valid} --ssh USER@HOST, or create one with fleet create ${valid}.`,
      details: { host: valid },
    });
  }
}

export interface OpenRequest {
  name?: string;
  label?: string;
  cwd?: string;
  /** Secret sets placed in the environment of a session this call creates. */
  secrets?: string[];
  /** Start a stopped managed machine without asking. */
  start?: boolean;
}

export interface OpenData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  created: boolean;
  presentation: "none" | "attached" | "app" | "manual";
  attach: string[];
  sshTarget: string;
  /** Present when --secrets was passed. Names only, never a value. */
  secrets?: { sets: string[]; names: string[]; delivered: boolean; reason?: "session_exists" };
  [extra: string]: unknown;
}

/** Ask a human to choose a host. Only called with a TTY. */
async function pickHost(ctx: Context): Promise<string> {
  const names = Object.keys(loadHosts(ctx)).sort();
  if (names.length === 0) {
    throw new FleetError("unknownTarget", "no_hosts", "No hosts are registered.", {
      remedy: "Register one with fleet add NAME --ssh USER@HOST.",
    });
  }
  const hosts = loadHosts(ctx);
  ctx.io.stderr(names.map((n, i) => `${i + 1}) ${n} (${hosts[n]?.sessions})`).join("\n"));
  ctx.io.stderr(`\nChoose a host [1-${names.length}]: `);
  for await (const line of console) {
    const choice = line.trim();
    const byNumber = names[Number(choice) - 1];
    if (/^\d+$/.test(choice) && byNumber) return byNumber;
    if (names.includes(choice)) return choice;
    ctx.io.stderr(`Choose a number from 1 to ${names.length}, or a name: `);
  }
  throw usageError("No host was chosen.", "Run fleet open NAME.");
}

/**
 * Ensure the labeled session exists under the host lock, then (interactively) present it.
 * The lock is released before presenting, so an attached session never blocks another open.
 */
export async function openSession(ctx: Context, req: OpenRequest): Promise<OpenData> {
  let name = req.name;
  if (name === undefined) {
    if (!ctx.interactive) {
      throw usageError(
        "fleet open needs NAME when no one can answer a picker.",
        "Usage: fleet open NAME [--session LABEL] [--cwd PATH]",
      );
    }
    name = await pickHost(ctx);
  }
  const host = hostRef(ctx, name);
  const label = validateName(req.label ?? DEFAULT_LABEL, "session label");
  const plan = planSecretsBeforeAnyRemoteCall(ctx, host, req.secrets);
  if (host.record.provider !== "ssh") await startIfStopped(ctx, host.name, req.start === true);
  const backend = backendFor(host);

  const { session, created } = await withLock(ctx, `host-${host.name}`, () =>
    backend.ensure(ctx, host, label, req.cwd, plan && (() => resolveSecrets(ctx, plan))),
  );
  const secrets = plan && {
    sets: plan.sets,
    names: plan.names,
    delivered: created,
    ...(created ? {} : { reason: "session_exists" as const }),
  };
  if (secrets && !created && !ctx.json) {
    ctx.io.stderr(`Session ${session.label} already exists; secrets were not sent.\n`);
  }
  const shown = backend.presentation(ctx, host, session);
  const data: OpenData = {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    created,
    presentation: "none",
    attach: shown.attach,
    sshTarget: host.record.ssh_target,
    ...(secrets ? { secrets } : {}),
    ...shown.extra,
  };
  if (!ctx.interactive) return data;

  ctx.io.stderr(
    `${created ? "Created" : "Opening"} ${backend.name} session ${session.label} (${session.id}) on ${host.name}\n`,
  );
  const result = await backend.present(ctx, host, session);
  return {
    ...data,
    presentation: result.presentation,
    ...(result.message ? { message: result.message } : {}),
  };
}

export function planSecretsBeforeAnyRemoteCall(
  ctx: Context,
  host: HostRef,
  sets: string[] | undefined,
): SecretPlan | undefined {
  if (!sets?.length) return undefined;
  const plan = planSecretSets(ctx, sets);
  if (!backendFor(host).sessionSecrets) throw secretsUnsupported(host);
  return plan;
}

export interface SessionRow {
  host: string;
  backend: Backend;
  sessionId: string | null;
  label: string | null;
  state: string;
  reason?: string;
  reasonCode?: string;
}

/** Sessions on one host or all hosts. A host that cannot be queried is one row with state unknown. */
export async function listSessions(ctx: Context, name?: string): Promise<SessionRow[]> {
  const refs: HostRef[] =
    name === undefined
      ? Object.entries(loadHosts(ctx))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([n, record]) => ({ name: n, record }))
      : [hostRef(ctx, name)];
  const perHost = await mapLimit(refs, LIST_CONCURRENCY, async (host): Promise<SessionRow[]> => {
    try {
      const sessions: SessionInfo[] = await backendFor(host).list(ctx, host);
      return sessions.map((s) => ({
        host: host.name,
        backend: host.record.sessions,
        sessionId: s.id,
        label: s.label,
        state: s.state,
      }));
    } catch (error) {
      const e = toFleetError(error);
      if (name !== undefined && e.code !== "backend_not_built") throw e;
      return [
        {
          host: host.name,
          backend: host.record.sessions,
          sessionId: null,
          label: null,
          state: "unknown",
          reason: e.message,
          reasonCode: e.code,
        },
      ];
    }
  });
  return perHost.flat();
}

export interface CloseRequest {
  name: string;
  label?: string;
  /** End the session without asking. */
  yes?: boolean;
}

export interface CloseData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  closed: true;
}

/** The one session a label names, resolved from the backend. */
export async function resolveSession(
  ctx: Context,
  backend: SessionBackend,
  host: HostRef,
  label: string,
): Promise<SessionInfo> {
  const matches = matchLabel(await backend.list(ctx, host), label);
  if (matches.length > 1) throw ambiguousLabel(host.name, label, matches);
  if (!matches[0]) {
    throw new FleetError(
      "unknownTarget",
      "unknown_session",
      `No ${backend.name} session labeled ${label} on ${host.name}.`,
      {
        remedy: `List the sessions with fleet sessions ${host.name}.`,
        details: { host: host.name, backend: backend.name, label },
      },
    );
  }
  return matches[0];
}

/**
 * End one session. The label is resolved before the question is asked, and again under the
 * host lock, so the session ended is the one the backend holds at that moment. Never starts
 * a machine.
 */
export async function closeSession(ctx: Context, req: CloseRequest): Promise<CloseData> {
  const host = hostRef(ctx, req.name);
  if (req.label === undefined) {
    throw usageError(
      "fleet close needs --session LABEL.",
      `Usage: fleet close ${host.name} --session LABEL [--yes]. List the sessions with fleet sessions ${host.name}.`,
    );
  }
  const label = validateName(req.label, "session label");
  const backend = backendFor(host);
  await backend.closeCheck?.(ctx, host);
  const found = await resolveSession(ctx, backend, host, label);
  await confirm(
    ctx,
    `End session ${found.label} on ${host.name}?`,
    req.yes === true,
    `Ending session ${found.label} on ${host.name}, which stops whatever runs in it,`,
  );
  const session = await withLock(ctx, `host-${host.name}`, async () => {
    const current = await resolveSession(ctx, backend, host, label);
    await backend.close(ctx, host, current);
    return current;
  });
  return {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    closed: true,
  };
}

export interface SendRequest {
  name: string;
  label?: string;
  /** Text to type; "-" reads it from stdin. */
  text?: string;
  key?: string;
  noEnter?: boolean;
  /** Reads Fleet's stdin to its end. Replaceable for tests. */
  readStdin?: () => Promise<string>;
}

export interface SendData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  sent: "text" | SessionKey;
}

const SEND_USAGE = "fleet send NAME --session LABEL TEXT [--no-enter] | --key KEY";

function sendInput(req: SendRequest): SendInput | "stdin" {
  if (req.key !== undefined && req.text !== undefined) {
    throw usageError("fleet send takes TEXT or --key, not both.", `Usage: ${SEND_USAGE}`);
  }
  if (req.key !== undefined) {
    const key = req.key.toLowerCase();
    if (!(SESSION_KEYS as readonly string[]).includes(key)) {
      throw usageError(
        `Unknown key ${JSON.stringify(req.key)}.`,
        `Use one of: ${SESSION_KEYS.join(", ")}.`,
        {
          key: req.key,
        },
      );
    }
    if (req.noEnter) {
      throw usageError("--no-enter applies only to TEXT.", `Usage: ${SEND_USAGE}`);
    }
    return { key: key as SessionKey };
  }
  if (req.text === undefined) {
    throw usageError(
      "fleet send needs TEXT or --key KEY.",
      `Usage: ${SEND_USAGE}. TEXT of - reads stdin.`,
    );
  }
  if (req.text === "-") return "stdin";
  return { text: req.text, enter: req.noEnter !== true };
}

export function hostBackendAndLabel(
  ctx: Context,
  command: string,
  usage: string,
  name: string,
  label?: string,
) {
  const host = hostRef(ctx, name);
  if (label === undefined) {
    throw usageError(
      `fleet ${command} needs --session LABEL.`,
      `Usage: ${usage}. List the sessions with fleet sessions ${host.name}.`,
    );
  }
  const valid = validateName(label, "session label");
  return { host, backend: backendFor(host), label: valid };
}

/**
 * Type text, then Enter, or one named key into a session. The text is literal and travels on
 * the backend call's stdin. Never starts a machine.
 */
export async function sendToSession(ctx: Context, req: SendRequest): Promise<SendData> {
  const target = hostBackendAndLabel(ctx, "send", SEND_USAGE, req.name, req.label);
  const parsed = sendInput(req);
  const input: SendInput =
    parsed === "stdin"
      ? { text: await (req.readStdin ?? (() => Bun.stdin.text()))(), enter: req.noEnter !== true }
      : parsed;
  const { host, backend } = target;
  const session = await resolveSession(ctx, backend, host, target.label);
  await backend.send(ctx, host, session, input);
  return {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    sent: "key" in input ? input.key : "text",
  };
}

export const DEFAULT_READ_LINES = 200;

export interface ReadRequest {
  name: string;
  label?: string;
  lines?: string;
}

export interface ReadData {
  host: string;
  backend: Backend;
  sessionId: string;
  label: string;
  lines: number;
  text: string;
}

const READ_USAGE = "fleet read NAME --session LABEL [--lines N]";

/** The last lines of a session's screen and scrollback as plain text. Never starts a machine. */
export async function readSession(ctx: Context, req: ReadRequest): Promise<ReadData> {
  const target = hostBackendAndLabel(ctx, "read", READ_USAGE, req.name, req.label);
  let lines = DEFAULT_READ_LINES;
  if (req.lines !== undefined) {
    if (!/^\d+$/.test(req.lines) || Number(req.lines) < 1) {
      throw usageError(
        `--lines must be a positive number, not ${JSON.stringify(req.lines)}.`,
        `Usage: ${READ_USAGE}`,
      );
    }
    lines = Number(req.lines);
  }
  const { host, backend } = target;
  const session = await resolveSession(ctx, backend, host, target.label);
  const captured = await backend.capture(ctx, host, session, lines);
  return {
    host: host.name,
    backend: backend.name,
    sessionId: session.id,
    label: session.label,
    lines,
    text: lastLines(captured, lines),
  };
}

/**
 * open on a stopped managed machine: a person gets a notice and a start; a script gets exit 6
 * unless it passed --start. A provider state Fleet cannot read is left to SSH to report.
 */
async function startIfStopped(ctx: Context, name: string, start: boolean) {
  const { state, reason } = await providerState(ctx, name);
  if (!isStopped(state)) return;
  if (!ctx.interactive && !start) {
    throw new FleetError("unavailable", "host_stopped", `${name} is ${state}.`, {
      retryable: true,
      remedy: `Start it with fleet start ${name}, or pass --start: fleet open ${name} --start`,
      details: { host: name, providerState: state, reason },
    });
  }
  if (!ctx.json) ctx.io.stderr(`${name} is ${state}; starting it first.\n`);
  const started = await startHost(ctx, name);
  if (!started.ready) {
    throw new FleetError(
      "unavailable",
      "host_not_ready",
      `${name} started but SSH is not answering yet.`,
      {
        retryable: true,
        remedy: `Try fleet open ${name} again in a minute, or fleet doctor ${name}.`,
        details: { host: name, reason: started.readinessReason },
      },
    );
  }
}
