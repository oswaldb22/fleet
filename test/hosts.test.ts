import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli/run";
import { createProcessRunner } from "../src/process/runner";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const hostsFile = () => join(env.configDir, "hosts.toml");
const hostsToml = () => Bun.TOML.parse(readFileSync(hostsFile(), "utf8")) as any;

describe("fleet add", () => {
  test("records a reachable host with tmux, and list shows it", async () => {
    const r = await env.run(["add", "home-pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.created).toBe(true);
    expect(hostsToml()).toEqual({
      schema_version: 1,
      hosts: {
        "home-pi": {
          provider: "ssh",
          ownership: "adopted",
          ssh_target: "me@pi",
          sessions: "tmux",
        },
      },
    });

    const list = await env.run(["list"]);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("NAME");
    expect(list.stdout).toMatch(/home-pi\s+ssh\s+-\s+-\s+tmux\s+reachable\s+\d{4}-\d\d-\d\dT/);
  });

  test("looks for backends in the login shell and installs nothing", async () => {
    await env.run(["add", "pi", "--ssh", "me@pi"]);
    const call = env.calls("ssh")[0];
    expect(call?.command).toContain("-l -c");
    expect(call?.command).toContain("command -v");
    expect(env.calls("tmux")).toEqual([]);
  });

  test("a host with both backends needs --sessions", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.remedy).toContain("--sessions tmux");
    const ok = await env.run(["add", "pi", "--ssh", "me@pi", "--sessions", "rex", "--json"]);
    expect(ok.code).toBe(0);
    expect(hostsToml().hosts.pi.sessions).toBe("rex");
  });

  test("a host with neither backend fails and records nothing", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: [] } } });
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("no_session_backend");
    expect(r.json.error.details.remedy).toContain("Install tmux");
    expect(await Bun.file(hostsFile()).exists()).toBe(false);
  });

  test("an identical repeat succeeds; a different binding is a conflict", async () => {
    await env.run(["add", "pi", "--ssh", "me@pi"]);
    const again = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data.created).toBe(false);
    expect(Object.keys(hostsToml().hosts)).toEqual(["pi"]);

    const other = await env.run(["add", "pi", "--ssh", "me@elsewhere", "--json"]);
    expect(other.code).toBe(4);
    expect(other.json.error.code).toBe("host_conflict");
    expect(other.json.error.details.remedy).toContain("fleet remove pi");
  });

  test("invalid names exit 2", async () => {
    for (const name of ["Pi", "-pi", "pi-", "a_b", "x".repeat(64)]) {
      const r = await env.run(["add", name, "--ssh", "me@pi"]);
      expect(r.code).toBe(2);
    }
    expect((await env.run(["add", "x".repeat(63), "--ssh", "me@pi"])).code).toBe(0);
  });

  test("--ssh is required", async () => {
    const r = await env.run(["add", "pi"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--ssh");
  });

  test("two adds for different names at once both survive", async () => {
    const names = ["a1", "a2", "a3", "a4"];
    const results = await Promise.all(names.map((n) => env.run(["add", n, "--ssh", `u@${n}`])));
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0]);
    expect(Object.keys(hostsToml().hosts).sort()).toEqual(names);
  });

  test("config files and directories are owner-only", async () => {
    await env.run(["add", "pi", "--ssh", "me@pi"]);
    expect(statSync(env.configDir).mode & 0o777).toBe(0o700);
    expect(statSync(hostsFile()).mode & 0o777).toBe(0o600);
    expect(statSync(join(env.configDir, "state", "locks")).mode & 0o777).toBe(0o700);
  });
});

