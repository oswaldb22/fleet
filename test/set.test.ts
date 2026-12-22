import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
const SSH_ROUTE = "ssh://me@pi";
const LABEL = "pi.example.ts.net";
const DOWN = { down: true };
const BOTH = { hosts: { "*": { tools: ["tmux", "rex"] } } };
const MANAGED = `schema_version = 1

[hosts.dev-1]
provider = "aws"
ownership = "created"
account = "main"
region = "eu-west-3"
resource_id = "i-0123456789abcdef0"
ssh_target = "ubuntu@dev-1"
sessions = "tmux"
state = "ready"
`;

const hostsFile = () => join(env.configDir, "hosts.toml");
const bytes = () => readFileSync(hostsFile(), "utf8");
const recorded = (name = "pi") => (Bun.TOML.parse(bytes()) as any).hosts[name];
const set = (...args: string[]) => env.run(["set", ...args, "--json"]);
const add = async (...args: string[]) =>
  expect((await env.run(["add", "pi", "--ssh", "me@pi", ...args])).code).toBe(0);
const open = async (host: string, label: string) =>
  expect((await env.run(["open", host, "--session", label, "--json"])).code).toBe(0);
const labels = async (host: string) =>
  (await env.run(["sessions", host, "--json"])).json.data.sessions.map(
    (s: any) => `${s.backend}:${s.label}`,
  );

beforeEach(() => {
  env = new FleetEnv();
  env.scenario("ssh", BOTH);
});
afterEach(() => env.cleanup());

describe("fleet set --sessions on an adopted SSH host", () => {
  test("tmux to rex and back: only the binding changes, and old sessions are counted", async () => {
    await add("--sessions", "tmux");
    const before = bytes();
    await open("pi", "work");
    await open("pi", "notes");

    const toRex = await set("pi", "--sessions", "rex");
    expect(toRex.code).toBe(0);
    expect(toRex.json.data).toMatchObject({
      name: "pi",
      changed: true,
      previousBackend: "tmux",
      backend: "rex",
      rexHostFound: null,
      sessionsLeft: 2,
    });
    expect(recorded()).toEqual({
      provider: "ssh",
      ownership: "adopted",
      ssh_target: "me@pi",
      sessions: "rex",
    });
    expect(await labels("pi")).toEqual([]);
    await open("pi", "review");

    const toTmux = await set("pi", "--sessions", "tmux");
    expect(toTmux.code).toBe(0);
    expect(toTmux.json.data).toMatchObject({
      changed: true,
      previousBackend: "rex",
      backend: "tmux",
      sessionsLeft: 1,
    });
    expect(bytes()).toBe(before);
    // The tmux sessions kept running the whole time.
    expect((await labels("pi")).sort()).toEqual(["tmux:notes", "tmux:work"]);
  });

  test("checks the new backend as add does and changes nothing on the host", async () => {
    await add("--sessions", "tmux");
    env.clearCalls();
    expect((await set("pi", "--sessions", "rex")).code).toBe(0);
    const ssh = env.calls("ssh").map((c) => c.command ?? "");
    expect(ssh[0]).toContain("command -v");
    expect(ssh.join("\n")).not.toMatch(/install|kill|new-session/);
    expect(env.calls("rex").map((c) => c.argv.join(" "))).toEqual([`-S ${SSH_ROUTE} api list -q`]);
    expect(env.calls("tmux").map((c) => c.argv[0])).toEqual(["list-sessions"]);
  });

  test("the plain output names the backends and how many sessions were left", async () => {
    await add("--sessions", "tmux");
    await open("pi", "work");
    const r = await env.run(["set", "pi", "--sessions", "rex"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pi (me@pi) now uses rex for sessions, not tmux.");
    expect(r.stdout).toContain("1 tmux session keeps running and is no longer listed.");
    expect(r.stdout).toContain("fleet set pi --sessions tmux");
    expect(r.stdout).toContain("Nothing was installed, started or stopped on me@pi.");
  });

  test("switching to tmux drops a recorded rex_host", async () => {
    await add("--sessions", "rex", "--rex-host", "studio");
    expect(recorded().rex_host).toBe("studio");
    const r = await set("pi", "--sessions", "tmux");
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ previousBackend: "rex", previousRexHost: "studio" });
    expect(recorded()).toEqual({
      provider: "ssh",
      ownership: "adopted",
      ssh_target: "me@pi",
      sessions: "tmux",
    });
  });

  test("--rex-host is checked and recorded", async () => {
    await add("--sessions", "tmux");
    const r = await set("pi", "--sessions", "rex", "--rex-host", "studio");
    expect(r.code).toBe(0);
    expect(recorded()).toMatchObject({ sessions: "rex", rex_host: "studio" });
    expect(env.calls("rex").map((c) => c.argv.join(" "))).toContain("-S studio api list -q");
  });

  test("Rex that answers only on a stored host records that host, as add does", async () => {
    await add("--sessions", "tmux");
    env.scenario("rex", { hosts: ["studio", LABEL], servers: { [SSH_ROUTE]: DOWN } });
    const r = await set("pi", "--sessions", "rex");
    expect(r.code).toBe(0);
    expect(r.json.data.rexHostFound).toBe(LABEL);
    expect(recorded()).toMatchObject({ sessions: "rex", rex_host: LABEL });
  });

  test("an old backend that cannot be asked is said so, and the change still happens", async () => {
    await add("--sessions", "tmux");
    env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
    const r = await set("pi", "--sessions", "rex");
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ changed: true, sessionsLeft: null });
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux"] } } });
    env.scenario("rex", { servers: { [SSH_ROUTE]: DOWN } });
    const back = await env.run(["set", "pi", "--sessions", "tmux"]);
    expect(back.code).toBe(0);
    expect(back.stdout).toContain("rex could not be asked for its sessions.");
    expect(recorded().sessions).toBe("tmux");
  });
});

