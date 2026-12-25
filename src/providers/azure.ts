/**
 * The azure provider: virtual machines, read and changed through the installed az CLI.
 * Every call names the subscription and asks for JSON. An account's profile is a
 * subscription, a region is a location, and a machine's ID is its full resource ID, which
 * carries the resource group.
 */
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import type { AccountRecord } from "../state/accounts";
import type { AwsPreset } from "../state/presets";
import {
  type CreatePlan,
  type Identity,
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

// biome-ignore lint/suspicious/noExplicitAny: az prints untyped JSON; each field is checked where it is read.
type Json = Record<string, any>;

/** Turn a failed az call into a FleetError with a stable code. */
export function azFailure(scope: Scope, op: string, exitCode: number, stderr: string): FleetError {
  const line =
    stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .find((l) => /^(ERROR|\([A-Za-z]+\))/.test(l))
      ?.replace(/^ERROR:\s*/, "") ??
    stderr.trim().split("\n").filter(Boolean).pop() ??
    `exit ${exitCode}`;
  const details = { subscription: scope.profile, region: scope.region, operation: op, az: line };
  if (
    /Please run 'az login' to setup account|No subscription found|doesn't exist in cloud/i.test(
      stderr,
    )
  ) {
    return new FleetError(
      "access",
      "azure_no_credentials",
      `az has no usable login for subscription ${scope.profile}.`,
      {
        remedy: `Log in with az login, then check the subscription: az account show --subscription ${scope.profile}`,
        details,
      },
    );
  }
  if (/AADSTS\d+|az login|expired|InteractionRequired|reauthenticat/i.test(stderr)) {
    return new FleetError(
      "access",
      "azure_login_expired",
      `The Azure login for subscription ${scope.profile} has expired.`,
      { remedy: "Log in again: az login", details },
    );
  }
  if (/AuthorizationFailed|does not have authorization|Forbidden/i.test(stderr)) {
    return new FleetError(
      "access",
      "azure_access_denied",
      `The Azure login may not call ${op} in subscription ${scope.profile}.`,
      {
        remedy:
          "Grant the login a role with the virtual machine and network read permissions Fleet needs, or use another subscription.",
        details,
      },
    );
  }
  if (/NotFound|was not found|could not be found|not found in|InvalidResourceId/i.test(stderr)) {
    return new FleetError("invalidInput", "azure_not_found", `${op} in ${scope.region}: ${line}`, {
      details,
    });
  }
  if (
    /Connection|timed out|Max retries|Temporary failure|getaddrinfo|Name or service/i.test(stderr)
  ) {
    return new FleetError(
      "unavailable",
      "azure_unreachable",
      `Cannot reach Azure for ${scope.region}: ${line}`,
      { retryable: true, details },
    );
  }
  return new FleetError("other", "azure_failed", `az ${op} failed: ${line}`, { details });
}

/** Run `az ARGS --subscription S --only-show-errors --output json` and parse the result. */
export async function az<T = Json>(
  ctx: Context,
  scope: Scope,
  args: string[],
  options: { deadlineMs?: number; stdin?: string; words?: number } = {},
): Promise<T> {
  const op = args.slice(0, options.words ?? 2).join(" ");
  const argv = [...args, "--subscription", scope.profile, "--only-show-errors", "--output", "json"];
  const result = await ctx.runner.run("az", argv, {
    env: { ...ctx.env, AZURE_CORE_NO_COLOR: "1", AZURE_CORE_DISABLE_CONFIRM_PROMPT: "1" },
    deadlineMs: options.deadlineMs ?? 90_000,
    phase: `az ${op}`,
    stdin: options.stdin,
  });
  if (result.exitCode !== 0) throw azFailure(scope, op, result.exitCode, result.stderr);
  try {
    return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
  } catch {
    throw new FleetError("other", "azure_bad_output", `az ${op} did not print JSON.`, {
      details: { stdout: result.stdout.slice(0, 500) },
    });
  }
}

/** The subscription a profile names. Read from az's local login; no network call. */
async function identity(ctx: Context, scope: Scope): Promise<Identity> {
  const r = await az<Json>(ctx, scope, ["account", "show"]);
  return {
    account: String(r.id ?? ""),
    arn: `${r.user?.name ?? "unknown login"}, subscription ${r.name ?? scope.profile}`,
  };
}

