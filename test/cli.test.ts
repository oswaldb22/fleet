import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { COMMANDS, GROUPS } from "../src/cli/commands";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const ESC = "\u001b[";

describe("global behavior", () => {
  test("--version prints the version", async () => {
    const r = await env.run(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`fleet ${pkg.version}\n`);
    const j = await env.run(["--version", "--json"]);
    expect(j.json).toEqual({ schemaVersion: 1, ok: true, data: { version: pkg.version } });
  });

  test("--help lists every command of the contract", async () => {
    const r = await env.run(["--help"]);
    expect(r.code).toBe(0);
    for (const c of COMMANDS) expect(r.stdout).toContain(`  ${c.name} `);
    expect(r.stdout).toContain("--field PATH");
    expect(r.stdout).not.toContain(ESC);
  });

  test("a command's --help shows its usage", async () => {
    const r = await env.run(["exec", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: fleet exec NAME");
  });

  test("a command group's --help lists its subcommands with their usage", async () => {
    for (const group of GROUPS) {
      const r = await env.run([group, "--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Usage: fleet ${group} COMMAND`);
      const subs = COMMANDS.filter((c) => c.name.startsWith(`${group} `));
      expect(subs.length).toBeGreaterThan(0);
      for (const c of subs) {
        expect(r.stdout).toContain(c.usage);
        expect(r.stdout).toContain(c.summary);
      }
      expect(r.stderr).toBe("");
    }
  });

  test("a command group without a subcommand or --help still exits 2", async () => {
    for (const group of GROUPS) {
      const r = await env.run([group]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`fleet ${group} needs a subcommand`);
    }
  });

  test("no command is a usage error", async () => {
    const r = await env.run([]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("fleet --help");
  });

  test("an unknown command exits 2 with a remedy", async () => {
    const r = await env.run(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain('Unknown command "frobnicate"');
    expect(r.stderr).toContain("Run fleet --help");
  });

  test("an unknown group subcommand names the valid ones", async () => {
    const r = await env.run(["account", "zap", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.remedy).toContain("account add");
  });

  test("a missing required argument exits 2 with the usage", async () => {
    const r = await env.run(["copy", "a"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Missing DST");
    expect(r.stderr).toContain("Usage: fleet copy SRC DST");
  });

  test("an unknown option exits 2", async () => {
    const r = await env.run(["doctor", "--bogus"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Unknown option --bogus");
  });

  test("a failure in JSON mode is exactly one document", async () => {
    const r = await env.run(["frobnicate", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.json).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_usage", retryable: false },
    });
    expect(typeof r.json.error.message).toBe("string");
  });

  test("--config-dir wins over FLEET_CONFIG_DIR, which wins over the default", async () => {
    const flag = join(env.root, "from-flag");
    const fromEnv = join(env.root, "from-env");
    const both = await env.run(["doctor", "--json", "--config-dir", flag], {
      env: { FLEET_CONFIG_DIR: fromEnv },
    });
    expect(both.json.data.configDir).toBe(flag);
    const onlyEnv = await env.run(["doctor", "--json"], { env: { FLEET_CONFIG_DIR: fromEnv } });
    expect(onlyEnv.json.data.configDir).toBe(fromEnv);
    const neither = await env.run(["doctor", "--json"], { env: { FLEET_CONFIG_DIR: undefined } });
    expect(neither.json.data.configDir).toBe(join(env.home, ".config", "fleet"));
    expect(existsSync(join(env.home, ".config"))).toBe(false);
  });
});

describe("--field", () => {
  beforeEach(async () => {
    expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  });

  test("prints a string field bare and anything else as JSON", async () => {
    const id = await env.run(["open", "pi", "--session", "work", "--field", "data.sessionId"]);
    expect(id).toMatchObject({ code: 0, stdout: "work\n", stderr: "" });
    const created = await env.run(["open", "pi", "--session", "work", "--field=data.created"]);
    expect(created).toMatchObject({ code: 0, stdout: "false\n" });
    const attach = await env.run(["open", "pi", "--session", "work", "--field", "data.attach"]);
    expect(attach.json).toEqual(["ssh", "-t", "me@pi", "tmux", "attach-session", "-t", "=work"]);
    const host = await env.run(["list", "--field", "data.hosts.0.name"]);
    expect(host).toMatchObject({ code: 0, stdout: "pi\n" });
  });

  test("implies --json, so nothing waits for input and the human text is not printed", async () => {
    const r = await env.run(["close", "pi", "--session", "work", "--field", "error.code"]);
    expect(r).toMatchObject({ code: 3, stdout: "unknown_session\n", stderr: "" });
  });

  test("reads an error document and keeps the command's exit status", async () => {
    const r = await env.run(["open", "ghost", "--session", "work", "--field", "error.code"]);
    expect(r).toMatchObject({ code: 3, stdout: "unknown_host\n", stderr: "" });
  });

  test("a missing path exits 1 with field_missing", async () => {
    const r = await env.run(["list", "--field", "data.nope"]);
    expect(r.code).toBe(1);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.json).toMatchObject({
      ok: false,
      error: { code: "field_missing", details: { field: "data.nope" } },
    });
    const past = await env.run(["list", "--field", "data.hosts.5"]);
    expect(past.json.error.code).toBe("field_missing");
  });

  test("a path missing from an error document prints that document and its status", async () => {
    const r = await env.run(["open", "ghost", "--session", "work", "--field", "data.sessionId"]);
    expect(r.code).toBe(3);
    expect(r.json).toMatchObject({ ok: false, error: { code: "unknown_host" } });
  });

  test("a missing or empty PATH is a usage error in JSON", async () => {
    for (const args of [
      ["list", "--field"],
      ["list", "--field", "data..x"],
    ]) {
      const r = await env.run(args);
      expect(r.code).toBe(2);
      expect(r.json.error.code).toBe("invalid_usage");
    }
  });
});

describe("unbuilt commands", () => {
  test("exec reports its own failures with 125", async () => {
    const r = await env.run(["exec", "pi", "--", "true"]);
    expect(r.code).toBe(125);
  });
});

describe("controller tools", () => {
  test("doctor starts ssh, tmux, rex and aws and reports their versions", async () => {
    const r = await env.run(["doctor", "--json"]);
    expect(r.code).toBe(0);
    const tools = Object.fromEntries(
      r.json.data.tools.map((t: { program: string; version: string }) => [t.program, t.version]),
    );
    expect(tools.ssh).toContain("OpenSSH_10.5p1-fake");
    expect(tools.tmux).toBe("tmux 3.6a");
    expect(tools.rex).toContain("rex 0.1.0-preview.19");
    expect(tools.aws).toContain("aws-cli/2.42.7");
    expect(env.calls("ssh")[0]?.argv).toEqual(["-V"]);
    expect(env.calls("aws")[0]?.argv).toEqual(["--version"]);
  });

  test("a missing tool is reported, and a missing ssh fails with 6", async () => {
    const partial = new FleetEnv(["tmux"]);
    try {
      const r = await partial.run(["doctor", "--json"]);
      expect(r.code).toBe(6);
      const ssh = r.json.data.tools.find((t: { program: string }) => t.program === "ssh");
      expect(ssh).toMatchObject({ path: null, error: "not found on PATH" });
    } finally {
      partial.cleanup();
    }
  });
});

describe("never waits for input", () => {
  test("an open stdin pipe with no TTY does not block", async () => {
    const child = Bun.spawn(env.command(["doctor"]), {
      cwd: env.home,
      env: env.env(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const out = await new Response(child.stdout).text();
    const code = await child.exited;
    clearTimeout(timer);
    expect(code).toBe(0);
    expect(out).not.toContain(ESC);
  });
});

describe("interrupt", () => {
  for (const json of [false, true]) {
    test(`Ctrl-C exits 130${json ? " with a JSON document" : ""}`, async () => {
      env.scenario("rex", { rules: [{ args: ["version"], sleepMs: 60_000 }] });
      const child = env.spawn(json ? ["doctor", "--json"] : ["doctor"]);
      for (let i = 0; i < 200 && env.calls("rex").length === 0; i++) await Bun.sleep(25);
      expect(env.calls("rex").length).toBe(1);
      child.kill("SIGINT");
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(130);
      if (json) expect(JSON.parse(out).error.code).toBe("interrupted");
    });
  }
});
