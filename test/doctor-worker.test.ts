import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  env.clearCalls();
});
afterEach(() => env.cleanup());

const EMAIL = "worker@example.invalid";
const GH_HELPER = "!/usr/bin/gh auth git-credential";

interface WorkerHost {
  tools?: string[];
  name?: string;
  email?: string;
  helper?: string;
}

function workerHost({
  tools = ["git", "gh", "claude"],
  name = "Worker Bot",
  email = EMAIL,
  helper = GH_HELPER,
}: WorkerHost = {}) {
  const home = env.remoteHome("me@pi");
  const bin = join(home, "fakebin");
  mkdirSync(bin, { recursive: true });
  const scripts: Record<string, string> = {
    git: [
      "#!/bin/sh",
      'case "$*" in',
      '  "config --global user.name") cat "$HOME/.fake-git-name" 2>/dev/null ;;',
      '  "config --global user.email") cat "$HOME/.fake-git-email" 2>/dev/null ;;',
      '  "config --get-all credential.https://github.com.helper") printf "\\n"; cat "$HOME/.fake-git-helper" 2>/dev/null ;;',
      '  "config --get-all credential.helper") ;;',
      '  *) echo "unexpected git $*" >&2; exit 2 ;;',
      "esac",
      "",
    ].join("\n"),
    gh: '#!/bin/sh\necho "unexpected gh $*" >&2\nexit 2\n',
    claude: '#!/bin/sh\n[ "$1" = --version ] && echo "2.1.0 (Claude Code)"\n',
    codex: '#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli 0.143.0"\n',
    pi: '#!/bin/sh\n[ "$1" = --version ] && echo "0.70.0"\n',
  };
  for (const tool of tools) {
    writeFileSync(join(bin, tool), scripts[tool] as string);
    chmodSync(join(bin, tool), 0o755);
  }
  if (name) writeFileSync(join(home, ".fake-git-name"), `${name}\n`);
  if (email) writeFileSync(join(home, ".fake-git-email"), `${email}\n`);
  if (helper) writeFileSync(join(home, ".fake-git-helper"), `${helper}\n`);
  writeFileSync(join(home, ".fleet-test-profile"), `export PATH="$PATH:${bin}"\n`);
}

const WORKER_IDS = [
  "worker_git",
  "worker_git_identity",
  "worker_gh",
  "worker_git_credentials",
  "worker_agent",
];

const report = (json: any) => json.data ?? json.error?.details?.report;
const byId = (json: any) =>
  Object.fromEntries((report(json)?.checks ?? []).map((c: any) => [c.id, c]));
const workerStatus = (json: any) =>
  Object.fromEntries(WORKER_IDS.map((id) => [id, byId(json)[id]?.status]));

