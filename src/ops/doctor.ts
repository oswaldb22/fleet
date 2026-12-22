/**
 * fleet doctor NAME: check a host's dependencies in order and stop at the first failure.
 * Doctor is read-only: it writes nothing on the host, in known_hosts or in Fleet's config.
 */
import { existsSync } from "node:fs";
import type { Context } from "../context";
import { type FailureClass, FleetError, toFleetError } from "../errors";
import { describeInstance, verifyAccount } from "../providers/ec2";
import {
  missingRexFeatures,
  REX_APP_ACTION,
  REX_FEATURES,
  rexAppAction,
  rexSelector,
  rexUpdateCommand,
} from "../sessions/rex";
import { loginShell, ssh, sshFailure } from "../ssh/transport";
import type { HostRecord } from "../state/hosts";
import { managed } from "./lifecycle";
import { hostRef } from "./sessions";

export type CheckStatus = "passed" | "failed" | "not_run" | "warning" | "not_checked";

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  observed?: string;
  error?: { code: string; message: string };
  remedy?: string;
}

export interface DoctorReport {
  host: string;
  provider: string;
  backend: string;
  sshTarget: string;
  checks: Check[];
  ok: boolean;
  /** Only with --worker: true when every worker check passed. */
  workerReady?: boolean;
  /** Only with --worker: the known coding agents found on the login PATH. */
  workerAgents?: WorkerAgent[];
}

const TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** The local Tailscale state, if a CLI can be found: on PATH, or inside the macOS app bundle. */
export async function tailscaleState(ctx: Context): Promise<string | null> {
  const cli = ctx.runner.which("tailscale") ?? (existsSync(TAILSCALE_APP) ? TAILSCALE_APP : null);
  if (!cli) return null;
  try {
    const result = await ctx.runner.run(cli, ["status", "--json"], {
      deadlineMs: 5_000,
      phase: "tailscale status",
    });
    const state = JSON.parse(result.stdout).BackendState;
    return typeof state === "string" ? state : null;
  } catch {
    return null;
  }
}

/** One login-shell script for checks 3-5; every line it prints is prefixed so profile noise is ignored. */
const PROBE = [
  "echo fleet-doctor:login-ok",
  'for p in tmux rex; do echo "fleet-doctor:tool:$p:$(command -v "$p" 2>/dev/null)"; done',
  'if command -v tmux >/dev/null 2>&1; then echo "fleet-doctor:tmux-version:$(tmux -V 2>&1)"; fi',
  'if command -v loginctl >/dev/null 2>&1; then echo "fleet-doctor:linger:$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"; fi',
  'echo "fleet-doctor:kill:$(grep -hsE "^KillUserProcesses=" /etc/systemd/logind.conf /etc/systemd/logind.conf.d/*.conf 2>/dev/null | tail -n 1 | cut -d= -f2)"',
  "echo fleet-doctor:done",
].join("\n");

/** The coding agents a worker can run, by program name. Fleet keeps no other table of agents. */
export const WORKER_AGENTS = ["claude", "codex", "pi"] as const;
export type WorkerAgent = (typeof WORKER_AGENTS)[number];

/**
 * How `fleet worker start` starts each agent on the brief in `.task.md`, unattended: the
 * launch lines of docs/cli.md (Workers). The brief stays in the file; the line names it.
 */
export const WORKER_LAUNCH: Record<WorkerAgent, string> = {
  claude: 'claude --permission-mode auto "$(cat .task.md)"',
  codex: 'codex --dangerously-bypass-approvals-and-sandbox "$(cat .task.md)"',
  pi: "pi @.task.md",
};

export function isWorkerAgent(name: string): name is WorkerAgent {
  return (WORKER_AGENTS as readonly string[]).includes(name);
}

const AGENT_INSTALL =
  "Install a coding agent on the host and start it once there to log in: Claude Code (curl -fsSL https://claude.ai/install.sh | bash), Codex (npm install -g @openai/codex) or Pi (curl -fsSL https://pi.dev/install.sh | sh)";

