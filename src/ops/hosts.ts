import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { rexBackend, rexMethods, rexSelector, storedRexHosts } from "../sessions/rex";
import { tmuxBackend } from "../sessions/tmux";
import {
  closeConnection,
  loginShell,
  shQuote,
  sshCheck,
  validateSshTarget,
} from "../ssh/transport";
import {
  BACKENDS,
  type Backend,
  getHost,
  type HostRecord,
  loadHosts,
  updateHosts,
  validateName,
} from "../state/hosts";
import { withLock } from "../state/lock";
import { loadSettings } from "../state/settings";
import { providerState } from "./lifecycle";

export interface AddRequest {
  name: string;
  ssh?: string;
  sessions?: string;
  rexHost?: string;
  /** For an imported provider machine: its verified identity and ownership. */
  managed?: Pick<HostRecord, "provider" | "account" | "region" | "resource_id" | "ownership">;
}

export interface AddResult {
  name: string;
  host: HostRecord;
  /** False when an identical binding already existed. */
  created: boolean;
  backendsFound: Record<Backend, string | null>;
  /** The stored Rex host recorded because Rex did not answer over SSH; null otherwise. */
  rexHostFound: string | null;
}

/** What a person reads after an add. */
export function addedText({ name, host, created, rexHostFound }: AddResult): string {
  return `${created ? "Added" : "Already registered:"} ${name} (${host.ssh_target}, sessions: ${host.sessions})${rexHostNote(rexHostFound)}`;
}

/** A line naming the stored Rex host that add picked, or nothing. */
export function rexHostNote(rexHostFound: string | null): string {
  return rexHostFound === null
    ? ""
    : `\nRex did not answer over SSH, so Fleet recorded the stored Rex host ${rexHostFound}.`;
}

const conflict = (name: string, existing: HostRecord) =>
  new FleetError("conflict", "host_conflict", `Host ${name} is already bound differently.`, {
    remedy: `To change it, run fleet remove ${name}, then fleet add again.`,
    details: { host: name, existing },
  });

function sameBinding(existing: HostRecord, wanted: Partial<HostRecord>): boolean {
  return (
    existing.provider === (wanted.provider ?? "ssh") &&
    existing.resource_id === wanted.resource_id &&
    existing.ssh_target === wanted.ssh_target &&
    (wanted.sessions === undefined || existing.sessions === wanted.sessions) &&
    (wanted.rex_host === undefined || existing.rex_host === wanted.rex_host)
  );
}

/** Look for tmux and rex on the login shell's PATH. Installs nothing. */
export async function findBackends(
  ctx: Context,
  target: string,
): Promise<Record<Backend, string | null>> {
  const script =
    'for p in tmux rex; do if command -v "$p" >/dev/null 2>&1; then echo "fleet-tool:$p:$(command -v "$p")"; fi; done; echo fleet-probe-done';
  const result = await sshCheck(ctx, { target, command: loginShell(script), phase: "ssh login" });
  if (!result.stdout.includes("fleet-probe-done")) {
    throw new FleetError("unavailable", "ssh_failed", `Could not run a command on ${target}.`, {
      retryable: true,
      remedy: `Check that ssh ${target} true works.`,
      details: { target, exitCode: result.exitCode, stderr: result.stderr.trim().slice(0, 500) },
    });
  }
  const found: Record<Backend, string | null> = { tmux: null, rex: null };
  for (const line of result.stdout.split("\n")) {
    const m = line.match(/^fleet-tool:(tmux|rex):(.*)$/);
    if (m) found[m[1] as Backend] = m[2] as string;
  }
  return found;
}

/** A stored label names the SSH host when it equals it, or starts with it and a dot, ignoring case. */
function matchingRexHosts(labels: string[], target: string): string[] {
  const host = target.slice(target.lastIndexOf("@") + 1).toLowerCase();
  return labels.filter((label) => {
    const l = label.toLowerCase();
    return l === host || l.startsWith(`${host}.`);
  });
}

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : shQuote(word));

