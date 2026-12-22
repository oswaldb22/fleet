/**
 * fleet worker start: the worker recipe of skills/fleet/worker.md as one command. Check the
 * host, prepare a worktree on a new branch, write the brief into it, open a session named
 * after the branch and type the agent's launch line. Nothing is created until every check
 * has passed; a failure after that names what was created and how to remove it.
 */
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { step } from "../progress";
import { matchLabel, type SessionInfo, secretsUnsupported } from "../sessions/backend";
import { envFrame, envPrelude, loginShell, shQuote, sshCheck } from "../ssh/transport";
import { type Backend, validateName } from "../state/hosts";
import { withLock } from "../state/lock";
import { doctor, isWorkerAgent, WORKER_AGENTS, WORKER_LAUNCH, type WorkerAgent } from "./doctor";
import { planSecretSets, resolveSecrets } from "./secrets";
import { backendFor, hostRef } from "./sessions";

export const DEFAULT_BASE = "origin/main";
export const DEFAULT_AGENT: WorkerAgent = "claude";
/** The file the brief is written to, in the worktree. The launch lines name it. */
export const BRIEF_FILE = ".task.md";
const USAGE =
  "fleet worker start NAME --repo PATH --branch BRANCH --brief FILE [--agent claude|codex|pi] [--base REF] [--secrets SET]... [--install COMMAND]";

export interface WorkerStartRequest {
  name: string;
  repo?: string;
  branch?: string;
  brief?: string;
  agent?: string;
  base?: string;
  secrets?: string[];
  install?: string;
}

export interface WorkerStartData {
  host: string;
  backend: Backend;
  sshTarget: string;
  agent: WorkerAgent;
  repo: string;
  branch: string;
  base: string;
  /** The worktree, relative to the remote home: what `--cwd` takes. */
  worktree: string;
  /** The worktree's absolute path on the host. */
  worktreePath: string;
  brief: string;
  installed: boolean;
  sessionId: string;
  label: string;
  /** The line typed into the session. It names the brief file and never holds its text. */
  launch: string;
  attach: string[];
  /** Present when --secrets was passed. Names only, never a value. */
  secrets?: { sets: string[]; names: string[]; delivered: true };
  /** Present when the account check failed; it does not block a worker. */
  accountCheck?: { code: string; message: string };
}

type Created = "branch" | "worktree" | "session";

const MARK = "fleet-worker:";

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value === "") {
    throw usageError(`fleet worker start needs ${flag}.`, `Usage: ${USAGE}`);
  }
  return value;
}

/** A host path relative to the remote home; `~` and `~/` mean that home. */
function repoPath(raw: string): string {
  if (raw === "~") return ".";
  return raw.startsWith("~/") ? raw.slice(2) || "." : raw;
}

function readBrief(file: string): Uint8Array {
  const path = resolve(file);
  let bytes: Uint8Array;
  try {
    if (!statSync(path).isFile()) throw new Error("not a file");
    bytes = readFileSync(path);
  } catch {
    throw new FleetError("invalidInput", "brief_missing", `No brief file at ${file}.`, {
      remedy: "Write the brief to a local file and pass its path with --brief FILE.",
      details: { brief: file },
    });
  }
  if (bytes.length === 0) {
    throw new FleetError("invalidInput", "brief_empty", `The brief ${file} is empty.`, {
      remedy: "Write the task into the brief file, then run it again.",
      details: { brief: file },
    });
  }
  return bytes;
}

/** A word shown in a command line, quoted only when it needs to be. */
const shown = (word: string) => (/^[\w./~-]+$/.test(word) ? word : shQuote(word));

const tail = (text: string, lines = 20) => text.trim().split("\n").slice(-lines).join("\n");

/**
 * Start a worker. Order: local checks, the worker checks of doctor, the conflict checks, the
 * Keychain read, then fetch, worktree, install, brief, session and the agent's launch line.
 */
