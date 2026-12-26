/**
 * Start, stop, destroy, remove and import for Fleet-managed EC2 machines.
 * Every provider mutation verifies the account identity first.
 */
import { confirm } from "../cli/prompt";
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { isProviderName, providerFor } from "../providers";
import {
  type MachineView,
  type Provider,
  type Scope,
  TAG_NAME,
  TAG_OWNER,
} from "../providers/provider";
import { envMs, waitFor, waitForState } from "../providers/wait";
import { removeHostKeys } from "../provision/known-hosts";
import { closeConnection } from "../ssh/transport";
import { type AccountRecord, resolveAccount } from "../state/accounts";
import { readToml } from "../state/files";
import { getHost, type HostRecord, updateHosts, validateName } from "../state/hosts";
import { withLock } from "../state/lock";
import {
  abandonCreate,
  loadOperations,
  type Operation,
  openOperation,
  saveOperation,
} from "../state/operations";
import { type AwsPreset, presetPath, writePreset } from "../state/presets";
import { addHost, checkReachable } from "./hosts";
import { listSessions } from "./sessions";

export interface Managed {
  name: string;
  record: HostRecord;
  account: AccountRecord;
  alias: string;
  provider: Provider;
  scope: Scope;
  instanceId: string;
}

/** A binding Fleet can power and destroy: an EC2 instance. An SSH-only host exits 7. */
export function managed(ctx: Context, name: string, verb: string): Managed {
  const record = getHost(ctx, name);
  if (
    !isProviderName(record.provider) ||
    !record.account ||
    !record.region ||
    !record.resource_id
  ) {
    throw new FleetError(
      "unsupported",
      "not_managed",
      `${name} is an SSH host; Fleet cannot ${verb} it.`,
      {
        remedy: `Power it by its own means. fleet ${verb} works on EC2 machines Fleet created or imported.`,
        details: { host: name, provider: record.provider },
      },
    );
  }
  const { alias, record: account } = resolveAccount(ctx, record.account);
  return {
    name,
    record,
    account,
    alias,
    provider: providerFor(record.provider),
    scope: { profile: account.profile, region: record.region },
    instanceId: record.resource_id,
  };
}

function gone(m: Managed): FleetError {
  return new FleetError(
    "unknownTarget",
    "instance_not_found",
    `${m.instanceId} (${m.name}) no longer exists in ${m.scope.region}.`,
    {
      remedy: `Forget the binding with fleet remove ${m.name}.`,
      details: { host: m.name, instanceId: m.instanceId },
    },
  );
}

/** Wait until SSH answers. Readiness is reported apart from the provider state. */
async function waitReady(
  ctx: Context,
  m: Managed,
): Promise<{ ready: boolean; reason: string | null }> {
  try {
    await waitFor(
      ctx,
      { id: "ssh_ready", doing: `Waiting for SSH on ${m.name}`, done: "SSH is answering" },
      envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
      async () => ((await checkReachable(ctx, m.record.ssh_target)).reachable ? true : undefined),
      () =>
        new FleetError(
          "unavailable",
          "host_not_ready",
          `${m.name} is running but SSH did not answer in time.`,
        ),
    );
    return { ready: true, reason: null };
  } catch (error) {
    return { ready: false, reason: toFleetError(error).message };
  }
}

export async function startHost(ctx: Context, rawName: string) {
  const name = validateName(rawName, "host name");
  const m = managed(ctx, name, "start");
  const result = await withLock(ctx, `host-${name}`, async () => {
    await m.provider.verifyAccount(ctx, m.scope, m.account.account_id);
    let view = await m.provider.inspect(ctx, m.scope, m.instanceId);
    if (!view || view.state === "terminated" || view.state === "shutting-down") throw gone(m);
    if (view.state === "running") return { changed: false, view };
    if (view.state === "stopping")
      view = await waitForState(ctx, m.provider, m.scope, m.instanceId, ["stopped"]);
    if (view.state === "stopped") {
      await m.provider.power(ctx, m.scope, "start", m.instanceId);
    }
    return {
      changed: true,
      view: await waitForState(ctx, m.provider, m.scope, m.instanceId, ["running"]),
    };
  });
  const keptConnectionDiedWithTheStop = result.changed;
  if (keptConnectionDiedWithTheStop) await closeConnection(ctx, m.record.ssh_target);
  const readiness = result.changed
    ? await waitReady(ctx, m)
    : await checkReachable(ctx, m.record.ssh_target).then((r) => ({
        ready: r.reachable,
        reason: r.reason,
      }));
  return {
    name,
    instanceId: m.instanceId,
    providerState: result.view.state,
    changed: result.changed,
    ready: readiness.ready,
    readinessReason: readiness.reason,
  };
}