async function verifyAccount(
  ctx: Context,
  scope: Scope,
  expected: string | undefined,
): Promise<string> {
  const found = await identity(ctx, scope);
  if (expected && found.account !== expected) {
    throw new FleetError(
      "access",
      "account_mismatch",
      `Subscription ${scope.profile} resolves to ${found.account}, not the recorded ${expected}. Nothing was changed.`,
      {
        remedy: `Log in to the tenant that holds ${expected}, or check the account reference.`,
        details: { recorded: expected, resolved: found.account },
      },
    );
  }
  return found.account;
}

/** Azure's power states, in Fleet's one vocabulary. Deallocated is the stopped that costs nothing. */
function stateOf(vm: Json): string {
  if (/deleting/i.test(String(vm.provisioningState ?? ""))) return "shutting-down";
  const power = String(vm.powerState ?? "").toLowerCase();
  if (power.includes("running")) return "running";
  if (power.includes("deallocating") || power.includes("stopping")) return "stopping";
  if (power.includes("deallocated") || power.includes("stopped")) return "stopped";
  return "pending";
}

function toView(vm: Json): MachineView {
  const image = vm.storageProfile?.imageReference;
  return {
    id: String(vm.id),
    state: stateOf(vm),
    launchTime: null,
    tags: { ...(vm.tags ?? {}) },
    volumeId: vm.storageProfile?.osDisk?.managedDisk?.id ?? null,
    instanceType: vm.hardwareProfile?.vmSize ?? null,
    imageId: image?.publisher
      ? `${image.publisher}:${image.offer}:${image.sku}:${image.version}`
      : null,
    subnetId: null,
    securityGroups: [],
  };
}

const notFound = (error: unknown) => toFleetError(error).code === "azure_not_found";

async function inspect(ctx: Context, scope: Scope, id: string): Promise<MachineView | null> {
  try {
    const vm = await az<Json>(ctx, scope, ["vm", "show", "--ids", id, "--show-details"]);
    return vm.id ? toView(vm) : null;
  } catch (error) {
    if (notFound(error)) return null;
    throw toFleetError(error);
  }
}

/** Machines in the region that carry the tag and are not being deleted. */
async function findByTag(
  ctx: Context,
  scope: Scope,
  key: string,
  value: string,
): Promise<MachineView[]> {
  const listed = await az<Json[]>(ctx, scope, [
    "resource",
    "list",
    "--tag",
    `${key}=${value}`,
    "--resource-type",
    "Microsoft.Compute/virtualMachines",
  ]);
  const here = (Array.isArray(listed) ? listed : []).filter(
    (r) => String(r.location ?? "").toLowerCase() === scope.region.toLowerCase(),
  );
  const views = await Promise.all(here.map((r) => inspect(ctx, scope, String(r.id))));
  return views.filter(
    (v): v is MachineView => v !== null && v.state !== "shutting-down" && v.tags[key] === value,
  );
}

const POWER: Record<PowerAction, string[]> = {
  start: ["start"],
  // Deallocate, so the machine stops being billed for compute. A plain stop keeps the charge.
  stop: ["deallocate"],
  terminate: ["delete", "--yes"],
};

/** Ask for the change and return; the caller polls the state. */
async function power(ctx: Context, scope: Scope, action: PowerAction, id: string) {
  await az(ctx, scope, ["vm", ...POWER[action], "--ids", id, "--no-wait"]);
}

async function disk(
  ctx: Context,
  scope: Scope,
  id: string,
): Promise<{ size: number; state: string } | null> {
  try {
    const d = await az<Json>(ctx, scope, ["disk", "show", "--ids", id]);
    if (!d.id) return null;
    return { size: Number(d.diskSizeGB ?? d.diskSizeGb), state: String(d.diskState ?? "unknown") };
  } catch (error) {
    if (notFound(error)) return null;
    throw toFleetError(error);
  }
}

