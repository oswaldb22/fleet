/**
 * Resolving a create request into a plan. Planning makes read-only provider calls and
 * never reads the Tailscale auth key file or any secret.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError, usageError } from "../errors";
import { providerFor } from "../providers";
import type { CheckStatus, CreatePlan, PlanCheck, Scope } from "../providers/provider";
import { resolveAccount } from "../state/accounts";
import { BACKENDS, type Backend, loadHosts, validateName } from "../state/hosts";
import { loadProviderPreset, presetPath } from "../state/presets";
import { defaultAuthKeyFile, loadSettings, missingValue } from "../state/settings";

export type { CheckStatus, CreatePlan, PlanCheck } from "../providers/provider";

export interface CreateInput {
  name: string;
  preset?: string;
  account?: string;
  sessions?: string;
  authKeyFile?: string;
  dryRun: boolean;
}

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
  const { provider: presetProvider, preset } = loadProviderPreset(ctx, input.preset);
  if (presetProvider !== record.provider) {
    throw new FleetError(
      "invalidInput",
      "preset_provider_mismatch",
      `Preset ${input.preset} is for ${presetProvider}, but account ${alias} is ${record.provider}.`,
      {
        remedy: `Pass an account of ${presetProvider} with --account, or a preset written for ${record.provider}.`,
        details: {
          preset: input.preset,
          presetProvider,
          account: alias,
          provider: record.provider,
        },
      },
    );
  }
  const provider = providerFor(record.provider);
  const shape = provider.planShape(preset.disk_gib);
  const scope: Scope = { profile: record.profile, region: preset.region };
  const presetDir = dirname(presetPath(ctx, input.preset));

  const plan: CreatePlan = {
    name,
    account: {
      alias,
      provider: provider.name,
      profile: record.profile,
      accountId: record.account_id ?? null,
    },
    region: preset.region,
    ...(preset.resource_group ? { resourceGroup: preset.resource_group } : {}),
    image: { id: preset.image, architecture: null, name: null, rootDevice: null },
    instanceType: { type: preset.instance_type, architecture: null },
    subnet: { id: preset.subnet, vpc: null, availabilityZone: null },
    securityGroup: { id: preset.security_group, name: null, inboundRules: null },
    volume: shape.volume,
    instance: shape.instance,
    ssh: {
      user: preset.ssh_user,
      target: `${preset.ssh_user}@${name}`,
      publicKey: preset.ssh_public_key,
    },
    tailscale: { hostname: name, authKeyFile: input.authKeyFile ?? null },
    sessions,
    setupScript: preset.setup_script ?? null,
    chargeCategories: provider.chargeCategories(preset),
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

  await provider.planChecks(ctx, scope, record, plan, check);

  // Architecture: the provider's answer, or else the instance family's.
  const typeArch = plan.instanceType.architecture ?? provider.architectureOf(preset.instance_type);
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
  const provider = providerFor(plan.account.provider);
  const shape = provider.planShape(plan.volume.sizeGib);
  return [
    `Plan for ${plan.name} (dry run: nothing allocated)`,
    line(
      "account",
      `${plan.account.alias} (profile ${plan.account.profile}, ${plan.account.accountId ?? "account unresolved"})`,
    ),
    line("region", plan.region),
    ...(plan.resourceGroup ? [line("resource group", plan.resourceGroup)] : []),
    line(
      "image",
      `${plan.image.id}${plan.image.name ? ` ${plan.image.name}` : ""} (${plan.image.architecture ?? "architecture unresolved"})`,
    ),
    line(
      "instance type",
      `${plan.instanceType.type} (${plan.instanceType.architecture ?? provider.architectureOf(plan.instanceType.type) ?? "?"})`,
    ),
    line(
      "subnet",
      `${plan.subnet.id}${plan.subnet.availabilityZone ? ` in ${plan.subnet.availabilityZone}` : ""}`,
    ),
    line(
      "security group",
      `${plan.securityGroup.id}${plan.securityGroup.inboundRules === 0 ? " (no inbound rules)" : ""}`,
    ),
    line("volume", shape.volumeLine),
    line("instance", shape.instanceLine),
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