describe("fleet doctor NAME --worker", () => {
  test("without --worker the report and output are what they were", async () => {
    workerHost();
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.checks.map((c: any) => c.id)).toEqual([
      "resolve",
      "ssh",
      "tools",
      "backend",
      "persistence",
    ]);
    expect(Object.keys(r.json.data)).toEqual([
      "host",
      "provider",
      "backend",
      "sshTarget",
      "checks",
      "ok",
    ]);
    const text = await env.run(["doctor", "pi"]);
    expect(text.stdout).not.toContain("worker");
    expect(text.stdout).not.toContain("git");
    const command = env
      .calls("ssh")
      .map((c) => c.command ?? "")
      .join("\n");
    expect(command).not.toMatch(/\bgit\b|\bgh\b|claude/);
  });

  test("a ready host passes all five after the host checks, workerReady true, email never shown", async () => {
    workerHost();
    const r = await env.run(["doctor", "pi", "--worker", "--json"]);
    expect(r.code).toBe(0);
    const ids = r.json.data.checks.map((c: any) => c.id);
    expect(ids).toEqual(["resolve", "ssh", "tools", "backend", "persistence", ...WORKER_IDS]);
    expect(workerStatus(r.json)).toEqual(
      Object.fromEntries(WORKER_IDS.map((id) => [id, "passed"])),
    );
    expect(r.json.data.workerReady).toBe(true);
    const checks = byId(r.json);
    expect(checks.worker_git.observed).toMatch(/\/fakebin\/git$/);
    expect(checks.worker_git_identity.observed).toBe("user.name Worker Bot, user.email set");
    expect(checks.worker_git_credentials.observed).toBe(`helper ${GH_HELPER}`);
    expect(checks.worker_agent.observed).toContain("2.1.0 (Claude Code)");
    expect(r.stdout).not.toContain(EMAIL);

    const text = await env.run(["doctor", "pi", "--worker"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(
      "ok          a coding agent on the login PATH (claude, codex, pi): claude ",
    );
    expect(text.stdout).toContain("worker ready: yes");
    expect(text.stdout + text.stderr).not.toContain(EMAIL);
  });

  test("one SSH login, no token read and no GitHub call", async () => {
    workerHost();
    await env.run(["doctor", "pi", "--worker", "--json"]);
    const logins = env.calls("ssh").filter((c) => c.command);
    expect(logins).toHaveLength(1);
    const command = logins[0]?.command ?? "";
    expect(command).not.toMatch(
      /gh auth (token|status)|api\.github\.com|GH_TOKEN|GITHUB_TOKEN|curl/,
    );
  });

  const failures: [string, WorkerHost, string, string, RegExp][] = [
    ["worker_git", { tools: ["gh", "claude"] }, "git_missing", "sudo apt install git", /^missing$/],
    [
      "worker_git_identity",
      { name: "" },
      "git_identity_missing",
      'git config --global user.name "NAME"',
      /user\.name not set/,
    ],
    [
      "worker_git_identity",
      { email: "" },
      "git_identity_missing",
      'git config --global user.email "EMAIL"',
      /user\.name Worker Bot, user\.email not set/,
    ],
    ["worker_gh", { tools: ["git", "claude"] }, "gh_missing", "gh auth login", /^missing$/],
    [
      "worker_git_credentials",
      { helper: "store" },
      "git_credentials_not_gh",
      "gh auth setup-git",
      /^helper store$/,
    ],
    [
      "worker_git_credentials",
      { helper: "" },
      "git_credentials_not_gh",
      "gh auth setup-git",
      /^no credential helper$/,
    ],
    [
      "worker_agent",
      { tools: ["git", "gh"] },
      "agent_missing",
      "claude.ai/install.sh",
      /^missing$/,
    ],
  ];
  for (const [id, host, code, remedy, observed] of failures) {
    test(`${id} fails with what it saw and the fix (${JSON.stringify(host)})`, async () => {
      workerHost(host);
      const r = await env.run(["doctor", "pi", "--worker", "--json"]);
      expect(r.code).toBe(6);
      expect(r.json.error.code).toBe(code);
      expect(r.json.error.details.check).toBe(id);
      expect(r.json.error.details.remedy).toContain(remedy);
      const rep = report(r.json);
      expect(rep.workerReady).toBe(false);
      expect(rep.checks.slice(0, 4).map((c: any) => c.status)).toEqual([
        "passed",
        "passed",
        "passed",
        "passed",
      ]);
      const check = byId(r.json)[id];
      expect(check.status).toBe("failed");
      expect(check.observed).toMatch(observed);
      expect(check.remedy).toContain(remedy);
      expect(JSON.stringify(r.json)).not.toContain(EMAIL);

      const text = await env.run(["doctor", "pi", "--worker"]);
      expect(text.code).toBe(6);
      expect(text.stdout).toContain(`FAILED      ${check.title}`);
      expect(text.stdout).toContain(`fix: ${check.remedy}`);
      expect(text.stdout).toContain("worker ready: no");
      expect(text.stdout + text.stderr).not.toContain(EMAIL);
    });
  }

  test("without git, the identity and credential checks are not run", async () => {
    workerHost({ tools: ["gh", "claude"] });
    const r = await env.run(["doctor", "pi", "--worker", "--json"]);
    expect(workerStatus(r.json)).toEqual({
      worker_git: "failed",
      worker_git_identity: "not_run",
      worker_gh: "passed",
      worker_git_credentials: "not_run",
      worker_agent: "passed",
    });
  });

  test("a host-check failure stays first, and the worker checks still report", async () => {
    workerHost();
    env.scenario("ssh", { hosts: { "*": { tools: [] } } });
    const r = await env.run(["doctor", "pi", "--worker", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("backend_missing");
    expect(report(r.json).workerReady).toBe(true);
  });

  test("when SSH login fails the worker checks are not run", async () => {
    for (const behavior of ["unreachable", "denied", "unresolvable"]) {
      env.scenario("ssh", { hosts: { "*": behavior } });
      const r = await env.run(["doctor", "pi", "--worker", "--json"]);
      expect(r.code).not.toBe(0);
      expect(workerStatus(r.json)).toEqual(
        Object.fromEntries(WORKER_IDS.map((id) => [id, "not_run"])),
      );
      expect(report(r.json).workerReady).toBe(false);
      const text = await env.run(["doctor", "pi", "--worker"]);
      expect(text.stdout).toContain("not run     a coding agent on the login PATH");
      expect(report(r.json).workerAgents).toEqual([]);
    }
  });

  test("worker_agent passes with any one known agent and lists what it found", async () => {
    for (const agent of ["claude", "codex", "pi"]) {
      workerHost({ tools: ["git", "gh", agent] });
      const r = await env.run(["doctor", "pi", "--worker", "--json"]);
      expect(r.code).toBe(0);
      expect(r.json.data.workerReady).toBe(true);
      expect(r.json.data.workerAgents).toEqual([agent]);
      const check = byId(r.json).worker_agent;
      expect(check.status).toBe("passed");
      expect(check.observed).toMatch(new RegExp(`^${agent} \\S+/fakebin/${agent} \\(.+\\)$`));
      env.cleanup();
      env = new FleetEnv();
      expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
    }
  });

  test("worker_agent observes every agent found, with its version", async () => {
    workerHost({ tools: ["git", "gh", "claude", "codex", "pi"] });
    const r = await env.run(["doctor", "pi", "--worker", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.workerAgents).toEqual(["claude", "codex", "pi"]);
    const observed = byId(r.json).worker_agent.observed;
    expect(observed).toContain("(2.1.0 (Claude Code))");
    expect(observed).toContain("(codex-cli 0.143.0)");
    expect(observed).toContain("(0.70.0)");
    const text = await env.run(["doctor", "pi", "--worker"]);
    expect(text.stdout).toContain("codex-cli 0.143.0");
  });

  test("with no known agent, the remedy names the choices", async () => {
    workerHost({ tools: ["git", "gh"] });
    const r = await env.run(["doctor", "pi", "--worker", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("agent_missing");
    expect(r.json.error.message).toContain("claude, codex, pi");
    for (const choice of ["Claude Code", "Codex", "Pi"]) {
      expect(r.json.error.details.remedy).toContain(choice);
    }
    expect(report(r.json).workerAgents).toEqual([]);
  });

  test("--agent narrows worker_agent to one program", async () => {
    workerHost({ tools: ["git", "gh", "claude", "pi"] });
    const ok = await env.run(["doctor", "pi", "--worker", "--agent", "pi", "--json"]);
    expect(ok.code).toBe(0);
    const check = byId(ok.json).worker_agent;
    expect(check.title).toBe("pi on the login PATH");
    expect(check.observed).toMatch(/^pi \S+\/fakebin\/pi \(0\.70\.0\)$/);
    expect(ok.json.data.workerAgents).toEqual(["claude", "pi"]);

    const r = await env.run(["doctor", "pi", "--worker", "--agent", "codex", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("agent_missing");
    expect(r.json.error.details.check).toBe("worker_agent");
    expect(r.json.error.message).toContain("codex is not on the login shell's PATH");
    const failed = byId(r.json).worker_agent;
    expect(failed.status).toBe("failed");
    expect(failed.observed).toBe("missing; found claude, pi");
    expect(report(r.json).workerReady).toBe(false);
    expect(report(r.json).workerAgents).toEqual(["claude", "pi"]);
    const text = await env.run(["doctor", "pi", "--worker", "--agent", "codex"]);
    expect(text.code).toBe(6);
    expect(text.stdout).toContain("FAILED      codex on the login PATH");
    expect(text.stdout).toContain("worker ready: no");
  });

  test("--agent needs --worker and one of the known agents", async () => {
    const none = await env.run(["doctor", "pi", "--agent", "codex", "--json"]);
    expect(none.code).toBe(2);
    expect(none.json.error.code).toBe("invalid_usage");
    expect(none.json.error.message).toContain("--worker");
    const bad = await env.run(["doctor", "pi", "--worker", "--agent", "aider", "--json"]);
    expect(bad.code).toBe(2);
    expect(bad.json.error.code).toBe("invalid_usage");
    expect(bad.json.error.message).toContain("claude, codex, pi");
    expect(env.calls("ssh").filter((c) => c.command)).toHaveLength(0);
  });

  test("--worker without NAME is a usage error", async () => {
    const r = await env.run(["doctor", "--worker", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("invalid_usage");
    expect(r.json.error.message).toContain("--worker");
  });
});
