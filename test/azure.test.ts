import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const SUB = "11111111-2222-3333-4444-555555555555";
const NET = `/subscriptions/${SUB}/resourceGroups/net-rg/providers/Microsoft.Network`;
const SUBNET = `${NET}/virtualNetworks/fleet-vnet/subnets/private`;
const NSG = `${NET}/networkSecurityGroups/fleet-no-inbound`;
const VM_ID = `/subscriptions/${SUB}/resourceGroups/fleet-rg/providers/Microsoft.Compute/virtualMachines/dev-1`;
const AUTH_KEY = "tskey-auth-azure-test";

const run = (args: string[], extra: Record<string, string> = {}) =>
  env.run(args, { env: { ...FAST, ...extra } });
const inventoryFile = () => join(env.fakeDir, "az", "inventory.json");
const inventory = () =>
  JSON.parse(readFileSync(inventoryFile(), "utf8")) as { vms: any[]; disks: any[] };
const hosts = () =>
  (Bun.TOML.parse(readFileSync(join(env.configDir, "hosts.toml"), "utf8")) as any).hosts ?? {};
const azCalls = () => env.calls("az").map((c) => c.argv.slice(0, 2).join(" "));

function presetToml(overrides: Record<string, string | number> = {}) {
  const fields: Record<string, string | number> = {
    region: "westeurope",
    resource_group: "fleet-rg",
    instance_type: "Standard_B2pls_v2",
    image: "Canonical:ubuntu-24_04-lts:server-arm64:latest",
    subnet: SUBNET,
    security_group: NSG,
    disk_gib: 64,
    ssh_user: "ubuntu",
    ssh_public_key: "~/.ssh/id_ed25519.pub",
    ...overrides,
  };
  const lines = Object.entries(fields).map(
    ([k, v]) => `${k} = ${typeof v === "number" ? v : JSON.stringify(v)}`,
  );
  return `schema_version = 1\n[azure]\n${lines.join("\n")}\n`;
}

async function addPreset(name: string, overrides: Record<string, string | number> = {}) {
  const file = join(env.home, `${name}.toml`);
  writeFileSync(file, presetToml(overrides));
  return run(["preset", "create", name, "--from-file", file, "--json"]);
}

const create = (extra: string[] = []) =>
  run(["create", "dev-1", "--preset", "small", "--tailscale-auth-key-file", keyFile, ...extra]);

beforeEach(async () => {
  env = new FleetEnv();
  mkdirSync(join(env.home, ".ssh"), { recursive: true });
  writeFileSync(join(env.home, ".ssh", "id_ed25519.pub"), `${PUBKEY}\n`);
  keyFile = join(env.home, "ts-key");
  writeFileSync(keyFile, `${AUTH_KEY}\n`);
  const added = await run([
    "account",
    "add",
    "cloud",
    "--provider",
    "azure",
    "--profile",
    "dev-subscription",
    "--json",
  ]);
  expect(added.code).toBe(0);
  expect(added.json.data).toMatchObject({ provider: "azure", accountId: SUB, default: true });
  expect((await addPreset("small")).code).toBe(0);
});
afterEach(() => env.cleanup());