/** Why the Rex server behind the record's selector does not answer, or null when it does. */
async function rexProblem(ctx: Context, record: HostRecord): Promise<FleetError | null> {
  try {
    await rexMethods(ctx, rexSelector(record));
    return null;
  } catch (error) {
    const e = toFleetError(error);
    // Without a local rex there is nothing to check with, and no stored host to look for.
    if (e.code === "tool_missing" || e.code === "internal_error") throw error;
    return e;
  }
}

/** Who asks for the Rex check, so its errors name the right command and outcome. */
interface RexCheckCaller {
  /** How the failure reads: "was not recorded". */
  outcome: string;
  /** The command that retries with a stored label; null when the caller takes no --rex-host. */
  command: ((label: string) => string) | null;
}

/**
 * Check that Rex answers before a binding is written, as doctor's backend step does. Returns the
 * stored Rex host to record when the SSH route fails and exactly one matches and answers, or null
 * when the record works as it is. A --rex-host given by the user is checked and never replaced.
 */
async function checkRex(
  ctx: Context,
  name: string,
  record: HostRecord,
  caller: RexCheckCaller,
): Promise<string | null> {
  const problem = await rexProblem(ctx, record);
  if (!problem) return null;

  let matches: string[] = [];
  let unreadable: string | undefined;
  try {
    matches = matchingRexHosts(await storedRexHosts(ctx), record.ssh_target);
  } catch (error) {
    unreadable = toFleetError(error).message;
  }
  const given = record.rex_host;
  const others = matches.filter((l) => l.toLowerCase() !== given?.toLowerCase());
  const command = caller.command ?? (() => "");
  const commands = others.map((l) => command(shellWord(l))).join("\n");

  if (given === undefined && others.length > 1) {
    throw usageError(
      `Rex did not answer over SSH, and several stored Rex hosts match ${record.ssh_target}: ${others.join(", ")}.`,
      caller.command === null
        ? "Importing an instance needs exactly one match. Remove or rename the others with rex hosts, then import again."
        : `Choose one:\n${commands}`,
      { host: name, selector: rexSelector(record), rexHosts: others },
    );
  }

  const [only] = others;
  let onlyProblem: FleetError | null = null;
  if (given === undefined && only !== undefined) {
    onlyProblem = await rexProblem(ctx, { ...record, rex_host: only });
    if (!onlyProblem) return only;
  }

  // An import takes no --rex-host, so its remedies never offer that command.
  let remedy: string;
  if (unreadable !== undefined) {
    remedy = `The stored Rex hosts could not be read (${unreadable}). Check that the Rex server is running, or find its label with rex hosts`;
  } else if (others.length === 0) {
    remedy = `No ${given === undefined ? "" : "other "}stored Rex host matches ${record.ssh_target}. Check that the Rex server is running, or find its label with rex hosts`;
  } else {
    remedy = `Stored Rex hosts that match ${record.ssh_target}: ${others.join(", ")}${onlyProblem ? " (it did not answer either)" : ""}. Check that the Rex server is running`;
  }
  remedy +=
    caller.command === null
      ? ", then import again."
      : `, then run:\n${commands || command("LABEL")}`;

  throw new FleetError(
    "unavailable",
    "rex_server_unreachable",
    `Rex did not answer on ${rexSelector(record)}, so ${name} ${caller.outcome}: ${problem.message}`,
    {
      retryable: true,
      remedy,
      details: {
        host: name,
        selector: rexSelector(record),
        rexHosts: others,
        cause: { code: problem.code, ...problem.details },
      },
    },
  );
}

const backendMissing = (
  target: string,
  sessions: Backend,
  found: Record<Backend, string | null>,
  command: "add" | "set",
) =>
  new FleetError(
    "unsupported",
    "no_session_backend",
    `${target} has no ${sessions} on its login PATH.`,
    {
      remedy: `Install ${sessions} on the host, then run fleet ${command} again.`,
      details: { target, found },
    },
  );