export async function stopHost(ctx: Context, rawName: string, yes: boolean) {
  const name = validateName(rawName, "host name");
  const m = managed(ctx, name, "stop");
  return withLock(ctx, `host-${name}`, async () => {
    await m.provider.verifyAccount(ctx, m.scope, m.account.account_id);
    const view = await m.provider.inspect(ctx, m.scope, m.instanceId);
    if (!view || view.state === "terminated" || view.state === "shutting-down") throw gone(m);
    const volume = `The root volume${view.volumeId ? ` ${view.volumeId}` : ""} persists while stopped and keeps billing for its storage.`;
    if (view.state === "stopped") {
      await closeConnection(ctx, m.record.ssh_target);
      return {
        name,
        instanceId: m.instanceId,
        providerState: "stopped",
        changed: false,
        sessions: [],
        note: volume,
      };
    }
    let sessions: { label: string; sessionId: string | null; backend: string }[] = [];
    let unknown: string | null = null;
    try {
      sessions = (await listSessions(ctx, name)).map((s) => ({
        label: s.label ?? "",
        sessionId: s.sessionId,
        backend: s.backend,
      }));
    } catch (error) {
      unknown = toFleetError(error).message;
    }
    if (!ctx.json) {
      if (unknown) ctx.io.stderr(`Cannot read the sessions on ${name}: ${unknown}\n`);
      else if (sessions.length) {
        ctx.io.stderr(
          `Sessions on ${name}, which stopping ends:\n${sessions.map((s) => `  ${s.backend} ${s.label} (${s.sessionId})`).join("\n")}\n`,
        );
      }
    }
    if (unknown || sessions.length > 0) {
      await confirm(
        ctx,
        `Stop ${name} (${m.instanceId})?`,
        yes,
        `Stopping ${name}, which has ${unknown ? "sessions Fleet could not read" : `${sessions.length} session(s)`},`,
      );
    }
    await m.provider.power(ctx, m.scope, "stop", m.instanceId);
    await closeConnection(ctx, m.record.ssh_target);
    const after = await waitForState(ctx, m.provider, m.scope, m.instanceId, ["stopped"]);
    return {
      name,
      instanceId: m.instanceId,
      providerState: after.state,
      changed: true,
      sessions,
      note: volume,
    };
  });
}

