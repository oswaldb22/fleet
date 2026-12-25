/**
 * Fake az CLI with a small inventory of virtual machines. Every call must carry
 * --subscription, --only-show-errors and --output json. $FLEET_FAKE_DIR/az.json scripts it:
 *   { "subscriptions": { "<name or id>": { "id": "<guid>", "noLogin": true, "expired": true,
 *                                           "denied": true } },
 *     "sizes": { "Standard_X": "Arm64" | "x64" }, "images": { "<urn>": "Arm64" | "x64" },
 *     "groups": ["rg"], "nsgs": { "<nsg name>": { "inbound": [{ "name": "ssh", ... }], "denyAll": false } },
 *     "boot": { "base": "fail" | "none" | "key-rejected" | "tailscale-fail", "setup": "fail" },
 *     "agentDelay": 2, "diskLinger": 1, "hostKey": "...", "rules": [...] }
 * Unscripted subscriptions resolve to 11111111-2222-3333-4444-555555555555.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyRules,
  fakeDir,
  hostDir,
  loadState,
  readStdinSync,
  record,
  saveState,
  scenario,
} from "./common";

const argv = process.argv.slice(2);
record("az", argv);
await applyRules("az", argv);

if (argv[0] === "version") {
  console.log("2.94.0\t2.94.0\t1.1.0");
  process.exit(0);
}

const opt = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const values = (name: string) => {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < argv.length && !(argv[j] as string).startsWith("--"); j++) {
    out.push(argv[j] as string);
  }
  return out;
};
const fail = (message: string, code = 1): never => {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(code);
};
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

const subscription = opt("--subscription");
if (!subscription || opt("--output") !== "json" || !argv.includes("--only-show-errors")) {
  fail("fake az: Fleet must pass --subscription, --only-show-errors and --output json", 2);
}

const s = scenario("az");
const sub =
  ((s.subscriptions ?? {}) as Record<string, Record<string, unknown>>)[subscription as string] ??
  {};
if (sub.noLogin) fail("Please run 'az login' to setup account.");
if (sub.expired)
  fail(
    "AADSTS700082: The refresh token has expired due to inactivity. To re-authenticate, please run: az login",
  );
const subscriptionId = String(sub.id ?? "11111111-2222-3333-4444-555555555555");

const words = argv.filter(
  (a, i) => !a.startsWith("-") && argv.slice(0, i).every((b) => !b.startsWith("-")),
);
const command = words.join(" ");

if (sub.denied && command !== "account show") {
  fail(
    `(AuthorizationFailed) The client 'me@example.com' does not have authorization to perform action over scope '/subscriptions/${subscriptionId}'.`,
  );
}

const SIZES: Record<string, string> = {
  Standard_B2pls_v2: "Arm64",
  Standard_D2ps_v5: "Arm64",
  Standard_B2s: "x64",
  Standard_D2s_v5: "x64",
  ...((s.sizes ?? {}) as Record<string, string>),
};
const IMAGES: Record<string, string> = {
  "Canonical:ubuntu-24_04-lts:server-arm64:latest": "Arm64",
  "Canonical:ubuntu-24_04-lts:server:latest": "x64",
  ...((s.images ?? {}) as Record<string, string>),
};
const GROUPS = (s.groups ?? ["fleet-rg"]) as string[];
const NSGS = (s.nsgs ?? {}) as Record<
  string,
  { inbound?: Record<string, unknown>[]; denyAll?: boolean }
>;

interface Vm {
  id: string;
  name: string;
  group: string;
  subscription: string;
  location: string;
  power: string;
  deleting: boolean;
  size: string;
  image: string;
  subnet: string;
  nsg: string;
  publicIp: string | null;
  adminUser: string;
  sshKey: string;
  nsgRule: string | null;
  osDiskDelete: string | null;
  nicDelete: string | null;
  tags: Record<string, string>;
  userData: string;
  diskId: string;
  diskGib: number;
  showCount: number;
  consoleCount: number;
}
interface Disk {
  id: string;
  subscription: string;
  size: number;
  state: string;
  vm: string;
  lingering: number;
}

const inventoryFile = () => join(fakeDir(), "az", "inventory.json");
function loadInventory(): { vms: Vm[]; disks: Disk[] } {
  return loadState(inventoryFile(), { vms: [] as Vm[], disks: [] as Disk[] });
}
const notFound = (what: string) =>
  fail(`(ResourceNotFound) The Resource '${what}' under resource group was not found.`, 3);

/** One step of a transitional state per show, as Azure reports them. */
function advance(vm: Vm, inv: { vms: Vm[]; disks: Disk[] }) {
  if (vm.deleting) {
    inv.vms = inv.vms.filter((v) => v.id !== vm.id);
    for (const d of inv.disks)
      if (d.vm === vm.id && vm.osDiskDelete === "Delete") d.state = "deleting";
    return false;
  }
  if (vm.power === "starting" && vm.showCount > 1) vm.power = "running";
  else if (vm.power === "deallocating") vm.power = "deallocated";
  return true;
}

