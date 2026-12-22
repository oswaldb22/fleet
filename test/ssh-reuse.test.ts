import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_PROGRAMS, type FakeCall, FleetEnv } from "./harness";

let env: FleetEnv;

beforeEach(() => {
  env = new FleetEnv(FAKE_PROGRAMS, { sshReuse: true });
});
afterEach(() => {
  env.cleanup();
});

const run = (args: string[], extra: Record<string, string | undefined> = {}) =>
  env.run(args, { env: extra });

async function addPi(extra: Record<string, string | undefined> = {}) {
  expect((await run(["add", "pi", "--ssh", "me@pi"], extra)).code).toBe(0);
  env.clearCalls();
}

function settings(call: FakeCall | undefined): string[] {
  const argv = call?.argv ?? [];
  return argv.filter((_, i) => argv[i - 1] === "-o");
}

const reuseSettings = (persist = "600") => [
  "ControlMaster=auto",
  `ControlPersist=${persist}`,
  `ControlPath=${env.configDir}/state/ssh/%C`,
  "ServerAliveInterval=15",
  "ServerAliveCountMax=3",
];

const remoteCalls = () => env.calls("ssh").filter((c) => !c.argv.includes("-G") && !c.control);
const exits = () => env.calls("ssh").filter((c) => c.control);

function expectReuse(calls: FakeCall[], persist?: string) {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(settings(call)).toEqual(expect.arrayContaining(reuseSettings(persist)));
    expect(call.argv).toContain("-a");
    expect(call.argv).toContain("-x");
  }
}

function expectNoReuse(calls: FakeCall[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(settings(call).filter((s) => /^(Control|ServerAlive)/.test(s))).toEqual([]);
    expect(call.argv).toContain("-a");
    expect(call.argv).toContain("-x");
  }
}

describe("one kept connection per host", () => {
  test("exec, sessions, open, copy and doctor NAME pass the reuse options, never forwarding the agent or X11", async () => {
    await addPi();
    const commands: string[][] = [
      ["exec", "pi", "--", "true"],
      ["sessions", "pi", "--json"],
      ["open", "pi", "--session", "review", "--json"],
      ["doctor", "pi", "--json"],
    ];
    for (const command of commands) {
      env.clearCalls();
      expect((await run(command)).code).toBe(0);
      expectReuse(remoteCalls());
    }
    const file = join(env.root, "note.txt");
    writeFileSync(file, "hello\n");
    env.clearCalls();
    expect((await run(["copy", file, "pi:note.txt"])).code).toBe(0);
    expectReuse(remoteCalls());
  });

  test("the socket directory is created for the owner only", async () => {
    await addPi();
    expect(statSync(join(env.configDir, "state", "ssh")).mode & 0o777).toBe(0o700);
  });

  test("open --json reports a plain ssh attach, and the attach Fleet runs shares the connection", async () => {
    await addPi();
    const r = await run(["open", "pi", "--session", "review", "--json"]);
    expect(r.json.data.attach).toEqual([
      "ssh",
      "-t",
      "me@pi",
      "tmux",
      "attach-session",
      "-t",
      "=review",
    ]);
    env.clearCalls();
    const t = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(t.code).toBe(0);
    expect(t.stdout).toContain("[fake tmux attached to review]");
    const attach = env.calls("ssh").find((c) => c.tty);
    expectReuse(attach ? [attach] : []);
    expect(attach?.argv.slice(-6)).toEqual([
      "-t",
      "me@pi",
      "tmux",
      "attach-session",
      "-t",
      "=review",
    ]);
  });

  test("forward opens its own connection", async () => {
    await addPi();
    const child = env.spawn(["forward", "pi", "39131"]);
    for (let i = 0; i < 200 && env.calls("ssh-forward").length === 0; i++) await Bun.sleep(25);
    const call = env.calls("ssh").at(-1);
    child.kill("SIGINT");
    await child.exited;
    expect(call?.argv).toContain("-N");
    expect(settings(call)).toContain("ControlPath=none");
    expect(settings(call).filter((s) => /^Control(Master|Persist)/.test(s))).toEqual([]);
    expect(call?.argv).toContain("-a");
    expect(call?.argv).toContain("-x");
  });

  test("FLEET_SSH_PERSIST sets the idle seconds", async () => {
    await addPi();
    expect((await run(["exec", "pi", "--", "true"], { FLEET_SSH_PERSIST: "45" })).code).toBe(0);
    expectReuse(remoteCalls(), "45");
  });

  test("FLEET_SSH_REUSE=0 turns reuse off", async () => {
    const off = { FLEET_SSH_REUSE: "0" };
    await addPi(off);
    expect((await run(["exec", "pi", "--", "true"], off)).code).toBe(0);
    expect((await run(["sessions", "pi", "--json"], off)).code).toBe(0);
    expectNoReuse(remoteCalls());
    expect((await run(["remove", "pi", "--json"], off)).code).toBe(0);
    expect(exits()).toEqual([]);
    expect(existsSync(join(env.configDir, "state", "ssh"))).toBe(false);
  });

  test("a config directory too long for a socket path skips reuse", async () => {
    const long = join(env.configDir, "c".repeat(70));
    mkdirSync(long);
    const env2 = { FLEET_CONFIG_DIR: long };
    await addPi(env2);
    expect((await run(["exec", "pi", "--", "true"], env2)).code).toBe(0);
    expect((await run(["sessions", "pi", "--json"], env2)).code).toBe(0);
    expectNoReuse(remoteCalls());
    expect((await run(["remove", "pi", "--json"], env2)).code).toBe(0);
    expect(exits()).toEqual([]);
  });
});