function parseBackend(value: string): Backend {
  if (!BACKENDS.includes(value as Backend)) {
    throw usageError(
      `Unknown session backend ${JSON.stringify(value)}.`,
      "Use --sessions tmux or --sessions rex.",
    );
  }
  return value as Backend;
}

export async function addHost(ctx: Context, req: AddRequest): Promise<AddResult> {
  const name = validateName(req.name, "host name");
  if (!req.ssh)
    throw usageError("fleet add needs --ssh USER@HOST.", "Usage: fleet add NAME --ssh USER@HOST");
  const target = validateSshTarget(req.ssh);
  const requested = req.sessions === undefined ? undefined : parseBackend(req.sessions);
  let sessions = requested ?? loadSettings(ctx).defaults.sessions;
  if (req.rexHost !== undefined && sessions !== "rex") {
    throw usageError(
      "--rex-host applies only to a Rex host.",
      "Add --sessions rex, or drop --rex-host.",
    );
  }
  const wanted: Partial<HostRecord> = {
    ssh_target: target,
    sessions: requested,
    rex_host: req.rexHost,
    ...(req.managed
      ? { provider: req.managed.provider, resource_id: req.managed.resource_id }
      : {}),
  };

  return withLock(ctx, `host-${name}`, async () => {
    const existing = loadHosts(ctx)[name];
    if (existing) {
      if (!sameBinding(existing, wanted)) throw conflict(name, existing);
      return {
        name,
        host: existing,
        created: false,
        backendsFound: { tmux: null, rex: null },
        rexHostFound: null,
      };
    }

    const found = await findBackends(ctx, target);
    const present = BACKENDS.filter((b) => found[b]);
    if (sessions === undefined) {
      if (present.length === 0) {
        throw new FleetError(
          "unsupported",
          "no_session_backend",
          `${target} has neither tmux nor rex on its login PATH.`,
          {
            remedy: `Install tmux on the host (for example: sudo apt install tmux), or install Rex, then run fleet add again.`,
            details: { target },
          },
        );
      }
      if (present.length > 1) {
        throw usageError(
          `${target} has both tmux and rex.`,
          `Choose one: fleet add ${name} --ssh ${target} --sessions tmux (or --sessions rex).`,
          { found },
        );
      }
      sessions = present[0] as Backend;
    } else if (!found[sessions]) throw backendMissing(target, sessions, found, "add");

    const host: HostRecord = {
      provider: req.managed?.provider ?? "ssh",
      ownership: req.managed?.ownership ?? "adopted",
      ...(req.managed
        ? {
            account: req.managed.account,
            region: req.managed.region,
            resource_id: req.managed.resource_id,
          }
        : {}),
      ssh_target: target,
      sessions,
      ...(req.rexHost ? { rex_host: req.rexHost } : {}),
    };
    const rexHostFound =
      sessions === "rex"
        ? await checkRex(ctx, name, host, {
            outcome: "was not recorded",
            // An import takes no --rex-host.
            command: req.managed
              ? null
              : (label) =>
                  `fleet add ${name} --ssh ${shellWord(target)} --sessions rex --rex-host ${label}`,
          })
        : null;
    if (rexHostFound !== null) host.rex_host = rexHostFound;
    await updateHosts(ctx, (hosts) => {
      const raced = hosts[name];
      if (raced && !sameBinding(raced, host)) throw conflict(name, raced);
      hosts[name] = host;
    });
    return { name, host, created: true, backendsFound: found, rexHostFound };
  });
}

export interface SetRequest {
  name: string;
  sessions?: string;
  rexHost?: string;
}

export interface SetResult {
  name: string;
  /** False when the host already had this binding; nothing was checked or written. */
  changed: boolean;
  previousBackend: Backend;
  backend: Backend;
  previousRexHost: string | null;
  host: HostRecord;
  /** The stored Rex host recorded because Rex did not answer over SSH; null otherwise. */
  rexHostFound: string | null;
  /**
   * Sessions found under the previous binding, which keep running and are no longer listed.
   * Null when nothing changed or the previous backend could not be asked.
   */
  sessionsLeft: number | null;
}