describe("fleet set --sessions on a managed AWS host", () => {
  beforeEach(() => {
    mkdirSync(env.configDir, { recursive: true });
    writeFileSync(hostsFile(), MANAGED);
  });

  test("both directions keep provider, ownership, account and instance fields", async () => {
    const toRex = await set("dev-1", "--sessions", "rex");
    expect(toRex.code).toBe(0);
    expect(toRex.json.data).toMatchObject({ previousBackend: "tmux", backend: "rex" });
    expect(recorded("dev-1")).toEqual({
      provider: "aws",
      ownership: "created",
      account: "main",
      region: "eu-west-3",
      resource_id: "i-0123456789abcdef0",
      ssh_target: "ubuntu@dev-1",
      sessions: "rex",
      state: "ready",
    });
    const toTmux = await set("dev-1", "--sessions", "tmux");
    expect(toTmux.code).toBe(0);
    expect(toTmux.json.data).toMatchObject({ previousBackend: "rex", backend: "tmux" });
    expect(bytes()).toBe(MANAGED);
    expect(env.calls("aws")).toEqual([]);
  });

  test("a Rex server that does not answer offers the set command, not an import", async () => {
    env.scenario("rex", { hosts: [], servers: { "ssh://ubuntu@dev-1": DOWN } });
    const r = await set("dev-1", "--sessions", "rex");
    expect(r.code).toBe(6);
    expect(r.json.error.details.remedy).toContain(
      "fleet set dev-1 --sessions rex --rex-host LABEL",
    );
    expect(bytes()).toBe(MANAGED);
  });
});

describe("fleet set --sessions refuses and leaves the binding unchanged", () => {
  test("a backend missing from the login PATH exits 7 with a remedy", async () => {
    env.scenario("ssh", {});
    await add();
    const before = bytes();
    const r = await set("pi", "--sessions", "rex");
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("no_session_backend");
    expect(r.json.error.details.remedy).toBe("Install rex on the host, then run fleet set again.");
    expect(bytes()).toBe(before);
    expect(env.calls("rex")).toEqual([]);
  });

  test("a Rex server that does not answer exits 6 with the command to run", async () => {
    await add("--sessions", "tmux");
    const before = bytes();
    env.scenario("rex", { hosts: [LABEL], servers: { [SSH_ROUTE]: DOWN, [LABEL]: DOWN } });
    const r = await set("pi", "--sessions", "rex");
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("rex_server_unreachable");
    expect(r.json.error.message).toContain("so pi was not changed");
    expect(r.json.error.details.remedy).toContain(
      `fleet set pi --sessions rex --rex-host ${LABEL}`,
    );
    expect(bytes()).toBe(before);
  });

  test("an unreachable host exits non-zero", async () => {
    await add("--sessions", "tmux");
    const before = bytes();
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    const r = await set("pi", "--sessions", "rex");
    expect(r.code).not.toBe(0);
    expect(bytes()).toBe(before);
  });

  test("usage errors exit 2 before any remote call", async () => {
    await add("--sessions", "tmux");
    const before = bytes();
    env.clearCalls();
    for (const args of [
      ["pi"],
      ["pi", "--rex-host", "studio"],
      ["pi", "--sessions", "tmux", "--rex-host", "studio"],
      ["pi", "--sessions", "zellij"],
      ["--sessions", "rex"],
    ]) {
      const r = await set(...args);
      expect(r.code).toBe(2);
      expect(r.json.error.code).toBe("invalid_usage");
    }
    expect(env.calls()).toEqual([]);
    expect(bytes()).toBe(before);
  });

  test("an unknown host exits 3", async () => {
    const r = await set("nope", "--sessions", "tmux");
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("unknown_host");
  });
});

describe("fleet set --sessions with the backend the host already has", () => {
  test("is a no-op that exits 0 without a remote call", async () => {
    await add("--sessions", "rex", "--rex-host", "studio");
    const before = bytes();
    env.clearCalls();
    for (const extra of [[], ["--rex-host", "studio"]]) {
      const r = await set("pi", "--sessions", "rex", ...extra);
      expect(r.code).toBe(0);
      expect(r.json.data).toMatchObject({
        changed: false,
        previousBackend: "rex",
        backend: "rex",
        sessionsLeft: null,
      });
    }
    expect((await env.run(["set", "pi", "--sessions", "rex"])).stdout).toContain(
      "pi already uses rex. Nothing was changed.",
    );
    expect(env.calls()).toEqual([]);
    expect(bytes()).toBe(before);
  });

  test("a different --rex-host on a Rex host is checked and recorded", async () => {
    await add("--sessions", "rex");
    const r = await set("pi", "--sessions", "rex", "--rex-host", "studio");
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ changed: true, previousBackend: "rex", backend: "rex" });
    expect(recorded().rex_host).toBe("studio");
  });
});