export async function startWorker(ctx: Context, req: WorkerStartRequest): Promise<WorkerStartData> {
  // Everything local first: no remote call is made for a request that cannot run.
  const host = hostRef(ctx, req.name);
  const repo = repoPath(required(req.repo, "--repo PATH"));
  const branch = validateName(required(req.branch, "--branch BRANCH"), "branch");
  const briefFile = required(req.brief, "--brief FILE");
  if (req.agent !== undefined && !isWorkerAgent(req.agent)) {
    throw usageError(
      `--agent takes one of ${WORKER_AGENTS.join(", ")}, not ${req.agent}.`,
      `Usage: ${USAGE}`,
    );
  }
  // Claude unless named: another agent, Codex above all, runs only when asked for by name.
  const agent: WorkerAgent = (req.agent as WorkerAgent | undefined) ?? DEFAULT_AGENT;
  const base = req.base ?? DEFAULT_BASE;
  if (!/^[^-\s]\S*$/.test(base)) {
    throw usageError(`Invalid --base ${JSON.stringify(base)}.`, "Pass a ref such as origin/main.");
  }
  if (req.install !== undefined && req.install.trim() === "") {
    throw usageError("--install needs a command.", `Usage: ${USAGE}`);
  }
  const brief = readBrief(briefFile);
  const plan = req.secrets?.length ? planSecretSets(ctx, req.secrets) : undefined;
  const backend = backendFor(host);
  if (plan && !backend.sessionSecrets) throw secretsUnsupported(host);

  const target = host.record.ssh_target;
  const worktree = `work/${branch}`;
  const worktreeDir = `"$HOME"/work/${shQuote(branch)}`;
  const remote = (
    phase: string,
    script: string,
    options: { stdin?: Uint8Array; long?: boolean } = {},
  ) =>
    sshCheck(ctx, {
      target,
      command: loginShell(script),
      phase,
      ...(options.long ? { deadlineMs: null } : {}),
      run: { stdin: options.stdin ?? new Uint8Array(), captureLimit: 64 * 1024 },
    });

  // 1. The same checks as doctor NAME --worker. A failed account check alone does not block.
  const checked = await step(
    ctx,
    { id: "worker_checks", doing: `Checking ${host.name}`, done: `${host.name} can take a worker` },
    async () => {
      const result = await doctor(ctx, host.name, {
        worker: true,
        agent,
      });
      const blocking = result.failures.find((f) => f.details?.check !== "account");
      if (blocking) {
        throw new FleetError(blocking.failureClass, blocking.code, blocking.message, {
          retryable: blocking.retryable,
          remedy: blocking.remedy,
          details: { ...blocking.details, report: result.report },
        });
      }
      return result;
    },
  );
  const account = checked.failures.find((f) => f.details?.check === "account");

  // 2. Nothing of that name may exist: the repository is there, and the branch, the worktree
  // and the session are not.
  const conflicts = await step(
    ctx,
    { id: "worker_names", doing: `Checking the name ${branch}`, done: `${branch} is free` },
    async () => {
      const probe = await remote(
        "worker conflict check",
        `cd -- ${shQuote(repo)} 2>/dev/null || { echo ${MARK}repo-missing; exit 0; }
git rev-parse --git-dir >/dev/null 2>&1 || { echo ${MARK}not-a-repo; exit 0; }
git show-ref --verify --quiet refs/heads/${shQuote(branch)} && echo ${MARK}branch
[ -e ${worktreeDir} ] && echo ${MARK}worktree
echo ${MARK}done`,
      );
      const seen = (word: string) => probe.stdout.includes(`${MARK}${word}\n`);
      if (seen("repo-missing") || seen("not-a-repo")) {
        throw new FleetError(
          "invalidInput",
          "repo_not_found",
          seen("repo-missing")
            ? `There is no directory ${repo} on ${host.name}.`
            : `${repo} on ${host.name} is not a git repository.`,
          {
            remedy: `Clone the repository on the host first: fleet exec ${host.name} -- git clone URL ${shown(repo)}`,
            details: { host: host.name, repo },
          },
        );
      }
      if (!seen("done")) {
        throw new FleetError(
          "other",
          "worker_check_failed",
          `The conflict check did not finish on ${host.name} (exit ${probe.exitCode}).`,
          { details: { host: host.name, stderr: tail(probe.stderr, 5) } },
        );
      }
      const found: Created[] = [];
      if (seen("branch")) found.push("branch");
      if (seen("worktree")) found.push("worktree");
      if (matchLabel(await backend.list(ctx, host), branch).length > 0) found.push("session");
      return found;
    },
  );
  if (conflicts.length > 0) {
    const what: Record<Created, string> = {
      branch: `a branch ${branch} in ${repo}`,
      worktree: `a directory ${worktree}`,
      session: `a ${backend.name} session ${branch}`,
    };
    throw new FleetError(
      "conflict",
      `${conflicts[0]}_exists`,
      `${host.name} already has ${conflicts.map((c) => what[c]).join(", ")}. Nothing was changed.`,
      {
        remedy: `Pick another --branch, or clean up the old worker first: ${cleanup(host.name, repo, branch, conflicts).join("; ")}`,
        details: { host: host.name, branch, conflicts },
      },
    );
  }

  // 3. The secrets are read once, before anything is created, and go to the fetch and the session.
  const env = plan && (await resolveSecrets(ctx, plan));
  const multiline = Object.keys(env ?? {}).find((n) => /[\r\n\0]/.test(env?.[n] ?? ""));
  if (multiline) {
    throw new FleetError(
      "other",
      "secret_delivery_failed",
      `${multiline} spans more than one line, which a session's environment cannot carry. Nothing was created.`,
      { details: { host: host.name, name: multiline } },
    );
  }

  // 4. Fetch the base's remote. Fetching changes only remote-tracking refs.
  await step(ctx, { id: "worker_fetch", doing: "Fetching", done: "Fetched" }, async () => {
    const prelude = env ? `${envPrelude('export "$fleet_name=$fleet_val"')}\n` : "";
    const frame = env ? envFrame(env) : undefined;
    const r = await remote(
      "git fetch",
      `${prelude}cd -- ${shQuote(repo)} || exit 125
fleet_remote=origin
case ${shQuote(base)} in */*) r=${shQuote(base.split("/")[0] ?? "")}; git remote | grep -qxF -e "$r" && fleet_remote=$r ;; esac
git fetch "$fleet_remote"`,
      { stdin: frame, long: true },
    );
    if (r.exitCode !== 0) {
      throw new FleetError(
        "unavailable",
        "fetch_failed",
        `git fetch failed in ${repo} on ${host.name}. Nothing was created.`,
        {
          retryable: true,
          remedy: `Try it by hand: fleet exec ${host.name} --cwd ${shown(repo)}${plan ? plan.sets.map((s) => ` --secrets ${s}`).join("") : ""} -- git fetch`,
          details: { host: host.name, exitCode: r.exitCode, stderr: tail(r.stderr, 5) },
        },
      );
    }
  });

  const created: Created[] = [];
  const fail = (error: unknown) => partial(toFleetError(error), host.name, repo, branch, created);

  // 5. The worktree on a new branch from the base.
  const worktreePath = await step(
    ctx,
    {
      id: "worker_worktree",
      doing: `Creating ${worktree}`,
      done: `Created ${worktree} on ${branch}`,
    },
    async () => {
      const r = await remote(
        "git worktree add",
        `cd -- ${shQuote(repo)} || exit 125
git rev-parse --verify --quiet ${shQuote(`${base}^{commit}`)} >/dev/null || { echo ${MARK}base-missing; exit 3; }
mkdir -p "$HOME/work" || exit 1
git worktree add --no-track -b ${shQuote(branch)} ${worktreeDir} ${shQuote(base)} || exit $?
cd -- ${worktreeDir} && echo "${MARK}path:$(pwd)"`,
        { long: true },
      );
      const path = r.stdout.match(new RegExp(`^${MARK}path:(.*)$`, "m"))?.[1];
      if (r.exitCode === 0 && path) {
        created.push("branch", "worktree");
        return path;
      }
      if (r.stdout.includes(`${MARK}base-missing`)) {
        throw new FleetError(
          "invalidInput",
          "base_not_found",
          `${base} names no commit in ${repo} on ${host.name}, even after fetching. Nothing was created.`,
          {
            remedy: "Pass an existing ref with --base, such as origin/main.",
            details: { host: host.name, base },
          },
        );
      }
      // git cleans up after itself, but say so only after looking.
      const left = await remote(
        "worker leftover check",
        `cd -- ${shQuote(repo)} || exit 125
git show-ref --verify --quiet refs/heads/${shQuote(branch)} && echo ${MARK}branch
[ -e ${worktreeDir} ] && echo ${MARK}worktree
exit 0`,
      ).catch(() => undefined);
      if (left?.stdout.includes(`${MARK}branch`)) created.push("branch");
      if (left?.stdout.includes(`${MARK}worktree`)) created.push("worktree");
      throw new FleetError(
        "other",
        "worktree_failed",
        `git worktree add failed in ${repo} on ${host.name}: ${tail(r.stderr, 1) || `exit ${r.exitCode}`}`,
        { details: { host: host.name, exitCode: r.exitCode, stderr: tail(r.stderr, 5) } },
      );
    },
  ).catch((error) => {
    throw created.length ? fail(error) : error;
  });

  try {
    // 6. The project's install step, in the worktree, without the secrets.
    if (req.install !== undefined) {
      const install = req.install;
      await step(
        ctx,
        { id: "worker_install", doing: "Installing", done: "Installed" },
        async () => {
          const r = await remote("worker install", `cd -- ${worktreeDir} || exit 125\n${install}`, {
            long: true,
          });
          if (r.exitCode !== 0) {
            throw new FleetError(
              "other",
              "install_failed",
              `The install command exited ${r.exitCode} in ${worktree} on ${host.name}.`,
              {
                details: {
                  host: host.name,
                  exitCode: r.exitCode,
                  output: tail(`${r.stdout}\n${r.stderr}`),
                },
              },
            );
          }
        },
      );
    }

    // 7. The brief, from the local file, on stdin.
    await step(
      ctx,
      { id: "worker_brief", doing: "Writing the brief", done: `Wrote ${BRIEF_FILE}` },
      async () => {
        // A fresh file renamed into place: a symlink the repository ships at that path is
        // replaced, never written through, and a directory there is refused.
        const r = await remote(
          "worker brief",
          `cd -- ${worktreeDir} || exit 125
if [ -L ${BRIEF_FILE} ]; then rm -f ${BRIEF_FILE} || exit 1
elif [ -d ${BRIEF_FILE} ]; then echo ${MARK}brief-is-directory; exit 3; fi
fleet_brief=$(mktemp ${BRIEF_FILE}.XXXXXX) || exit 1
cat > "$fleet_brief" || { rm -f "$fleet_brief"; exit 1; }
mv -f "$fleet_brief" ${BRIEF_FILE} || { rm -f "$fleet_brief"; exit 1; }`,
          { stdin: brief },
        );
        if (r.exitCode !== 0) {
          throw new FleetError(
            "other",
            "brief_write_failed",
            r.stdout.includes(`${MARK}brief-is-directory`)
              ? `${BRIEF_FILE} in ${worktree} on ${host.name} is a directory; the brief was not written.`
              : `Could not write ${BRIEF_FILE} in ${worktree} on ${host.name} (exit ${r.exitCode}).`,
            { details: { host: host.name, stderr: tail(r.stderr, 5) } },
          );
        }
      },
    );

    // 8. The session, named after the branch, with the secrets.
    const session: SessionInfo = await step(
      ctx,
      {
        id: "worker_session",
        doing: `Opening session ${branch}`,
        done: `Opened session ${branch}`,
      },
      async () => {
        const ensured = await withLock(ctx, `host-${host.name}`, () =>
          backend.ensure(ctx, host, branch, worktree, env && (async () => env)),
        );
        if (!ensured.created) {
          throw new FleetError(
            "conflict",
            "session_exists",
            `A ${backend.name} session ${branch} appeared on ${host.name} while the worker was being prepared; it was left alone.`,
            { details: { host: host.name, label: branch, sessionId: ensured.session.id } },
          );
        }
        created.push("session");
        return ensured.session;
      },
    );

    // 9. The agent, started on the brief.
    const launch = WORKER_LAUNCH[agent];
    await step(
      ctx,
      { id: "worker_agent", doing: `Starting ${agent}`, done: `Started ${agent}` },
      () => backend.send(ctx, host, session, { text: launch, enter: true }),
    );

    return {
      host: host.name,
      backend: backend.name,
      sshTarget: target,
      agent,
      repo,
      branch,
      base,
      worktree,
      worktreePath,
      brief: BRIEF_FILE,
      installed: req.install !== undefined,
      sessionId: session.id,
      label: session.label,
      launch,
      attach: backend.presentation(ctx, host, session).attach,
      ...(plan
        ? { secrets: { sets: plan.sets, names: plan.names, delivered: true as const } }
        : {}),
      ...(account ? { accountCheck: { code: account.code, message: account.message } } : {}),
    };
  } catch (error) {
    throw fail(error);
  }
}

