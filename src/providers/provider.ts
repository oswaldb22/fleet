/**
 * The provider seam: what Fleet asks of a cloud that can create and power machines.
 * The operations in src/ops call a Provider and never a cloud's CLI. An adopted SSH host
 * has no provider behind it and no lifecycle.
 */
import type { Context } from "../context";
import type { AccountRecord } from "../state/accounts";
import type { Backend } from "../state/hosts";
import type { AwsPreset } from "../state/presets";

/** Tags every machine Fleet creates carries; ownership and reconciliation read them. */
export const TAG_OWNER = "fleet:owner";
export const TAG_NAME = "fleet:name";
export const TAG_OPERATION = "fleet:operation-id";

/** Where a call goes: the account's local profile and the machine's region. */
export interface Scope {
  profile: string;
  region: string;
}

export interface Identity {
  account: string;
  arn: string;
}

/**
 * A machine as its provider reports it. `state` uses one vocabulary for every provider:
 * pending, running, stopping, stopped, shutting-down, terminated. An adapter maps its own
 * names onto these, since they appear in Fleet's output.
 */
export interface MachineView {
  id: string;
  state: string;
  launchTime: string | null;
  tags: Record<string, string>;
  volumeId: string | null;
  instanceType: string | null;
  imageId: string | null;
  subnetId: string | null;
  securityGroups: string[];
}

export type PowerAction = "start" | "stop" | "terminate";

/** One machine to allocate. The user-data holds the tailnet auth key and travels on stdin. */
export interface LaunchRequest {
  name: string;
  operationId: string;
  image: string;
  instanceType: string;
  subnet: string;
  securityGroup: string;
  rootDevice: string;
  diskGib: number;
  userData: string;
  /** The SSH user and public key, for a provider that wants them at allocation. */
  sshUser: string;
  publicKey: string;
  /** Where the machine goes, for a provider that groups resources. */
  resourceGroup?: string;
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
    | "resource_group"
    | "ssh_public_key"
    | "setup_script";
  status: CheckStatus;
  observed: string;
}

export interface CreatePlan {
  name: string;
  account: { alias: string; provider: ProviderName; profile: string; accountId: string | null };
  region: string;
  resourceGroup?: string;
  image: {
    id: string;
    architecture: string | null;
    name: string | null;
    rootDevice: string | null;
  };
  instanceType: { type: string; architecture: string | null };
  subnet: { id: string; vpc: string | null; availabilityZone: string | null };
  securityGroup: { id: string; name: string | null; inboundRules: number | null };
  volume: { sizeGib: number; type: string; encrypted: true; deleteOnTermination: true };
  /** Fixed properties of the machine, in the provider's own terms. */
  instance: Record<string, boolean | string | null>;
  ssh: { user: string; target: string; publicKey: string };
  tailscale: { hostname: string; authKeyFile: string | null };
  sessions: Backend;
  setupScript: string | null;
  chargeCategories: string[];
  checks: PlanCheck[];
  allocated: false;
}

export type RecordCheck = (id: PlanCheck["id"], status: CheckStatus, observed: string) => void;

/** The providers with a lifecycle. Adding one means an adapter and an entry in the registry. */
export type ProviderName = "aws" | "azure";

export interface Provider {
  readonly name: ProviderName;
  /** How messages name the cloud, and where the host keys of a new machine are read. */
  readonly words: { cloud: string; console: string };
  /** What an account ID looks like, so a recorded one can be checked. */
  readonly accountId: { pattern: RegExp; rule: string };
  /** What `--profile` names for this provider, in an error's words. */
  readonly profileWord: string;
  /** Whether a bound machine's launch settings can be read back into a preset. */
  readonly savesPresets: boolean;

  /** Who the profile is, when no region is known yet. */
  accountIdentity(ctx: Context, profile: string): Promise<Identity>;
  identity(ctx: Context, scope: Scope): Promise<Identity>;
  /** Fail with exit 5 unless the profile resolves to the expected account. Returns the account. */
  verifyAccount(ctx: Context, scope: Scope, expected: string | undefined): Promise<string>;

  /** The machine, or null when the provider says it does not exist. */
  inspect(ctx: Context, scope: Scope, id: string): Promise<MachineView | null>;
  /** Machines that still exist (not terminated) and carry the tag. */
  findByTag(ctx: Context, scope: Scope, key: string, value: string): Promise<MachineView[]>;
  power(ctx: Context, scope: Scope, action: PowerAction, id: string): Promise<void>;
  /** A machine's disk, or null once it is gone. */
  disk(ctx: Context, scope: Scope, id: string): Promise<{ size: number; state: string } | null>;

  /**
   * Allocate one machine, tagged for Fleet, idempotent on the operation ID. Returns its ID,
   * or null when the provider answered without one.
   */
  launch(ctx: Context, scope: Scope, request: LaunchRequest): Promise<string | null>;
  /** The newest console output, where first boot prints the host keys and its marks. */
  consoleText(ctx: Context, scope: Scope, id: string): Promise<string>;

  /** The read-only checks of a create plan; fills what it learns into the plan. */
  planChecks(
    ctx: Context,
    scope: Scope,
    account: AccountRecord,
    plan: CreatePlan,
    check: RecordCheck,
  ): Promise<void>;
  /** The CPU architecture a machine size implies, when its name tells. */
  architectureOf(instanceType: string): "arm64" | "x86_64" | null;
  /** The disk and machine properties every create uses, and how a plan words them. */
  planShape(diskGib: number): {
    volume: CreatePlan["volume"];
    instance: CreatePlan["instance"];
    volumeLine: string;
    instanceLine: string;
  };
  /** What a machine made from the preset is billed for, in words. */
  chargeCategories(preset: AwsPreset): string[];
  /** Refuse a machine ID or region that cannot be this provider's, with exit 2. */
  checkImportRef(id: string, region: string): void;
}
