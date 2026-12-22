import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  const r = await env.run(["add", "pi", "--ssh", "me@pi"]);
  expect(r.code).toBe(0);
  env.clearCalls();
});
afterEach(() => env.cleanup());

const exec = (args: string[], options = {}) => env.run(["exec", "pi", ...args], options);

describe("exit status", () => {
  test("the remote exit code passes through, plain and JSON", async () => {
    const plain = await exec(["--", "bash", "-c", "exit 42"]);
    expect(plain.code).toBe(42);
    const json = await exec(["--json", "--", "bash", "-c", "exit 42"]);
    expect(json.code).toBe(42);
    expect(json.json).toMatchObject({ ok: true, data: { exitCode: 42, host: "pi" } });
  });

  test("a remote 255 without an ssh diagnostic is the program's", async () => {
    const r = await exec(["--", "bash", "-c", "echo mine >&2; exit 255"]);
    expect(r.code).toBe(255);
  });
});

describe("arguments are data", () => {
  const cases = [
    "two words",
    "it's",
    'say "hi"',
    "a;b|c&d*e",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${...} is the point of this case
    "$HOME and ${PATH}",
    "`id` $(id)",
    "ünïcödé ✓ 🚀",
    "line1\nline2",
    "",
    "back\\slash",
    "--not-a-flag",
    "  padded  ",
  ];

  test("every argument arrives unchanged", async () => {
    const r = await exec(["--", "printf", "%s\\0", ...cases]);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\0").slice(0, -1)).toEqual(cases);
  });

  test("and in JSON mode", async () => {
    const r = await exec(["--json", "--", "printf", "%s\\0", ...cases]);
    expect(r.json.data.stdout.split("\0").slice(0, -1)).toEqual(cases);
  });
});

