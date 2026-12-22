/**
 * Fake aws CLI with a small EC2 inventory. Every call must carry --profile, --region and
 * --output json. $FLEET_FAKE_DIR/aws.json scripts it:
 *   { "profiles": { "<name>": { "account": "123456789012", "expired": "sso" | "login",
 *                               "noCredentials": true, "denied": true } },
 *     "images": { "ami-…": { "arch": "arm64", "name": "…", "regions": ["eu-west-3"] } },
 *     "securityGroups": { "sg-…": { "inbound": [{ "IpProtocol": "tcp", "FromPort": 22, … }] } },
 *     "rules": [...] }
 * Unscripted profiles resolve to account 123456789012.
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

type ProfileScript = { configured?: string[]; profiles?: Record<string, unknown> };

function configuredProfileNames(script: ProfileScript): string[] {
  if (script.configured) return script.configured;
  const scripted = Object.keys(script.profiles ?? {});
  return scripted.length > 0 ? scripted : ["work-dev", "personal"];
}

const argv = process.argv.slice(2);
record("aws", argv);
await applyRules("aws", argv);

if (argv[0] === "--version") {
  console.log("aws-cli/2.42.7 Python/3.13.7 Darwin/25.0.0 source/arm64 (fake)");
  process.exit(0);
}

if (argv[0] === "configure" && argv[1] === "list-profiles") {
  const names = configuredProfileNames(scenario("aws") as ProfileScript);
  if (names.length > 0) console.log(names.join("\n"));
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
const fail = (message: string, code = 254): never => {
  process.stderr.write(`\n${message}\n`);
  process.exit(code);
};

const profile = opt("--profile");
const region = opt("--region");
if (!profile || !region || opt("--output") !== "json") {
  fail("fake aws: Fleet must pass --profile, --region and --output json", 252);
}

const s = scenario("aws");
const p = ((s.profiles ?? {}) as Record<string, Record<string, unknown>>)[profile as string] ?? {};
if (p.noCredentials)
  fail(
    'Unable to locate credentials. You can configure credentials by running "aws configure".',
    253,
  );
if (p.expired === "sso") {
  fail(`Error when retrieving token from sso: Token has expired and refresh failed`, 255);
}
if (p.expired) {
  fail(
    `Your session has expired. Please reauthenticate using 'aws login --profile ${profile}'.`,
    255,
  );
}
const account = String(p.account ?? "123456789012");

const DEFAULT_IMAGES: Record<string, { arch: string; name: string; regions?: string[] }> = {
  "ami-0a1b2c3d4e5f60001": {
    arch: "arm64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-20260901",
  },
  "ami-0a1b2c3d4e5f60002": {
    arch: "arm64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-jammy-22.04-arm64-server-20261115",
  },
  "ami-0a1b2c3d4e5f60003": {
    arch: "arm64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-plucky-25.04-arm64-server-20261120",
  },
  "ami-0f9e8d7c6b5a40001": {
    arch: "x86_64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20260901",
  },
  "ami-0f9e8d7c6b5a40002": {
    arch: "x86_64",
    name: "ubuntu-minimal/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-minimal-20261201",
  },
  "ami-0a1b2c3d4e5f60718": {
    arch: "arm64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-20261101",
  },
  "ami-0f9e8d7c6b5a40312": {
    arch: "x86_64",
    name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20261101",
  },
};
const images = { ...DEFAULT_IMAGES, ...((s.images ?? {}) as typeof DEFAULT_IMAGES) };
const ARCH: Record<string, string> = {
  t4g: "arm64",
  m7g: "arm64",
  c7g: "arm64",
  t3: "x86_64",
  m7i: "x86_64",
  c7i: "x86_64",
};
type ScriptedGroups = Record<string, { inbound?: unknown[]; name?: string; vpc?: string }>;
type ScriptedSubnets = Record<string, { name?: string; zone?: string; vpc?: string }>;
const groups = (s.securityGroups ?? {}) as ScriptedGroups;
const DEFAULT_VPC = "vpc-0123456789abcdef0";
const listedGroups: ScriptedGroups = { "sg-0123456789abcdef0": {}, ...groups };
const subnets = (s.subnets ?? {
  "subnet-0123456789abcdef0": { name: "fleet-private" },
}) as ScriptedSubnets;
const filters = () =>
  Object.fromEntries(
    values("--filters").map((f) => {
      const [name, vals] = f.replace(/^Name=/, "").split(",Values=");
      return [name as string, (vals ?? "").split(",")];
    }),
  ) as Record<string, string[] | undefined>;
const glob = (pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

const service = argv[0];
const op = argv[1];
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

if (p.denied && service === "ec2") {
  fail(
    `An error occurred (UnauthorizedOperation) when calling the ${op} operation: You are not authorized to perform this operation.`,
  );
}

switch (`${service} ${op}`) {
  case "sts get-caller-identity":
    out({
      UserId: "AROAFAKE:fleet",
      Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/Dev/fleet`,
    });
    break;
  case "ec2 describe-images": {
    const f = filters();
    const ids = argv.includes("--image-ids")
      ? values("--image-ids")
      : Object.entries(images)
          .filter(([, img]) => !img.regions || img.regions.includes(region as string))
          .filter(([, img]) => !f.architecture || f.architecture.includes(img.arch))
          .filter(([, img]) => !f.name || f.name.some((n) => glob(n).test(img.name)))
          .map(([id]) => id);
    const found = ids.map((id) => {
      const img = images[id];
      if (!img || (img.regions && !img.regions.includes(region as string))) {
        fail(
          `An error occurred (InvalidAMIID.NotFound) when calling the DescribeImages operation: The image id '[${id}]' does not exist`,
        );
      }
      return {
        ImageId: id,
        Architecture: img?.arch,
        Name: img?.name,
        State: "available",
        RootDeviceName: "/dev/sda1",
      };
    });
    out({ Images: found });
    break;
  }
  case "ec2 describe-instance-types": {
    const types = values("--instance-types");
    out({
      InstanceTypes: types.map((t) => {
        const arch = ARCH[t.split(".")[0] ?? ""];
        if (!arch)
          fail(
            `An error occurred (InvalidInstanceType) when calling the DescribeInstanceTypes operation: The following supplied instance types do not exist: [${t}]`,
          );
        return { InstanceType: t, ProcessorInfo: { SupportedArchitectures: [arch] } };
      }),
    });
    break;
  }
  case "ec2 describe-subnets": {
    const ids = argv.includes("--subnet-ids") ? values("--subnet-ids") : Object.keys(subnets);
    out({
      Subnets: ids.map((id) => ({
        SubnetId: id,
        VpcId: subnets[id]?.vpc ?? DEFAULT_VPC,
        AvailabilityZone: subnets[id]?.zone ?? `${region}a`,
        ...(subnets[id]?.name ? { Tags: [{ Key: "Name", Value: subnets[id]?.name }] } : {}),
      })),
    });
    break;
  }
  case "ec2 describe-security-groups": {
    const ids = argv.includes("--group-ids") ? values("--group-ids") : Object.keys(listedGroups);
    out({
      SecurityGroups: ids.map((id) => ({
        GroupId: id,
        GroupName: groups[id]?.name ?? "fleet-no-inbound",
        VpcId: groups[id]?.vpc ?? DEFAULT_VPC,
        IpPermissions: groups[id]?.inbound ?? [],
      })),
    });
    break;
  }
  case "ec2 run-instances":
    runInstances();
    break;
  case "ec2 describe-instances":
    describeInstances();
    break;
  case "ec2 get-console-output":
    consoleOutput();
    break;
  case "ec2 start-instances":
    transition("start");
    break;
  case "ec2 stop-instances":
    transition("stop");
    break;
  case "ec2 terminate-instances":
    transition("terminate");
    break;
  case "ec2 describe-volumes":
    describeVolumes();
    break;
  default:
    fail(`fake aws: unsupported call ${argv.join(" ")}`, 252);
}

// ---- EC2 inventory -------------------------------------------------------------------

interface Instance {
  InstanceId: string;
  ClientToken: string;
  Account: string;
  Region: string;
  State: string;
  ImageId: string;
  InstanceType: string;
  SubnetId: string;
  SecurityGroupIds: string[];
  BlockDeviceMappings: unknown;
  MetadataOptions: string;
  KeyName: string | null;
  IamInstanceProfile: string | null;
  Tags: { Key: string; Value: string }[];
  UserData: string;
  describeCount: number;
  consoleCount: number;
  LaunchTime: string;
  VolumeId: string;
  VolumeSize: number;
}

interface Volume {
  VolumeId: string;
  Account: string;
  Region: string;
  Size: number;
  State: string;
  InstanceId: string;
  DeleteOnTermination: boolean;
  lingering: number;
}

function inventoryFile() {
  return join(fakeDir(), "aws", "inventory.json");
}
function loadInventory(): { instances: Instance[]; volumes: Volume[] } {
  const inv = loadState(inventoryFile(), { instances: [] as Instance[], volumes: [] as Volume[] });
  inv.volumes ??= [];
  return inv;
}

function runInstances() {
  const token = opt("--client-token") ?? "";
  const userDataArg = opt("--user-data") ?? "";
  const userData = userDataArg === "file:///dev/stdin" ? readStdinSync() : userDataArg;
  const tagSpecs = JSON.parse(opt("--tag-specifications") ?? "[]") as {
    ResourceType: string;
    Tags: Instance["Tags"];
  }[];
  const params = {
    ImageId: opt("--image-id") ?? "",
    InstanceType: opt("--instance-type") ?? "",
    SubnetId: opt("--subnet-id") ?? "",
    SecurityGroupIds: values("--security-group-ids"),
    BlockDeviceMappings: JSON.parse(opt("--block-device-mappings") ?? "null"),
    MetadataOptions: opt("--metadata-options") ?? "",
    KeyName: opt("--key-name") ?? null,
    IamInstanceProfile: opt("--iam-instance-profile") ?? null,
    Tags: tagSpecs.find((t) => t.ResourceType === "instance")?.Tags ?? [],
  };
  const inv = loadInventory();
  const prior = token
    ? inv.instances.find((i) => i.ClientToken === token && i.Account === account)
    : undefined;
  if (prior) {
    if (prior.ImageId !== params.ImageId || prior.InstanceType !== params.InstanceType) {
      fail(
        "An error occurred (IdempotentParameterMismatch) when calling the RunInstances operation: client token reused with different parameters",
      );
    }
    out({ Instances: [view(prior)] });
    return;
  }
  const id = `i-${crypto.randomUUID().replaceAll("-", "").slice(0, 17)}`;
  const mapping =
    (
      params.BlockDeviceMappings as
        | { Ebs?: { VolumeSize?: number; DeleteOnTermination?: boolean } }[]
        | null
    )?.[0]?.Ebs ?? {};
  const volumeId = `vol-${crypto.randomUUID().replaceAll("-", "").slice(0, 17)}`;
  inv.volumes.push({
    VolumeId: volumeId,
    Account: account,
    Region: region as string,
    Size: mapping.VolumeSize ?? 8,
    State: "in-use",
    InstanceId: id,
    DeleteOnTermination: mapping.DeleteOnTermination ?? true,
    lingering: Number(s.volumeLinger ?? 0),
  });
  const instance: Instance = {
    InstanceId: id,
    ClientToken: token,
    Account: account,
    Region: region as string,
    State: "pending",
    ...params,
    UserData: userData,
    describeCount: 0,
    consoleCount: 0,
    LaunchTime: new Date(Date.now() - 3_600_000).toISOString(),
    VolumeId: volumeId,
    VolumeSize: mapping.VolumeSize ?? 8,
  };
  inv.instances.push(instance);
  saveState(inventoryFile(), inv);
  boot(userData);
  out({ Instances: [view(instance)] });
}

/** Simulate cloud-init's progress markers in the fake remote host's home. */
function boot(userData: string) {
  const name = userData.match(/^# fleet-hostname: (\S+)$/m)?.[1];
  const user = userData.match(/^# fleet-ssh-user: (\S+)$/m)?.[1];
  const setup = userData.match(/^# fleet-setup: (\S+)$/m)?.[1] === "yes";
  if (!name || !user) return;
  const b = (s.boot ?? {}) as {
    base?: "fail" | "none" | "key-rejected" | "tailscale-fail";
    setup?: "fail";
  };
  const dir = join(hostDir(`${user}@${name}`), "home", ".fleet", "boot");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (b.base === "none" || b.base === "key-rejected" || b.base === "tailscale-fail") return;
  writeFileSync(join(dir, b.base === "fail" ? "base-failed" : "base-done"), "");
  if (b.base === "fail") return;
  if (setup) writeFileSync(join(dir, b.setup === "fail" ? "setup-failed" : "setup-done"), "");
}

function view(i: Instance, hideTags = false) {
  return {
    InstanceId: i.InstanceId,
    ImageId: i.ImageId,
    InstanceType: i.InstanceType,
    SubnetId: i.SubnetId,
    State: { Name: i.State },
    ClientToken: i.ClientToken,
    LaunchTime: i.LaunchTime,
    Placement: { AvailabilityZone: `${i.Region}a` },
    SecurityGroups: i.SecurityGroupIds.map((g) => ({ GroupId: g, GroupName: "fleet-no-inbound" })),
    RootDeviceName: "/dev/sda1",
    BlockDeviceMappings:
      i.State === "terminated"
        ? []
        : [
            {
              DeviceName: "/dev/sda1",
              Ebs: { VolumeId: i.VolumeId, DeleteOnTermination: true, Status: "attached" },
            },
          ],
    MetadataOptions: {
      HttpTokens: /HttpTokens=required/.test(i.MetadataOptions) ? "required" : "optional",
    },
    Tags: hideTags ? [] : i.Tags,
  };
}

function describeInstances() {
  const inv = loadInventory();
  const ids = values("--instance-ids");
  const filters = values("--filters").map((f) => {
    const [name, vals] = f.replace(/^Name=/, "").split(",Values=");
    return { name: name as string, values: (vals ?? "").split(",") };
  });
  const tagDelay = Number(s.tagDelay ?? 0);
  const matches: unknown[] = [];
  for (const i of inv.instances) {
    if (i.Account !== account || i.Region !== region) continue;
    if (ids.length && !ids.includes(i.InstanceId)) continue;
    i.describeCount++;
    advance(i, inv);
    const hidden = i.describeCount <= tagDelay;
    const ok = filters.every((f) => {
      if (f.name === "instance-state-name") return f.values.includes(i.State);
      if (f.name.startsWith("tag:")) {
        if (hidden) return false;
        const key = f.name.slice(4);
        return i.Tags.some((t) => t.Key === key && f.values.includes(t.Value));
      }
      return true;
    });
    if (ok) matches.push(view(i, hidden));
  }
  saveState(inventoryFile(), inv);
  if (ids.length && matches.length === 0) {
    fail(
      `An error occurred (InvalidInstanceID.NotFound) when calling the DescribeInstances operation: The instance ID '${ids[0]}' does not exist`,
    );
  }
  out({ Reservations: matches.length ? [{ Instances: matches }] : [] });
}

function fakeHostKey() {
  return "AAAAC3NzaC1lZDI1NTE5AAAAIFleetFakeHostKeyFleetFakeHostKeyFleetFakeHo";
}

function consoleOutput() {
  const inv = loadInventory();
  const id = opt("--instance-id");
  const i = inv.instances.find((x) => x.InstanceId === id && x.Account === account);
  if (!i)
    fail(
      `An error occurred (InvalidInstanceID.NotFound) when calling the GetConsoleOutput operation: The instance ID '${id}' does not exist`,
    );
  if (process.argv.includes("--latest") && s.latest === "unsupported")
    fail(
      "An error occurred (UnsupportedOperation) when calling the GetConsoleOutput operation: This instance type does not support retrieving the latest console logs",
    );
  const inst = i as Instance;
  inst.consoleCount++;
  saveState(inventoryFile(), inv);
  const mode = (s.console ?? "keys") as string;
  const key = String(s.hostKey ?? fakeHostKey());
  const ready = inst.consoleCount > Number(s.consoleDelay ?? 0);
  const keys =
    mode === "keys" && ready
      ? `-----BEGIN SSH HOST KEY KEYS-----\necdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYFake root@${inst.InstanceId}\nssh-ed25519 ${key} root@${inst.InstanceId}\n-----END SSH HOST KEY KEYS-----\n`
      : "";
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
  const marks = ready && marker ? `[   48.4] cloud-init[1073]: fleet-boot:${marker}\n` : "";
  out({
    InstanceId: inst.InstanceId,
    Output: `[    0.000000] Linux version 6.8.0-1018-aws\nCloud-init v. 24.4 running 'modules:final'\n${marks}${keys}`,
  });
}

/** One step of a transitional state per describe call, as EC2 shows them. */
function advance(i: Instance, inv: { volumes: Volume[] }) {
  if (i.State === "pending" && i.describeCount > 1) {
    i.State = "running";
  } else if (i.State === "stopping") {
    i.State = "stopped";
  } else if (i.State === "shutting-down") {
    i.State = "terminated";
    for (const v of inv.volumes) {
      if (v.InstanceId === i.InstanceId && v.DeleteOnTermination) v.State = "deleting";
    }
  }
}

function transition(action: "start" | "stop" | "terminate") {
  const inv = loadInventory();
  const ids = values("--instance-ids");
  const changes = ids.map((id) => {
    const i = inv.instances.find(
      (x) => x.InstanceId === id && x.Account === account && x.Region === region,
    );
    if (!i) {
      fail(
        `An error occurred (InvalidInstanceID.NotFound) when calling the ${action} operation: The instance ID '${id}' does not exist`,
      );
    }
    const inst = i as Instance;
    const previous = inst.State;
    if (action === "start" && previous === "stopped") {
      inst.State = "pending";
      inst.describeCount = 1;
      inst.LaunchTime = new Date().toISOString();
    } else if (action === "start" && previous !== "running" && previous !== "pending") {
      fail(
        `An error occurred (IncorrectInstanceState) when calling the StartInstances operation: The instance '${id}' is not in a state from which it can be started.`,
      );
    } else if (action === "stop" && (previous === "running" || previous === "pending")) {
      inst.State = "stopping";
    } else if (action === "terminate" && previous !== "terminated") {
      inst.State = "shutting-down";
    }
    return {
      InstanceId: id,
      PreviousState: { Name: previous },
      CurrentState: { Name: inst.State },
    };
  });
  saveState(inventoryFile(), inv);
  const key = {
    start: "StartingInstances",
    stop: "StoppingInstances",
    terminate: "TerminatingInstances",
  }[action];
  out({ [key]: changes });
}

function describeVolumes() {
  const inv = loadInventory();
  const ids = values("--volume-ids");
  const found = ids.map((id) => {
    const v = inv.volumes.find(
      (x) => x.VolumeId === id && x.Account === account && x.Region === region,
    );
    if (v?.State === "deleting") {
      if (v.lingering > 0) v.lingering--;
      else v.State = "deleted";
    }
    if (!v || v.State === "deleted") {
      saveState(inventoryFile(), inv);
      fail(
        `An error occurred (InvalidVolume.NotFound) when calling the DescribeVolumes operation: The volume '${id}' does not exist.`,
      );
    }
    return { VolumeId: id, Size: v?.Size, State: v?.State, VolumeType: "gp3", Encrypted: true };
  });
  saveState(inventoryFile(), inv);
  out({ Volumes: found });
}
