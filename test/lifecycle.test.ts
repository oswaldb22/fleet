import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
let keyFile: string;
const FAST = {
  FLEET_POLL_MS: "20",
  FLEET_CONSOLE_TIMEOUT_MS: "3000",
  FLEET_BOOT_TIMEOUT_MS: "3000",
};
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUserKeyUserKeyUserKeyUserKeyUserKeyUs me@mac";

const run = (args: string[], extra: Record<string, string> = {}) =>
  env.run(args, { env: { ...FAST, ...extra } });
const inventoryFile = () => join(env.fakeDir, "aws", "inventory.json");
const inventory = () =>
  JSON.parse(readFileSync(inventoryFile(), "utf8")) as { instances: any[]; volumes: any[] };
const instance = () => inventory().instances[0];
const hosts = () =>
  (Bun.TOML.parse(readFileSync(join(env.configDir, "hosts.toml"), "utf8")) as any).hosts ?? {};
const knownHosts = () => readFileSync(join(env.home, ".ssh", "known_hosts"), "utf8");
const awsOps = () => env.calls("aws").map((c) => c.argv[1]);
const MUTATIONS = ["run-instances", "start-instances", "stop-instances", "terminate-instances"];

/** Change the fake instance's state directly, as AWS would after an outside action. */
function lingerVolume(describes: number) {
  const inv = inventory();
  for (const v of inv.volumes) v.lingering = describes;
  writeFileSync(inventoryFile(), JSON.stringify(inv));
}

function setState(state: string) {
  const inv = inventory();
  for (const i of inv.instances) i.State = state;
  writeFileSync(inventoryFile(), JSON.stringify(inv));
}

async function createDev(extra: string[] = []) {
  const r = await run([
    "create",
    "dev-1",
    "--preset",
    "browser",
    "--tailscale-auth-key-file",
    keyFile,
    ...extra,
  ]);
  expect(r.code).toBe(0);
}

beforeEach(async () => {
  env = new FleetEnv();
  mkdirSync(join(env.home, ".ssh"), { recursive: true });
  writeFileSync(join(env.home, ".ssh", "id_ed25519.pub"), `${PUBKEY}\n`);
  keyFile = join(env.home, "ts-key");
  writeFileSync(keyFile, "tskey-auth-lifecycle-test\n");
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
  expect(
    (await run(["account", "add", "work", "--provider", "aws", "--profile", "work-dev"])).code,
  ).toBe(0);
  expect(
    (await run(["preset", "create", "browser", "--from-file", join(env.home, "p.toml")])).code,
  ).toBe(0);
});
afterEach(() => env.cleanup());