describe("closing the kept connection", () => {
  const FAST = {
    FLEET_POLL_MS: "20",
    FLEET_CONSOLE_TIMEOUT_MS: "3000",
    FLEET_BOOT_TIMEOUT_MS: "3000",
  };
  const fast = (args: string[]) => run(args, FAST);
  const inventoryFile = () => join(env.fakeDir, "aws", "inventory.json");

  function setState(state: string) {
    const inv = JSON.parse(readFileSync(inventoryFile(), "utf8")) as { instances: any[] };
    for (const i of inv.instances) i.State = state;
    writeFileSync(inventoryFile(), JSON.stringify(inv));
  }

  async function createDev() {
    mkdirSync(join(env.home, ".ssh"), { recursive: true });
    writeFileSync(
      join(env.home, ".ssh", "id_ed25519.pub"),
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUserKeyUserKeyUserKeyUserKeyUserKeyUs user@mac\n",
    );
    const keyFile = join(env.home, "ts-key");
    writeFileSync(keyFile, "tskey-auth-reuse-test\n");
    writeFileSync(
      join(env.home, "p.toml"),
      `schema_version = 1
[aws]
region = "eu-west-3"
instance_type = "t4g.small"
image = "ami-0a1b2c3d4e5f60718"
subnet = "subnet-0123456789abcdef0"
security_group = "sg-0123456789abcdef0"
disk_gib = 50
ssh_user = "ubuntu"
ssh_public_key = "~/.ssh/id_ed25519.pub"
`,
    );
    for (const args of [
      ["account", "add", "work", "--provider", "aws", "--profile", "work-dev"],
      ["preset", "create", "browser", "--from-file", join(env.home, "p.toml")],
      ["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile],
    ]) {
      expect((await fast(args)).code).toBe(0);
    }
    env.clearCalls();
  }

  const exitArgv = (target: string) => [
    "-o",
    `ControlPath=${env.configDir}/state/ssh/%C`,
    "-O",
    "exit",
    target,
  ];

  test("remove closes it, and having none to close is not an error", async () => {
    await addPi();
    const r = await run(["remove", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(exits().map((c) => c.argv)).toEqual([exitArgv("me@pi")]);
  });

  test("a control command that hangs neither fails nor stalls the command", async () => {
    await addPi();
    env.scenario("ssh", { control: "hang" });
    const started = Date.now();
    const r = await run(["remove", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(exits()).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test("stop closes it after the stop is requested, and start before its first probe", async () => {
    await createDev();
    const stopped = await fast(["stop", "dev-1", "--json"]);
    expect(stopped.code).toBe(0);
    const afterStop = env.calls("ssh");
    expect(exits().map((c) => c.argv)).toEqual([exitArgv("ubuntu@dev-1")]);
    expect(afterStop.at(-1)?.control).toBe("exit");

    env.clearCalls();
    const started = await fast(["start", "dev-1", "--json"]);
    expect(started.code).toBe(0);
    expect(started.json.data).toMatchObject({ changed: true, ready: true });
    const calls = env.calls("ssh");
    expect(calls[0]?.argv).toEqual(exitArgv("ubuntu@dev-1"));
    expectReuse(calls.slice(1));
  });

  test("start on a machine that is already running leaves the kept connection alone", async () => {
    await createDev();
    const r = await fast(["start", "dev-1", "--json"]);
    expect(r.json.data).toMatchObject({ changed: false, ready: true });
    expect(exits()).toEqual([]);
  });

  test("stop on a machine stopped outside Fleet still closes it", async () => {
    await createDev();
    setState("stopped");
    const r = await fast(["stop", "dev-1", "--json"]);
    expect(r.json.data.changed).toBe(false);
    expect(exits().map((c) => c.argv)).toEqual([exitArgv("ubuntu@dev-1")]);
  });

  test("destroy closes it", async () => {
    await createDev();
    const r = await fast(["destroy", "dev-1", "--confirm", "dev-1", "--json"]);
    expect(r.code).toBe(0);
    expect(exits().map((c) => c.argv)).toEqual([exitArgv("ubuntu@dev-1")]);
  });

  test("remove of a managed machine closes it", async () => {
    await createDev();
    const r = await fast(["remove", "dev-1", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(exits().map((c) => c.argv)).toEqual([exitArgv("ubuntu@dev-1")]);
  });
});
