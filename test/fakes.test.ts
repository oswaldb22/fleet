/** Checks that the fake programs behave as the harness promises. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FleetError } from "../src/errors";
import { createProcessRunner } from "../src/process/runner";
import { securityCliResolver } from "../src/secrets/resolver";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

async function fake(args: string[], stdin?: string) {
  const child = Bun.spawn(args, {
    env: env.env(),
    cwd: env.home,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stdout, stderr };
}

describe("fake ssh", () => {
  test("runs the remote command through a real shell in the host's sandbox", async () => {
    const r = await fake(
      [`${env.binDir}/ssh`, "-o", "BatchMode=yes", "pi@pi", "printf '%s|' 'a b' \"$HOME\"; exit 3"],
      "",
    );
    expect(r.code).toBe(3);
    expect(r.stdout).toBe(`a b|${env.remoteHome("pi@pi")}|`);
    const call = env.calls("ssh")[0];
    expect(call?.destination).toBe("pi@pi");
    expect(call?.argv.slice(0, 2)).toEqual(["-o", "BatchMode=yes"]);
  });

  test("passes stdin to the remote command and records it", async () => {
    const r = await fake([`${env.binDir}/ssh`, "h", "cat"], "hello\n");
    expect(r.stdout).toBe("hello\n");
    expect(env.calls("ssh")[0]?.stdin).toBe("hello\n");
  });

  test("simulates an unreachable host", async () => {
    env.scenario("ssh", { hosts: { "pi@down": "unreachable" } });
    const r = await fake([`${env.binDir}/ssh`, "pi@down", "true"]);
    expect(r.code).toBe(255);
    expect(r.stderr).toContain("port 22");
  });
});

describe("fake tmux", () => {
  test("keeps sessions per host across calls", async () => {
    const ssh = `${env.binDir}/ssh`;
    expect((await fake([ssh, "h", "tmux new-session -d -s review -c /"])).code).toBe(0);
    expect((await fake([ssh, "h", "tmux new-session -d -s review"])).code).toBe(1);
    const ls = await fake([ssh, "h", "tmux list-sessions -F '#{session_name}'"]);
    expect(ls.stdout).toBe("review\n");
    const other = await fake([ssh, "other", "tmux list-sessions"]);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("no server running");
    expect((await fake([ssh, "h", "tmux has-session -t =rev"])).code).toBe(1);
  });
});

describe("fake rex and aws", () => {
  test("answer version probes and record calls", async () => {
    expect((await fake([`${env.binDir}/rex`, "version"])).stdout).toContain("preview.19");
    expect((await fake([`${env.binDir}/aws`, "--version"])).stdout).toContain("aws-cli/2");
    expect(env.calls().map((c) => c.program)).toEqual(["rex", "aws"]);
  });

  test("scripted rules override the default answer", async () => {
    env.scenario("aws", { rules: [{ args: ["--version"], stdout: "custom\n", exit: 9 }] });
    const r = await fake([`${env.binDir}/aws`, "--version"]);
    expect(r).toMatchObject({ code: 9, stdout: "custom\n" });
  });
});

describe("fake security through the secret resolver", () => {
  const ref = { set: "demo", name: "API_KEY" };
  const resolver = () => securityCliResolver(createProcessRunner(env.env()));
  const failure = async () => {
    try {
      await resolver().get(ref);
    } catch (error) {
      return error as FleetError;
    }
    throw new Error("expected a failure");
  };

  test("reads a value without placing it in any argument list", async () => {
    env.scenario("keychain", { items: { "fleet/demo\tAPI_KEY": "sentinel-7f3a" } });
    expect(await resolver().get(ref)).toBe("sentinel-7f3a");
    expect(JSON.stringify(env.calls().map((c) => c.argv))).not.toContain("sentinel-7f3a");
  });

  test("a missing item names the reference and the remedy", async () => {
    const e = await failure();
    expect(e.code).toBe("secret_missing");
    expect(e.exitCode).toBe(5);
    expect(e.message).toContain("keychain://fleet/demo/API_KEY");
    expect(e.remedy).toContain("fleet secrets set demo API_KEY");
  });

  test("a locked Keychain and a denied read are distinct, value-free failures", async () => {
    env.scenario("keychain", { items: { "fleet/demo\tAPI_KEY": "sentinel-7f3a" }, locked: true });
    const locked = await failure();
    expect(locked.code).toBe("keychain_locked");
    env.scenario("keychain", {
      items: { "fleet/demo\tAPI_KEY": "sentinel-7f3a" },
      deny: ["fleet/demo\tAPI_KEY"],
    });
    const denied = await failure();
    expect(denied.code).toBe("keychain_denied");
    for (const e of [locked, denied]) expect(JSON.stringify(e)).not.toContain("sentinel");
  });
});