/**
 * `az vm create` with no public address, the disk and network interface deleted with the
 * machine, and the first-boot script as custom data read from stdin, so the auth key is
 * never in an argument. It returns when Azure has provisioned the machine.
 */
async function launch(ctx: Context, scope: Scope, request: LaunchRequest): Promise<string | null> {
  if (!request.resourceGroup) {
    throw new FleetError("invalidInput", "preset_invalid", "An azure preset needs resource_group.");
  }
  const created = await az<Json>(
    ctx,
    scope,
    [
      "vm",
      "create",
      "--resource-group",
      request.resourceGroup,
      "--name",
      request.name,
      "--location",
      scope.region,
      "--image",
      request.image,
      "--size",
      request.instanceType,
      "--subnet",
      request.subnet,
      "--nsg",
      request.securityGroup,
      "--nsg-rule",
      "NONE",
      "--public-ip-address",
      "",
      "--admin-username",
      request.sshUser,
      "--authentication-type",
      "ssh",
      "--ssh-key-values",
      request.publicKey,
      "--os-disk-size-gb",
      String(request.diskGib),
      "--os-disk-delete-option",
      "Delete",
      "--nic-delete-option",
      "Delete",
      "--tags",
      `${TAG_OWNER}=fleet`,
      `${TAG_NAME}=${request.name}`,
      `${TAG_OPERATION}=${request.operationId}`,
      "--custom-data",
      "/dev/stdin",
    ],
    { stdin: request.userData, deadlineMs: 900_000 },
  );
  return typeof created.id === "string" ? created.id : null;
}

/**
 * What the EC2 console is for aws: the host keys and first-boot marks, read through the
 * provider and not over the network path being verified. Azure's VM agent runs the script
 * and returns its output. Until the agent answers, there is nothing to read yet.
 */
const CONSOLE_SCRIPT =
  "echo '-----BEGIN SSH HOST KEY KEYS-----'; cat /etc/ssh/ssh_host_*_key.pub; echo '-----END SSH HOST KEY KEYS-----'; cat /var/lib/fleet/console 2>/dev/null; true";

async function consoleText(ctx: Context, scope: Scope, id: string): Promise<string> {
  try {
    const r = await az<Json>(
      ctx,
      scope,
      [
        "vm",
        "run-command",
        "invoke",
        "--ids",
        id,
        "--command-id",
        "RunShellScript",
        "--scripts",
        CONSOLE_SCRIPT,
      ],
      { deadlineMs: 300_000, words: 3 },
    );
    return (r.value ?? []).map((v: Json) => String(v.message ?? "")).join("\n");
  } catch (error) {
    const e = toFleetError(error);
    if (e.failureClass === "access" || e.code === "interrupted" || e.code === "tool_missing")
      throw e;
    return "";
  }
}

/** Provider errors that mean "could not check", as opposed to "checked and wrong". */
const UNRESOLVED = new Set([
  "azure_no_credentials",
  "azure_access_denied",
  "azure_unreachable",
  "azure_failed",
  "azure_bad_output",
  "timeout",
]);

const ARCH: Record<string, "arm64" | "x86_64"> = { arm64: "arm64", x64: "x86_64" };

function describeRule(rule: Json): string {
  const ports = rule.destinationPortRange ?? (rule.destinationPortRanges ?? []).join(",") ?? "*";
  const from = rule.sourceAddressPrefix ?? (rule.sourceAddressPrefixes ?? []).join(",") ?? "*";
  return `${rule.name ?? "rule"}: ${String(rule.protocol ?? "*").toLowerCase()} ports ${ports || "*"} from ${from || "*"}`;
}

const any = (one: unknown, many: unknown) =>
  one === "*" || (Array.isArray(many) && many.length === 1 && many[0] === "*");

/** An inbound rule that denies every protocol, source, destination and port. */
function deniesAll(rule: Json): boolean {
  return (
    String(rule.access).toLowerCase() === "deny" &&
    rule.protocol === "*" &&
    any(rule.sourceAddressPrefix, rule.sourceAddressPrefixes) &&
    any(rule.sourcePortRange, rule.sourcePortRanges) &&
    any(rule.destinationAddressPrefix, rule.destinationAddressPrefixes) &&
    any(rule.destinationPortRange, rule.destinationPortRanges)
  );
}

