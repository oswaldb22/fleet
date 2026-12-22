import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  env.clearCalls();
});
afterEach(() => env.cleanup());

const status = (json: any) =>
  Object.fromEntries(
    (json.data?.checks ?? json.error?.details?.report?.checks ?? []).map((c: any) => [
      c.id,
      c.status,
    ]),
  );

/** Every file under the config directory with its bytes and mode. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      const st = statSync(p);
      if (st.isDirectory()) {
        out[p] = `dir ${st.mode}`;
        walk(p);
      } else out[p] = `${st.mode} ${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

describe("fleet doctor NAME", () => {
  test("a healthy host passes every check with what was observed", async () => {
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(status(r.json)).toEqual({
      resolve: "passed",
      ssh: "passed",
      tools: "passed",
      backend: "passed",
      persistence: "not_checked",
    });
    const checks = Object.fromEntries(r.json.data.checks.map((c: any) => [c.id, c]));
    expect(checks.resolve.observed).toBe("pi");
    expect(checks.backend.observed).toBe("tmux 3.6a");
    expect(checks.tools.observed).toMatch(/tmux=\/.*\/tmux rex=missing/);
    const text = await env.run(["doctor", "pi"]);
    expect(text.stdout).toContain("ok          tmux backend: tmux 3.6a");
  });

  test("a name that does not resolve fails at check 1, saying when Tailscale is disconnected", async () => {
    env.scenario("ssh", { hosts: { "*": "unresolvable" } });
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("name_resolution_failed");
    expect(status(r.json)).toMatchObject({ resolve: "failed", ssh: "not_run", tools: "not_run" });
    expect(r.json.error.message).not.toContain("Tailscale");

    env.scenario("tailscale", { state: "Stopped" });
    const down = await env.run(["doctor", "pi", "--json"]);
    expect(down.json.error.message).toContain("local Tailscale is disconnected (Stopped)");
    expect(down.json.error.details.remedy).toContain("tailscale up");
  });

  test("a refused or unreachable connection fails at check 2 with the ssh command to try", async () => {
    for (const behavior of ["refused", "unreachable"]) {
      env.scenario("ssh", { hosts: { "*": behavior } });
      const r = await env.run(["doctor", "pi", "--json"]);
      expect(r.code).toBe(6);
      expect(status(r.json)).toMatchObject({ resolve: "passed", ssh: "failed", tools: "not_run" });
      expect(r.json.error.details.remedy).toBe("Try it by hand: ssh me@pi true");
    }
  });

  test("an approval prompt is reported as check mode with the link, exit 5", async () => {
    env.scenario("ssh", { hosts: { "*": "check" } });
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("ssh_approval_required");
    expect(r.json.error.message).toContain("check mode");
    expect(r.json.error.details.link).toBe("https://login.tailscale.com/a/fake123");
  });

  test("a host-key failure is reported with the remedy, and no key is accepted", async () => {
    env.scenario("ssh", { hosts: { "*": "hostkey" } });
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("host_key_verification_failed");
    expect(r.json.error.details.remedy).toContain("Fleet accepts no host key");
    expect(r.json.error.details.remedy).toContain("ssh-keygen -R pi");
    const argv = env.calls("ssh").flatMap((c) => c.argv);
    expect(argv.join(" ")).not.toMatch(/StrictHostKeyChecking|accept-new|UserKnownHostsFile/);
  });

  test("a login shell without tmux fails at check 3 and names the tool", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: [] } } });
    const r = await env.run(["doctor", "pi", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("backend_missing");
    expect(r.json.error.message).toContain("tmux");
    expect(status(r.json)).toMatchObject({ ssh: "passed", tools: "failed", backend: "not_run" });
  });

  test("the plain report lists every check, the failure and its fix", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: [] } } });
    const r = await env.run(["doctor", "pi"]);
    expect(r.code).toBe(6);
    expect(r.stdout).toContain("FAILED      tool paths in the login shell");
    expect(r.stdout).toContain("fix: Install it: sudo apt install tmux");
    expect(r.stdout).toContain("not run     tmux backend");
  });

  test("persistence is read from logind when the host has loginctl", async () => {
    const home = env.remoteHome("me@pi");
    const bin = join(home, "fakebin");
    mkdirSync(bin);
    writeFileSync(join(bin, "loginctl"), "#!/bin/sh\necho no\n");
    chmodSync(join(bin, "loginctl"), 0o755);
    writeFileSync(join(home, ".fleet-test-profile"), `export PATH="$PATH:${bin}"\n`);
    const r = await env.run(["doctor", "pi", "--json"]);
    const persistence = r.json.data.checks.find((c: any) => c.id === "persistence");
    expect(persistence.status).toBe("passed");
    expect(persistence.observed).toContain("lingering no");
  });

  test("doctor is read-only: only read commands run and config is unchanged", async () => {
    const before = snapshot(env.configDir);
    for (const scenario of ["ok", "unreachable", "check", "hostkey"]) {
      env.scenario("ssh", { hosts: { "*": scenario } });
      await env.run(["doctor", "pi", "--json"]);
    }
    expect(snapshot(env.configDir)).toEqual(before);
    expect(env.calls("tmux").map((c) => c.argv)).toEqual([["-V"]]);
    for (const call of env.calls("ssh")) {
      const command = (call.command ?? "").replaceAll(/\d?>\s*\/dev\/null|2>&1/g, "");
      expect(command).not.toMatch(/new-session|kill-session|mkdir|rm |mv |tee |>/);
    }
  });

  test("an unknown host exits 3 and suggests add", async () => {
    const r = await env.run(["doctor", "ghost", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.details.remedy).toContain("fleet add ghost");
  });
});