const WORKER_PROBE = [
  'for p in git gh; do echo "fleet-doctor:tool:$p:$(command -v "$p" 2>/dev/null)"; done',
  "if command -v git >/dev/null 2>&1; then",
  '  echo "fleet-doctor:git-name:$(git config --global user.name 2>/dev/null | head -n 1)"',
  '  if [ -n "$(git config --global user.email 2>/dev/null)" ]; then echo fleet-doctor:git-email-is-set:yes; else echo fleet-doctor:git-email-is-set:; fi',
  '  h="$(git config --get-all credential.https://github.com.helper 2>/dev/null | grep . | tail -n 1)"',
  '  [ -n "$h" ] || h="$(git config --get-all credential.helper 2>/dev/null | grep . | tail -n 1)"',
  '  echo "fleet-doctor:git-helper:$h"',
  "fi",
  `for p in ${WORKER_AGENTS.join(" ")}; do`,
  '  echo "fleet-doctor:tool:$p:$(command -v "$p" 2>/dev/null)"',
  '  if command -v "$p" >/dev/null 2>&1; then echo "fleet-doctor:version:$p:$("$p" --version 2>&1 | head -n 1)"; fi',
  "done",
].join("\n");

function probeScript(worker: boolean): string {
  if (!worker) return PROBE;
  const lines = PROBE.split("\n");
  return [...lines.slice(0, -1), WORKER_PROBE, lines.at(-1)].join("\n");
}

/** What `gh auth setup-git` writes: a helper that runs `gh auth git-credential`. */
const GH_HELPER = /(^|[\s/!])gh(\.exe)?\s+auth\s+git-credential\b/;

/** The known agents on the login PATH, in table order. */
function agentsFound(probe: Map<string, string> | undefined): WorkerAgent[] {
  return probe ? WORKER_AGENTS.filter((a) => probe.get(`tool:${a}`)) : [];
}

function workerChecks(
  probe: Map<string, string> | undefined,
  hostName: string,
  only?: WorkerAgent,
): Check[] {
  const git: Check = { id: "worker_git", title: "git on the login PATH", status: "not_run" };
  const identity: Check = {
    id: "worker_git_identity",
    title: "git identity (user.name, user.email)",
    status: "not_run",
  };
  const gh: Check = { id: "worker_gh", title: "gh on the login PATH", status: "not_run" };
  const credentials: Check = {
    id: "worker_git_credentials",
    title: "git credentials for github.com through gh",
    status: "not_run",
  };
  const agent: Check = {
    id: "worker_agent",
    title: only
      ? `${only} on the login PATH`
      : `a coding agent on the login PATH (${WORKER_AGENTS.join(", ")})`,
    status: "not_run",
  };
  const checks = [git, identity, gh, credentials, agent];
  if (!probe) return checks;

  const failed = (
    check: Check,
    code: string,
    message: string,
    remedy: string,
    observed?: string,
  ) => {
    check.status = "failed";
    check.error = { code, message };
    check.remedy = remedy;
    if (observed !== undefined) check.observed = observed;
  };
  const tool = (t: string) => probe.get(`tool:${t}`) ?? "";

  if (tool("git")) {
    git.status = "passed";
    git.observed = tool("git");
    const name = probe.get("git-name") ?? "";
    const email = probe.get("git-email-is-set") === "yes";
    if (name && email) {
      identity.status = "passed";
      identity.observed = `user.name ${name}, user.email set`;
    } else {
      const missing = [name ? "" : "user.name", email ? "" : "user.email"].filter(Boolean);
      const fixes = [
        name ? "" : 'git config --global user.name "NAME"',
        email ? "" : 'git config --global user.email "EMAIL"',
      ].filter(Boolean);
      failed(
        identity,
        "git_identity_missing",
        `git has no global ${missing.join(" or ")} on ${hostName}.`,
        `Run on the host: ${fixes.join(" and ")}`,
        name
          ? `user.name ${name}, user.email not set`
          : `user.name not set, user.email ${email ? "set" : "not set"}`,
      );
    }
    const helper = probe.get("git-helper") ?? "";
    if (GH_HELPER.test(helper)) {
      credentials.status = "passed";
      credentials.observed = `helper ${helper}`;
    } else {
      failed(
        credentials,
        "git_credentials_not_gh",
        `git on ${hostName} does not use gh as its credential helper for github.com.`,
        "Run on the host: gh auth setup-git",
        helper ? `helper ${helper}` : "no credential helper",
      );
    }
  } else {
    failed(
      git,
      "git_missing",
      `git is not on the login shell's PATH on ${hostName}.`,
      "Install it on the host: sudo apt install git (Debian/Ubuntu), or your distribution's package",
      "missing",
    );
  }

  if (tool("gh")) {
    gh.status = "passed";
    gh.observed = tool("gh");
  } else {
    failed(
      gh,
      "gh_missing",
      `gh is not on the login shell's PATH on ${hostName}.`,
      "Install the GitHub CLI on the host (sudo apt install gh, or see cli.github.com), then run gh auth login and gh auth setup-git there",
      "missing",
    );
  }

  const found = agentsFound(probe);
  const describe = (a: WorkerAgent) =>
    `${a} ${tool(a)} (${probe.get(`version:${a}`) || "version unknown"})`;
  if (only ? found.includes(only) : found.length > 0) {
    agent.status = "passed";
    agent.observed = (only ? [only] : found).map(describe).join("; ");
  } else if (only) {
    failed(
      agent,
      "agent_missing",
      `${only} is not on the login shell's PATH on ${hostName}.`,
      AGENT_INSTALL,
      found.length > 0 ? `missing; found ${found.join(", ")}` : "missing",
    );
  } else {
    failed(
      agent,
      "agent_missing",
      `No coding agent (${WORKER_AGENTS.join(", ")}) is on the login shell's PATH on ${hostName}.`,
      AGENT_INSTALL,
      "missing",
    );
  }
  return checks;
}

