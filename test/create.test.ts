import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatDuration } from "../src/progress";
import { FleetEnv } from "./harness";

let env: FleetEnv;
const AUTH_KEY = "tskey-auth-kFLEETTESTkey-0123456789abcdefSECRET";
const AUTH_B64 = Buffer.from(AUTH_KEY).toString("base64");
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUserKeyUserKeyUserKeyUserKeyUserKeyUs me@mac";
const FAST = {
  FLEET_POLL_MS: "20",
  FLEET_CONSOLE_TIMEOUT_MS: "3000",
  FLEET_BOOT_TIMEOUT_MS: "3000",
};

function preset(extra = "") {
  return `schema_version = 1
[aws]
region = "eu-west-3"
instance_type = "t4g.small"
image = "ami-0a1b2c3d4e5f60718"
subnet = "subnet-0123456789abcdef0"
security_group = "sg-0123456789abcdef0"
disk_gib = 50
ssh_user = "ubuntu"
ssh_public_key = "~/.ssh/id_ed25519.pub"
${extra}`;
}

let keyFile: string;
beforeEach(async () => {
  env = new FleetEnv();
  mkdirSync(join(env.home, ".ssh"), { recursive: true });
  writeFileSync(join(env.home, ".ssh", "id_ed25519.pub"), `${PUBKEY}\n`);
  keyFile = join(env.home, "ts-auth-key");
  writeFileSync(keyFile, `${AUTH_KEY}\n`);
  writeFileSync(join(env.home, "p.toml"), preset());
  writeFileSync(join(env.home, "p2.toml"), preset().replace("disk_gib = 50", "disk_gib = 80"));
  writeFileSync(join(env.home, "p3.toml"), preset('setup_script = "setup.sh"\n'));
  expect(
    (await env.run(["account", "add", "work", "--provider", "aws", "--profile", "work-dev"])).code,
  ).toBe(0);
  for (const [n, f] of [
    ["browser", "p.toml"],
    ["bigger", "p2.toml"],
    ["withsetup", "p3.toml"],
  ]) {
    expect(
      (await env.run(["preset", "create", n as string, "--from-file", join(env.home, f as string)]))
        .code,
    ).toBe(0);
  }
  writeFileSync(join(env.configDir, "presets", "setup.sh"), "echo setting up\n");
});
afterEach(() => env.cleanup());

