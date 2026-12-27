import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
let dir: string;
let repo: string;

const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

// A local repository of the tracked files stands in for GitHub, so the test stays offline.
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fleet-install-"));
  repo = join(dir, "repo");
  const files = sh(["git", "ls-files"], root).stdout.toString().trim().split("\n");
  for (const file of files) {
    if (!existsSync(join(root, file))) continue;
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    cpSync(join(root, file), join(repo, file));
  }
  const git = (...args: string[]) =>
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], repo);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  expect(git("commit", "-q", "-m", "snapshot").exitCode).toBe(0);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("install.sh builds from the repository and installs the binary, twice", () => {
  const env = {
    HOME: join(dir, "home"),
    FLEET_REPO: repo,
    FLEET_INSTALL_DIR: join(dir, "bin"),
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
  };
  mkdirSync(env.HOME, { recursive: true });
  for (const round of ["install", "upgrade"]) {
    const r = sh(["bash", join(root, "install.sh")], dir, env);
    expect(`${round} ${r.exitCode} ${r.stderr.toString()}`).toContain(`${round} 0 `);
    expect(r.stderr.toString()).toContain(`is installed at ${env.FLEET_INSTALL_DIR}/fleet`);
    expect(r.stderr.toString()).toContain("Add it to your PATH");
  }
  expect(existsSync(join(env.HOME, ".local/share/fleet/src/package.json"))).toBe(true);
  const version = sh([join(env.FLEET_INSTALL_DIR, "fleet"), "--version"], dir);
  expect(version.stdout.toString()).toMatch(/^fleet \d+\.\d+\.\d+/);
}, 120_000);

test("an unknown ref fails before anything is installed", () => {
  const env = {
    HOME: join(dir, "home2"),
    FLEET_REPO: repo,
    FLEET_REF: "no-such-branch",
    FLEET_INSTALL_DIR: join(dir, "bin2"),
  };
  mkdirSync(env.HOME, { recursive: true });
  const r = sh(["bash", join(root, "install.sh")], dir, env);
  expect(r.exitCode).not.toBe(0);
  expect(existsSync(join(env.FLEET_INSTALL_DIR, "fleet"))).toBe(false);
});