function parseProbe(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("fleet-doctor:")) continue;
    const rest = line.slice("fleet-doctor:".length);
    const i = rest.lastIndexOf(":");
    if (rest.startsWith("tool:") || rest.startsWith("version:")) {
      const [kind, tool, ...value] = rest.split(":");
      values.set(`${kind}:${tool}`, value.join(":"));
    } else if (i < 0) values.set(rest, "");
    else values.set(rest.slice(0, rest.indexOf(":")), rest.slice(rest.indexOf(":") + 1));
  }
  return values;
}

const INSTALL: Record<string, string> = {
  tmux: "sudo apt install tmux (Debian/Ubuntu), or your distribution's package",
  rex: "rex server install ssh://USER@HOST from this Mac",
};

export async function doctor(
  ctx: Context,
  name: string,
  options: { worker?: boolean; agent?: WorkerAgent } = {},
): Promise<{ report: DoctorReport; failure?: FleetError; failures: FleetError[] }> {
  const worker = options.worker === true;
  const host = hostRef(ctx, name);
  const record: HostRecord = host.record;
  const target = record.ssh_target;
  const checks: Check[] = [];
  const failures: FleetError[] = [];
  let failure: FleetError | undefined;
  // Whether a failure stops the checks after it. With --worker, a failed account check does not:
  // what a worker needs on the host does not depend on the AWS login or the provider's answer.
  let stopped = false;

  const fail = (check: Check, error: FleetError, remedy?: string) => {
    check.status = "failed";
    if (!(worker && check.id === "account")) stopped = true;
    check.error = { code: error.code, message: error.message };
    check.remedy = remedy ?? error.remedy;
    const failed = new FleetError(error.failureClass as FailureClass, error.code, error.message, {
      retryable: error.retryable,
      remedy: check.remedy,
      details: { ...error.details, check: check.id },
    });
    failures.push(failed);
    failure ??= failed;
  };

  if (record.provider === "aws") {
    // The account and the provider state come before SSH: a stopped machine or an expired
    // login explains an SSH failure better than the SSH failure does.
    const account: Check = {
      id: "account",
      title: "account and provider state",
      status: "not_run",
    };
    checks.push(account);
    try {
      const m = managed(ctx, name, "inspect");
      const accountId = await verifyAccount(ctx, m.scope, m.account.account_id);
      const view = await describeInstance(ctx, m.scope, m.instanceId);
      if (!view || view.state === "terminated") {
        fail(
          account,
          new FleetError(
            "unknownTarget",
            "instance_not_found",
            `${m.instanceId} no longer exists.`,
          ),
          `fleet remove ${name}`,
        );
      } else if (view.state !== "running") {
        fail(
          account,
          new FleetError("unavailable", "host_stopped", `${m.instanceId} is ${view.state}.`, {
            details: { providerState: view.state },
          }),
          `fleet start ${name}`,
        );
      } else {
        account.status = "passed";
        account.observed = `${m.alias} (${accountId}), ${m.instanceId} running in ${m.scope.region}`;
      }
    } catch (error) {
      fail(account, toFleetError(error));
    }
  }

  // 1. Name resolution: what ssh will connect to. A failure is learned from the login attempt below.
  const resolve: Check = { id: "resolve", title: "name resolution", status: "not_run" };
  checks.push(resolve);
  let hostname = target.split("@").pop() ?? target;
  try {
    const g = await ctx.runner.run("ssh", ["-G", target], { deadlineMs: 5_000, phase: "ssh -G" });
    hostname = g.stdout.match(/^hostname (.+)$/m)?.[1]?.trim() ?? hostname;
  } catch (error) {
    fail(resolve, toFleetError(error));
  }

  // 2. SSH identity and login, together with the read-only probe for 3-5.
  const login: Check = { id: "ssh", title: "ssh identity and login", status: "not_run" };
  checks.push(login);
  let probe = new Map<string, string>();
  let loggedIn = false;
  if (!stopped) {
    const manual = `ssh ${target} true`;
    try {
      const result = await ssh(ctx, {
        target,
        command: loginShell(probeScript(worker)),
        phase: "ssh login",
        approval: "fail",
      });
      const sshError = sshFailure(target, result);
      if (sshError?.code === "name_resolution_failed") {
        const state = await tailscaleState(ctx);
        const tailscaleDown = state !== null && state !== "Running";
        const message = tailscaleDown
          ? `Cannot resolve ${hostname}, and local Tailscale is disconnected (${state}).`
          : `Cannot resolve ${hostname}.`;
        fail(
          resolve,
          new FleetError("unavailable", "name_resolution_failed", message, {
            retryable: true,
            details: { hostname, tailscale: state },
          }),
          tailscaleDown
            ? "Connect Tailscale on this Mac (open the Tailscale app, or run tailscale up), then retry."
            : `Check the name ${hostname} in your SSH config and DNS; for a tailnet name, check MagicDNS.`,
        );
      } else {
        resolve.status = "passed";
        resolve.observed = hostname;
        if (sshError) {
          const remedy =
            sshError.code === "host_key_verification_failed"
              ? `Fleet accepts no host key. Confirm the host's identity, then remove the stale key with ssh-keygen -R ${hostname} and run ${manual} to verify the new one.`
              : `Try it by hand: ${manual}`;
          fail(login, sshError, remedy);
        } else if (!result.stdout.includes("fleet-doctor:done")) {
          fail(
            login,
            new FleetError(
              "unavailable",
              "ssh_failed",
              `Logged in to ${target} but the login shell did not run the probe (exit ${result.exitCode}).`,
              {
                details: { stderr: result.stderr.trim().slice(0, 500) },
              },
            ),
            `Try it by hand: ${manual}`,
          );
        } else {
          login.status = "passed";
          login.observed = `logged in as ${target}`;
          probe = parseProbe(result.stdout);
          loggedIn = true;
        }
      }
    } catch (error) {
      const e = toFleetError(error);
      resolve.status = "passed";
      resolve.observed = hostname;
      if (e.code === "ssh_approval_required") {
        fail(
          login,
          new FleetError(
            "access",
            e.code,
            `Tailscale SSH check mode is in force on ${target}; login needs approval.`,
            { details: e.details },
          ),
          `Approve at ${String(e.details?.link)}, then retry. Check mode asks again at intervals.`,
        );
      } else {
        fail(login, e, `Try it by hand: ${manual}`);
      }
    }
  }

  // 3. Tool paths in the remote login shell.
  const tools: Check = { id: "tools", title: "tool paths in the login shell", status: "not_run" };
  checks.push(tools);
  const backendCheck: Check = {
    id: "backend",
    title: `${record.sessions} backend`,
    status: "not_run",
  };
  const persistence: Check = {
    id: "persistence",
    title: "sessions survive logout",
    status: "not_run",
  };
  if (!stopped) {
    const path = probe.get(`tool:${record.sessions}`) ?? "";
    const found = ["tmux", "rex"]
      .map((t) => `${t}=${probe.get(`tool:${t}`) || "missing"}`)
      .join(" ");
    if (!path) {
      fail(
        tools,
        new FleetError(
          "unavailable",
          "backend_missing",
          `${record.sessions} is not on the login shell's PATH on ${host.name}.`,
          {
            details: { host: host.name, tool: record.sessions },
          },
        ),
        `Install it: ${INSTALL[record.sessions]}`,
      );
      tools.observed = found;
    } else {
      tools.status = "passed";
      tools.observed = found;
    }
  }

  // 4. The session backend and its version.
  checks.push(backendCheck);
  if (!stopped) {
    if (record.sessions === "tmux") {
      const version = probe.get("tmux-version") ?? "";
      if (/^tmux \S+/.test(version)) {
        backendCheck.status = "passed";
        backendCheck.observed = version;
      } else {
        fail(
          backendCheck,
          new FleetError(
            "unavailable",
            "backend_failed",
            `tmux -V failed on ${host.name}: ${version || "no output"}`,
          ),
          `Run it by hand: ssh ${target} tmux -V`,
        );
      }
    } else {
      const selector = rexSelector(record);
      try {
        const missing = await missingRexFeatures(ctx, record);
        if (missing.length === 0) {
          let presenting: string;
          try {
            const app = await rexAppAction(ctx, record);
            presenting = !app
              ? "no Rex app is connected, so open prints manual steps"
              : app.offers
                ? `Rex app "${app.label}" offers ${REX_APP_ACTION}`
                : `Rex app "${app.label}" lacks ${REX_APP_ACTION}, so open prints manual steps; update the Rex app on this Mac`;
          } catch (error) {
            presenting = `the Rex app's actions could not be read (${toFleetError(error).message})`;
          }
          backendCheck.status = "passed";
          backendCheck.observed = `server ${selector} has ${Object.values(REX_FEATURES).join(", ")}; ${presenting}`;
        } else {
          const names = missing.map((f) => REX_FEATURES[f]);
          fail(
            backendCheck,
            new FleetError(
              "unsupported",
              "rex_feature_missing",
              `The Rex server on ${host.name} lacks ${names.join(", ")}.`,
              {
                details: { host: host.name, selector, missing: names },
              },
            ),
            `Update Rex on the host: ${rexUpdateCommand(record)} (doctor changes nothing).`,
          );
        }
      } catch (error) {
        fail(
          backendCheck,
          toFleetError(error),
          `Check the Rex server by hand: rex -S ${selector} api list -q`,
        );
      }
    }
  }

  // 5. Whether processes outlive the SSH login (informational: never fails).
  checks.push(persistence);
  if (!stopped) {
    const linger = probe.get("linger");
    const kill = probe.get("kill") ?? "";
    if (linger === undefined) {
      persistence.status = "not_checked";
      persistence.observed = "no loginctl on the host; disconnect and reconnect to see";
    } else if (/^yes$/i.test(kill) && !/^yes$/i.test(linger)) {
      persistence.status = "warning";
      persistence.observed = `KillUserProcesses=yes and lingering ${linger || "off"}`;
      persistence.remedy = `Sessions end at logout. Enable lingering on the host: sudo loginctl enable-linger $(id -un) (run there; doctor changes nothing).`;
    } else {
      persistence.status = "passed";
      persistence.observed = `lingering ${linger || "off"}, KillUserProcesses=${kill || "default (no)"}`;
    }
  }

  let workerReady: boolean | undefined;
  let workerAgents: WorkerAgent[] | undefined;
  if (worker) {
    const extra = workerChecks(loggedIn ? probe : undefined, host.name, options.agent);
    workerAgents = agentsFound(loggedIn ? probe : undefined);
    checks.push(...extra);
    workerReady = extra.every((c) => c.status === "passed");
    for (const c of extra) {
      if (c.status === "failed" && c.error) {
        fail(c, new FleetError("unavailable", c.error.code, c.error.message), c.remedy);
      }
    }
  }

  return {
    report: {
      host: host.name,
      provider: record.provider,
      backend: record.sessions,
      sshTarget: target,
      checks,
      ok: failure === undefined,
      ...(worker ? { workerReady, workerAgents } : {}),
    },
    failure,
    failures,
  };
}

/** Plain-text checklist. */
export function renderDoctor(report: DoctorReport): string {
  const label: Record<CheckStatus, string> = {
    passed: "ok",
    failed: "FAILED",
    not_run: "not run",
    warning: "warning",
    not_checked: "not checked",
  };
  const lines = [
    `fleet doctor ${report.host} (${report.provider}, ${report.backend}, ${report.sshTarget})`,
  ];
  for (const c of report.checks) {
    lines.push(`  ${label[c.status].padEnd(11)} ${c.title}${c.observed ? `: ${c.observed}` : ""}`);
    if (c.error) lines.push(`              ${c.error.message}`);
    if (c.remedy) lines.push(`              fix: ${c.remedy}`);
  }
  if (report.workerReady !== undefined)
    lines.push(`worker ready: ${report.workerReady ? "yes" : "no"}`);
  return lines.join("\n");
}
