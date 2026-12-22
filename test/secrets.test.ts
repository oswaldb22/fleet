import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli/run";
import { createProcessRunner } from "../src/process/runner";
import { FleetEnv } from "./harness";

// Synthetic values only.
const SENTINEL = "fleet-sentinel-7f3a9c2e-NOT-A-REAL-SECRET";
const ROTATED = "fleet-sentinel-rotated-41b8-NOT-A-REAL-SECRET";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  env.scenario("ssh", { hosts: { "*": { tools: ["tmux"] } } });
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
});
afterEach(() => env.cleanup());

const set = (setName: string, name: string, value: string, extra: string[] = []) =>
  env.run(["secrets", "set", setName, name, ...extra], { stdin: `${value}\n` });
const keychain = () => {
  const file = join(env.fakeDir, "keychain.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { items: {} };
};
const walk = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      )
    : [];

describe("secrets set and list", () => {
  test("set stores through Keychain without echoing, and a second set replaces it", async () => {
    const r = await set("dev", "API_KEY", SENTINEL);
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    expect(keychain().items["fleet/dev\tAPI_KEY"]).toBe(SENTINEL);
    // The value went on security's stdin, never in its arguments.
    for (const call of env.calls("security")) expect(call.argv.join(" ")).not.toContain(SENTINEL);
    expect(env.calls("security")[0]?.argv).toEqual(["-i"]);
    const toml = readFileSync(join(env.configDir, "secrets.toml"), "utf8");
    expect(Bun.TOML.parse(toml)).toEqual({
      schema_version: 1,
      sets: { dev: { API_KEY: "keychain://fleet/dev/API_KEY" } },
    });
    expect((await set("dev", "API_KEY", ROTATED)).code).toBe(0);
    expect(keychain().items["fleet/dev\tAPI_KEY"]).toBe(ROTATED);
  });

  test("a person types the value without echo", async () => {
    let out = "";
    const childEnv = env.env();
    const code = await runCli(["secrets", "set", "dev", "TOKEN", "--config-dir", env.configDir], {
      env: childEnv,
      io: {
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          out += t;
        },
        stdinIsTTY: true,
        stdoutIsTTY: true,
        readHidden: async () => SENTINEL,
      },
      runner: createProcessRunner(childEnv),
      clock: { now: () => new Date() },
    });
    expect(code).toBe(0);
    expect(out).toContain("Value for TOKEN in dev (not shown)");
    expect(out).not.toContain(SENTINEL);
    expect(keychain().items["fleet/dev\tTOKEN"]).toBe(SENTINEL);
  });

  test("in a real terminal the typed value is not echoed", async () => {
    const r = await env.runInTerminal(["secrets", "set", "dev", "TTY_KEY"], {
      stdin: `${SENTINEL}\r`,
      stdinAfter: "(not shown)",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("(not shown)");
    expect(r.stdout).not.toContain(SENTINEL);
    expect(keychain().items["fleet/dev\tTTY_KEY"]).toBe(SENTINEL);
  });

  test("list prints names and never values, plain and JSON", async () => {
    await set("dev", "API_KEY", SENTINEL);
    await set("dev", "DB_URL", ROTATED);
    const plain = await env.run(["secrets", "list", "dev"]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain("API_KEY");
    expect(plain.stdout).toContain("keychain://fleet/dev/DB_URL");
    const json = await env.run(["secrets", "list", "dev", "--json"]);
    expect(json.json.data.names).toEqual(["API_KEY", "DB_URL"]);
    for (const r of [plain, json]) {
      expect(r.stdout + r.stderr).not.toContain(SENTINEL);
      expect(r.stdout + r.stderr).not.toContain(ROTATED);
    }
    // Listing never reads Keychain.
    expect(env.calls("security").every((c) => c.argv[0] === "-i")).toBe(true);
  });

  test("list without a SET shows every set and its names, sorted, and reads no Keychain", async () => {
    const none = await env.run(["secrets", "list"]);
    expect(none.code).toBe(0);
    expect(none.stdout.trim()).toBe("No secret sets.");
    const noneJson = await env.run(["secrets", "list", "--json"]);
    expect(noneJson.code).toBe(0);
    expect(noneJson.json.data).toEqual({ sets: [] });

    await set("prod", "ZED_TOKEN", SENTINEL);
    await set("dev", "DB_URL", ROTATED);
    await set("dev", "API_KEY", SENTINEL);
    await set("prod", "API_KEY", ROTATED);
    env.clearCalls();
    const plain = await env.run(["secrets", "list"]);
    expect(plain.code).toBe(0);
    expect(plain.stdout.trim()).toBe("dev: API_KEY, DB_URL\nprod: API_KEY, ZED_TOKEN");
    const json = await env.run(["secrets", "list", "--json"]);
    expect(json.code).toBe(0);
    expect(json.json.data).toEqual({
      sets: [
        { set: "dev", names: ["API_KEY", "DB_URL"] },
        { set: "prod", names: ["API_KEY", "ZED_TOKEN"] },
      ],
    });
    for (const r of [plain, json]) {
      expect(r.stdout + r.stderr).not.toContain(SENTINEL);
      expect(r.stdout + r.stderr).not.toContain(ROTATED);
    }
    // Keychain is not touched at all.
    expect(env.calls("security")).toEqual([]);
    // With a SET the output is unchanged.
    const one = await env.run(["secrets", "list", "dev", "--json"]);
    expect(one.json.data).toEqual({
      set: "dev",
      names: ["API_KEY", "DB_URL"],
      references: ["keychain://fleet/dev/API_KEY", "keychain://fleet/dev/DB_URL"],
    });
    const unknown = await env.run(["secrets", "list", "nope", "--json"]);
    expect(unknown.code).toBe(3);
    expect(unknown.json.error.code).toBe("unknown_secret_set");
  });

  test("an invalid name, a duplicate definition and a reserved name each exit 2", async () => {
    for (const bad of ["api_key", "1KEY", "API-KEY", ""]) {
      const r = await set("dev", bad, SENTINEL, ["--json"]);
      expect(r.code).toBe(2);
    }
    for (const reserved of ["PATH", "HOME", "LD_PRELOAD", "SSH_AUTH_SOCK", "FLEET_CONFIG_DIR"]) {
      const r = await set("dev", reserved, SENTINEL, ["--json"]);
      expect(r.code).toBe(2);
      expect(r.json.error.details.reserved).toBe(true);
    }
    // Two names pointing at one Keychain item, and a name pointing at another's item.
    writeFileSync(
      join(env.configDir, "secrets.toml"),
      'schema_version = 1\n[sets.dev]\nA_KEY = "keychain://fleet/dev/A_KEY"\nB_KEY = "keychain://fleet/dev/A_KEY"\n',
    );
    const dup = await set("dev", "C_KEY", SENTINEL, ["--json"]);
    expect(dup.code).toBe(2);
    expect(dup.json.error.code).toBe("secret_definition_invalid");
    expect(keychain().items["fleet/dev\tC_KEY"]).toBeUndefined();
    const list = await env.run(["secrets", "list", "dev", "--json"]);
    expect(list.code).toBe(2);
    expect(Object.keys(keychain().items)).toEqual([]);
  });

  test("a multi-line or empty value is refused", async () => {
    expect((await env.run(["secrets", "set", "dev", "K"], { stdin: "a\nb\n" })).code).toBe(2);
    expect((await env.run(["secrets", "set", "dev", "K"], { stdin: "" })).code).toBe(2);
  });
});

describe("exec --secrets", () => {
  test("delivers the sentinel into the remote program's environment", async () => {
    await set("dev", "API_KEY", SENTINEL);
    const r = await env.run([
      "exec",
      "pi",
      "--secrets",
      "dev",
      "--json",
      "--",
      "sh",
      "-c",
      "printf '%s\\n' \"$API_KEY\"",
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data.stdout).toBe(`${SENTINEL}\n`);
  });

  test("the sentinel appears in no argument list, state, config, log or error output", async () => {
    await set("dev", "API_KEY", SENTINEL);
    const ok = await env.run(["exec", "pi", "--secrets", "dev", "--", "true"]);
    expect(ok.code).toBe(0);
    // A failing run too: its error output must not carry the value.
    const failing = await env.run(["exec", "pi", "--secrets", "dev", "--json", "--", "false"]);
    expect(failing.code).toBe(1);
    // Local argument lists of every child Fleet started, and the remote command line ssh carried.
    for (const call of env.calls()) {
      expect(JSON.stringify(call.argv)).not.toContain(SENTINEL);
    }
    // Every Fleet state and config file, and the remote host's files.
    for (const file of [...walk(env.configDir), ...walk(join(env.fakeDir, "remote"))]) {
      expect(readFileSync(file, "utf8").includes(SENTINEL)).toBe(false);
    }
    for (const r of [ok, failing]) expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    // The one place it travels is the SSH channel's stdin.
    const sshCall = env.calls("ssh").find((c) => c.argv.join(" ").includes("fleet_n"));
    expect(String((sshCall as any)?.stdin)).toContain(SENTINEL);
  });

  test("piped data reaches the program's stdin unchanged while secrets are delivered", async () => {
    await set("dev", "API_KEY", SENTINEL);
    const payload = `first line\n\n  spaced  \n${"x".repeat(5000)}\nlast without newline`;
    const r = await env.run(
      [
        "exec",
        "pi",
        "--secrets",
        "dev",
        "--json",
        "--",
        "sh",
        "-c",
        'printf "%s|" "$API_KEY"; cat',
      ],
      { stdin: payload },
    );
    expect(r.code).toBe(0);
    expect(r.json.data.stdout).toBe(`${SENTINEL}|${payload}`);
  });

  test("after changing the value, the next exec delivers the new one", async () => {
    await set("dev", "API_KEY", SENTINEL);
    await set("dev", "API_KEY", ROTATED);
    const r = await env.run([
      "exec",
      "pi",
      "--secrets",
      "dev",
      "--json",
      "--",
      "sh",
      "-c",
      "printf '%s\\n' \"$API_KEY\"",
    ]);
    expect(r.json.data.stdout).toBe(`${ROTATED}\n`);
  });

  test("a missing item fails before ssh starts, naming the reference and the remedy", async () => {
    await set("dev", "API_KEY", SENTINEL);
    const kc = keychain();
    delete kc.items["fleet/dev\tAPI_KEY"];
    writeFileSync(join(env.fakeDir, "keychain.json"), JSON.stringify(kc));
    env.clearCalls();
    const r = await env.run(["exec", "pi", "--secrets", "dev", "--json", "--", "true"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("secret_missing");
    expect(r.json.error.message).toContain("keychain://fleet/dev/API_KEY");
    expect(r.json.error.details.remedy).toBe("Run fleet secrets set dev API_KEY.");
    expect(env.calls("ssh")).toEqual([]);
  });

  test("a locked Keychain and a denied read fail the same way, without waiting", async () => {
    await set("dev", "API_KEY", SENTINEL);
    for (const [patch, code] of [
      [{ locked: true }, "keychain_locked"],
      [{ deny: ["fleet/dev\tAPI_KEY"] }, "keychain_denied"],
    ] as const) {
      writeFileSync(
        join(env.fakeDir, "keychain.json"),
        JSON.stringify({ ...keychain(), locked: false, deny: [], ...patch }),
      );
      env.clearCalls();
      const started = Date.now();
      const r = await env.run(["exec", "pi", "--secrets", "dev", "--json", "--", "true"], {
        stdin: "",
      });
      expect(r.code).toBe(125);
      expect(r.json.error.code).toBe(code);
      expect(r.json.error.message).toContain("keychain://fleet/dev/API_KEY");
      expect(r.stdout + r.stderr).not.toContain(SENTINEL);
      expect(env.calls("ssh")).toEqual([]);
      expect(Date.now() - started).toBeLessThan(5000);
    }
  });

  test("an unknown set fails before the workload starts", async () => {
    env.clearCalls();
    const r = await env.run(["exec", "pi", "--secrets", "nope", "--json", "--", "true"]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("unknown_secret_set");
    expect(env.calls("ssh")).toEqual([]);
  });

  test("open without --secrets reads no Keychain item and delivers nothing", async () => {
    await set("dev", "API_KEY", SENTINEL);
    const plain = await env.run(["open", "pi", "--json"]);
    expect(plain.code).toBe(0);
    expect(env.calls("security").filter((c) => c.argv[0] === "find-generic-password")).toEqual([]);
    for (const call of env.calls("ssh")) expect(JSON.stringify(call)).not.toContain(SENTINEL);
  });
});
