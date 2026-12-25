/** The aws provider: EC2 instances, read and changed through the installed aws CLI. */
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import type { AccountRecord } from "../state/accounts";
import type { AwsPreset } from "../state/presets";
import { aws, callerIdentity, guessArchitecture } from "./aws";
import {
  type CreatePlan,
  type LaunchRequest,
  type MachineView,
  type PlanCheck,
  type PowerAction,
  type Provider,
  type RecordCheck,
  type Scope,
  TAG_NAME,
  TAG_OPERATION,
  TAG_OWNER,
} from "./provider";

// biome-ignore lint/suspicious/noExplicitAny: aws prints untyped JSON; each field is checked where it is read.
type Json = Record<string, any>;

function toView(i: Json): MachineView {
  return {
    id: String(i.InstanceId),
    state: String(i.State?.Name ?? "unknown"),
    launchTime: typeof i.LaunchTime === "string" ? i.LaunchTime : null,
    tags: Object.fromEntries((i.Tags ?? []).map((t: Json) => [t.Key, t.Value])),
    volumeId:
      i.BlockDeviceMappings?.find((m: Json) => m.DeviceName === (i.RootDeviceName ?? m.DeviceName))
        ?.Ebs?.VolumeId ?? null,
    instanceType: i.InstanceType ?? null,
    imageId: i.ImageId ?? null,
    subnetId: i.SubnetId ?? null,
    securityGroups: (i.SecurityGroups ?? []).map((g: Json) => String(g.GroupId)),
  };
}

/** The instance, or null when EC2 says it does not exist. */
async function inspect(ctx: Context, scope: Scope, id: string): Promise<MachineView | null> {
  try {
    const r = await aws<Json>(ctx, scope, "ec2", "describe-instances", ["--instance-ids", id]);
    const i = r.Reservations?.[0]?.Instances?.[0];
    return i ? toView(i) : null;
  } catch (error) {
    const e = toFleetError(error);
    if (e.code === "aws_not_found") return null;
    throw e;
  }
}

/** Fail with exit 5 unless the profile resolves to the expected account. */
async function verifyAccount(
  ctx: Context,
  scope: Scope,
  expected: string | undefined,
): Promise<string> {
  const identity = await callerIdentity(ctx, scope);
  if (expected && identity.account !== expected) {
    throw new FleetError(
      "access",
      "account_mismatch",
      `Profile ${scope.profile} resolves to account ${identity.account}, not the recorded ${expected}. Nothing was changed.`,
      {
        remedy: `Log in to account ${expected} with this profile, or check the account reference.`,
        details: { recorded: expected, resolved: identity.account },
      },
    );
  }
  return identity.account;
}

async function power(ctx: Context, scope: Scope, action: PowerAction, id: string) {
  await aws(ctx, scope, "ec2", `${action}-instances`, ["--instance-ids", id]);
}

async function disk(
  ctx: Context,
  scope: Scope,
  id: string,
): Promise<{ size: number; state: string } | null> {
  try {
    const r = await aws<Json>(ctx, scope, "ec2", "describe-volumes", ["--volume-ids", id]);
    const v = r.Volumes?.[0];
    return v && v.State !== "deleted" ? { size: Number(v.Size), state: String(v.State) } : null;
  } catch (error) {
    const e = toFleetError(error);
    if (e.code === "aws_not_found") return null;
    throw e;
  }
}

/** Instances that still exist and carry the tag. */
async function findByTag(
  ctx: Context,
  scope: Scope,
  key: string,
  value: string,
): Promise<MachineView[]> {
  const r = await aws<Json>(ctx, scope, "ec2", "describe-instances", [
    "--filters",
    `Name=tag:${key},Values=${value}`,
    "Name=instance-state-name,Values=pending,running,stopping,stopped",
  ]);
  return (r.Reservations ?? []).flatMap((res: Json) => res.Instances ?? []).map(toView);
}