describe("azure accounts and presets", () => {
  test("the account records the subscription ID and says what it is", async () => {
    const r = await run(["account", "add", "other", "--provider", "azure", "--profile", SUB]);
    expect(r.stdout).toContain(`Added account other (azure subscription ${SUB}, account ${SUB})`);
    const unknown = await run(["account", "add", "x", "--provider", "gcp", "--profile", "p"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("--provider aws or --provider azure");
  });

  test("a preset file with an [azure] table is stored and shown under azure", async () => {
    const shown = await run(["preset", "show", "small", "--json"]);
    expect(shown.json.data.azure).toMatchObject({ resource_group: "fleet-rg", disk_gib: 64 });
    expect(shown.json.data.aws).toBeUndefined();
    const text = await run(["preset", "show", "small"]);
    expect(text.stdout).toContain("resource_group  fleet-rg");
    const stored = readFileSync(join(env.configDir, "presets", "small.toml"), "utf8");
    expect(stored).toContain("[azure]");
  });

  test("a malformed azure field names the field", async () => {
    const r = await addPreset("bad", { subnet: "subnet-0123456789abcdef0" });
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("preset_invalid");
    expect(r.json.error.details.field).toBe("azure.subnet");
  });

  test("an aws account refuses an azure preset", async () => {
    expect(
      (await run(["account", "add", "work", "--provider", "aws", "--profile", "work-dev"])).code,
    ).toBe(0);
    const r = await run([
      "create",
      "dev-1",
      "--preset",
      "small",
      "--account",
      "work",
      "--dry-run",
      "--json",
    ]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("preset_provider_mismatch");
    expect(env.calls("aws").filter((c) => c.argv[0] === "ec2")).toEqual([]);
  });

  test("doctor reports az once an azure account exists", async () => {
    const r = await run(["doctor", "--json"]);
    expect(r.json.data.tools.map((t: any) => t.program)).toContain("az");
  });
});

describe("azure create --dry-run", () => {
  test("every check passes and nothing is created", async () => {
    const r = await run(["create", "dev-1", "--preset", "small", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    const plan = r.json.data;
    expect(plan.account).toEqual({
      alias: "cloud",
      provider: "azure",
      profile: "dev-subscription",
      accountId: SUB,
    });
    expect(plan.resourceGroup).toBe("fleet-rg");
    expect(plan.instanceType).toEqual({ type: "Standard_B2pls_v2", architecture: "arm64" });
    expect(plan.image.architecture).toBe("arm64");
    expect(plan.instance).toEqual({
      publicAddress: null,
      managedIdentity: null,
      passwordLogin: false,
    });
    expect(plan.checks.map((c: any) => [c.id, c.status]).sort()).toEqual(
      [
        ["architecture", "passed"],
        ["identity", "passed"],
        ["image", "passed"],
        ["instance_type", "passed"],
        ["resource_group", "passed"],
        ["security_group", "passed"],
        ["ssh_public_key", "passed"],
        ["subnet", "passed"],
      ].sort(),
    );
    expect(azCalls()).not.toContain("vm create");
    const text = await run(["create", "dev-1", "--preset", "small", "--dry-run"]);
    expect(text.stdout).toContain("resource group  fleet-rg");
    expect(text.stdout).toContain("no public address, no managed identity, SSH key login only");
    expect(text.stdout).toContain("none once fleet stop has deallocated it");
  });

  test("a network security group with an inbound allow rule is refused", async () => {
    env.scenario("az", { nsgs: { "fleet-no-inbound": { inbound: [{ name: "ssh" }] } } });
    const r = await run(["create", "dev-1", "--preset", "small", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("security_group_has_inbound");
    expect(r.json.error.message).toContain("ssh: tcp ports 22 from *");
  });

  test("a group that only relies on Azure's defaults is refused, with the rule to add", async () => {
    env.scenario("az", { nsgs: { "fleet-no-inbound": { denyAll: false } } });
    const r = await run(["create", "dev-1", "--preset", "small", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("security_group_allows_vnet");
    expect(r.json.error.details.remedy).toContain(
      "az network nsg rule create --resource-group net-rg --nsg-name fleet-no-inbound --name deny-all-inbound",
    );
    expect(azCalls()).not.toContain("vm create");
  });

  test("an x64 image on an Arm size is an architecture mismatch", async () => {
    expect(
      (await addPreset("mixed", { image: "Canonical:ubuntu-24_04-lts:server:latest" })).code,
    ).toBe(0);
    const r = await run(["create", "dev-1", "--preset", "mixed", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("architecture_mismatch");
  });

  test("a missing resource group and an unknown size fail their checks", async () => {
    expect(
      (await addPreset("nowhere", { resource_group: "gone", instance_type: "Standard_Nope1" }))
        .code,
    ).toBe(0);
    const r = await run(["create", "dev-1", "--preset", "nowhere", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.failed.sort()).toEqual(["instance_type", "resource_group"]);
  });

  test("an expired login exits 5 with the login command", async () => {
    env.scenario("az", { subscriptions: { "dev-subscription": { expired: true } } });
    const r = await run(["create", "dev-1", "--preset", "small", "--dry-run", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("azure_login_expired");
    expect(r.json.error.details.remedy).toContain("az login");
  });

  test("no login leaves the checks unresolved and still returns the plan", async () => {
    env.scenario("az", { subscriptions: { "dev-subscription": { noLogin: true } } });
    const r = await run(["create", "dev-1", "--preset", "small", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.checks.find((c: any) => c.id === "identity").status).toBe("unresolved");
  });
});

describe("azure create", () => {
  test("creates one machine with no public address and binds it ready", async () => {
    const r = await create(["--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("host_verification_required");
    const done = await create();
    expect(done.code).toBe(0);
    expect(done.stderr).toContain("(from the Azure VM agent)");
    expect(hosts()["dev-1"]).toMatchObject({
      provider: "azure",
      ownership: "created",
      account: "cloud",
      region: "westeurope",
      resource_id: VM_ID,
      ssh_target: "ubuntu@dev-1",
      state: "ready",
    });
    const { vms } = inventory();
    expect(vms).toHaveLength(1);
    expect(vms[0]).toMatchObject({
      group: "fleet-rg",
      location: "westeurope",
      size: "Standard_B2pls_v2",
      subnet: SUBNET,
      nsg: NSG,
      nsgRule: "NONE",
      publicIp: null,
      adminUser: "ubuntu",
      sshKey: PUBKEY,
      osDiskDelete: "Delete",
      nicDelete: "Delete",
      diskGib: 64,
    });
    expect(vms[0].tags).toMatchObject({ "fleet:owner": "fleet", "fleet:name": "dev-1" });
    expect(vms[0].userData).toContain("# fleet-hostname: dev-1");
    const known = readFileSync(join(env.home, ".ssh", "known_hosts"), "utf8");
    expect(known).toContain("dev-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFleetFakeHostKey");
  });

  test("the auth key travels on stdin and never in an argument", async () => {
    expect((await create()).code).toBe(0);
    const made = env.calls("az").find((c) => c.argv.slice(0, 2).join(" ") === "vm create");
    expect(made?.argv[made.argv.indexOf("--custom-data") + 1]).toBe("/dev/stdin");
    for (const call of env.calls()) expect(call.argv.join(" ")).not.toContain(AUTH_KEY);
  });

  test("a second identical create reports the machine and makes no other", async () => {
    expect((await create()).code).toBe(0);
    env.clearCalls();
    const again = await create(["--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data.created).toBe(false);
    expect(azCalls()).not.toContain("vm create");
    expect(inventory().vms).toHaveLength(1);
  });

  test("waits for the VM agent before it reads the host keys", async () => {
    env.scenario("az", { agentDelay: 2 });
    const r = await create();
    expect(r.code).toBe(0);
    expect(env.calls("az").filter((c) => c.argv[1] === "run-command").length).toBeGreaterThan(2);
  });

  test("a rejected auth key deletes the machine it made", async () => {
    env.scenario("az", { boot: { base: "key-rejected" } });
    const r = await create();
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("Tailscale rejected the auth key");
    expect(inventory().vms).toHaveLength(0);
    expect(hosts()["dev-1"]).toBeUndefined();
  });
});

describe("azure lifecycle", () => {
  beforeEach(async () => {
    expect((await create()).code).toBe(0);
    env.clearCalls();
  });

  test("list shows the provider, account and state", async () => {
    const r = await run(["list", "--json"]);
    expect(r.json.data.hosts[0]).toMatchObject({
      name: "dev-1",
      provider: "azure",
      account: "cloud",
      state: "running",
      lifecycle: "ready",
    });
  });

  test("stop deallocates, start starts, and a repeat changes nothing", async () => {
    const stopped = await run(["stop", "dev-1", "--json"]);
    expect(stopped.code).toBe(0);
    expect(stopped.json.data).toMatchObject({ providerState: "stopped", changed: true });
    expect(azCalls()).toContain("vm deallocate");
    expect(inventory().vms[0].power).toBe("deallocated");
    env.clearCalls();
    expect((await run(["stop", "dev-1", "--json"])).json.data.changed).toBe(false);
    expect(azCalls()).not.toContain("vm deallocate");
    const started = await run(["start", "dev-1", "--json"]);
    expect(started.code).toBe(0);
    expect(started.json.data).toMatchObject({
      providerState: "running",
      changed: true,
      ready: true,
    });
    expect(inventory().vms[0].power).toBe("running");
  });

  test("open on a deallocated machine refuses without --start", async () => {
    expect((await run(["stop", "dev-1", "--json"])).code).toBe(0);
    const r = await run(["open", "dev-1", "--session", "work", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("host_stopped");
  });

  test("destroy removes the machine, waits for its disk and forgets the binding", async () => {
    env.scenario("az", { diskLinger: 2 });
    const refused = await run(["destroy", "dev-1", "--json"]);
    expect(refused.code).toBe(4);
    const r = await run(["destroy", "dev-1", "--confirm", "dev-1", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ instanceId: VM_ID, accountId: SUB, region: "westeurope" });
    expect(r.json.data.volumeId).toContain("/disks/dev-1_OsDisk_1");
    expect(inventory().vms).toHaveLength(0);
    expect(inventory().disks[0].state).toBe("deleted");
    expect(hosts()["dev-1"]).toBeUndefined();
    const del = env.calls("az").find((c) => c.argv.slice(0, 2).join(" ") === "vm delete");
    expect(del?.argv).toContain("--yes");
  });

  test("remove keeps the machine and says it still bills in Azure", async () => {
    const r = await run(["remove", "dev-1", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Still in Azure and billing");
    expect(inventory().vms).toHaveLength(1);
    const back = await run([
      "add",
      "dev-1",
      "--account",
      "cloud",
      "--id",
      VM_ID,
      "--region",
      "westeurope",
      "--ssh",
      "ubuntu@dev-1",
      "--json",
    ]);
    expect(back.code).toBe(0);
    expect(back.json.data.ownership).toBe("created");
    expect(hosts()["dev-1"]).toMatchObject({ provider: "azure", resource_id: VM_ID });
  });

  test("an import refuses an ID that is not a virtual machine's", async () => {
    const r = await run([
      "add",
      "dev-2",
      "--account",
      "cloud",
      "--id",
      "i-0123456789abcdef0",
      "--region",
      "westeurope",
      "--ssh",
      "ubuntu@dev-2",
      "--json",
    ]);
    expect(r.code).toBe(2);
    expect(r.json.error.message).toContain("is not a virtual machine's resource ID");
  });

  test("doctor names a deallocated machine before trying SSH", async () => {
    expect((await run(["stop", "dev-1", "--json"])).code).toBe(0);
    const r = await run(["doctor", "dev-1", "--json"]);
    expect(JSON.stringify(r.json)).toContain("host_stopped");
  });

  test("preset save from an azure machine is unsupported", async () => {
    const r = await run(["preset", "save", "copy", "--from", "dev-1", "--json"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("preset_save_unsupported");
  });
});