/** How many sessions the binding being replaced still has, or null when it cannot be asked. */
async function sessionsUnder(
  ctx: Context,
  name: string,
  record: HostRecord,
  found: Record<Backend, string | null>,
): Promise<number | null> {
  // tmux that left the login PATH has nothing to ask. Rex is asked through its own server.
  if (record.sessions === "tmux" && !found.tmux) return null;
  try {
    const adapter = record.sessions === "tmux" ? tmuxBackend : rexBackend;
    return (await adapter.list(ctx, { name, record })).length;
  } catch {
    return null;
  }
}

/**
 * fleet set NAME --sessions: change which backend Fleet uses on a bound host. Checks the new
 * backend as add does, then rewrites sessions and rex_host only. Nothing on the host changes.
 */
export async function setHost(ctx: Context, req: SetRequest): Promise<SetResult> {
  const name = validateName(req.name, "host name");
  const usage = "Usage: fleet set NAME --sessions tmux|rex [--rex-host LABEL]";
  if (req.sessions === undefined) {
    throw usageError(
      req.rexHost === undefined
        ? "fleet set needs --sessions tmux or --sessions rex."
        : "--rex-host needs --sessions rex.",
      usage,
    );
  }
  const sessions = parseBackend(req.sessions);
  if (req.rexHost !== undefined && sessions !== "rex") {
    throw usageError(
      "--rex-host applies only to a Rex host.",
      "Use --sessions rex, or drop --rex-host.",
    );
  }
  if (req.rexHost === "") throw usageError("--rex-host needs a LABEL.", usage);

  return withLock(ctx, `host-${name}`, async () => {
    const existing = getHost(ctx, name);
    const result = (host: HostRecord, extra: Partial<SetResult> = {}): SetResult => ({
      name,
      changed: false,
      previousBackend: existing.sessions,
      backend: host.sessions,
      previousRexHost: existing.rex_host ?? null,
      host,
      rexHostFound: null,
      sessionsLeft: null,
      ...extra,
    });
    if (
      existing.sessions === sessions &&
      (req.rexHost === undefined || req.rexHost === existing.rex_host)
    ) {
      return result(existing);
    }

    const target = existing.ssh_target;
    const found = await findBackends(ctx, target);
    if (!found[sessions]) throw backendMissing(target, sessions, found, "set");

    const { rex_host: _dropped, ...kept } = existing;
    const host: HostRecord = {
      ...kept,
      sessions,
      ...(req.rexHost === undefined ? {} : { rex_host: req.rexHost }),
    };
    const rexHostFound =
      sessions === "rex"
        ? await checkRex(ctx, name, host, {
            outcome: "was not changed",
            command: (label) => `fleet set ${name} --sessions rex --rex-host ${label}`,
          })
        : null;
    if (rexHostFound !== null) host.rex_host = rexHostFound;
    const sessionsLeft = await sessionsUnder(ctx, name, existing, found);
    await updateHosts(ctx, (hosts) => {
      hosts[name] = host;
    });
    return result(host, { changed: true, rexHostFound, sessionsLeft });
  });
}

/** What a person reads after a set. */
export function setText(r: SetResult): string {
  const target = r.host.ssh_target;
  if (!r.changed) return `${r.name} already uses ${r.backend}. Nothing was changed.`;
  const what =
    r.previousBackend === r.backend
      ? `${r.name} (${target}) now uses the Rex host ${r.host.rex_host}.`
      : `${r.name} (${target}) now uses ${r.backend} for sessions, not ${r.previousBackend}.`;
  const old = r.previousBackend;
  const left =
    r.sessionsLeft === null
      ? `${old} could not be asked for its sessions. Any still running under it keep running and are no longer listed.`
      : r.sessionsLeft === 0
        ? `No ${old} session was found under the old binding.`
        : `${r.sessionsLeft} ${old} session${r.sessionsLeft === 1 ? " keeps" : "s keep"} running and ${r.sessionsLeft === 1 ? "is" : "are"} no longer listed.`;
  const back =
    r.sessionsLeft === 0
      ? ""
      : ` To list ${r.sessionsLeft === 1 ? "it" : "them"} again: fleet set ${r.name} --sessions ${old}${r.previousRexHost === null ? "" : ` --rex-host ${shellWord(r.previousRexHost)}`}`;
  return `${what}${rexHostNote(r.rexHostFound)}\n${left}${back}\nNothing was installed, started or stopped on ${target}.`;
}