/** run-instances with the operation ID as the client token and the user-data on stdin. */
async function launch(ctx: Context, scope: Scope, request: LaunchRequest): Promise<string | null> {
  const tags = [
    { Key: TAG_OWNER, Value: "fleet" },
    { Key: TAG_NAME, Value: request.name },
    { Key: TAG_OPERATION, Value: request.operationId },
    { Key: "Name", Value: request.name },
  ];
  const created = await aws<Json>(
    ctx,
    scope,
    "ec2",
    "run-instances",
    [
      "--image-id",
      request.image,
      "--instance-type",
      request.instanceType,
      "--subnet-id",
      request.subnet,
      "--security-group-ids",
      request.securityGroup,
      "--count",
      "1",
      "--client-token",
      request.operationId,
      "--metadata-options",
      "HttpTokens=required,HttpEndpoint=enabled",
      "--block-device-mappings",
      JSON.stringify([
        {
          DeviceName: request.rootDevice,
          Ebs: {
            VolumeSize: request.diskGib,
            VolumeType: "gp3",
            Encrypted: true,
            DeleteOnTermination: true,
          },
        },
      ]),
      "--tag-specifications",
      JSON.stringify([
        { ResourceType: "instance", Tags: tags },
        { ResourceType: "volume", Tags: tags },
      ]),
      "--user-data",
      "file:///dev/stdin",
    ],
    { stdin: request.userData, deadlineMs: 120_000 },
  );
  const id = created.Instances?.[0]?.InstanceId;
  return typeof id === "string" ? id : null;
}

/** The newest console output. Older instance types have no --latest and get the buffered one. */
async function consoleText(ctx: Context, scope: Scope, id: string): Promise<string> {
  const read = async (extra: string[]) => {
    const r = await aws<Json>(ctx, scope, "ec2", "get-console-output", [
      "--instance-id",
      id,
      ...extra,
    ]);
    return String(r.Output ?? "");
  };
  try {
    return await read(["--latest"]);
  } catch {
    return read([]);
  }
}

function chargeCategories(p: AwsPreset): string[] {
  return [
    `EC2 instance hours for ${p.instance_type} in ${p.region}, while the instance runs`,
    `EBS gp3 storage for ${p.disk_gib} GiB in ${p.region}, for as long as the volume exists, stopped or not`,
    "Public IPv4 address hours while the instance runs, if the subnet assigns one",
    "Data transfer out of AWS, by volume",
  ];
}

function describeRule(rule: Record<string, unknown>): string {
  const proto = rule.IpProtocol === "-1" ? "all traffic" : String(rule.IpProtocol ?? "?");
  const ports =
    rule.FromPort === undefined
      ? ""
      : rule.FromPort === rule.ToPort
        ? ` port ${rule.FromPort}`
        : ` ports ${rule.FromPort}-${rule.ToPort}`;
  const sources = [
    ...((rule.IpRanges as { CidrIp?: string }[] | undefined) ?? []).map((r) => r.CidrIp),
    ...((rule.Ipv6Ranges as { CidrIpv6?: string }[] | undefined) ?? []).map((r) => r.CidrIpv6),
    ...((rule.UserIdGroupPairs as { GroupId?: string }[] | undefined) ?? []).map((r) => r.GroupId),
    ...((rule.PrefixListIds as { PrefixListId?: string }[] | undefined) ?? []).map(
      (r) => r.PrefixListId,
    ),
  ].filter(Boolean);
  return `${proto}${ports} from ${sources.join(", ") || "anywhere listed"}`;
}

/** Provider errors that mean "could not check", as opposed to "checked and wrong". */
const UNRESOLVED = new Set([
  "aws_no_credentials",
  "aws_access_denied",
  "aws_unreachable",
  "aws_failed",
  "aws_bad_output",
  "timeout",
]);