export async function destroyHost(ctx: Context, rawName: string, confirmName: string | undefined) {
  const name = validateName(rawName, "host name");
  if (confirmName !== name) {
    throw new FleetError(
      "conflict",
      "confirmation_required",
      `fleet destroy needs --confirm ${name}.`,
      {
        remedy: `Repeat the name to confirm: fleet destroy ${name} --confirm ${name}`,
        details: { host: name, confirm: confirmName ?? null },
      },
    );
  }
  const m = managed(ctx, name, "destroy");
  return withLock(ctx, `host-${name}`, async () => {
    if (m.record.ownership !== "created") {
      throw refused(m, `${name} is adopted: Fleet did not create it and never destroys it.`);
    }
    const accountId = await m.provider.verifyAccount(ctx, m.scope, m.account.account_id);
    let op = openOperation(ctx, name, "destroy");
    const view = await m.provider.inspect(ctx, m.scope, m.instanceId);
    const terminated = !view || view.state === "terminated";
    if (view && (view.tags[TAG_OWNER] !== "fleet" || view.tags[TAG_NAME] !== name)) {
      throw refused(m, `${m.instanceId} does not carry Fleet's ownership tag for ${name}.`);
    }
    if (!view && !op) throw gone(m);
    const volumeId = (op?.request.volume_id as string | null | undefined) ?? view?.volumeId ?? null;
    if (!ctx.json) {
      ctx.io.stderr(
        `Destroying ${name}: account ${m.alias} (${accountId}), region ${m.scope.region}, instance ${m.instanceId}, root volume ${volumeId ?? "unknown"}.\n`,
      );
    }
    if (!op) {
      const now = new Date().toISOString();
      op = {
        schema_version: 1,
        operation_id: `fleet-${crypto.randomUUID()}`,
        kind: "destroy",
        name,
        account: m.alias,
        account_id: accountId,
        region: m.scope.region,
        fingerprint: m.instanceId,
        request: { volume_id: volumeId },
        state: "destroying",
        instance_id: m.instanceId,
        created_at: now,
        updated_at: now,
      };
      saveOperation(ctx, op);
    }
    if (!terminated) {
      await m.provider.power(ctx, m.scope, "terminate", m.instanceId);
      if (ctx.env.FLEET_TEST_CRASH_AT === "after-terminate") process.kill(process.pid, "SIGKILL");
    }
    await closeConnection(ctx, m.record.ssh_target);
    await waitForState(ctx, m.provider, m.scope, m.instanceId, ["terminated"]);
    if (volumeId) {
      await waitFor(
        ctx,
        { id: "volume_deleted", doing: "Deleting the root volume", done: "Root volume deleted" },
        envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
        async () => ((await m.provider.disk(ctx, m.scope, volumeId)) ? undefined : true),
        () =>
          new FleetError(
            "unavailable",
            "volume_still_exists",
            `${m.instanceId} is terminated but its root volume ${volumeId} still exists.`,
            {
              retryable: true,
              remedy: `Run fleet destroy ${name} --confirm ${name} again to finish; the binding stays until the volume is gone.`,
              details: { instanceId: m.instanceId, volumeId },
            },
          ),
      );
    }
    const knownHosts = removeHostKeys(ctx, name);
    const leftovers: string[] = [
      `tailnet node ${name}: remove it in the Tailscale admin console (Machines)`,
    ];
    let rexHost: string | null = null;
    if (m.record.rex_host) {
      const r = await ctx.runner.run("rex", ["hosts", "remove", m.record.rex_host], {
        deadlineMs: 30_000,
        phase: "rex hosts remove",
      });
      if (r.exitCode === 0) rexHost = m.record.rex_host;
      else
        leftovers.push(
          `Rex host ${m.record.rex_host}: rex hosts remove ${m.record.rex_host} failed (${r.stderr.trim().split("\n").pop() ?? r.exitCode})`,
        );
    }
    await updateHosts(ctx, (hosts) => {
      delete hosts[name];
    });
    op.state = "destroyed";
    saveOperation(ctx, op);
    abandonCreate(ctx, name);
    return {
      name,
      account: m.alias,
      accountId,
      region: m.scope.region,
      instanceId: m.instanceId,
      volumeId,
      removed: { binding: true, knownHostsEntries: knownHosts, rexHost },
      leftovers,
    };
  });
}

function refused(m: Managed, why: string): FleetError {
  return new FleetError("unsupported", "destroy_refused", `${why} Nothing was changed.`, {
    remedy: `Forget the binding with fleet remove ${m.name}; terminate the instance yourself if you mean to.`,
    details: { host: m.name, instanceId: m.instanceId, ownership: m.record.ownership },
  });
}

/** Forget a binding. A managed instance that still exists needs confirmation, and is left running. */
export async function removeManaged(ctx: Context, name: string, yes: boolean) {
  const m = managed(ctx, name, "remove");
  let view: MachineView | null = null;
  let unknown: string | null = null;
  try {
    view = await m.provider.inspect(ctx, m.scope, m.instanceId);
  } catch (error) {
    unknown = toFleetError(error).message;
  }
  const exists = unknown !== null || (view !== null && view.state !== "terminated");
  const retained = exists
    ? [
        `instance ${m.instanceId} in ${m.scope.region} (${view?.state ?? "state unknown"}), billed while it runs`,
        `root volume ${view?.volumeId ?? "of the instance"}, billed for storage until the instance is terminated`,
        `tailnet node ${name} and its known_hosts entry`,
      ]
    : [];
  if (exists) {
    if (!ctx.json)
      ctx.io.stderr(
        `Removing ${name} keeps these, still billing:\n${retained.map((r) => `  ${r}`).join("\n")}\n`,
      );
    await confirm(
      ctx,
      `Forget ${name}?`,
      yes,
      `Removing ${name} while ${m.instanceId} ${unknown ? "may still exist" : "still exists"}`,
    );
  }
  await withLock(ctx, `host-${name}`, async () => {
    await updateHosts(ctx, (hosts) => {
      delete hosts[name];
    });
    abandonCreate(ctx, name);
  });
  await closeConnection(ctx, m.record.ssh_target);
  return {
    name,
    removed: m.record,
    retained,
    reAdd: exists
      ? `fleet add ${name} --account ${m.alias} --id ${m.instanceId} --region ${m.scope.region} --ssh ${m.record.ssh_target}`
      : null,
  };
}

export interface ImportRequest {
  name: string;
  account?: string;
  id?: string;
  region?: string;
  ssh?: string;
  sessions?: string;
}

