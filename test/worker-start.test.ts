import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FleetEnv, type RunOutput } from "./harness";

const BRIEF_MARKER = "SYNTH-b71e-BRIEF";
const BRIEF = `# Task\n\nFix the ${BRIEF_MARKER} bug. It's "quoted" $HOME \`id\`.\n`;
const TOKEN_MARKER = "SYNTH-0c4d-TOKEN";
const LAUNCH = {
  claude: 'claude --permission-mode auto "$(cat .task.md)"',
  codex: 'codex --dangerously-bypass-approvals-and-sandbox "$(cat .task.md)"',
  pi: "pi @.task.md",
};
const TIMEOUT = 60_000;

let env: FleetEnv;
let home: string;
let briefFile: string;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  home = env.remoteHome("me@pi");
  briefFile = join(env.root, "brief.md");
  writeFileSync(briefFile, BRIEF);
});
afterEach(() => env.cleanup());

/** Real git on the host side, run from the test against the fake host's home. */
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/**
 * A host ready for a worker: the real git, fake gh and agents on the login PATH, a git
 * identity with gh as the credential helper, and a clone at src/app whose origin is a
 * bare repository on the same host, so fetching stays offline.
 */
function workerHost({ agents = ["claude"] as string[], seedFiles = (_seed: string) => {} } = {}) {
  const bin = join(home, "fakebin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(Bun.which("git") as string, join(bin, "git"));
  for (const tool of ["gh", ...agents]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\n[ "$1" = --version ] && echo "${tool} 1.0.0"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(home, ".fleet-test-profile"), `export PATH="$PATH:${bin}"\n`);
  writeFileSync(
    join(home, ".gitconfig"),
    '[user]\n\tname = Worker Bot\n\temail = worker@example.invalid\n[credential "https://github.com"]\n\thelper = !gh auth git-credential\n[init]\n\tdefaultBranch = main\n',
  );
  const seed = join(home, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q");
  git(seed, "checkout", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "hello\n");
  seedFiles(seed);
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(home, "clone", "-q", "--bare", "seed", "origin.git");
  mkdirSync(join(home, "src"));
  git(join(home, "src"), "clone", "-q", join(home, "origin.git"), "app");
  rmSync(seed, { recursive: true, force: true });
  env.clearCalls();
}

const app = () => join(home, "src", "app");
const worktree = () => join(home, "work", "t97");
const branches = () => git(app(), "branch", "--format=%(refname:short)").split("\n");
const tmuxState = (): { sessions: any[] } => {
  const file = join(env.fakeDir, "remote", "me@pi", "tmux.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { sessions: [] };
};
const session = (name: string) => tmuxState().sessions.find((s) => s.name === name);

const start = (...extra: string[]) =>
  env.run([
    "worker",
    "start",
    "pi",
    "--repo",
    "src/app",
    "--branch",
    "t97",
    "--brief",
    briefFile,
    ...extra,
    "--json",
  ]);

function expectNothingCreated() {
  expect(existsSync(worktree())).toBe(false);
  expect(branches()).toEqual(["main"]);
  expect(session("t97")).toBeUndefined();
}

function expectNoLeak(marker: string, ...outputs: RunOutput[]) {
  for (const call of env.calls()) {
    expect(JSON.stringify(call.argv)).not.toContain(marker);
    expect(call.command ?? "").not.toContain(marker);
  }
  for (const r of outputs) expect(r.stdout + r.stderr).not.toContain(marker);
  const history = join(env.configDir, "state", "history.jsonl");
  if (existsSync(history)) expect(readFileSync(history, "utf8")).not.toContain(marker);
}

describe("fleet worker start", () => {
  test(
    "on a ready tmux host, one call leaves the worktree, the brief and the agent typed in a session",
    async () => {
      workerHost();
      const r = await start("--install", "touch installed.txt");
      expect(r.code).toBe(0);
      expect(r.stdout.trim().split("\n")).toHaveLength(1);
      expect(r.json.data).toMatchObject({
        host: "pi",
        backend: "tmux",
        agent: "claude",
        repo: "src/app",
        branch: "t97",
        base: "origin/main",
        worktree: "work/t97",
        worktreePath: worktree(),
        brief: ".task.md",
        installed: true,
        sessionId: "t97",
        label: "t97",
        launch: LAUNCH.claude,
        attach: ["ssh", "-t", "me@pi", "tmux", "attach-session", "-t", "=t97"],
      });
      expect(r.json.data).not.toHaveProperty("secrets");

      expect(git(worktree(), "rev-parse", "--abbrev-ref", "HEAD")).toBe("t97");
      expect(git(worktree(), "rev-parse", "HEAD")).toBe(git(app(), "rev-parse", "origin/main"));
      const upstream = Bun.spawnSync(["git", "config", "--get", "branch.t97.merge"], {
        cwd: worktree(),
        env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      });
      expect(upstream.exitCode).toBe(1);
      expect(readFileSync(join(worktree(), ".task.md"), "utf8")).toBe(BRIEF);
      expect(existsSync(join(worktree(), "installed.txt"))).toBe(true);
      expect(session("t97")?.path).toBe(worktree());
      expect(session("t97")?.sent).toEqual([{ text: LAUNCH.claude }, { key: "Enter" }]);

      const fetch = env.calls("ssh").find((c) => c.command?.includes("git fetch"));
      expect(fetch).toBeDefined();
      const brief = env.calls("ssh").find((c) => c.command?.includes("mktemp .task.md"));
      expect(brief?.stdin).toBe(BRIEF);
      expectNoLeak(BRIEF_MARKER, r);
    },
    TIMEOUT,
  );

  test(
    "the human result names the agent, the session and how to watch it",
    async () => {
      workerHost();
      const r = await env.run([
        "worker",
        "start",
        "pi",
        "--repo",
        "~/src/app",
        "--branch",
        "t97",
        "--brief",
        briefFile,
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Started claude in tmux session t97 (t97) on pi.");
      expect(r.stdout).toContain("Worktree work/t97 on branch t97 from origin/main");
      expect(r.stdout).toContain("fleet read pi --session t97");
      expect(r.stdout).toContain(`Typed: ${LAUNCH.claude}\n`);
      expect(r.stderr).toContain("✓");
      expectNoLeak(BRIEF_MARKER, r);
    },
    TIMEOUT,
  );

  test(
    "the agent is claude unless --agent names another; the exact line typed is reported",
    async () => {
      workerHost({ agents: ["codex", "pi"] });
      const none = await start();
      expect(none.code).toBe(6);
      expect(none.json.error.code).toBe("agent_missing");
      expect(none.json.error.message).toContain("claude is not on the login shell's PATH");
      expectNothingCreated();

      const r = await start("--agent", "pi");
      expect(r.code).toBe(0);
      expect(r.json.data.agent).toBe("pi");
      expect(r.json.data.launch).toBe(LAUNCH.pi);
      expect(session("t97")?.sent).toEqual([{ text: LAUNCH.pi }, { key: "Enter" }]);

      const codex = await env.run([
        "worker",
        "start",
        "pi",
        "--repo",
        "src/app",
        "--branch",
        "t98",
        "--brief",
        briefFile,
        "--agent",
        "codex",
      ]);
      expect(codex.code).toBe(0);
      expect(codex.stdout).toContain("Started codex in tmux session t98");
      expect(codex.stdout).toContain(`Typed: ${LAUNCH.codex}\n`);
      expect(session("t98")?.sent).toEqual([{ text: LAUNCH.codex }, { key: "Enter" }]);
    },
    TIMEOUT,
  );

  test(
    "a .task.md symlink in the repository is replaced, and its target left untouched",
    async () => {
      const outside = join(env.root, "outside.txt");
      writeFileSync(outside, "keep me\n");
      workerHost({ seedFiles: (seed) => symlinkSync(outside, join(seed, ".task.md")) });
      const r = await start();
      expect(r.code).toBe(0);
      expect(readFileSync(outside, "utf8")).toBe("keep me\n");
      expect(lstatSync(join(worktree(), ".task.md")).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(worktree(), ".task.md"), "utf8")).toBe(BRIEF);
      expect(readdirSync(worktree()).filter((f) => f.startsWith(".task.md."))).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a directory at .task.md is refused and reported with what was left",
    async () => {
      workerHost();
      const r = await start("--install", "mkdir .task.md");
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe("brief_write_failed");
      expect(r.json.error.message).toContain(".task.md in work/t97 on pi is a directory");
      expect(r.json.error.details.created).toEqual(["branch", "worktree"]);
      expect(readdirSync(join(worktree(), ".task.md"))).toEqual([]);
      expect(session("t97")).toBeUndefined();
    },
    TIMEOUT,
  );

  test(
    "a host that fails the worker check stops before anything is created, with the check's code",
    async () => {
      workerHost();
      const r = await start("--agent", "codex");
      expect(r.code).toBe(6);
      expect(r.json.error.code).toBe("agent_missing");
      expect(r.json.error.details.check).toBe("worker_agent");
      expect(r.json.error.details.report.workerReady).toBe(false);
      expectNothingCreated();
      expect(env.calls("ssh").filter((c) => c.command)).toHaveLength(1);

      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Worker Bot\n");
      const identity = await start();
      expect(identity.code).toBe(6);
      expect(identity.json.error.code).toBe("git_identity_missing");
      expectNothingCreated();
    },
    TIMEOUT,
  );

  test(
    "an existing branch, worktree or session exits 4 and changes nothing",
    async () => {
      workerHost();
      git(app(), "branch", "t97", "main");
      const branch = await start();
      expect(branch.code).toBe(4);
      expect(branch.json.error.code).toBe("branch_exists");
      expect(branch.json.error.details.conflicts).toEqual(["branch"]);
      expect(existsSync(worktree())).toBe(false);
      expect(session("t97")).toBeUndefined();
      expect(env.calls("ssh").some((c) => c.command?.includes("git fetch"))).toBe(false);
      git(app(), "branch", "-D", "t97");

      mkdirSync(worktree(), { recursive: true });
      const dir = await start();
      expect(dir.code).toBe(4);
      expect(dir.json.error.code).toBe("worktree_exists");
      expect(branches()).toEqual(["main"]);
      expect(session("t97")).toBeUndefined();
      rmSync(worktree(), { recursive: true });

      expect((await env.run(["open", "pi", "--session", "t97", "--json"])).code).toBe(0);
      env.clearCalls();
      const open = await start();
      expect(open.code).toBe(4);
      expect(open.json.error.code).toBe("session_exists");
      expect(open.json.error.details.remedy).toContain("fleet close pi --session t97 --yes");
      expect(existsSync(worktree())).toBe(false);
      expect(branches()).toEqual(["main"]);
      expect(session("t97")?.sent).toBeUndefined();
      expect(env.calls("ssh").some((c) => c.command?.includes("git fetch"))).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "a failed install reports the branch and worktree it left and how to remove them",
    async () => {
      workerHost();
      const r = await start("--install", "echo installing; exit 3");
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe("install_failed");
      expect(r.json.error.details.exitCode).toBe(3);
      expect(r.json.error.details.output).toContain("installing");
      expect(r.json.error.details.created).toEqual(["branch", "worktree"]);
      expect(r.json.error.details.cleanup).toEqual([
        `fleet exec pi --cwd src/app -- sh -c 'git worktree remove --force "$HOME/work/t97" && git branch -D t97'`,
      ]);
      expect(r.json.error.message).toContain("Left on pi: branch t97, worktree work/t97.");
      expect(session("t97")).toBeUndefined();
      expect(existsSync(join(worktree(), ".task.md"))).toBe(false);

      const clean = await env.run([
        "exec",
        "pi",
        "--cwd",
        "src/app",
        "--",
        "sh",
        "-c",
        'git worktree remove --force "$HOME/work/t97" && git branch -D t97',
      ]);
      expect(clean.code).toBe(0);
      expectNothingCreated();
      expect((await start()).code).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "a failure after the session was opened names it too",
    async () => {
      workerHost();
      env.scenario("tmux", { rules: [{ args: ["send-keys"], stderr: "pane is dead\n", exit: 1 }] });
      const r = await start();
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe("backend_failed");
      expect(r.json.error.details.created).toEqual(["branch", "worktree", "session"]);
      expect(r.json.error.details.cleanup).toEqual([
        "fleet close pi --session t97 --yes",
        `fleet exec pi --cwd src/app -- sh -c 'git worktree remove --force "$HOME/work/t97" && git branch -D t97'`,
      ]);
      expect(session("t97")).toBeDefined();
    },
    TIMEOUT,
  );

  test(
    "secrets reach the fetch and the session on stdin, never in an argument list or the output",
    async () => {
      workerHost();
      const set = await env.run(["secrets", "set", "gh", "GH_TOKEN"], {
        stdin: `${TOKEN_MARKER}\n`,
      });
      expect(set.code).toBe(0);
      env.clearCalls();
      const r = await start("--secrets", "gh");
      expect(r.code).toBe(0);
      expect(r.json.data.secrets).toEqual({ sets: ["gh"], names: ["GH_TOKEN"], delivered: true });
      expect(session("t97")?.environment).toEqual({ GH_TOKEN: TOKEN_MARKER });
      const fetch = env.calls("ssh").find((c) => c.command?.includes("git fetch"));
      expect(fetch?.stdin).toContain(TOKEN_MARKER);
      const brief = env.calls("ssh").find((c) => c.command?.includes("mktemp .task.md"));
      expect(brief?.stdin).not.toContain(TOKEN_MARKER);
      expectNoLeak(TOKEN_MARKER, r);
      expectNoLeak(BRIEF_MARKER, r);
    },
    TIMEOUT,
  );

  test(
    "a repository or base that is not there exits 2 and creates nothing",
    async () => {
      workerHost();
      const repo = await env.run([
        "worker",
        "start",
        "pi",
        "--repo",
        "src/missing",
        "--branch",
        "t97",
        "--brief",
        briefFile,
        "--json",
      ]);
      expect(repo.code).toBe(2);
      expect(repo.json.error.code).toBe("repo_not_found");

      const base = await start("--base", "origin/nope");
      expect(base.code).toBe(2);
      expect(base.json.error.code).toBe("base_not_found");
      expectNothingCreated();
    },
    TIMEOUT,
  );

  test(
    "usage errors exit 2 before any remote call",
    async () => {
      env.clearCalls();
      const cases: [string[], string][] = [
        [["worker", "start", "pi", "--repo", "src/app", "--branch", "t97"], "invalid_usage"],
        [["worker", "start", "pi", "--branch", "t97", "--brief", briefFile], "invalid_usage"],
        [
          ["worker", "start", "pi", "--repo", "a", "--branch", "Feat/x", "--brief", briefFile],
          "invalid_usage",
        ],
        [
          [
            "worker",
            "start",
            "pi",
            "--repo",
            "a",
            "--branch",
            "t97",
            "--brief",
            briefFile,
            "--agent",
            "aider",
          ],
          "invalid_usage",
        ],
        [
          ["worker", "start", "pi", "--repo", "a", "--branch", "t97", "--brief", "nope.md"],
          "brief_missing",
        ],
        [["worker"], "invalid_usage"],
      ];
      for (const [args, code] of cases) {
        const r = await env.run([...args, "--json"]);
        expect(r.code).toBe(2);
        expect(r.json.error.code).toBe(code);
      }
      const unknown = await env.run([
        "worker",
        "start",
        "nohost",
        "--repo",
        "a",
        "--branch",
        "t97",
        "--brief",
        briefFile,
        "--json",
      ]);
      expect(unknown.code).toBe(3);
      expect(env.calls("ssh").filter((c) => c.command)).toHaveLength(0);
    },
    TIMEOUT,
  );
});