describe("stop and start", () => {
  test("stop on a host with a session needs confirmation; --yes proceeds and says the volume bills", async () => {
    await createDev();
    expect((await run(["open", "dev-1", "--session", "work", "--json"])).code).toBe(0);
    env.clearCalls();
    const refused = await run(["stop", "dev-1", "--json"]);
    expect(refused.code).toBe(4);
    expect(refused.json.error.code).toBe("confirmation_required");
    expect(awsOps()).not.toContain("stop-instances");
    expect(instance().State).toBe("running");
    const plain = await run(["stop", "dev-1"]);
    expect(plain.code).toBe(4);
    expect(plain.stderr).toContain("tmux work");
    const r = await run(["stop", "dev-1", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("persists while stopped and keeps billing");
    expect(instance().State).toBe("stopped");
  });

  test("stop with no sessions needs no confirmation; a second stop changes nothing", async () => {
    await createDev();
    expect((await run(["stop", "dev-1", "--json"])).code).toBe(0);
    env.clearCalls();
    const again = await run(["stop", "dev-1", "--json"]);
    expect(again.json.data.changed).toBe(false);
    expect(awsOps()).not.toContain("stop-instances");
  });

  test("start starts a stopped machine, and succeeds without a mutation when running", async () => {
    await createDev();
    setState("stopped");
    const r = await run(["start", "dev-1", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ providerState: "running", changed: true, ready: true });
    env.clearCalls();
    const again = await run(["start", "dev-1", "--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data).toMatchObject({ providerState: "running", changed: false });
    expect(awsOps()).not.toContain("start-instances");
  });

  test("open --json on a stopped machine exits 6; --start starts it and ensures the session", async () => {
    await createDev();
    setState("stopped");
    const r = await run(["open", "dev-1", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("host_stopped");
    expect(r.json.error.details.remedy).toContain("fleet open dev-1 --start");
    expect(instance().State).toBe("stopped");
    const started = await run(["open", "dev-1", "--start", "--json"]);
    expect(started.code).toBe(0);
    expect(started.json.data).toMatchObject({ host: "dev-1", label: "main", created: true });
    expect(instance().State).toBe("running");
  });

  test("exec, copy, forward, sessions, list, run and wait never start a stopped machine", async () => {
    await createDev();
    setState("stopped");
    env.clearCalls();
    writeFileSync(join(env.home, "f.txt"), "x");
    await run(["exec", "dev-1", "--", "true"]);
    await run(["copy", join(env.home, "f.txt"), "dev-1:f.txt"]);
    await run(["sessions", "dev-1", "--json"]);
    await run(["list", "--json"]);
    await run(["run", "dev-1", "--session", "job", "--json", "--", "true"]);
    await run(["wait", "dev-1", "--session", "job", "--json"]);
    const fwd = env.spawn(["forward", "dev-1", "39131:3000"], { env: FAST });
    await Bun.sleep(300);
    fwd.kill("SIGINT");
    await fwd.exited;
    expect(awsOps()).not.toContain("start-instances");
    expect(instance().State).toBe("stopped");
  });

  test("list shows state and uptime when running, and the stopped state when stopped", async () => {
    await createDev();
    const running = await run(["list", "--json"]);
    expect(running.json.data.hosts[0]).toMatchObject({
      state: "running",
      lifecycle: "ready",
      reachable: true,
    });
    expect(running.json.data.hosts[0].uptimeSeconds).toBeGreaterThan(3000);
    const plain = await run(["list"]);
    expect(plain.stdout).toMatch(/dev-1\s+aws\/work\s+running\s+1h\d+m/);
    setState("stopped");
    const stopped = await run(["list", "--json"]);
    expect(stopped.json.data.hosts[0]).toMatchObject({
      state: "stopped",
      uptimeSeconds: null,
      reachable: false,
      reasonCode: "host_stopped",
    });
  });

  test("stop, start and destroy on an SSH-only host exit 7", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux"] } } });
    await run(["add", "pi", "--ssh", "me@pi"]);
    for (const args of [
      ["stop", "pi"],
      ["start", "pi"],
      ["destroy", "pi", "--confirm", "pi"],
    ]) {
      const r = await run([...args, "--json"]);
      expect(r.code).toBe(7);
      expect(r.json.error.code).toBe("not_managed");
    }
    expect(env.calls("aws").filter((c) => c.argv[0] === "ec2")).toEqual([]);
  });

  test("a profile resolving to another account blocks start, stop and destroy with exit 5", async () => {
    await createDev();
    setState("stopped");
    env.scenario("aws", { profiles: { "work-dev": { account: "999999999999" } } });
    env.clearCalls();
    for (const args of [
      ["start", "dev-1"],
      ["stop", "dev-1", "--yes"],
      ["destroy", "dev-1", "--confirm", "dev-1"],
    ]) {
      const r = await run([...args, "--json"]);
      expect(r.code).toBe(5);
      expect(r.json.error.code).toBe("account_mismatch");
    }
    expect(awsOps().filter((o) => MUTATIONS.includes(o as string))).toEqual([]);
  });
});

describe("destroy", () => {
  test("without --confirm NAME, or with another name, exits 4 and deletes nothing", async () => {
    await createDev();
    env.clearCalls();
    expect((await run(["destroy", "dev-1", "--json"])).code).toBe(4);
    expect((await run(["destroy", "dev-1", "--confirm", "dev-2", "--json"])).code).toBe(4);
    expect(env.calls("aws")).toEqual([]);
    expect(hosts()["dev-1"]).toBeDefined();
  });

  test("terminates, confirms the volume is gone, removes binding, known_hosts and Rex host, names the tailnet node", async () => {
    await createDev(["--sessions", "rex"]);
    const volumeId = inventory().volumes[0].VolumeId;
    expect(knownHosts()).toContain("dev-1 ssh-ed25519");
    writeFileSync(
      join(env.home, ".ssh", "known_hosts"),
      `other ssh-ed25519 AAAAkeep\n${knownHosts()}`,
    );
    const r = await run(["destroy", "dev-1", "--confirm", "dev-1"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      `account work (123456789012), region eu-west-3, instance ${instance().InstanceId}, root volume ${volumeId}`,
    );
    expect(r.stdout).toContain("tailnet node dev-1: remove it in the Tailscale admin console");
    expect(instance().State).toBe("terminated");
    expect(inventory().volumes[0].State).toBe("deleted");
    expect(awsOps()).toContain("describe-volumes");
    expect(hosts()["dev-1"]).toBeUndefined();
    expect(knownHosts()).not.toContain("dev-1");
    expect(knownHosts()).toContain("other ssh-ed25519 AAAAkeep");
    expect(env.calls("rex").find((c) => c.argv[0] === "hosts")?.argv).toEqual([
      "hosts",
      "remove",
      "dev-1",
    ]);
  });

  test("a destroy interrupted after termination resumes and finishes", async () => {
    await createDev();
    lingerVolume(2);
    const crashed = await run(["destroy", "dev-1", "--confirm", "dev-1"], {
      FLEET_TEST_CRASH_AT: "after-terminate",
    });
    expect(crashed.code).not.toBe(0);
    expect(hosts()["dev-1"]).toBeDefined();
    const r = await run(["destroy", "dev-1", "--confirm", "dev-1", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.instanceId).toBe(instance().InstanceId);
    expect(hosts()["dev-1"]).toBeUndefined();
    expect(env.calls("aws").filter((c) => c.argv[1] === "terminate-instances")).toHaveLength(1);
  });

  test("a partial destroy keeps the binding until the root volume is gone", async () => {
    await createDev();
    lingerVolume(1000);
    const r = await run(["destroy", "dev-1", "--confirm", "dev-1", "--json"], {
      FLEET_BOOT_TIMEOUT_MS: "300",
    });
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("volume_still_exists");
    expect(hosts()["dev-1"]).toBeDefined();
    lingerVolume(0);
    expect((await run(["destroy", "dev-1", "--confirm", "dev-1"])).code).toBe(0);
    expect(hosts()["dev-1"]).toBeUndefined();
  });

  test("an adopted binding, and one whose tag does not match, is refused with exit 7", async () => {
    await createDev();
    const id = instance().InstanceId;
    expect((await run(["remove", "dev-1", "--yes"])).code).toBe(0);
    // Re-added under another name: the tag says dev-1, so this binding is adopted.
    expect(
      (
        await run([
          "add",
          "other",
          "--account",
          "work",
          "--id",
          id,
          "--region",
          "eu-west-3",
          "--ssh",
          "ubuntu@dev-1",
        ])
      ).code,
    ).toBe(0);
    env.clearCalls();
    const adopted = await run(["destroy", "other", "--confirm", "other", "--json"]);
    expect(adopted.code).toBe(7);
    expect(adopted.json.error.code).toBe("destroy_refused");
    // A created binding whose live tag was changed outside Fleet.
    await run(["remove", "other", "--yes"]);
    await run([
      "add",
      "dev-1",
      "--account",
      "work",
      "--id",
      id,
      "--region",
      "eu-west-3",
      "--ssh",
      "ubuntu@dev-1",
    ]);
    const inv = inventory();
    inv.instances[0].Tags = inv.instances[0].Tags.map((t: any) =>
      t.Key === "fleet:name" ? { ...t, Value: "someone-else" } : t,
    );
    writeFileSync(inventoryFile(), JSON.stringify(inv));
    const mismatched = await run(["destroy", "dev-1", "--confirm", "dev-1", "--json"]);
    expect(mismatched.code).toBe(7);
    expect(awsOps()).not.toContain("terminate-instances");
    expect(instance().State).toBe("running");
  });
});

describe("after a create that never finished", () => {
  const failedCreate = async () => {
    env.scenario("aws", { boot: { base: "fail" } });
    const r = await run([
      "create",
      "dev-1",
      "--preset",
      "browser",
      "--tailscale-auth-key-file",
      keyFile,
    ]);
    expect(r.code).toBe(1);
    env.scenario("aws", {});
    return instance().InstanceId as string;
  };
  const again = () =>
    run(["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile]);

  test("destroy closes the create, so the same create makes a new instance", async () => {
    const first = await failedCreate();
    expect((await run(["destroy", "dev-1", "--confirm", "dev-1"])).code).toBe(0);
    const r = await again();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Created dev-1");
    expect(hosts()["dev-1"].resource_id).not.toBe(first);
    expect(hosts()["dev-1"].state).toBe("ready");
    expect(awsOps().filter((o) => o === "run-instances")).toHaveLength(2);
  });

  test("an instance ended outside Fleet is replaced on the next create, which says so", async () => {
    const first = await failedCreate();
    setState("terminated");
    const r = await again();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`${first} no longer exists`);
    expect(r.stderr).not.toContain("stays allocated");
    expect(hosts()["dev-1"].resource_id).not.toBe(first);
  });

  test("remove closes the create; the same create then names the instance left running", async () => {
    const first = await failedCreate();
    expect((await run(["remove", "dev-1", "--yes"])).code).toBe(0);
    const r = await again();
    expect(r.code).toBe(4);
    expect(r.stderr).toContain(`Another Fleet instance named dev-1 exists in eu-west-3: ${first}`);
    expect(awsOps().filter((o) => o === "run-instances")).toHaveLength(1);
  });
});

describe("remove and re-add", () => {
  test("remove on an existing instance asks for confirmation and lists what still bills", async () => {
    await createDev();
    const refused = await run(["remove", "dev-1", "--json"]);
    expect(refused.code).toBe(4);
    const plain = await run(["remove", "dev-1"]);
    expect(plain.stderr).toContain(
      `instance ${instance().InstanceId} in eu-west-3 (running), billed while it runs`,
    );
    expect(plain.stderr).toContain("root volume");
    const r = await run(["remove", "dev-1", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.retained.length).toBeGreaterThan(0);
    expect(hosts()["dev-1"]).toBeUndefined();
    expect(instance().State).toBe("running");
    expect(awsOps().filter((o) => MUTATIONS.includes(o as string))).toEqual(["run-instances"]);
  });

  test("re-adding by ID is created when tag and name match, adopted otherwise", async () => {
    await createDev();
    const id = instance().InstanceId;
    await run(["remove", "dev-1", "--yes"]);
    const same = await run([
      "add",
      "dev-1",
      "--account",
      "work",
      "--id",
      id,
      "--region",
      "eu-west-3",
      "--ssh",
      "ubuntu@dev-1",
      "--json",
    ]);
    expect(same.code).toBe(0);
    expect(same.json.data.ownership).toBe("created");
    expect(hosts()["dev-1"]).toMatchObject({
      provider: "aws",
      ownership: "created",
      resource_id: id,
      account: "work",
      region: "eu-west-3",
    });
    await run(["remove", "dev-1", "--yes"]);
    const renamed = await run([
      "add",
      "web",
      "--account",
      "work",
      "--id",
      id,
      "--region",
      "eu-west-3",
      "--ssh",
      "ubuntu@dev-1",
      "--json",
    ]);
    expect(renamed.json.data.ownership).toBe("adopted");
    await run(["remove", "web", "--yes"]);
    const inv = inventory();
    inv.instances[0].Tags = [];
    writeFileSync(inventoryFile(), JSON.stringify(inv));
    const untagged = await run([
      "add",
      "dev-1",
      "--account",
      "work",
      "--id",
      id,
      "--region",
      "eu-west-3",
      "--ssh",
      "ubuntu@dev-1",
      "--json",
    ]);
    expect(untagged.json.data.ownership).toBe("adopted");
  });

  test("importing a Rex host checks the server and picks the one stored match", async () => {
    await createDev();
    const id = instance().InstanceId;
    await run(["remove", "dev-1", "--yes"]);
    env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
    const servers = { "ssh://ubuntu@dev-1": { down: true } };
    const args = ["add", "dev-1", "--account", "work", "--id", id, "--region", "eu-west-3"];
    args.push("--ssh", "ubuntu@dev-1", "--sessions", "rex");

    env.scenario("rex", { servers, hosts: [] });
    const none = await run([...args, "--json"]);
    expect(none.code).toBe(6);
    expect(none.json.error.code).toBe("rex_server_unreachable");
    // An import takes no --rex-host, so the remedy does not offer it.
    expect(none.json.error.details.remedy).not.toContain("--rex-host");

    env.scenario("rex", { servers, hosts: ["dev-1.example.ts.net"] });
    const one = await run(args);
    expect(one.code).toBe(0);
    expect(one.stdout).toContain("recorded the stored Rex host dev-1.example.ts.net.");
  });

  test("importing an unknown ID exits 3", async () => {
    const r = await run([
      "add",
      "x",
      "--account",
      "work",
      "--id",
      "i-0123456789abcdef0",
      "--region",
      "eu-west-3",
      "--ssh",
      "ubuntu@x",
      "--json",
    ]);
    expect(r.code).toBe(3);
  });
});

describe("preset save and doctor", () => {
  test("preset save --from HOST writes a preset that a dry-run accepts", async () => {
    await createDev();
    const r = await run(["preset", "save", "copy", "--from", "dev-1", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.aws).toEqual({
      region: "eu-west-3",
      instance_type: "t4g.small",
      image: "ami-0a1b2c3d4e5f60718",
      subnet: "subnet-0123456789abcdef0",
      security_group: "sg-0123456789abcdef0",
      disk_gib: 50,
      ssh_user: "ubuntu",
      ssh_public_key: "~/.ssh/id_ed25519.pub",
    });
    expect(existsSync(join(env.configDir, "presets", "copy.toml"))).toBe(true);
    const dry = await run(["create", "dev-2", "--preset", "copy", "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
  });

  test("doctor reports an expired login before it tests SSH", async () => {
    await createDev();
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    env.clearCalls();
    const r = await run(["doctor", "dev-1", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.details.check).toBe("account");
    expect(r.json.error.details.remedy).toContain("aws sso login --profile work-dev");
    expect(env.calls("ssh").filter((c) => !c.argv.includes("-G"))).toEqual([]);
  });

  /** Give the managed host git, a git identity, gh as git's helper and claude, as a worker needs. */
  function workerReadyHost() {
    const home = env.remoteHome(hosts()["dev-1"].ssh_target);
    const bin = join(home, "fakebin");
    mkdirSync(bin, { recursive: true });
    const scripts: Record<string, string> = {
      git: [
        "#!/bin/sh",
        'case "$*" in',
        '  "config --global user.name") echo "Worker Bot" ;;',
        '  "config --global user.email") echo "worker@example.invalid" ;;',
        '  "config --get-all credential.https://github.com.helper") echo "!/usr/bin/gh auth git-credential" ;;',
        "esac",
        "",
      ].join("\n"),
      gh: "#!/bin/sh\nexit 2\n",
      claude: '#!/bin/sh\n[ "$1" = --version ] && echo "2.1.0 (Claude Code)"\n',
    };
    for (const [tool, script] of Object.entries(scripts)) {
      writeFileSync(join(bin, tool), script, { mode: 0o755 });
    }
    writeFileSync(join(home, ".fleet-test-profile"), `export PATH="$PATH:${bin}"\n`);
  }

  const WORKER_IDS = [
    "worker_git",
    "worker_git_identity",
    "worker_gh",
    "worker_git_credentials",
    "worker_agent",
  ];

  test("doctor --worker records an expired login and still runs SSH and the worker checks", async () => {
    await createDev();
    workerReadyHost();
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    env.clearCalls();
    const r = await run(["doctor", "dev-1", "--worker", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.details.check).toBe("account");
    expect(r.json.error.details.remedy).toContain("aws sso login --profile work-dev");
    const report = r.json.error.details.report;
    const status = Object.fromEntries(report.checks.map((c: any) => [c.id, c.status]));
    expect(report.checks[0]).toMatchObject({ id: "account", status: "failed" });
    expect(report.checks[0].remedy).toContain("aws sso login --profile work-dev");
    expect(status).toMatchObject({
      resolve: "passed",
      ssh: "passed",
      tools: "passed",
      backend: "passed",
    });
    for (const id of WORKER_IDS) expect(status[id]).toBe("passed");
    expect(report.workerReady).toBe(true);
    expect(report.ok).toBe(false);
    expect(env.calls("ssh").filter((c) => c.command)).toHaveLength(1);

    const text = await run(["doctor", "dev-1", "--worker"]);
    expect(text.code).toBe(5);
    expect(text.stdout).toContain("FAILED      account and provider state");
    expect(text.stdout).toContain(
      "ok          a coding agent on the login PATH (claude, codex, pi):",
    );
    expect(text.stdout).toContain("worker ready: yes");
  });

  test("doctor --worker on an expired login reports a worker check that fails, behind the account", async () => {
    await createDev();
    workerReadyHost();
    rmSync(join(env.remoteHome(hosts()["dev-1"].ssh_target), "fakebin", "claude"));
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    const r = await run(["doctor", "dev-1", "--worker", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.details.check).toBe("account");
    const report = r.json.error.details.report;
    const agent = report.checks.find((c: any) => c.id === "worker_agent");
    expect(agent).toMatchObject({ status: "failed", error: { code: "agent_missing" } });
    expect(report.workerReady).toBe(false);
  });

  test("doctor without --worker still stops at an expired login, worker tools or not", async () => {
    await createDev();
    workerReadyHost();
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    env.clearCalls();
    const r = await run(["doctor", "dev-1", "--json"]);
    expect(r.code).toBe(5);
    const report = r.json.error.details.report;
    expect(report.checks.map((c: any) => c.status)).toEqual([
      "failed",
      "not_run",
      "not_run",
      "not_run",
      "not_run",
      "not_run",
    ]);
    expect(report).not.toHaveProperty("workerReady");
    expect(env.calls("ssh").filter((c) => !c.argv.includes("-G"))).toEqual([]);
  });

  test("doctor reports a stopped instance before it tests SSH", async () => {
    await createDev();
    setState("stopped");
    env.clearCalls();
    const r = await run(["doctor", "dev-1", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("host_stopped");
    expect(r.json.error.details.remedy).toBe("fleet start dev-1");
    expect(env.calls("ssh").filter((c) => !c.argv.includes("-G"))).toEqual([]);
    setState("running");
    const ok = await run(["doctor", "dev-1", "--json"]);
    expect(ok.json.data.checks[0]).toMatchObject({ id: "account", status: "passed" });
  });
});