describe("fleet remove", () => {
  test("forgets the host, and add with another backend then succeeds", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
    await env.run(["add", "pi", "--ssh", "me@pi", "--sessions", "tmux"]);
    const r = await env.run(["remove", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(hostsToml().hosts ?? {}).toEqual({});
    const again = await env.run(["add", "pi", "--ssh", "me@pi", "--sessions", "rex"]);
    expect(again.code).toBe(0);
    expect(hostsToml().hosts.pi.sessions).toBe("rex");
  });

  test("an unknown name exits 3", async () => {
    const r = await env.run(["remove", "ghost", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("unknown_host");
  });
});

describe("fleet list", () => {
  test("an unreachable host is a row with a reason and the listing exits 0", async () => {
    await env.run(["add", "up", "--ssh", "me@up"]);
    await env.run(["add", "down", "--ssh", "me@down"]);
    await env.run(["add", "gated", "--ssh", "me@gated"]);
    env.scenario("ssh", { hosts: { "me@down": "unreachable", "me@gated": "check" } });
    const r = await env.run(["list", "--json"]);
    expect(r.code).toBe(0);
    const rows = Object.fromEntries(r.json.data.hosts.map((h: any) => [h.name, h]));
    expect(rows.up).toMatchObject({ reachable: true, reason: null, backend: "tmux", state: null });
    expect(rows.down).toMatchObject({ reachable: false, reasonCode: "host_unreachable" });
    expect(rows.gated).toMatchObject({ reachable: false, reasonCode: "ssh_approval_required" });
    expect(rows.gated.reason).toContain("https://login.tailscale.com/a/fake123");
    expect(typeof rows.up.checkedAt).toBe("string");
  });

  test("with no hosts it says how to add one", async () => {
    const r = await env.run(["list"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fleet add");
  });
});

describe("config files", () => {
  test("malformed TOML is rejected with the filename and left as it was", async () => {
    await env.run(["add", "pi", "--ssh", "me@pi"]);
    writeFileSync(hostsFile(), "schema_version = 1\n[hosts.pi\n");
    const r = await env.run(["add", "pj", "--ssh", "me@pj", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("config_invalid");
    expect(r.json.error.message).toContain(hostsFile());
    expect(r.json.error.details.remedy).toBeTruthy();
    expect(readFileSync(hostsFile(), "utf8")).toBe("schema_version = 1\n[hosts.pi\n");
  });

  test("a newer schema_version is rejected and the file is left as it was", async () => {
    const content = 'schema_version = 2\n[hosts.pi]\nprovider = "ssh"\n';
    await Bun.write(hostsFile(), content);
    const r = await env.run(["list"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("schema_version 2");
    expect(r.stderr).toContain("Upgrade Fleet");
    expect(readFileSync(hostsFile(), "utf8")).toBe(content);
  });
});

describe("locks", () => {
  const lockFile = () => join(env.configDir, "state", "locks", "host-pi.lock");

  test("a stale lock left by a dead process does not block", async () => {
    const dead = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]).pid;
    await Bun.write(lockFile(), JSON.stringify({ pid: dead, startTime: 0 }));
    const r = await env.run(["add", "pi", "--ssh", "me@pi"], {
      env: { FLEET_LOCK_TIMEOUT_MS: "500" },
    });
    expect(r.code).toBe(0);
  });

  test("a live lock blocks until the deadline, then exits 6", async () => {
    await Bun.write(lockFile(), JSON.stringify({ pid: process.pid, startTime: 0 }));
    const started = Date.now();
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"], {
      env: { FLEET_LOCK_TIMEOUT_MS: "400" },
    });
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("lock_timeout");
    expect(r.json.error.details.phase).toBe("waiting for lock host-pi");
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });
});

describe("ssh failures", () => {
  test("an approval prompt fails at once with exit 5 and the link in JSON mode", async () => {
    env.scenario("ssh", { hosts: { "*": "check" } });
    const started = Date.now();
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("ssh_approval_required");
    expect(r.json.error.details.link).toBe("https://login.tailscale.com/a/fake123");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("--non-interactive also fails at once on an approval prompt", async () => {
    env.scenario("ssh", { hosts: { "*": "check" } });
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--non-interactive"]);
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("https://login.tailscale.com/a/fake123");
  });

  test("a hanging ssh is cut off at the deadline with exit 6 naming the phase", async () => {
    env.scenario("ssh", { hosts: { "*": "hang" } });
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"], {
      env: { FLEET_SSH_TIMEOUT_MS: "500" },
    });
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("timeout");
    expect(r.json.error.message).toContain("ssh login on me@pi");
  });

  test("a host-key failure is an access error", async () => {
    env.scenario("ssh", { hosts: { "*": "hostkey" } });
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("host_key_verification_failed");
  });

  test("interactive mode shows the link and waits until the approval deadline", async () => {
    env.scenario("ssh", { hosts: { "*": "check" } });
    let stderr = "";
    const childEnv = env.env({ FLEET_APPROVAL_TIMEOUT_MS: "300" });
    const started = Date.now();
    const code = await runCli(["add", "pi", "--ssh", "me@pi"], {
      env: childEnv,
      io: {
        stdout: () => {},
        stderr: (t) => {
          stderr += t;
        },
        stdinIsTTY: true,
        stdoutIsTTY: true,
      },
      runner: createProcessRunner(childEnv),
      clock: { now: () => new Date() },
    });
    expect(code).toBe(5);
    expect(stderr).toContain("To authenticate, visit: https://login.tailscale.com/a/fake123");
    expect(stderr).toContain("not approved before the deadline");
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  test("ssh never forwards the agent and runs without a terminal", async () => {
    await env.run(["add", "pi", "--ssh", "me@pi"]);
    const argv = env.calls("ssh")[0]?.argv ?? [];
    expect(argv).toContain("-a");
    expect(argv).toContain("-T");
    expect(argv).toContain("BatchMode=yes");
  });
});