export interface HostRow {
  name: string;
  provider: string;
  account: string | null;
  /** Provider state (running, stopped, ...); null for an SSH host, which has none. */
  state: string | null;
  /** How far create got for a Fleet-created machine; null for an SSH host. */
  lifecycle: string | null;
  /** Seconds since launch, for a running managed machine. */
  uptimeSeconds: number | null;
  backend: Backend;
  sshTarget: string;
  reachable: boolean;
  reason: string | null;
  reasonCode: string | null;
  checkedAt: string;
}

/** Run fn over items with at most `limit` in flight. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export const LIST_CONCURRENCY = 8;

export async function checkReachable(
  ctx: Context,
  target: string,
): Promise<{ reachable: boolean; reason: string | null; reasonCode: string | null }> {
  try {
    const result = await sshCheck(ctx, {
      target,
      command: "exit 0",
      phase: "ssh reachability check",
      approval: "fail",
    });
    if (result.exitCode === 0) return { reachable: true, reason: null, reasonCode: null };
    return { reachable: false, reason: `ssh exited ${result.exitCode}`, reasonCode: "ssh_failed" };
  } catch (error) {
    const e = toFleetError(error);
    const link = e.details?.link;
    return {
      reachable: false,
      reason: link ? `${e.message} Approve at ${link}` : e.message,
      reasonCode: e.code,
    };
  }
}

/** Every host with its reachability. One failing host never fails the listing. Never starts a machine. */
export async function listHosts(ctx: Context): Promise<HostRow[]> {
  const hosts = loadHosts(ctx);
  const names = Object.keys(hosts).sort();
  return mapLimit(names, LIST_CONCURRENCY, async (name) => {
    const host = hosts[name] as HostRecord;
    const provider = host.provider !== "ssh" ? await providerState(ctx, name) : null;
    // A stopped machine cannot answer SSH; listing never starts it.
    const check =
      provider && (provider.state === "stopped" || provider.state === "stopping")
        ? { reachable: false, reason: `instance is ${provider.state}`, reasonCode: "host_stopped" }
        : await checkReachable(ctx, host.ssh_target);
    return {
      name,
      provider: host.provider,
      account: host.account ?? null,
      state: provider?.state ?? null,
      lifecycle: host.provider !== "ssh" ? (host.state ?? "ready") : null,
      uptimeSeconds: provider?.uptimeSeconds ?? null,
      backend: host.sessions,
      sshTarget: host.ssh_target,
      ...check,
      checkedAt: ctx.clock.now().toISOString(),
    };
  });
}

export interface RemoveResult {
  name: string;
  removed: HostRecord;
  retained: string[];
}

export async function removeHost(ctx: Context, rawName: string): Promise<RemoveResult> {
  const name = validateName(rawName, "host name");
  return withLock(ctx, `host-${name}`, async () => {
    const host = getHost(ctx, name);
    if (host.provider !== "ssh") {
      throw new FleetError(
        "unsupported",
        "not_implemented",
        "Removing a managed instance is not built yet.",
        {
          remedy: "See ticket 2a.3.",
        },
      );
    }
    await updateHosts(ctx, (hosts) => {
      delete hosts[name];
    });
    await closeConnection(ctx, host.ssh_target);
    return { name, removed: host, retained: [] };
  });
}