/** The commands that remove what a worker start left, in the order to run them. */
function cleanup(host: string, repo: string, branch: string, what: Created[]): string[] {
  const steps: string[] = [];
  if (what.includes("session")) steps.push(`fleet close ${host} --session ${branch} --yes`);
  const git: string[] = [];
  if (what.includes("worktree")) git.push(`git worktree remove --force "$HOME/work/${branch}"`);
  if (what.includes("branch")) git.push(`git branch -D ${branch}`);
  if (git.length)
    steps.push(`fleet exec ${host} --cwd ${shown(repo)} -- sh -c '${git.join(" && ")}'`);
  return steps;
}

/** A failure after something was created: the original error, plus what is left and how to remove it. */
function partial(
  error: FleetError,
  host: string,
  repo: string,
  branch: string,
  created: Created[],
): FleetError {
  if (created.length === 0) return error;
  const names: Record<Created, string> = {
    branch: `branch ${branch}`,
    worktree: `worktree work/${branch}`,
    session: `session ${branch}`,
  };
  const steps = cleanup(host, repo, branch, created);
  return new FleetError(
    error.failureClass,
    error.code,
    `${error.message} Left on ${host}: ${created.map((c) => names[c]).join(", ")}.`,
    {
      retryable: false,
      remedy: `${error.remedy ? `${error.remedy} ` : ""}Remove what was created with: ${steps.join("; ")}`,
      details: { ...error.details, created, cleanup: steps },
    },
  );
}
