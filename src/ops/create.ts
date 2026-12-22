/**
 * Resolving a create request into a plan. Planning makes read-only provider calls and
 * never reads the Tailscale auth key file or any secret.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { type AwsScope, aws, callerIdentity, guessArchitecture } from "../providers/aws";
import { type AccountRecord, resolveAccount } from "../state/accounts";
import { BACKENDS, type Backend, loadHosts, validateName } from "../state/hosts";
import { type AwsPreset, loadPreset, presetPath } from "../state/presets";
import { defaultAuthKeyFile, loadSettings, missingValue } from "../state/settings";

export interface CreateInput {
  name: string;
  preset?: string;
  account?: string;
  sessions?: string;
  authKeyFile?: string;
  dryRun: boolean;
}

export type CheckStatus = "passed" | "failed" | "unresolved";
export interface PlanCheck {
  id:
    | "identity"
    | "instance_type"
    | "image"
    | "architecture"
    | "subnet"
    | "security_group"
    | "ssh_public_key"
    | "setup_script";
  status: CheckStatus;
  observed: string;
}

export interface CreatePlan {
  name: string;
  account: { alias: string; provider: "aws"; profile: string; accountId: string | null };
  region: string;
  image: {
    id: string;
    architecture: string | null;
    name: string | null;
    rootDevice: string | null;
  };
  instanceType: { type: string; architecture: string | null };
  subnet: { id: string; vpc: string | null; availabilityZone: string | null };
  securityGroup: { id: string; name: string | null; inboundRules: number | null };
  volume: { sizeGib: number; type: "gp3"; encrypted: true; deleteOnTermination: true };
  instance: { imdsV2Required: true; keyPair: null; instanceRole: null };
  ssh: { user: string; target: string; publicKey: string };
  tailscale: { hostname: string; authKeyFile: string | null };
  sessions: Backend;
  setupScript: string | null;
  chargeCategories: string[];
  checks: PlanCheck[];
  allocated: false;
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

function localFile(ctx: Context, path: string, base: string) {
  const expanded = expandHome(path, ctx.env);
  return isAbsolute(expanded) ? expanded : join(base, expanded);
}

/**
 * Fill the flags a create request left out from the settings file. A flag always wins.
 * Without a flag or a default, the session backend is tmux.
 */
export function withCreateDefaults(ctx: Context, input: CreateInput): CreateInput {
  const { defaults } = loadSettings(ctx);
  return {
    ...input,
    preset: input.preset ?? defaults.preset,
    authKeyFile: input.authKeyFile ?? defaultAuthKeyFile(ctx, defaults),
    sessions: input.sessions ?? defaults.sessions ?? "tmux",
  };
}

export async function planCreate(ctx: Context, request: CreateInput): Promise<CreatePlan> {
  const name = validateName(request.name, "host name");
  const input = withCreateDefaults(ctx, request);
  if (!input.preset) throw missingValue("preset", "NAME", "preset");
  const sessions = input.sessions as Backend;
  if (!BACKENDS.includes(sessions))
    throw usageError(
      `--sessions must be tmux or rex, not ${input.sessions}.`,
      "Use --sessions tmux or --sessions rex.",
    );
  if (!input.dryRun && !input.authKeyFile)
    throw missingValue("tailscale-auth-key-file", "PATH", "tailscale_auth_key_file");
  if (loadHosts(ctx)[name]) {
    throw new FleetError("conflict", "host_exists", `${name} is already bound.`, {
      remedy: `Choose another name, or fleet remove ${name} first.`,
      details: { host: name },
    });
  }
  const { alias, record } = resolveAccount(ctx, input.account);
  const preset = loadPreset(ctx, input.preset);
  const scope: AwsScope = { profile: record.profile, region: preset.region };
  const presetDir = dirname(presetPath(ctx, input.preset));

  const plan: CreatePlan = {
    name,
    account: {
      alias,
      provider: "aws",
      profile: record.profile,
      accountId: record.account_id ?? null,
    },
    region: preset.region,
    image: { id: preset.image, architecture: null, name: null, rootDevice: null },
    instanceType: { type: preset.instance_type, architecture: null },
    subnet: { id: preset.subnet, vpc: null, availabilityZone: null },
    securityGroup: { id: preset.security_group, name: null, inboundRules: null },
    volume: { sizeGib: preset.disk_gib, type: "gp3", encrypted: true, deleteOnTermination: true },
    instance: { imdsV2Required: true, keyPair: null, instanceRole: null },
    ssh: {
      user: preset.ssh_user,
      target: `${preset.ssh_user}@${name}`,
      publicKey: preset.ssh_public_key,
    },
    tailscale: { hostname: name, authKeyFile: input.authKeyFile ?? null },
    sessions,
    setupScript: preset.setup_script ?? null,
    chargeCategories: chargeCategories(preset),
    checks: [],
    allocated: false,
  };
  const check = (id: PlanCheck["id"], status: CheckStatus, observed: string) =>
    plan.checks.push({ id, status, observed });

  // Local checks. The public key is not a secret; reading it confirms it is one.
  const keyPath = localFile(ctx, preset.ssh_public_key, ctx.home);
  const key = existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "";
  if (/^(ssh-|ecdsa-|sk-)\S+ \S+/.test(key)) check("ssh_public_key", "passed", keyPath);
  else
    check(
      "ssh_public_key",
      "failed",
      existsSync(keyPath) ? `${keyPath} is not an SSH public key` : `${keyPath} does not exist`,
    );
  if (preset.setup_script) {
    const script = localFile(ctx, preset.setup_script, presetDir);
    plan.setupScript = script;
    check(
      "setup_script",
      existsSync(script) ? "passed" : "failed",
      existsSync(script) ? script : `${script} does not exist`,
    );
  }

  await providerChecks(ctx, scope, record, plan, check);

  // Architecture: the provider's answer, or else the instance family's.
  const typeArch = plan.instanceType.architecture ?? guessArchitecture(preset.instance_type);
  const imageArch = plan.image.architecture;
  if (typeArch && imageArch && typeArch !== imageArch) {
    check(
      "architecture",
      "failed",
      `${preset.instance_type} is ${typeArch}, ${preset.image} is ${imageArch}`,
    );
  } else if (typeArch && imageArch) {
    check("architecture", "passed", typeArch);
  } else {
    check(
      "architecture",
      "unresolved",
      `instance type ${typeArch ?? "unknown"}, image ${imageArch ?? "unknown"}`,
    );
  }

  refuseFailures(plan);
  return plan;
}