describe("environment", () => {
  test("--cwd runs the program in that directory", async () => {
    mkdirSync(join(env.remoteHome("me@pi"), "my proj"), { recursive: true });
    const r = await exec(["--cwd", "my proj", "--", "pwd"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(join(env.remoteHome("me@pi"), "my proj"));
  });

  test("a missing --cwd exits 125 naming the directory", async () => {
    const r = await exec(["--cwd", "/no/such dir", "--json", "--", "pwd"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("remote_cwd_missing");
    expect(r.json.error.message).toContain("/no/such dir");
    const plain = await exec(["--cwd", "/no/such dir", "--", "pwd"]);
    expect(plain.code).toBe(125);
    expect(plain.stderr).toContain("/no/such dir");
  });

  test("a program only on the login shell's PATH runs", async () => {
    const home = env.remoteHome("me@pi");
    const tools = join(home, "login-tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "only-on-login"), "#!/bin/sh\necho found-on-login-path\n");
    chmodSync(join(tools, "only-on-login"), 0o755);
    writeFileSync(join(home, ".fleet-test-profile"), `export PATH="$PATH:${tools}"\n`);
    const r = await exec(["--", "only-on-login"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("found-on-login-path\n");
  });

  test("stdin is forwarded; stdout and stderr stay separate", async () => {
    const r = await exec(["--", "bash", "-c", "cat; echo to-err >&2"], { stdin: "piped data\n" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("piped data\n");
    expect(r.stderr).toBe("to-err\n");
    const j = await exec(["--json", "--", "bash", "-c", "cat; echo to-err >&2"], {
      stdin: "x",
    });
    expect(j.json.data).toMatchObject({ stdout: "x", stderr: "to-err\n" });
  });

  test("no terminal is allocated and the agent is not forwarded", async () => {
    await exec(["--", "true"]);
    const argv = env.calls("ssh")[0]?.argv ?? [];
    expect(argv).toContain("-T");
    expect(argv).toContain("-a");
    expect(argv).not.toContain("-t");
  });
});

describe("Fleet failures exit 125", () => {
  const cases: [string, string][] = [
    ["unreachable", "host_unreachable"],
    ["hostkey", "host_key_verification_failed"],
    ["check", "ssh_approval_required"],
  ];
  for (const [behavior, code] of cases) {
    test(`${behavior} → ${code}`, async () => {
      env.scenario("ssh", { hosts: { "*": behavior } });
      const r = await exec(["--json", "--", "true"]);
      expect(r.code).toBe(125);
      expect(r.json.error.code).toBe(code);
      if (behavior === "check") {
        expect(r.json.error.details.link).toBe("https://login.tailscale.com/a/fake123");
      }
      const plain = await exec(["--", "true"]);
      expect(plain.code).toBe(125);
      expect(plain.stderr).toContain("fleet:");
    });
  }

  test("an unknown host exits 125 with unknown_host", async () => {
    const r = await env.run(["exec", "ghost", "--json", "--", "true"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("unknown_host");
  });

  test("--secrets with an unknown set exits 125 before ssh", async () => {
    env.clearCalls();
    const r = await exec(["--secrets", "demo", "--json", "--", "true"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("unknown_secret_set");
    expect(env.calls("ssh")).toEqual([]);
  });

  test("a missing program exits 125", async () => {
    const r = await exec(["--json"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("invalid_usage");
  });
});

describe("JSON capture", () => {
  test("the document does not echo the command back", async () => {
    const r = await exec(["--json", "--cwd", "/tmp", "--", "printf", "hi"]);
    expect(r.code).toBe(0);
    expect(Object.keys(r.json.data).sort()).toEqual([
      "cwd",
      "exitCode",
      "host",
      "sshTarget",
      "stderr",
      "stderrTruncated",
      "stdout",
      "stdoutTruncated",
    ]);
    expect(r.json.data).toMatchObject({
      host: "pi",
      sshTarget: "me@pi",
      cwd: "/tmp",
      stdout: "hi",
    });
  });

  test("--field prints one value and keeps the program's exit status", async () => {
    const out = await exec(["--field", "data.stdout", "--", "printf", "hi"]);
    expect(out).toMatchObject({ code: 0, stdout: "hi\n" });
    const status = await exec(["--field", "data.exitCode", "--", "bash", "-c", "exit 42"]);
    expect(status).toMatchObject({ code: 42, stdout: "42\n" });
    // A field the document lacks is Fleet's own failure, so exec says 125.
    const missing = await exec(["--field", "data.argv", "--", "true"]);
    expect(missing.code).toBe(125);
    expect(missing.json.error).toMatchObject({
      code: "field_missing",
      details: { field: "data.argv" },
    });
  });

  test("a failing program still yields one parseable document with both streams", async () => {
    const r = await exec(["--json", "--", "bash", "-c", "echo out; echo err >&2; exit 3"]);
    expect(r.code).toBe(3);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.json.data).toMatchObject({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  });

  test("output beyond 1 MiB is truncated per stream", async () => {
    const r = await exec(["--json", "--", "head", "-c", "1500000", "/dev/zero"]);
    expect(r.json.data.stdout.length).toBe(1024 * 1024);
    expect(r.json.data.stdoutTruncated).toBe(true);
    expect(r.json.data.stderrTruncated).toBe(false);
  });

  test("--max-output changes the cap", async () => {
    const r = await exec(["--json", "--max-output", "10", "--", "printf", "0123456789abcdef"]);
    expect(r.json.data).toMatchObject({ stdout: "0123456789", stdoutTruncated: true });
    const bad = await exec(["--json", "--max-output", "lots", "--", "true"]);
    expect(bad.code).toBe(125);
  });

  test("terminal escape codes cannot break the document", async () => {
    const r = await exec(["--json", "--", "printf", "\\033[31mred\\033[0m\\033]0;title\\007\\n"]);
    expect(r.json.data.stdout).toBe("\u001b[31mred\u001b[0m\u001b]0;title\u0007\n");
    expect(r.stdout).not.toContain("\u001b");
  });
});

describe("interrupt", () => {
  test("Ctrl-C ends the connection and exits 130", async () => {
    const child = env.spawn(["exec", "pi", "--", "sleep", "30"]);
    for (let i = 0; i < 200 && env.calls("ssh").length === 0; i++) await Bun.sleep(25);
    await Bun.sleep(200);
    child.kill("SIGINT");
    const started = Date.now();
    expect(await child.exited).toBe(130);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