async function planChecks(
  ctx: Context,
  scope: Scope,
  record: AccountRecord,
  plan: CreatePlan,
  check: RecordCheck,
) {
  const ids: PlanCheck["id"][] = [
    "identity",
    "resource_group",
    "instance_type",
    "image",
    "subnet",
    "security_group",
  ];
  try {
    const found = await identity(ctx, scope);
    if (record.account_id && found.account !== record.account_id) {
      throw new FleetError(
        "access",
        "account_mismatch",
        `Subscription ${scope.profile} resolves to ${found.account}, not the recorded ${record.account_id}.`,
        {
          remedy: "Log in to the right tenant, or check the account reference.",
          details: { recorded: record.account_id, resolved: found.account },
        },
      );
    }
    plan.account.accountId = found.account;
    check("identity", "passed", `${found.account} (${found.arn})`);
  } catch (error) {
    const e = toFleetError(error);
    if (!UNRESOLVED.has(e.code)) throw e;
    for (const id of ids) check(id, "unresolved", e.message);
    return;
  }

  const run = async (id: PlanCheck["id"], fn: () => Promise<string>) => {
    try {
      check(id, "passed", await fn());
    } catch (error) {
      const e = toFleetError(error);
      if (e.code === "azure_not_found") check(id, "failed", e.message);
      else if (UNRESOLVED.has(e.code)) check(id, "unresolved", e.message);
      else throw e;
    }
  };
  const missing = (what: string) =>
    new FleetError("invalidInput", "azure_not_found", `${what} was not found in ${scope.region}.`);
  await Promise.all([
    run("resource_group", async () => {
      const group = String(plan.resourceGroup ?? "");
      const r = await az<Json>(ctx, scope, ["group", "show", "--name", group]);
      return `${r.name ?? group} (${r.location ?? "location unknown"})`;
    }),
    run("instance_type", async () => {
      const size = plan.instanceType.type;
      const skus = await az<Json[]>(
        ctx,
        scope,
        [
          "vm",
          "list-skus",
          "--location",
          scope.region,
          "--size",
          size,
          "--resource-type",
          "virtualMachines",
        ],
        { deadlineMs: 180_000 },
      );
      const sku = (Array.isArray(skus) ? skus : []).find(
        (s) => String(s.name).toLowerCase() === size.toLowerCase(),
      );
      if (!sku) throw missing(`VM size ${size}`);
      const cpu = (sku.capabilities ?? []).find((c: Json) => c.name === "CpuArchitectureType");
      plan.instanceType.architecture = ARCH[String(cpu?.value ?? "").toLowerCase()] ?? null;
      return `${size} (${cpu?.value ?? "architecture unknown"})`;
    }),
    run("image", async () => {
      const r = await az<Json>(ctx, scope, [
        "vm",
        "image",
        "show",
        "--urn",
        plan.image.id,
        "--location",
        scope.region,
      ]);
      plan.image.architecture = ARCH[String(r.architecture ?? "").toLowerCase()] ?? null;
      plan.image.name = r.name
        ? `${plan.image.id.split(":").slice(0, 3).join(":")}:${r.name}`
        : null;
      return `${plan.image.name ?? plan.image.id} (${r.architecture ?? "architecture unknown"})`;
    }),
    run("subnet", async () => {
      const r = await az<Json>(ctx, scope, [
        "network",
        "vnet",
        "subnet",
        "show",
        "--ids",
        plan.subnet.id,
      ]);
      plan.subnet.vpc = plan.subnet.id.match(/\/virtualNetworks\/([^/]+)/i)?.[1] ?? null;
      return `${r.name ?? "subnet"} in ${plan.subnet.vpc ?? "?"} (${r.addressPrefix ?? (r.addressPrefixes ?? []).join(", ") ?? "?"})`;
    }),
    run("security_group", async () => {
      const r = await az<Json>(ctx, scope, [
        "network",
        "nsg",
        "show",
        "--ids",
        plan.securityGroup.id,
      ]);
      const rules: Json[] = (r.securityRules ?? []).filter(
        (rule: Json) => String(rule.direction).toLowerCase() === "inbound",
      );
      const inbound = rules.filter((rule) => String(rule.access).toLowerCase() === "allow");
      const name = r.name ?? plan.securityGroup.id;
      plan.securityGroup.name = r.name ?? null;
      plan.securityGroup.inboundRules = inbound.length;
      if (inbound.length > 0) {
        throw new FleetError(
          "invalidInput",
          "security_group_has_inbound",
          `Network security group ${name} allows inbound traffic: ${inbound.map(describeRule).join("; ")}.`,
          {
            remedy:
              "Fleet hosts are reached over Tailscale only. Use a network security group with no inbound allow rule.",
            details: { securityGroup: plan.securityGroup.id, rules: inbound.map(describeRule) },
          },
        );
      }
      // Azure's default rules let the virtual network and its load balancers in. Only a rule
      // of the group's own that denies everything closes that, so the check asks for one.
      if (!rules.some(deniesAll)) {
        const group = plan.securityGroup.id.match(/\/resourceGroups\/([^/]+)/i)?.[1] ?? "GROUP";
        throw new FleetError(
          "invalidInput",
          "security_group_allows_vnet",
          `Network security group ${name} has no rule that denies all inbound traffic, so Azure's default rules let the rest of the virtual network reach the machine.`,
          {
            remedy: `Add one: az network nsg rule create --resource-group ${group} --nsg-name ${name} --name deny-all-inbound --priority 4096 --direction Inbound --access Deny --protocol '*' --source-address-prefixes '*' --source-port-ranges '*' --destination-address-prefixes '*' --destination-port-ranges '*'`,
            details: { securityGroup: plan.securityGroup.id },
          },
        );
      }
      return `${name} denies all inbound traffic`;
    }),
  ]);
}