/** fleet add NAME --account A --id ID --region R --ssh TARGET: bind an existing instance. */
export async function importInstance(ctx: Context, req: ImportRequest) {
  const name = validateName(req.name, "host name");
  if (!req.account || !req.id || !req.region || !req.ssh) {
    throw usageError(
      "Importing an instance needs --account, --id, --region and --ssh.",
      "Usage: fleet add NAME --account A --id ID --region R --ssh TARGET",
    );
  }
  const { alias, record: account } = resolveAccount(ctx, req.account);
  const provider = providerFor(account.provider);
  provider.checkImportRef(req.id, req.region);
  const scope = { profile: account.profile, region: req.region };
  await provider.verifyAccount(ctx, scope, account.account_id);
  const view = await provider.inspect(ctx, scope, req.id);
  if (!view || view.state === "terminated") {
    throw new FleetError(
      "unknownTarget",
      "instance_not_found",
      `No instance ${req.id} in ${req.region} for account ${alias}.`,
      {
        details: { instanceId: req.id, region: req.region },
      },
    );
  }
  const ownership =
    view.tags[TAG_OWNER] === "fleet" && view.tags[TAG_NAME] === name ? "created" : "adopted";
  const result = await addHost(ctx, {
    name,
    ssh: req.ssh,
    sessions: req.sessions,
    managed: {
      provider: provider.name,
      account: alias,
      region: req.region,
      resource_id: req.id,
      ownership,
    },
  });
  return { ...result, ownership, providerState: view.state };
}

/** fleet preset save NAME --from HOST: the launch settings of a bound instance as a preset. */
export async function savePresetFrom(ctx: Context, rawName: string, from: string | undefined) {
  const name = validateName(rawName, "preset name");
  if (!from)
    throw usageError("--from HOST is required.", "Usage: fleet preset save NAME --from HOST");
  const m = managed(ctx, from, "read launch settings from");
  if (!m.provider.savesPresets) {
    throw new FleetError(
      "unsupported",
      "preset_save_unsupported",
      `Fleet cannot read a preset back from ${m.provider.words.cloud} machine ${from} yet.`,
      {
        remedy:
          "Write the preset as a file and import it: fleet preset create NAME --from-file PATH.",
        details: { host: from, provider: m.provider.name },
      },
    );
  }
  const view = await m.provider.inspect(ctx, m.scope, m.instanceId);
  if (!view || view.state === "terminated") throw gone(m);
  const volume = view.volumeId ? await m.provider.disk(ctx, m.scope, view.volumeId) : null;
  const created = loadOperations(ctx).find(
    (o: Operation) => o.kind === "create" && o.instance_id === m.instanceId,
  );
  const preset: AwsPreset = {
    region: m.scope.region,
    instance_type: view.instanceType ?? "",
    image: view.imageId ?? "",
    subnet: view.subnetId ?? "",
    security_group: view.securityGroups[0] ?? "",
    disk_gib: volume?.size ?? 0,
    ssh_user: m.record.ssh_target.split("@")[0] ?? "",
    ssh_public_key: String(created?.request.ssh_public_key ?? "~/.ssh/id_ed25519.pub"),
    ...(created?.request.setup_script
      ? { setup_script: String(created.request.setup_script) }
      : {}),
  };
  const path = presetPath(ctx, name);
  await withLock(ctx, "config", async () => {
    if (readToml(path)) {
      throw new FleetError("conflict", "preset_exists", `Preset ${name} already exists.`, {
        remedy: `Choose another name, or delete ${path} first.`,
        details: { preset: name, file: path },
      });
    }
    writePreset(ctx, name, preset);
  });
  return { name, file: path, from, instanceId: m.instanceId, aws: preset };
}

/** Provider state and uptime for list and doctor. Never mutates. */
export async function providerState(
  ctx: Context,
  name: string,
): Promise<{ state: string; uptimeSeconds: number | null; reason: string | null }> {
  try {
    const m = managed(ctx, name, "inspect");
    const view = await m.provider.inspect(ctx, m.scope, m.instanceId);
    if (!view)
      return { state: "missing", uptimeSeconds: null, reason: `${m.instanceId} does not exist` };
    const uptime =
      view.state === "running" && view.launchTime
        ? Math.max(0, Math.round((ctx.clock.now().getTime() - Date.parse(view.launchTime)) / 1000))
        : null;
    return { state: view.state, uptimeSeconds: uptime, reason: null };
  } catch (error) {
    return { state: "unknown", uptimeSeconds: null, reason: toFleetError(error).message };
  }
}

export const isStopped = (state: string) => state === "stopped" || state === "stopping";