const create = (extra: string[] = [], options: { env?: Record<string, string> } = {}) =>
  env.run(
    ["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile, ...extra],
    {
      env: { ...FAST, ...options.env },
    },
  );

const inventory = () => {
  const file = join(env.fakeDir, "aws", "inventory.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).instances as any[]) : [];
};
const hostsToml = () =>
  Bun.TOML.parse(readFileSync(join(env.configDir, "hosts.toml"), "utf8")) as any;
const knownHosts = () => readFileSync(join(env.home, ".ssh", "known_hosts"), "utf8");
const operations = () => {
  const dir = join(env.configDir, "state", "operations");
  return existsSync(dir)
    ? readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    : [];
};

describe("create", () => {
  test("ends with a ready binding that list shows", async () => {
    const r = await create();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Created dev-1");
    const binding = hostsToml().hosts["dev-1"];
    expect(binding).toMatchObject({
      provider: "aws",
      ownership: "created",
      account: "work",
      region: "eu-west-3",
      ssh_target: "ubuntu@dev-1",
      sessions: "tmux",
      state: "ready",
    });
    expect(binding.resource_id).toBe(inventory()[0].InstanceId);
    const list = await env.run(["list", "--json"]);
    expect(list.json.data.hosts[0]).toMatchObject({
      name: "dev-1",
      provider: "aws",
      state: "running",
      lifecycle: "ready",
      backend: "tmux",
    });
    expect(operations()[0]).toMatchObject({
      kind: "create",
      state: "ready",
      account_id: "123456789012",
    });
  });

  test("run-instances carries the client token, tags and instance settings", async () => {
    expect((await create()).code).toBe(0);
    const call = env.calls("aws").find((c) => c.argv[1] === "run-instances");
    const argv = call?.argv ?? [];
    const opt = (n: string) => argv[argv.indexOf(n) + 1];
    const op = operations()[0];
    expect(opt("--client-token")).toBe(op.operation_id);
    const tags = JSON.parse(opt("--tag-specifications") as string)[0].Tags;
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: "fleet:owner", Value: "fleet" },
        { Key: "fleet:name", Value: "dev-1" },
        { Key: "fleet:operation-id", Value: op.operation_id },
      ]),
    );
    expect(JSON.parse(opt("--block-device-mappings") as string)[0].Ebs).toEqual({
      VolumeSize: 50,
      VolumeType: "gp3",
      Encrypted: true,
      DeleteOnTermination: true,
    });
    expect(opt("--metadata-options")).toContain("HttpTokens=required");
    expect(opt("--subnet-id")).toBe("subnet-0123456789abcdef0");
    expect(opt("--security-group-ids")).toBe("sg-0123456789abcdef0");
    expect(argv).not.toContain("--key-name");
    expect(argv).not.toContain("--iam-instance-profile");
    expect(opt("--user-data")).toBe("file:///dev/stdin");
  });

  test("the same create twice makes one instance and reports it", async () => {
    expect((await create()).code).toBe(0);
    const again = await create(["--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data).toMatchObject({
      created: false,
      instanceId: inventory()[0].InstanceId,
      state: "ready",
    });
    expect(inventory()).toHaveLength(1);
  });

  test("a crash between run-instances and saving the ID is recovered by tags", async () => {
    const crashed = await create([], { env: { FLEET_TEST_CRASH_AT: "after-run-instances" } });
    expect(crashed.code).not.toBe(0);
    expect(inventory()).toHaveLength(1);
    expect(operations()[0]).toMatchObject({ state: "intent", instance_id: null });
    const r = await create();
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`Created dev-1 in \\d+s: ${inventory()[0].InstanceId}`));
    expect(r.stdout).toContain("resumed");
    expect(inventory()).toHaveLength(1);
  });

  test("delayed tag visibility does not cause a second instance", async () => {
    env.scenario("aws", { tagDelay: 100 });
    await create([], { env: { FLEET_TEST_CRASH_AT: "after-run-instances" } });
    const r = await create();
    expect(r.code).toBe(0);
    expect(inventory()).toHaveLength(1);
    // The tags were invisible, so Fleet reissued the request with the same client token.
    expect(env.calls("aws").filter((c) => c.argv[1] === "run-instances")).toHaveLength(2);
  });

  test("a different request for the same name while one is in progress exits 4", async () => {
    env.scenario("aws", { console: "nokeys" });
    const first = env.spawn(
      ["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile],
      {
        env: { ...FAST, FLEET_CONSOLE_TIMEOUT_MS: "30000" },
      },
    );
    for (let i = 0; i < 200 && !operations()[0]?.instance_id; i++) await Bun.sleep(50);
    const other = await env.run(
      ["create", "dev-1", "--preset", "bigger", "--tailscale-auth-key-file", keyFile, "--json"],
      { env: FAST },
    );
    expect(other.code).toBe(4);
    expect(other.json.error.code).toBe("create_in_progress");
    first.kill("SIGINT");
    await first.exited;
    expect(inventory()).toHaveLength(1);
  });

  test("a profile resolving to another account exits 5 before any mutation", async () => {
    env.scenario("aws", { profiles: { "work-dev": { account: "999999999999" } } });
    const r = await create(["--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("account_mismatch");
    expect(env.calls("aws").some((c) => c.argv[1] === "run-instances")).toBe(false);
    expect(operations()).toEqual([]);
  });

  test("an expired login exits 5 with the re-login command", async () => {
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    const r = await create(["--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.details.remedy).toContain("aws sso login --profile work-dev");
  });

  test("a security group with an inbound rule is refused before allocation", async () => {
    env.scenario("aws", {
      securityGroups: {
        "sg-0123456789abcdef0": {
          inbound: [
            { IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: "0.0.0.0/0" }] },
          ],
        },
      },
    });
    const r = await create(["--json"]);
    expect(r.code).toBe(2);
    expect(inventory()).toHaveLength(0);
  });
});

describe("host keys", () => {
  test("the console host keys land in the isolated known_hosts", async () => {
    const r = await create();
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(
      /recorded host key for dev-1: ssh-ed25519 SHA256:\S+ \(from the EC2 console\)/,
    );
    const text = knownHosts();
    expect(text).toContain("dev-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFleetFakeHostKey");
    expect(text).toContain("dev-1 ecdsa-sha2-nistp256");
    // The user's real known_hosts is outside the test's temporary home.
    expect(join(env.home, ".ssh", "known_hosts").startsWith(env.home)).toBe(true);
  });

  test("console output without keys times out clearly and leaves the machine allocated", async () => {
    env.scenario("aws", { console: "nokeys" });
    const r = await create(["--json"], { env: { FLEET_CONSOLE_TIMEOUT_MS: "300" } });
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("host_key_timeout");
    expect(r.json.error.details.instanceId).toBe(inventory()[0].InstanceId);
    expect(r.json.error.details.remedy).toContain("Run the same create again");
    expect(hostsToml().hosts["dev-1"].state).toBe("allocated");
    const list = await env.run(["list", "--json"]);
    expect(list.json.data.hosts[0].lifecycle).toBe("allocated");
    expect(existsSync(join(env.home, ".ssh", "known_hosts"))).toBe(false);
  });

  test("a key that differs from an existing entry is an error, and nothing is overwritten", async () => {
    const old =
      "dev-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldMachineOldMachineOldMachineOldMach\n";
    writeFileSync(join(env.home, ".ssh", "known_hosts"), old);
    const r = await create(["--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("host_key_mismatch");
    expect(r.json.error.details.remedy).toContain("ssh-keygen -R dev-1");
    expect(knownHosts()).toBe(old);
    expect(hostsToml().hosts["dev-1"].state).toBe("allocated");
  });

  test("JSON mode reports host verification required and accepts nothing", async () => {
    const r = await create(["--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("host_verification_required");
    expect(r.json.error.details.presented[0]).toMatch(/SHA256:/);
    expect(existsSync(join(env.home, ".ssh", "known_hosts"))).toBe(false);
    expect(hostsToml().hosts["dev-1"].state).toBe("allocated");
    // A person runs it without --json; the same instance is verified and finished.
    const plain = await create();
    expect(plain.code).toBe(0);
    expect(knownHosts()).toContain("dev-1 ssh-ed25519");
    expect(inventory()).toHaveLength(1);
  });
});

describe("first boot", () => {
  test("a failed setup leaves the binding bootstrapping; the retry reuses the instance", async () => {
    env.scenario("aws", { boot: { setup: "fail" } });
    const args = ["create", "dev-1", "--preset", "withsetup", "--tailscale-auth-key-file", keyFile];
    const first = await env.run(args, { env: FAST });
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("setup script failed");
    expect(first.stderr).toContain(inventory()[0].InstanceId);
    expect(hostsToml().hosts["dev-1"].state).toBe("bootstrapping");
    // The retry runs the setup again; it fails again until the script is fixed.
    const r = await env.run([...args, "--json"], { env: FAST });
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("setup_failed");
    expect(r.json.error.details).toMatchObject({
      instanceId: inventory()[0].InstanceId,
      state: "bootstrapping",
    });
    expect(r.json.error.details.retry).toContain("fleet create dev-1 --preset withsetup");
    expect(hostsToml().hosts["dev-1"].state).toBe("bootstrapping");
    // The fake host's setup.sh succeeds when rerun over SSH.
    const boot = join(env.remoteHome("ubuntu@dev-1"), ".fleet", "boot");
    writeFileSync(join(boot, "setup.sh"), "echo fixed\n");
    const retry = await env.run([...args, "--json"], { env: FAST });
    expect(retry.code).toBe(0);
    expect(retry.json.data).toMatchObject({
      resumed: true,
      state: "ready",
      instanceId: inventory()[0].InstanceId,
    });
    expect(inventory()).toHaveLength(1);
    expect(existsSync(join(boot, "setup-done"))).toBe(true);
  });

  test("a failed base install is reported with the instance and retry path", async () => {
    env.scenario("aws", { boot: { base: "fail" } });
    const r = await create();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("The Fleet base install failed on dev-1");
    expect(r.stderr).toContain(`Instance ${inventory()[0].InstanceId} in eu-west-3`);
    expect(hostsToml().hosts["dev-1"].state).toBe("bootstrapping");
  });

  test("a stopped local Tailscale ends the wait at once and names the cause", async () => {
    env.scenario("ssh", { hosts: { "ubuntu@dev-1": "unresolvable" } });
    env.scenario("tailscale", { state: "Stopped" });
    const started = Date.now();
    const r = await create([], { env: { FLEET_BOOT_TIMEOUT_MS: "60000" } });
    expect(r.code).toBe(6);
    expect(r.stderr).toContain(
      "Cannot resolve dev-1, and local Tailscale is disconnected (Stopped).",
    );
    expect(r.stderr).toContain("Connect Tailscale on this Mac");
    expect(r.stderr).not.toContain("waiting for first boot");
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(hostsToml().hosts["dev-1"].state).toBe("bootstrapping");
    env.scenario("ssh", {});
    env.scenario("tailscale", {});
    const retry = await create();
    expect(retry.code).toBe(0);
    expect(retry.stdout).toContain("resumed");
    expect(inventory()).toHaveLength(1);
  });

  test("with Tailscale connected, a name that never resolves times out saying so", async () => {
    env.scenario("ssh", { hosts: { "ubuntu@dev-1": "unresolvable" } });
    const r = await create([], { env: { FLEET_BOOT_TIMEOUT_MS: "300" } });
    expect(r.code).toBe(6);
    expect(r.stderr).toContain("dev-1 did not finish first boot in time");
    expect(r.stderr).toContain("the name dev-1 did not resolve");
  });

  test("an interrupt during a wait exits 130 and the next run resumes", async () => {
    env.scenario("aws", { console: "nokeys" });
    const child = env.spawn(
      ["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile],
      {
        env: { ...FAST, FLEET_CONSOLE_TIMEOUT_MS: "30000" },
      },
    );
    for (let i = 0; i < 200 && !operations()[0]?.instance_id; i++) await Bun.sleep(50);
    await Bun.sleep(100);
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
    expect(operations()[0]).toMatchObject({ state: "allocated" });
    env.scenario("aws", {});
    const r = await create();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("resumed");
    expect(hostsToml().hosts["dev-1"].state).toBe("ready");
    expect(inventory()).toHaveLength(1);
  });
});

describe("tailscale auth key", () => {
  const offTailnet = () => env.scenario("ssh", { hosts: { "ubuntu@dev-1": "unresolvable" } });
  const runs = () => env.calls("aws").filter((c) => c.argv[1] === "run-instances").length;

  test("a file that holds an API token, or several lines, exits 2 before anything is allocated", async () => {
    writeFileSync(keyFile, "tskey-api-kFLEETTESTkey-0123456789abcdefSECRET\n");
    const api = await create();
    expect(api.code).toBe(2);
    expect(api.stderr).toContain("holds a Tailscale API access token, not an auth key");
    expect(api.stderr).not.toContain("0123456789abcdefSECRET");
    writeFileSync(keyFile, `${AUTH_KEY}\nsecond line\n`);
    const lines = await create();
    expect(lines.code).toBe(2);
    expect(lines.stderr).toContain("does not hold a Tailscale auth key");
    writeFileSync(keyFile, "hunter2\n");
    expect((await create()).code).toBe(2);
    expect(runs()).toBe(0);
    expect(inventory()).toEqual([]);
  });

  test("a rejected key deletes the new instance at once and says to make a new key", async () => {
    env.scenario("aws", { boot: { base: "key-rejected" } });
    offTailnet();
    const r = await create([], { env: { FLEET_BOOT_TIMEOUT_MS: "60000" } });
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("Tailscale rejected the auth key, so dev-1 could not join");
    expect(r.stderr).toContain("was deleted, so nothing is left running");
    expect(r.stderr).not.toContain("stays allocated");
    expect(r.stderr.includes(AUTH_KEY) || r.stderr.includes(AUTH_B64)).toBe(false);
    expect(inventory()[0].State).toBe("terminated");
    expect(hostsToml().hosts?.["dev-1"]).toBeUndefined();
    expect(existsSync(join(env.home, ".ssh", "known_hosts")) ? knownHosts() : "").not.toContain(
      "dev-1",
    );
    expect(operations()[0].state).toBe("abandoned");

    env.scenario("aws", {});
    env.scenario("ssh", {});
    const again = await create();
    expect(again.code).toBe(0);
    expect(runs()).toBe(2);
  });

  test("a rejected key in JSON mode carries the code and the deleted instance", async () => {
    env.scenario("aws", { boot: { base: "key-rejected" } });
    offTailnet();
    const r = await create(["--json"], { env: { FLEET_BOOT_TIMEOUT_MS: "60000" } });
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("tailscale_key_rejected");
    expect(r.json.error.details).toMatchObject({ host: "dev-1", deleted: true });
    expect(inventory()[0].State).toBe("terminated");
  });

  test("another tailscale failure is reported from the console without waiting for the deadline", async () => {
    env.scenario("aws", { boot: { base: "tailscale-fail" } });
    offTailnet();
    const r = await create([], { env: { FLEET_BOOT_TIMEOUT_MS: "60000" } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("dev-1 could not join your tailnet");
    expect(r.stderr).toContain("fleet destroy dev-1 --confirm dev-1");
    expect(inventory()[0].State).toBe("running");
  });

  test("a base install that fails off the tailnet is reported from the console with its line", async () => {
    env.scenario("aws", { boot: { base: "fail" } });
    offTailnet();
    const r = await create([], { env: { FLEET_BOOT_TIMEOUT_MS: "60000" } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("The Fleet base install failed on dev-1 (line 37");
  });
});

describe("console output", () => {
  test("is read with --latest, and without it where the instance type has none", async () => {
    expect((await create()).code).toBe(0);
    const reads = () => env.calls("aws").filter((c) => c.argv[1] === "get-console-output");
    expect(reads().every((c) => c.argv.includes("--latest"))).toBe(true);
    await env.run(["destroy", "dev-1", "--confirm", "dev-1"], { env: FAST });
    env.scenario("aws", { latest: "unsupported" });
    const before = reads().length;
    expect((await create()).code).toBe(0);
    expect(
      reads()
        .slice(before)
        .some((c) => !c.argv.includes("--latest")),
    ).toBe(true);
  });
});

describe("first-boot script", () => {
  const script = readFileSync(
    join(import.meta.dir, "..", "src", "provision", "cloud-init.sh"),
    "utf8",
  );

  test("is valid bash and prints a console marker for each outcome", () => {
    const check = Bun.spawnSync(["bash", "-n", "/dev/stdin"], { stdin: Buffer.from(script) });
    expect(check.exitCode).toBe(0);
    for (const m of ["tailscale-key-rejected", "tailscale-failed", "base-failed", "base-done"])
      expect(script).toContain(m);
  });

  test("never prints tailscale's own output, which names the key, to the console", () => {
    expect(script).not.toMatch(/echo "\$TS_OUT"\s*$/m);
    expect(script).toMatch(/> "\$BOOT\/tailscale\.log"/);
  });

  test("gives the SSH user the setup log before the script writes to it", () => {
    expect(script).toContain('owned() { install -m 600 -o "$USER_NAME"');
    const own = script.indexOf('owned "$BOOT/setup.log"');
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(script.indexOf('bash -l "$BOOT/setup.sh"'));
  });
});

describe("progress and timings", () => {
  const history = () =>
    readFileSync(join(env.configDir, "state", "history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  test("each step is one plain line with its duration, and the total ends the command", async () => {
    env.scenario("aws", { consoleDelay: 3 });
    const r = await env.run(
      ["create", "dev-1", "--preset", "withsetup", "--tailscale-auth-key-file", keyFile],
      { env: FAST },
    );
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    expect(lines[0]).toBe("Creating dev-1: t4g.small in eu-west-3, account work");
    const done = lines.filter((l) => l.startsWith("  ✓ ")).map((l) => l.replace(/ \(\d+s\)$/, ""));
    expect(done).toEqual([
      "  ✓ Instance requested",
      `  ✓ Instance ${inventory()[0].InstanceId} is running`,
      "  ✓ Machine identity read",
      "  ✓ dev-1 joined your tailnet",
      "  ✓ Setup script finished",
    ]);
    expect(
      lines.filter((l) => l === "  Reading the machine's identity from its console..."),
    ).toHaveLength(1);
    expect(r.stderr).not.toContain("waiting for");
    expect(r.stderr.includes("\r") || r.stderr.includes("\x1b")).toBe(false);
    expect(r.stdout).toMatch(/^Created dev-1 in \d+s: /);
  });

  test("a step that fails says so with how long it ran", async () => {
    env.scenario("aws", { console: "nokeys" });
    const r = await create([], { env: { FLEET_CONSOLE_TIMEOUT_MS: "300" } });
    expect(r.code).toBe(6);
    expect(r.stderr).toMatch(
      / {2}✗ Reading the machine's identity from its console did not finish \(\d+s\)/,
    );
  });

  test("JSON carries the duration and steps, and prints no progress", async () => {
    writeFileSync(join(env.home, ".ssh", "known_hosts"), "");
    const dry = await create(["--dry-run", "--json"]);
    expect(dry.json.data.durationMs).toBeUndefined();
    const first = await create();
    expect(first.code).toBe(0);
    const r = await create(["--json"]);
    expect(r.code).toBe(0);
    expect(typeof r.json.data.durationMs).toBe("number");
    expect(Array.isArray(r.json.data.steps)).toBe(true);
    expect(r.stderr).toBe("");
  });

  test("every run of create, stop, start and destroy is appended to history.jsonl", async () => {
    expect((await create()).code).toBe(0);
    expect((await env.run(["stop", "dev-1", "--yes"], { env: FAST })).code).toBe(0);
    expect((await env.run(["start", "dev-1"], { env: FAST })).code).toBe(0);
    expect((await env.run(["destroy", "dev-1"], { env: FAST })).code).toBe(4);
    expect((await env.run(["destroy", "dev-1", "--confirm", "dev-1"], { env: FAST })).code).toBe(0);
    const h = history();
    expect(h.map((e) => [e.command, e.name, e.ok])).toEqual([
      ["create", "dev-1", true],
      ["stop", "dev-1", true],
      ["start", "dev-1", true],
      ["destroy", "dev-1", false],
      ["destroy", "dev-1", true],
    ]);
    expect(h[3].error_code).toBe("confirmation_required");
    expect(h[0].steps.map((s: any) => s.step)).toEqual([
      "instance_requested",
      "instance_running",
      "host_identity",
      "tailnet_joined",
    ]);
    for (const e of h) {
      expect(e.schema_version).toBe(1);
      expect(typeof e.duration_ms).toBe("number");
      expect(Number.isNaN(Date.parse(e.started_at))).toBe(false);
      for (const s of e.steps) expect(typeof s.ms).toBe("number");
    }
    expect(h[1].steps.map((s: any) => s.step)).toEqual(["instance_stopped"]);
    expect(h[4].steps.map((s: any) => s.step)).toEqual(["instance_deleted", "volume_deleted"]);
    const raw = readFileSync(join(env.configDir, "state", "history.jsonl"), "utf8");
    expect(raw.includes(AUTH_KEY) || raw.includes(AUTH_B64)).toBe(false);
  });

  test("in a terminal a waiting step is rewritten in place", async () => {
    env.scenario("aws", { consoleDelay: 3 });
    const r = await env.runInTerminal(
      ["create", "dev-1", "--preset", "browser", "--tailscale-auth-key-file", keyFile],
      { env: FAST },
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("\r\x1b[2K  … Reading the machine's identity from its console (0s)");
    expect(r.stdout).toContain("\r\x1b[2K  ✓ Machine identity read (0s)");
  });

  test("durations read as 12s, 1m 05s and 1h 02m", () => {
    expect(formatDuration(12_400)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 05s");
    expect(formatDuration(3_720_000)).toBe("1h 02m");
  });
});

describe("secrets and backends", () => {
  test("the auth key appears only in the user-data payload", async () => {
    expect((await create()).code).toBe(0);
    const r = await create();
    const seen = (text: string) => text.includes(AUTH_KEY) || text.includes(AUTH_B64);
    // The payload the fake EC2 received holds it.
    expect(seen(inventory()[0].UserData)).toBe(true);
    // Nothing else does: config, journal, known_hosts, every recorded argument, and output.
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const file of walk(env.configDir)) expect(seen(readFileSync(file, "utf8"))).toBe(false);
    expect(seen(knownHosts())).toBe(false);
    for (const call of env.calls()) expect(seen(JSON.stringify(call.argv))).toBe(false);
    expect(seen(r.stdout + r.stderr)).toBe(false);
  });

  test("--sessions rex installs the Rex server and records rex_host", async () => {
    const r = await create(["--sessions", "rex"]);
    expect(r.code).toBe(0);
    const install = env.calls("rex").find((c) => c.argv[0] === "server");
    expect(install?.argv).toEqual([
      "server",
      "install",
      "--yes",
      "--label",
      "dev-1",
      "ssh://ubuntu@dev-1",
    ]);
    expect(hostsToml().hosts["dev-1"]).toMatchObject({ sessions: "rex", rex_host: "dev-1" });
  });

  test("without --sessions the backend is tmux and Rex is untouched", async () => {
    expect((await create()).code).toBe(0);
    expect(hostsToml().hosts["dev-1"].sessions).toBe("tmux");
    expect(env.calls("rex")).toEqual([]);
  });
});
