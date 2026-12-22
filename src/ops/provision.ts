/**
 * `fleet create` without --dry-run: one journaled EC2 instance, enrolled in the tailnet,
 * verified by its host key and bound as ready. A retry, timeout or crash resumes the same
 * operation and never makes a second machine.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { type Context, expandHome } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { step } from "../progress";
import { type AwsScope, aws, callerIdentity } from "../providers/aws";
import {
  describeInstance,
  envMs,
  powerChange,
  TAG_NAME,
  TAG_OPERATION,
  TAG_OWNER,
  waitFor,
  waitForState,
} from "../providers/ec2";
import {
  appendHostKeys,
  checkHostKeys,
  fingerprint,
  type HostKey,
  parseConsoleHostKeys,
  removeHostKeys,
} from "../provision/known-hosts";
import { renderUserData } from "../provision/userdata";
import { shQuote, ssh, sshFailure } from "../ssh/transport";
import { resolveAccount } from "../state/accounts";
import {
  BACKENDS,
  type Backend,
  type HostRecord,
  type LifecycleState,
  loadHosts,
  updateHosts,
  validateName,
} from "../state/hosts";
import { withLock } from "../state/lock";
import {
  abandonCreate,
  loadOperations,
  type Operation,
  openOperation,
  saveOperation,
} from "../state/operations";
import { loadPreset, presetPath } from "../state/presets";
import { missingValue } from "../state/settings";
import { type CreateInput, planCreate, withCreateDefaults } from "./create";
import { tailscaleState } from "./doctor";

/** Test seam: stop the process dead at a named point, as a crash would. */
function crashPoint(ctx: Context, point: string) {
  if (ctx.env.FLEET_TEST_CRASH_AT === point) process.kill(process.pid, "SIGKILL");
}

export interface CreateResult {
  name: string;
  instanceId: string;
  operationId: string;
  account: string;
  accountId: string;
  region: string;
  state: LifecycleState;
  created: boolean;
  resumed: boolean;
  sshTarget: string;
  backend: Backend;
  rexHost: string | null;
  hostKeys: string[];
}