/** Sizes with a p among the letters after the core count are Arm (B2pls_v2, D4ps_v5). */
function architectureOf(size: string): "arm64" | "x86_64" | null {
  const letters = size.match(/^[A-Za-z]+_[A-Z]+\d+([a-z]*)/)?.[1];
  if (letters === undefined) return null;
  return letters.includes("p") ? "arm64" : "x86_64";
}

function chargeCategories(p: AwsPreset): string[] {
  return [
    `Virtual machine hours for ${p.instance_type} in ${p.region}, while the machine runs; none once fleet stop has deallocated it`,
    `Managed OS disk storage for ${p.disk_gib} GiB in ${p.region}, for as long as the disk exists, stopped or not`,
    "Outbound connectivity for the subnet (a NAT gateway, for example), if it has one",
    "Data transfer out of Azure, by volume",
  ];
}

function checkImportRef(id: string, region: string) {
  if (
    !/^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[-\w.()]+\/providers\/Microsoft\.Compute\/virtualMachines\/[-\w.]+$/i.test(
      id,
    )
  )
    throw usageError(
      `${id} is not a virtual machine's resource ID.`,
      "Use the full ID, as printed by az vm show -g GROUP -n NAME --query id.",
    );
  if (!/^[a-z][a-z0-9]{2,40}$/.test(region))
    throw usageError(`${region} is not an Azure location.`, "Use a location such as westeurope.");
}

export const azureProvider: Provider = {
  name: "azure",
  words: { cloud: "Azure", console: "the Azure VM agent" },
  accountId: {
    pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    rule: "a subscription ID",
  },
  profileWord: "an Azure subscription ID or name",
  savesPresets: false,
  accountIdentity: (ctx, profile) => identity(ctx, { profile, region: "" }),
  identity,
  verifyAccount,
  inspect,
  findByTag,
  power,
  disk,
  launch,
  consoleText,
  planChecks,
  planShape: (diskGib) => ({
    volume: { sizeGib: diskGib, type: "managed", encrypted: true, deleteOnTermination: true },
    instance: { publicAddress: null, managedIdentity: null, passwordLogin: false },
    volumeLine: `${diskGib} GiB managed OS disk, encrypted at rest, deleted with the machine`,
    instanceLine: "no public address, no managed identity, SSH key login only",
  }),
  architectureOf,
  chargeCategories,
  checkImportRef,
};