async function planChecks(
  ctx: Context,
  scope: Scope,
  record: AccountRecord,
  plan: CreatePlan,
  check: RecordCheck,
) {
  const ids: PlanCheck["id"][] = ["identity", "instance_type", "image", "subnet", "security_group"];
  try {
    const identity = await callerIdentity(ctx, scope);
    if (record.account_id && identity.account !== record.account_id) {
      throw new FleetError(
        "access",
        "account_mismatch",
        `Profile ${scope.profile} resolves to account ${identity.account}, not the recorded ${record.account_id}.`,
        {
          remedy: "Log in to the right account for this profile, or check the account reference.",
          details: { recorded: record.account_id, resolved: identity.account },
        },
      );
    }
    plan.account.accountId = identity.account;
    check("identity", "passed", `${identity.account} (${identity.arn})`);
  } catch (error) {
    const e = toFleetError(error);
    if (!UNRESOLVED.has(e.code)) throw e; // An expired login is exit 5 with the re-login command.
    for (const id of ids) check(id, "unresolved", e.message);
    return;
  }

  const run = async (id: PlanCheck["id"], fn: () => Promise<string>) => {
    try {
      check(id, "passed", await fn());
    } catch (error) {
      const e = toFleetError(error);
      if (e.code === "aws_not_found") check(id, "failed", e.message);
      else if (UNRESOLVED.has(e.code)) check(id, "unresolved", e.message);
      else throw e;
    }
  };
  await Promise.all([
    run("instance_type", async () => {
      const r = await aws<Json>(ctx, scope, "ec2", "describe-instance-types", [
        "--instance-types",
        plan.instanceType.type,
      ]);
      const arches: string[] = r.InstanceTypes?.[0]?.ProcessorInfo?.SupportedArchitectures ?? [];
      plan.instanceType.architecture = arches.includes("arm64") ? "arm64" : (arches[0] ?? null);
      return `${plan.instanceType.type} (${arches.join(", ") || "architecture unknown"})`;
    }),
    run("image", async () => {
      const r = await aws<Json>(ctx, scope, "ec2", "describe-images", [
        "--image-ids",
        plan.image.id,
      ]);
      const img = r.Images?.[0];
      if (!img)
        throw new FleetError(
          "invalidInput",
          "aws_not_found",
          `${plan.image.id} does not exist in ${scope.region}.`,
        );
      plan.image.architecture = img.Architecture ?? null;
      plan.image.name = img.Name ?? null;
      plan.image.rootDevice = img.RootDeviceName ?? null;
      return `${img.Name ?? plan.image.id} (${img.Architecture})`;
    }),
    run("subnet", async () => {
      const r = await aws<Json>(ctx, scope, "ec2", "describe-subnets", [
        "--subnet-ids",
        plan.subnet.id,
      ]);
      const sn = r.Subnets?.[0];
      plan.subnet.vpc = sn?.VpcId ?? null;
      plan.subnet.availabilityZone = sn?.AvailabilityZone ?? null;
      return `${plan.subnet.id} in ${sn?.AvailabilityZone ?? "?"} (${sn?.VpcId ?? "?"})`;
    }),
    run("security_group", async () => {
      const r = await aws<Json>(ctx, scope, "ec2", "describe-security-groups", [
        "--group-ids",
        plan.securityGroup.id,
      ]);
      const sg = r.SecurityGroups?.[0] ?? {};
      const inbound: Json[] = sg.IpPermissions ?? [];
      plan.securityGroup.name = sg.GroupName ?? null;
      plan.securityGroup.inboundRules = inbound.length;
      if (inbound.length > 0) {
        throw new FleetError(
          "invalidInput",
          "security_group_has_inbound",
          `Security group ${plan.securityGroup.id} allows inbound traffic: ${inbound.map(describeRule).join("; ")}.`,
          {
            remedy:
              "Fleet hosts are reached over Tailscale only. Use a security group with no inbound rules.",
            details: { securityGroup: plan.securityGroup.id, rules: inbound.map(describeRule) },
          },
        );
      }
      return `${plan.securityGroup.id} (${sg.GroupName ?? "?"}) has no inbound rules`;
    }),
  ]);
}

function checkImportRef(id: string, region: string) {
  if (!/^i-[0-9a-f]{8,17}$/.test(id))
    throw usageError(
      `${id} is not an EC2 instance ID.`,
      "Use the ID from the EC2 console, such as i-0123456789abcdef0.",
    );
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region))
    throw usageError(`${region} is not an AWS region.`, "Use a region such as eu-west-3.");
}

export const awsProvider: Provider = {
  name: "aws",
  words: { cloud: "AWS", console: "the EC2 console" },
  accountId: { pattern: /^\d{12}$/, rule: "12 digits" },
  profileWord: "an AWS CLI profile",
  savesPresets: true,
  planShape: (diskGib) => ({
    volume: { sizeGib: diskGib, type: "gp3", encrypted: true, deleteOnTermination: true },
    instance: { imdsV2Required: true, keyPair: null, instanceRole: null },
    volumeLine: `${diskGib} GiB gp3, encrypted, deleted with the instance`,
    instanceLine: "IMDSv2 required, no key pair, no instance role",
  }),
  // Any region serves STS; the profile's own region is not needed for identity.
  accountIdentity: (ctx, profile) => callerIdentity(ctx, { profile, region: "us-east-1" }),
  identity: callerIdentity,
  verifyAccount,
  inspect,
  findByTag,
  power,
  disk,
  launch,
  consoleText,
  planChecks,
  architectureOf: guessArchitecture,
  chargeCategories,
  checkImportRef,
};