/** The parts of a create request that must match for a retry to resume rather than conflict. */
function fingerprintOf(request: Record<string, unknown>): string {
  const canonical = JSON.stringify(Object.entries(request).sort(([a], [b]) => a.localeCompare(b)));
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

function retryCommand(op: Operation): string {
  const r = op.request;
  return `fleet create ${op.name} --preset ${r.preset} --account ${op.account}${r.sessions === "rex" ? " --sessions rex" : ""} --tailscale-auth-key-file PATH`;
}

/** Attach the allocated machine, its charges and the retry path to a failure after allocation. */
function withRecovery(error: unknown, op: Operation): FleetError {
  const e = toFleetError(error);
  if (["interrupted", "instance_terminated", "tailscale_key_rejected"].includes(e.code)) return e;
  return new FleetError(e.failureClass, e.code, e.message, {
    retryable: e.retryable,
    remedy: `${e.remedy ? `${e.remedy} ` : ""}Instance ${op.instance_id} in ${op.region} (account ${op.account_id}) stays allocated and keeps accruing instance and volume charges. Run the same create again to resume it: ${retryCommand(op)}. Nothing new is created on retry.`,
    details: {
      ...e.details,
      host: op.name,
      instanceId: op.instance_id,
      operationId: op.operation_id,
      state: op.state,
      retry: retryCommand(op),
    },
  });
}

async function setState(
  ctx: Context,
  op: Operation,
  state: LifecycleState,
  record?: Partial<HostRecord>,
) {
  op.state = state;
  saveOperation(ctx, op);
  await updateHosts(ctx, (hosts) => {
    const current = hosts[op.name];
    hosts[op.name] = {
      provider: "aws",
      ownership: "created",
      account: op.account,
      region: op.region,
      resource_id: op.instance_id as string,
      ssh_target: String(op.request.ssh_target),
      sessions: op.request.sessions as Backend,
      ...(current?.rex_host ? { rex_host: current.rex_host } : {}),
      ...record,
      state,
    };
  });
}

// biome-ignore lint/suspicious/noExplicitAny: aws prints untyped JSON; each field is checked where it is read.
type Json = Record<string, any>;

async function instancesByTag(
  ctx: Context,
  scope: AwsScope,
  key: string,
  value: string,
): Promise<Json[]> {
  const r = await aws<Json>(ctx, scope, "ec2", "describe-instances", [
    "--filters",
    `Name=tag:${key},Values=${value}`,
    "Name=instance-state-name,Values=pending,running,stopping,stopped",
  ]);
  return (r.Reservations ?? []).flatMap((res: Json) => res.Instances ?? []);
}

const tagOf = (instance: Json, key: string): string | undefined =>
  (instance.Tags ?? []).find((t: Json) => t.Key === key)?.Value;

export async function createHost(ctx: Context, flags: CreateInput): Promise<CreateResult> {
  const name = validateName(flags.name, "host name");
  const input = withCreateDefaults(ctx, flags);
  if (!input.preset) throw missingValue("preset", "NAME", "preset");
  if (!input.authKeyFile)
    throw missingValue("tailscale-auth-key-file", "PATH", "tailscale_auth_key_file");
  const sessions = input.sessions as Backend;
  if (!BACKENDS.includes(sessions))
    throw usageError(
      `--sessions must be tmux or rex, not ${input.sessions}.`,
      "Use --sessions tmux or --sessions rex.",
    );
  const { alias, record: account } = resolveAccount(ctx, input.account);
  const preset = loadPreset(ctx, input.preset);
  const request: Record<string, unknown> = {
    name,
    preset: input.preset,
    account: alias,
    region: preset.region,
    instance_type: preset.instance_type,
    image: preset.image,
    subnet: preset.subnet,
    security_group: preset.security_group,
    disk_gib: preset.disk_gib,
    ssh_user: preset.ssh_user,
    ssh_target: `${preset.ssh_user}@${name}`,
    ssh_public_key: preset.ssh_public_key,
    setup_script: preset.setup_script ?? null,
    sessions,
  };
  const print = fingerprintOf(request);

  // A different request for a name that is mid-create is a conflict, without waiting for its lock.
  const pending = openOperation(ctx, name, "create");
  if (pending && pending.fingerprint !== print) throw inProgress(pending);

  return withLock(ctx, `host-${name}`, async () => {
    let op = openOperation(ctx, name, "create");
    if (op && op.fingerprint !== print) throw inProgress(op);
    const bound = loadHosts(ctx)[name];
    if (!op && bound) {
      const done = loadOperations(ctx).find(
        (o) =>
          o.kind === "create" &&
          o.name === name &&
          o.state === "ready" &&
          o.instance_id === bound.resource_id,
      );
      if (done && done.fingerprint === print) return result(op ?? done, bound, false, false, []);
      throw new FleetError(
        "conflict",
        "host_exists",
        `${name} is already bound${bound.resource_id ? ` to ${bound.resource_id}` : ""}.`,
        {
          remedy: `Choose another name, or fleet remove ${name} first.`,
          details: { host: name },
        },
      );
    }

    const scope: AwsScope = { profile: account.profile, region: preset.region };
    const identity = await callerIdentity(ctx, scope);
    const expected = op?.account_id ?? account.account_id;
    if (expected && identity.account !== expected) {
      throw new FleetError(
        "access",
        "account_mismatch",
        `Profile ${account.profile} resolves to account ${identity.account}, not the recorded ${expected}. Nothing was changed.`,
        {
          remedy: `Log in to account ${expected} with this profile, or check the account reference.`,
          details: { recorded: expected, resolved: identity.account },
        },
      );
    }

    if (op?.instance_id) {
      const gone = op.instance_id;
      const view = await describeInstance(ctx, scope, gone);
      if (!view || view.state === "terminated" || view.state === "shutting-down") {
        await updateHosts(ctx, (hosts) => {
          if (hosts[name]?.resource_id === gone) delete hosts[name];
        });
        abandonCreate(ctx, name);
        op = undefined;
        if (!ctx.json)
          ctx.io.stderr(
            `The earlier create's instance ${gone} no longer exists, so this makes a new one.\n`,
          );
      }
    }
    const resumed = op !== undefined;

    let plan: Awaited<ReturnType<typeof planCreate>> | undefined;
    if (!op) {
      plan = await planCreate(ctx, { ...input, dryRun: false, sessions });
      const unresolved = plan.checks.filter((c) => c.status !== "passed");
      if (unresolved.length > 0) {
        throw new FleetError(
          "unavailable",
          "provider_check_unresolved",
          `Fleet could not check ${unresolved.map((c) => c.id).join(", ")}; nothing was created.`,
          {
            retryable: true,
            remedy: "Run fleet create --dry-run to see why, fix it, and try again.",
            details: { checks: unresolved },
          },
        );
      }
      const now = new Date().toISOString();
      op = {
        schema_version: 1,
        operation_id: `fleet-${crypto.randomUUID()}`,
        kind: "create",
        name,
        account: alias,
        account_id: identity.account,
        region: preset.region,
        fingerprint: print,
        request: { ...request, root_device: plan.image.rootDevice ?? "/dev/sda1" },
        state: "intent",
        instance_id: null,
        created_at: now,
        updated_at: now,
      };
      saveOperation(ctx, op);
    }
    const current = op;

    // Allocate, or find what an earlier run allocated.
    if (!current.instance_id) {
      if (!ctx.json)
        ctx.io.stderr(
          `Creating ${name}: ${current.request.instance_type} in ${current.region}, account ${current.account}\n`,
        );
      const id = await step(
        ctx,
        {
          id: "instance_requested",
          doing: "Asking AWS for the instance",
          done: "Instance requested",
        },
        () =>
          allocate(
            ctx,
            scope,
            current,
            input.authKeyFile as string,
            presetPath(ctx, input.preset as string),
          ),
      );
      crashPoint(ctx, "after-run-instances");
      current.instance_id = id;
      await setState(ctx, current, "allocated");
    }

    try {
      const keys = await verifyHostKey(ctx, scope, current);
      await firstBoot(ctx, scope, current, resumed);
      let rexHost: string | null = null;
      if (sessions === "rex") {
        rexHost = await step(
          ctx,
          { id: "rex_installed", doing: "Installing Rex on the machine", done: "Rex installed" },
          () => installRex(ctx, current),
        );
      }
      await setState(ctx, current, "ready", rexHost ? { rex_host: rexHost } : {});
      const binding = loadHosts(ctx)[name] as HostRecord;
      return result(current, binding, true, resumed, keys);
    } catch (error) {
      current.last_error = toFleetError(error).message;
      saveOperation(ctx, current);
      throw withRecovery(error, current);
    }
  });
}

function inProgress(op: Operation): FleetError {
  return new FleetError(
    "conflict",
    "create_in_progress",
    `A different create for ${op.name} is in progress (operation ${op.operation_id}, state ${op.state}).`,
    {
      remedy: `Finish it with the original request (${retryCommand(op)}), or wait for it, before asking for something else.`,
      details: {
        host: op.name,
        operationId: op.operation_id,
        state: op.state,
        instanceId: op.instance_id,
      },
    },
  );
}

function result(
  op: Operation,
  binding: HostRecord,
  created: boolean,
  resumed: boolean,
  keys: HostKey[],
): CreateResult {
  return {
    name: op.name,
    instanceId: op.instance_id as string,
    operationId: op.operation_id,
    account: op.account,
    accountId: op.account_id,
    region: op.region,
    state: binding.state ?? "ready",
    created,
    resumed,
    sshTarget: binding.ssh_target,
    backend: binding.sessions,
    rexHost: binding.rex_host ?? null,
    hostKeys: keys.map(fingerprint),
  };
}

/** The key in the file, refused when it cannot be a Tailscale auth key. Its text is never shown. */
function readAuthKey(file: string): string {
  const key = readFileSync(file, "utf8").trim();
  const remedy =
    "Generate a one-off auth key in the Tailscale admin console (Settings, Keys) and save only that key in the file. Nothing was created.";
  if (!key) throw usageError(`${file} is empty.`, remedy);
  if (key.startsWith("tskey-api-"))
    throw usageError(`${file} holds a Tailscale API access token, not an auth key.`, remedy);
  if (!/^tskey-(auth|client)-[A-Za-z0-9_-]+$/.test(key))
    throw usageError(
      `${file} does not hold a Tailscale auth key (one line, tskey-auth-...).`,
      remedy,
    );
  return key;
}

/** Reconcile by tags, then (re)issue run-instances with the operation's client token. */
async function allocate(
  ctx: Context,
  scope: AwsScope,
  op: Operation,
  authKeyFile: string,
  presetFile: string,
): Promise<string> {
  const ours = await instancesByTag(ctx, scope, TAG_OPERATION, op.operation_id);
  if (ours.length > 1) {
    throw new FleetError(
      "conflict",
      "create_ambiguous",
      `${ours.length} instances carry operation ${op.operation_id}.`,
      {
        remedy: "Inspect them in the EC2 console and terminate the extras; Fleet will not guess.",
        details: { instanceIds: ours.map((i) => i.InstanceId) },
      },
    );
  }
  if (ours[0]) return ours[0].InstanceId as string;
  const others = (await instancesByTag(ctx, scope, TAG_NAME, op.name)).filter(
    (i) => tagOf(i, TAG_OPERATION) !== op.operation_id,
  );
  if (others.length > 0) {
    throw new FleetError(
      "conflict",
      "name_in_use",
      `Another Fleet instance named ${op.name} exists in ${scope.region}: ${others.map((i) => i.InstanceId).join(", ")}.`,
      {
        remedy: `Re-add it with fleet add ${op.name} --account ${op.account} --id ID --region ${scope.region}, or destroy it first.`,
        details: { instanceIds: others.map((i) => i.InstanceId) },
      },
    );
  }

  // Only now, just before the billable request, is the auth key read.
  if (!existsSync(authKeyFile)) {
    throw usageError(
      `${authKeyFile} does not exist.`,
      "Generate a one-off auth key in the Tailscale admin console, save it to a file, and pass that file.",
    );
  }
  const authKey = readAuthKey(authKeyFile);
  const r = op.request;
  const local = (p: string, base: string) => {
    const e = expandHome(p, ctx.env);
    return isAbsolute(e) ? e : join(base, e);
  };
  const publicKey = readFileSync(local(String(r.ssh_public_key), ctx.home), "utf8");
  const setupScript = r.setup_script
    ? readFileSync(local(String(r.setup_script), dirname(presetFile)), "utf8")
    : undefined;
  const userData = renderUserData({
    name: op.name,
    sshUser: String(r.ssh_user),
    publicKey,
    authKey,
    setupScript,
  });
  const tags = [
    { Key: TAG_OWNER, Value: "fleet" },
    { Key: TAG_NAME, Value: op.name },
    { Key: TAG_OPERATION, Value: op.operation_id },
    { Key: "Name", Value: op.name },
  ];
  const created = await aws<Json>(
    ctx,
    scope,
    "ec2",
    "run-instances",
    [
      "--image-id",
      String(r.image),
      "--instance-type",
      String(r.instance_type),
      "--subnet-id",
      String(r.subnet),
      "--security-group-ids",
      String(r.security_group),
      "--count",
      "1",
      "--client-token",
      op.operation_id,
      "--metadata-options",
      "HttpTokens=required,HttpEndpoint=enabled",
      "--block-device-mappings",
      JSON.stringify([
        {
          DeviceName: r.root_device,
          Ebs: {
            VolumeSize: r.disk_gib,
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
    { stdin: userData, deadlineMs: 120_000 },
  );
  const id = created.Instances?.[0]?.InstanceId;
  if (typeof id !== "string") {
    throw new FleetError(
      "unavailable",
      "create_uncertain",
      "run-instances returned no instance ID.",
      {
        retryable: true,
        remedy:
          "Run the same create again; Fleet reconciles by the operation's client token and tags.",
      },
    );
  }
  return id;
}

/** The newest console output. Older instance types have no --latest and get the buffered one. */
async function consoleText(ctx: Context, scope: AwsScope, id: string): Promise<string> {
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

/**
 * Stop on a first-boot failure that the console reports. A rejected auth key leaves a machine
 * nobody can reach, so the instance this create made is deleted before the error is raised.
 */
async function failFromConsole(
  ctx: Context,
  scope: AwsScope,
  op: Operation,
  text: string,
  only: "tailnet" | "any" = "any",
) {
  const marks = [...text.matchAll(/fleet-boot:([a-z-]+)(?: line (\d+))?/g)];
  const has = (name: string) => marks.find((m) => m[1] === name);
  const id = op.instance_id as string;
  const unreachable = `It never joined the tailnet, so it cannot be repaired: fleet destroy ${op.name} --confirm ${op.name}, then create again.`;
  if (has("tailscale-key-rejected")) {
    let deleted = true;
    try {
      await powerChange(ctx, scope, "terminate", id);
      await waitForState(ctx, scope, id, ["terminated"]);
      removeHostKeys(ctx, op.name);
      await updateHosts(ctx, (hosts) => {
        if (hosts[op.name]?.resource_id === id) delete hosts[op.name];
      });
      op.state = "abandoned";
      saveOperation(ctx, op);
    } catch (error) {
      if (toFleetError(error).code === "interrupted") throw error;
      deleted = false;
    }
    throw new FleetError(
      "access",
      "tailscale_key_rejected",
      `Tailscale rejected the auth key, so ${op.name} could not join your tailnet.`,
      {
        remedy: `${
          deleted
            ? `Instance ${id} was deleted, so nothing is left running.`
            : `Fleet could not delete instance ${id}, which is still charging: fleet destroy ${op.name} --confirm ${op.name}.`
        } A one-off key works once and expires; generate a new one in the Tailscale admin console (Settings, Keys), then run the same create again.`,
        details: { host: op.name, instanceId: id, deleted },
      },
    );
  }
  if (has("tailscale-failed")) {
    throw new FleetError(
      "other",
      "tailscale_up_failed",
      `${op.name} could not join your tailnet: tailscale up failed on the machine.`,
      { remedy: unreachable },
    );
  }
  const failed = only === "any" ? has("base-failed") : undefined;
  if (failed) {
    throw new FleetError(
      "other",
      "first_boot_failed",
      `The Fleet base install failed on ${op.name}${failed[2] ? ` (line ${failed[2]} of the first-boot script)` : ""}.`,
      {
        remedy: `Read the instance's system log in the EC2 console. ${unreachable}`,
      },
    );
  }
}

/** Wait for the console's host keys, check them against known_hosts and record them. */
async function verifyHostKey(ctx: Context, scope: AwsScope, op: Operation): Promise<HostKey[]> {
  const id = op.instance_id as string;
  await waitFor(
    ctx,
    { id: "instance_running", doing: "Starting the instance", done: `Instance ${id} is running` },
    envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
    async () => {
      const r = await aws<Json>(ctx, scope, "ec2", "describe-instances", ["--instance-ids", id]);
      const state = r.Reservations?.[0]?.Instances?.[0]?.State?.Name;
      if (state === "terminated" || state === "shutting-down") {
        throw new FleetError("conflict", "instance_terminated", `${id} is ${state}.`, {
          remedy: "Something outside Fleet ended it. Run the same create again to make a new one.",
        });
      }
      return state === "running" ? true : undefined;
    },
    () =>
      new FleetError(
        "unavailable",
        "instance_start_timeout",
        `${id} did not reach running in time.`,
        { retryable: true },
      ),
  );
  if (op.state !== "allocated") return [];
  const keys = await waitFor(
    ctx,
    {
      id: "host_identity",
      doing: "Reading the machine's identity from its console",
      done: "Machine identity read",
    },
    envMs(ctx, "FLEET_CONSOLE_TIMEOUT_MS", 900_000),
    async () => {
      const text = await consoleText(ctx, scope, id);
      const found = parseConsoleHostKeys(text);
      await failFromConsole(ctx, scope, op, text, found.length > 0 ? "tailnet" : "any");
      return found.length > 0 ? found : undefined;
    },
    () =>
      new FleetError(
        "unavailable",
        "host_key_timeout",
        `The console output of ${id} showed no SSH host keys before the deadline.`,
        {
          retryable: true,
          remedy:
            "The console can lag the boot by minutes. Fleet accepts no key it has not read from the console.",
        },
      ),
  );
  const fresh = checkHostKeys(ctx, op.name, id, keys);
  if (fresh.length > 0 && ctx.json) {
    throw new FleetError(
      "access",
      "host_verification_required",
      `Host verification for ${op.name} (${id}) needs a person.`,
      {
        remedy: `Run the same create without --json to record ${fresh.map(fingerprint).join(", ")} in known_hosts.`,
        details: { presented: fresh.map(fingerprint) },
      },
    );
  }
  appendHostKeys(ctx, op.name, fresh);
  if (!ctx.json) {
    for (const k of fresh)
      ctx.io.stderr(
        `  recorded host key for ${op.name}: ${fingerprint(k)} (from the EC2 console)\n`,
      );
  }
  await setState(ctx, op, "bootstrapping");
  return keys;
}

const BOOT_PROBE =
  'for f in base-done base-failed setup-done setup-failed; do [ -e "$HOME/.fleet/boot/$f" ] && echo "fleet-boot:$f"; done; true';

/** Poll the first-boot markers over SSH. A failed setup is rerun once on a resumed create. */
async function firstBoot(ctx: Context, scope: AwsScope, op: Operation, resumed: boolean) {
  const target = String(op.request.ssh_target);
  const hasSetup = Boolean(op.request.setup_script);
  let unresolved = false;

  /** The markers on the machine, or undefined while SSH cannot reach it. */
  const probe = async (): Promise<Set<string> | undefined> => {
    const r = await ssh(ctx, {
      target,
      command: BOOT_PROBE,
      phase: "first boot probe",
      approval: "fail",
    });
    const failure = sshFailure(target, r);
    if (
      failure?.code === "ssh_approval_required" ||
      failure?.code === "host_key_verification_failed" ||
      failure?.code === "ssh_auth_failed"
    )
      throw failure;
    unresolved = failure?.code === "name_resolution_failed";
    if (unresolved) {
      const state = await tailscaleState(ctx);
      if (state !== null && state !== "Running") {
        throw new FleetError(
          "unavailable",
          "name_resolution_failed",
          `Cannot resolve ${op.name}, and local Tailscale is disconnected (${state}).`,
          {
            retryable: true,
            remedy: "Connect Tailscale on this Mac (open the Tailscale app, or run tailscale up).",
            details: { hostname: op.name, tailscale: state },
          },
        );
      }
    }
    if (r.exitCode !== 0) {
      await failFromConsole(
        ctx,
        scope,
        op,
        await consoleText(ctx, scope, op.instance_id as string),
      );
      return undefined;
    }
    const marks = new Set(
      [...r.stdout.matchAll(/^fleet-boot:(\S+)$/gm)].map((m) => m[1] as string),
    );
    if (marks.has("base-failed")) {
      throw new FleetError(
        "other",
        "first_boot_failed",
        `The Fleet base install failed on ${op.name}.`,
        {
          remedy: `Read ssh ${target} cat ~/.fleet/boot/base-failed.log and /var/log/cloud-init-output.log.`,
        },
      );
    }
    return marks;
  };
  const timeout = () =>
    new FleetError(
      "unavailable",
      "first_boot_timeout",
      unresolved
        ? `${op.name} did not finish first boot in time: the name ${op.name} did not resolve.`
        : `${op.name} did not finish first boot in time.`,
      {
        retryable: true,
        remedy:
          "Check that the auth key was valid and the machine shows in the Tailscale admin console.",
      },
    );

  await waitFor(
    ctx,
    {
      id: "tailnet_joined",
      doing: `Waiting for ${op.name} to install its base and join your tailnet`,
      done: `${op.name} joined your tailnet`,
    },
    envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
    async () => ((await probe())?.has("base-done") ? true : undefined),
    timeout,
  );
  if (!hasSetup) return;

  let reran = false;
  await waitFor(
    ctx,
    { id: "setup_script", doing: "Running the setup script", done: "Setup script finished" },
    envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
    async () => {
      const marks = await probe();
      if (!marks) return undefined;
      if (marks.has("setup-done")) return true;
      if (!marks.has("setup-failed")) return undefined;
      if (!resumed || reran) {
        throw new FleetError(
          "other",
          "setup_failed",
          `The preset's setup script failed on ${op.name}.`,
          {
            remedy: `Read ssh ${target} cat ~/.fleet/boot/setup.log, fix the script, then rerun the create to run it again.`,
          },
        );
      }
      reran = true;
      await rerunSetup(ctx, op, target);
      return true;
    },
    timeout,
  );
}

async function rerunSetup(ctx: Context, op: Operation, target: string) {
  if (!ctx.json) ctx.io.stderr(`  running the setup script again on ${op.name}\n`);
  const script =
    'cd ~ && bash -l "$HOME/.fleet/boot/setup.sh" > "$HOME/.fleet/boot/setup.log" 2>&1 && rm -f "$HOME/.fleet/boot/setup-failed" && : > "$HOME/.fleet/boot/setup-done"';
  const r = await ssh(ctx, {
    target,
    command: `bash -c ${shQuote(script)}`,
    phase: "setup rerun",
    deadlineMs: null,
    approval: "fail",
  });
  if (r.exitCode !== 0) {
    throw new FleetError(
      "other",
      "setup_failed",
      `The preset's setup script failed again on ${op.name}.`,
      {
        remedy: `Read ssh ${target} cat ~/.fleet/boot/setup.log, fix the script, then rerun the create.`,
      },
    );
  }
}

async function installRex(ctx: Context, op: Operation): Promise<string> {
  const target = String(op.request.ssh_target);
  const r = await ctx.runner.run(
    "rex",
    ["server", "install", "--yes", "--label", op.name, `ssh://${target}`],
    {
      deadlineMs: 600_000,
      phase: "rex server install",
    },
  );
  if (r.exitCode !== 0) {
    throw new FleetError(
      "other",
      "rex_install_failed",
      `rex server install ssh://${target} failed: ${r.stderr.trim().split("\n").pop() ?? `exit ${r.exitCode}`}`,
      {
        remedy: "Check rex doctor on this machine, then rerun the create.",
        details: { rexExitCode: r.exitCode },
      },
    );
  }
  return op.name;
}