function view(vm: Vm) {
  const [publisher, offer, sku, version] = vm.image.split(":");
  return {
    id: vm.id,
    name: vm.name,
    resourceGroup: vm.group,
    location: vm.location,
    provisioningState: vm.deleting ? "Deleting" : "Succeeded",
    powerState: `VM ${vm.power}`,
    tags: vm.tags,
    hardwareProfile: { vmSize: vm.size },
    storageProfile: {
      imageReference: { publisher, offer, sku, version },
      osDisk: { managedDisk: { id: vm.diskId }, deleteOption: vm.osDiskDelete },
    },
    publicIps: vm.publicIp ?? "",
    privateIps: "10.0.0.4",
  };
}

function boot(userData: string) {
  const name = userData.match(/^# fleet-hostname: (\S+)$/m)?.[1];
  const user = userData.match(/^# fleet-ssh-user: (\S+)$/m)?.[1];
  const setup = userData.match(/^# fleet-setup: (\S+)$/m)?.[1] === "yes";
  if (!name || !user) return;
  const b = (s.boot ?? {}) as { base?: string; setup?: "fail" };
  const dir = join(hostDir(`${user}@${name}`), "home", ".fleet", "boot");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (b.base === "none" || b.base === "key-rejected" || b.base === "tailscale-fail") return;
  writeFileSync(join(dir, b.base === "fail" ? "base-failed" : "base-done"), "");
  if (b.base === "fail") return;
  if (setup) writeFileSync(join(dir, b.setup === "fail" ? "setup-failed" : "setup-done"), "");
}

function findVm(inv: { vms: Vm[] }, id: string | undefined) {
  return inv.vms.find(
    (v) => v.id.toLowerCase() === String(id).toLowerCase() && v.subscription === subscriptionId,
  );
}

switch (command) {
  case "account show":
    out({
      id: subscriptionId,
      name: subscription,
      tenantId: "99999999-8888-7777-6666-555555555555",
      user: { name: "me@example.com", type: "user" },
      state: "Enabled",
    });
    break;
  case "group show": {
    const name = opt("--name") as string;
    if (!GROUPS.includes(name))
      fail(`(ResourceGroupNotFound) Resource group '${name}' could not be found.`, 3);
    out({
      name,
      location: "westeurope",
      id: `/subscriptions/${subscriptionId}/resourceGroups/${name}`,
    });
    break;
  }
  case "vm list-skus": {
    const size = opt("--size") as string;
    out(
      Object.entries(SIZES)
        .filter(([name]) => name.toLowerCase().includes(size.toLowerCase()))
        .map(([name, arch]) => ({
          name,
          resourceType: "virtualMachines",
          locations: [opt("--location")],
          capabilities: [
            { name: "vCPUs", value: "2" },
            { name: "CpuArchitectureType", value: arch },
          ],
          restrictions: [],
        })),
    );
    break;
  }
  case "vm image show": {
    const urn = opt("--urn") as string;
    const arch = IMAGES[urn];
    if (!arch) fail(`(NotFound) Artifact: VMImage was not found for '${urn}'.`, 3);
    out({
      architecture: arch,
      name: "24.04.202611010",
      location: opt("--location"),
      id: `/Subscriptions/${subscriptionId}/Providers/Microsoft.Compute/Locations/${opt("--location")}/Publishers/x`,
    });
    break;
  }
  case "network vnet subnet show": {
    const id = opt("--ids") as string;
    if (/\/subnets\/missing$/.test(id)) notFound(id);
    out({ id, name: id.split("/").pop(), addressPrefix: "10.0.0.0/24" });
    break;
  }
  case "network nsg show": {
    const id = opt("--ids") as string;
    const name = id.split("/").pop() as string;
    if (name === "missing") notFound(id);
    out({
      id,
      name,
      securityRules: [
        ...(NSGS[name]?.inbound ?? []).map((r) => ({
          direction: "Inbound",
          access: "Allow",
          protocol: "Tcp",
          destinationPortRange: "22",
          sourceAddressPrefix: "*",
          ...r,
        })),
        ...(NSGS[name]?.denyAll === false
          ? []
          : [
              {
                name: "deny-all-inbound",
                direction: "Inbound",
                access: "Deny",
                priority: 4096,
                protocol: "*",
                sourceAddressPrefix: "*",
                sourcePortRange: "*",
                destinationAddressPrefix: "*",
                destinationPortRange: "*",
              },
            ]),
      ],
      defaultSecurityRules: [{ name: "AllowVnetInBound", direction: "Inbound", access: "Allow" }],
    });
    break;
  }
  case "resource list": {
    const [key, value] = (opt("--tag") ?? "").split("=");
    const inv = loadInventory();
    out(
      inv.vms
        .filter((v) => v.subscription === subscriptionId && v.tags[key as string] === value)
        .map((v) => ({
          id: v.id,
          name: v.name,
          location: v.location,
          tags: v.tags,
          type: "Microsoft.Compute/virtualMachines",
        })),
    );
    break;
  }
  case "vm create":
    createVm();
    break;
  case "vm show": {
    const inv = loadInventory();
    const vm = findVm(inv, opt("--ids"));
    if (!vm) notFound(String(opt("--ids")));
    const found = vm as Vm;
    found.showCount++;
    const alive = advance(found, inv);
    saveState(inventoryFile(), inv);
    if (!alive) notFound(found.id);
    out(view(found));
    break;
  }
  case "vm start":
  case "vm deallocate":
  case "vm delete": {
    if (!argv.includes("--no-wait")) fail("fake az: Fleet must pass --no-wait", 2);
    if (command === "vm delete" && !argv.includes("--yes")) fail("fake az: delete needs --yes", 2);
    const inv = loadInventory();
    const vm = findVm(inv, opt("--ids"));
    if (!vm) notFound(String(opt("--ids")));
    const found = vm as Vm;
    if (command === "vm start" && found.power !== "running") {
      found.power = "starting";
      found.showCount = 1;
    } else if (command === "vm deallocate" && found.power !== "deallocated") {
      found.power = "deallocating";
    } else if (command === "vm delete") {
      found.deleting = true;
    }
    saveState(inventoryFile(), inv);
    break;
  }
  case "disk show": {
    const inv = loadInventory();
    const d = inv.disks.find((x) => x.id === opt("--ids") && x.subscription === subscriptionId);
    if (d?.state === "deleting") {
      if (d.lingering > 0) d.lingering--;
      else d.state = "deleted";
    }
    saveState(inventoryFile(), inv);
    if (!d || d.state === "deleted") notFound(String(opt("--ids")));
    out({ id: d?.id, diskSizeGB: d?.size, diskState: d?.state });
    break;
  }
  case "vm run-command invoke":
    runCommand();
    break;
  default:
    fail(`fake az: unsupported call ${argv.join(" ")}`, 2);
}

function createVm() {
  const name = opt("--name") as string;
  const group = opt("--resource-group") as string;
  if (!GROUPS.includes(group))
    fail(`(ResourceGroupNotFound) Resource group '${group}' could not be found.`, 3);
  const custom = opt("--custom-data") ?? "";
  const userData = custom === "/dev/stdin" ? readStdinSync() : custom;
  const id = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Compute/virtualMachines/${name}`;
  const inv = loadInventory();
  const prior = findVm(inv, id);
  if (prior) {
    out(view(prior));
    return;
  }
  const tags = Object.fromEntries(
    values("--tags").map((t) => {
      const i = t.indexOf("=");
      return [t.slice(0, i), t.slice(i + 1)];
    }),
  );
  const diskId = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Compute/disks/${name}_OsDisk_1`;
  const diskGib = Number(opt("--os-disk-size-gb") ?? 30);
  const publicIpAt = argv.indexOf("--public-ip-address");
  const vm: Vm = {
    id,
    name,
    group,
    subscription: subscriptionId,
    location: opt("--location") ?? "",
    power: "starting",
    deleting: false,
    size: opt("--size") ?? "",
    image: opt("--image") ?? "",
    subnet: opt("--subnet") ?? "",
    nsg: opt("--nsg") ?? "",
    publicIp: publicIpAt < 0 ? "20.0.0.1" : argv[publicIpAt + 1] || null,
    adminUser: opt("--admin-username") ?? "",
    sshKey: opt("--ssh-key-values") ?? "",
    nsgRule: opt("--nsg-rule") ?? null,
    osDiskDelete: opt("--os-disk-delete-option") ?? null,
    nicDelete: opt("--nic-delete-option") ?? null,
    tags,
    userData,
    diskId,
    diskGib,
    showCount: 0,
    consoleCount: 0,
  };
  inv.vms.push(vm);
  inv.disks.push({
    id: diskId,
    subscription: subscriptionId,
    size: diskGib,
    state: "Attached",
    vm: id,
    lingering: Number(s.diskLinger ?? 0),
  });
  saveState(inventoryFile(), inv);
  boot(userData);
  out({
    id,
    location: vm.location,
    powerState: "VM running",
    resourceGroup: group,
    privateIpAddress: "10.0.0.4",
    publicIpAddress: "",
  });
}

function runCommand() {
  const inv = loadInventory();
  const vm = findVm(inv, opt("--ids"));
  if (!vm) notFound(String(opt("--ids")));
  const found = vm as Vm;
  if (opt("--command-id") !== "RunShellScript") fail("fake az: unexpected command id", 2);
  found.consoleCount++;
  saveState(inventoryFile(), inv);
  if (found.consoleCount <= Number(s.agentDelay ?? 0)) {
    fail("(OperationNotAllowed) The VM agent is not ready. Retry after the agent reports ready.");
  }
  const key = String(
    s.hostKey ?? "AAAAC3NzaC1lZDI1NTE5AAAAIFleetFakeHostKeyFleetFakeHostKeyFleetFakeHo",
  );
  const base = ((s.boot ?? {}) as { base?: string }).base;
  const marker =
    base === "key-rejected"
      ? "tailscale-key-rejected"
      : base === "tailscale-fail"
        ? "tailscale-failed"
        : base === "fail"
          ? "base-failed line 37"
          : base === "none"
            ? ""
            : "base-done";
  const stdout = `-----BEGIN SSH HOST KEY KEYS-----\necdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYFake root@${found.name}\nssh-ed25519 ${key} root@${found.name}\n-----END SSH HOST KEY KEYS-----\n${marker ? `fleet-boot:${marker}\n` : ""}`;
  out({
    value: [
      {
        code: "ProvisioningState/succeeded",
        level: "Info",
        displayStatus: "Provisioning succeeded",
        message: `Enable succeeded: \n[stdout]\n${stdout}\n[stderr]\n`,
      },
    ],
  });
}