async function providerChecks(
  ctx: Context,
  scope: AwsScope,
  record: AccountRecord,
  plan: CreatePlan,
  check: (id: PlanCheck["id"], status: CheckStatus, observed: string) => void,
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
  // biome-ignore lint/suspicious/noExplicitAny: aws prints untyped JSON; each field is checked where it is read.
  type J = Record<string, any>;
  await Promise.all([
    run("instance_type", async () => {
      const r = await aws<J>(ctx, scope, "ec2", "describe-instance-types", [
        "--instance-types",
        plan.instanceType.type,
      ]);
      const arches: string[] = r.InstanceTypes?.[0]?.ProcessorInfo?.SupportedArchitectures ?? [];
      plan.instanceType.architecture = arches.includes("arm64") ? "arm64" : (arches[0] ?? null);
      return `${plan.instanceType.type} (${arches.join(", ") || "architecture unknown"})`;
    }),
    run("image", async () => {
      const r = await aws<J>(ctx, scope, "ec2", "describe-images", ["--image-ids", plan.image.id]);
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
      const r = await aws<J>(ctx, scope, "ec2", "describe-subnets", [
        "--subnet-ids",
        plan.subnet.id,
      ]);
      const sn = r.Subnets?.[0];
      plan.subnet.vpc = sn?.VpcId ?? null;
      plan.subnet.availabilityZone = sn?.AvailabilityZone ?? null;
      return `${plan.subnet.id} in ${sn?.AvailabilityZone ?? "?"} (${sn?.VpcId ?? "?"})`;
    }),
    run("security_group", async () => {
      const r = await aws<J>(ctx, scope, "ec2", "describe-security-groups", [
        "--group-ids",
        plan.securityGroup.id,
      ]);
      const sg = r.SecurityGroups?.[0] ?? {};
      const inbound: J[] = sg.IpPermissions ?? [];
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

function refuseFailures(plan: CreatePlan) {
  const failed = plan.checks.filter((c) => c.status === "failed");
  const first = failed[0];
  if (!first) return;
  const code = first.id === "architecture" ? "architecture_mismatch" : "plan_invalid";
  const message =
    first.id === "architecture"
      ? `The image and instance type do not match: ${first.observed}.`
      : `The create request does not validate: ${failed.map((c) => `${c.id}: ${c.observed}`).join("; ")}.`;
  throw new FleetError("invalidInput", code, message, {
    remedy:
      "Correct the preset (fleet preset show NAME) and run the dry-run again. Nothing was allocated.",
    details: { failed: failed.map((c) => c.id), plan },
  });
}

export function renderPlan(plan: CreatePlan): string {
  const line = (k: string, v: string) => `  ${k.padEnd(16)}${v}`;
  const mark = { passed: "ok", failed: "FAILED", unresolved: "unresolved" } as const;
  return [
    `Plan for ${plan.name} (dry run: nothing allocated)`,
    line(
      "account",
      `${plan.account.alias} (profile ${plan.account.profile}, ${plan.account.accountId ?? "account unresolved"})`,
    ),
    line("region", plan.region),
    line(
      "image",
      `${plan.image.id}${plan.image.name ? ` ${plan.image.name}` : ""} (${plan.image.architecture ?? "architecture unresolved"})`,
    ),
    line(
      "instance type",
      `${plan.instanceType.type} (${plan.instanceType.architecture ?? guessArchitecture(plan.instanceType.type) ?? "?"})`,
    ),
    line(
      "subnet",
      `${plan.subnet.id}${plan.subnet.availabilityZone ? ` in ${plan.subnet.availabilityZone}` : ""}`,
    ),
    line(
      "security group",
      `${plan.securityGroup.id}${plan.securityGroup.inboundRules === 0 ? " (no inbound rules)" : ""}`,
    ),
    line("volume", `${plan.volume.sizeGib} GiB gp3, encrypted, deleted with the instance`),
    line("instance", "IMDSv2 required, no key pair, no instance role"),
    line("ssh", `${plan.ssh.target}, key ${plan.ssh.publicKey}`),
    line("tailscale", `hostname ${plan.tailscale.hostname}`),
    line("sessions", plan.sessions),
    line("setup script", plan.setupScript ?? "none"),
    "",
    "Charges once created (no prices are estimated here):",
    ...plan.chargeCategories.map((c) => `  - ${c}`),
    "",
    "Checks:",
    ...plan.checks.map((c) => `  ${mark[c.status].padEnd(11)} ${c.id}: ${c.observed}`),
  ].join("\n");
}
