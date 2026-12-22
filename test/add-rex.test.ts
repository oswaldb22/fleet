import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
const SSH_ROUTE = "ssh://me@pi";
const LABEL = "pi.example.ts.net";
const ADD = ["add", "pi", "--ssh", "me@pi", "--sessions", "rex"];
const DOWN = { down: true };

const rex = (hosts: string[], servers: Record<string, unknown> = { [SSH_ROUTE]: DOWN }) =>
  env.scenario("rex", { hosts, servers });
const hostsFile = () => join(env.configDir, "hosts.toml");
const recorded = () => (Bun.TOML.parse(readFileSync(hostsFile(), "utf8")) as any).hosts.pi;
const rexArgs = () => env.calls("rex").map((c) => c.argv.join(" "));

beforeEach(() => {
  env = new FleetEnv();
  env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
});
afterEach(() => env.cleanup());

describe("add checks that Rex answers", () => {
  test("a server that answers over SSH is recorded without rex_host", async () => {
    rex([LABEL], {});
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.rexHostFound).toBeNull();
    expect(recorded()).toEqual({
      provider: "ssh",
      ownership: "adopted",
      ssh_target: "me@pi",
      sessions: "rex",
    });
    expect(rexArgs()).toEqual([`-S ${SSH_ROUTE} api list -q`]);
  });

  test("a server that answers but lacks a feature is still recorded", async () => {
    rex([], { [SSH_ROUTE]: { missing: ["session.create"] } });
    expect((await env.run(ADD)).code).toBe(0);
  });

  test("a detected Rex backend is checked too", async () => {
    rex([]);
    const r = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(existsSync(hostsFile())).toBe(false);
  });

  test("a tmux host makes no Rex call", async () => {
    env.scenario("ssh", {});
    expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
    expect(env.calls("rex")).toEqual([]);
  });

  test("no stored match: exits 6, records nothing and gives the command", async () => {
    // "pizza.example.ts.net" starts with the host name, but not followed by a dot.
    rex(["studio", "pizza.example.ts.net"]);
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.details.rexHosts).toEqual([]);
    expect(r.json.error.details.remedy).toContain("No stored Rex host matches me@pi");
    expect(r.json.error.details.remedy).toContain(
      "fleet add pi --ssh me@pi --sessions rex --rex-host LABEL",
    );
    expect(existsSync(hostsFile())).toBe(false);
  });

  test("a timeout over SSH is reported as rex_server_unreachable", async () => {
    env.scenario("rex", { rules: [{ args: ["api"], sleepMs: 60_000 }] });
    const r = await env.run([...ADD, "--json"], { env: { FLEET_SSH_TIMEOUT_MS: "1500" } });
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.details.cause.code).toBe("timeout");
    expect(existsSync(hostsFile())).toBe(false);
  });

  test("stored hosts that cannot be read are reported in the remedy", async () => {
    env.scenario("rex", {
      servers: { [SSH_ROUTE]: DOWN },
      rules: [{ args: ["hosts"], exit: 1, stderr: "Error: no home\n" }],
    });
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.details.remedy).toContain("could not be read (rex hosts list failed");
  });
});

describe("add picks the stored Rex host", () => {
  for (const label of ["pi", LABEL, "PI.example.ts.net"]) {
    test(`${label} is the one match and answers: recorded and named`, async () => {
      rex(["studio", label]);
      const r = await env.run(ADD);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Fleet recorded the stored Rex host ${label}.`);
      expect(recorded()).toMatchObject({ sessions: "rex", rex_host: label });
      expect(rexArgs()).toEqual([
        `-S ${SSH_ROUTE} api list -q`,
        "hosts list --json",
        `-S ${label} api list -q`,
      ]);
    });
  }

  test("--json carries it, sessions then work, and a repeat is idempotent", async () => {
    rex([LABEL]);
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      created: true,
      rexHostFound: LABEL,
      host: { rex_host: LABEL },
    });
    expect((await env.run(["sessions", "pi", "--json"])).code).toBe(0);
    const again = await env.run([...ADD, "--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data).toMatchObject({ created: false, host: { rex_host: LABEL } });
  });

  test("one match that does not answer either: exits 6 and records nothing", async () => {
    rex([LABEL], { [SSH_ROUTE]: DOWN, [LABEL]: DOWN });
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.details.rexHosts).toEqual([LABEL]);
    expect(r.json.error.details.remedy).toContain("did not answer either");
    expect(r.json.error.details.remedy).toContain(
      `fleet add pi --ssh me@pi --sessions rex --rex-host ${LABEL}`,
    );
    expect(existsSync(hostsFile())).toBe(false);
  });

  test("several matches: exits 2, lists them and records nothing", async () => {
    rex(["pi", LABEL, "studio"]);
    const r = await env.run([...ADD, "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.rexHosts).toEqual(["pi", LABEL]);
    expect(r.json.error.message).toContain(`pi, ${LABEL}`);
    expect(r.json.error.details.remedy).toContain(`--rex-host ${LABEL}`);
    expect(existsSync(hostsFile())).toBe(false);
  });
});

describe("an explicit --rex-host", () => {
  test("is checked, and recorded when it answers", async () => {
    rex([LABEL]);
    const r = await env.run([...ADD, "--rex-host", "studio", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.rexHostFound).toBeNull();
    expect(recorded().rex_host).toBe("studio");
    expect(rexArgs()).toEqual(["-S studio api list -q"]);
  });

  test("is never replaced by a match that would answer", async () => {
    rex([LABEL], { studio: DOWN });
    const r = await env.run([...ADD, "--rex-host", "studio", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.details.selector).toBe("studio");
    expect(r.json.error.details.remedy).toContain(`--rex-host ${LABEL}`);
    expect(existsSync(hostsFile())).toBe(false);
  });

  test("several other matches do not turn its failure into exit 2", async () => {
    rex(["pi", LABEL], { studio: DOWN });
    const r = await env.run([...ADD, "--rex-host", "studio", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.details.rexHosts).toEqual(["pi", LABEL]);
  });
});
