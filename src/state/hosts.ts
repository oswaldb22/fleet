import { join } from "node:path";
import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import type { ProviderName } from "../providers/provider";
import { configError, readToml, writeToml } from "./files";
import { withLock } from "./lock";
import type { TomlTable } from "./toml";

export type Backend = "tmux" | "rex";
export const BACKENDS: Backend[] = ["tmux", "rex"];

export interface HostRecord {
  provider: "ssh" | ProviderName;
  ownership: "adopted" | "created";
  ssh_target: string;
  sessions: Backend;
  rex_host?: string;
  account?: string;
  region?: string;
  resource_id?: string;
  /** For a Fleet-created machine: how far create got. A binding without it is ready. */
  state?: LifecycleState;
}

export type LifecycleState = "allocated" | "bootstrapping" | "ready";
export const LIFECYCLE_STATES: LifecycleState[] = ["allocated", "bootstrapping", "ready"];

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Host names and session labels: lowercase letters, digits and hyphens, 1-63, alphanumeric at both ends. */
export function validateName(value: string, what = "name"): string {
  if (!NAME.test(value)) {
    throw usageError(
      `Invalid ${what} ${JSON.stringify(value)}.`,
      `A ${what} uses lowercase letters, digits and hyphens, 1 to 63 characters, starting and ending with a letter or digit.`,
      { [what]: value },
    );
  }
  return value;
}

export const hostsPath = (ctx: Context) => join(ctx.configDir, "hosts.toml");

function validateRecord(path: string, name: string, raw: unknown): HostRecord {
  const bad = (problem: string) =>
    configError(path, `host ${name}: ${problem}`, `Correct [hosts.${name}] by hand, or remove it.`);
  if (typeof raw !== "object" || raw === null) throw bad("is not a table.");
  const r = raw as Record<string, unknown>;
  if (!NAME.test(name)) throw bad("is not a valid host name.");
  if (r.provider !== "ssh" && r.provider !== "aws" && r.provider !== "azure")
    throw bad('provider must be "ssh", "aws" or "azure".');
  if (r.ownership !== "adopted" && r.ownership !== "created") {
    throw bad('ownership must be "adopted" or "created".');
  }
  if (typeof r.ssh_target !== "string" || r.ssh_target === "") throw bad("ssh_target is missing.");
  if (r.sessions !== "tmux" && r.sessions !== "rex") throw bad('sessions must be "tmux" or "rex".');
  for (const field of ["rex_host", "account", "region", "resource_id"]) {
    if (r[field] !== undefined && typeof r[field] !== "string")
      throw bad(`${field} must be a string.`);
  }
  if (r.state !== undefined && !LIFECYCLE_STATES.includes(r.state as LifecycleState)) {
    throw bad('state must be "allocated", "bootstrapping" or "ready".');
  }
  return r as unknown as HostRecord;
}

export function loadHosts(ctx: Context): Record<string, HostRecord> {
  const path = hostsPath(ctx);
  const doc = readToml(path);
  if (!doc) return {};
  const table = (doc.hosts ?? {}) as TomlTable;
  const hosts: Record<string, HostRecord> = {};
  for (const [name, raw] of Object.entries(table)) hosts[name] = validateRecord(path, name, raw);
  return hosts;
}

export function getHost(ctx: Context, name: string): HostRecord {
  const host = loadHosts(ctx)[name];
  if (!host) {
    throw new FleetError("unknownTarget", "unknown_host", `No host named ${name}.`, {
      remedy: `Run fleet list to see hosts, or register one with fleet add ${name} --ssh USER@HOST.`,
      details: { host: name },
    });
  }
  return host;
}

/** Read, change and rewrite hosts.toml under the config-write lock. */
export async function updateHosts<T>(
  ctx: Context,
  change: (hosts: Record<string, HostRecord>) => T,
): Promise<T> {
  return withLock(ctx, "config", async () => {
    const hosts = loadHosts(ctx);
    const result = change(hosts);
    const path = hostsPath(ctx);
    for (const [name, record] of Object.entries(hosts)) validateRecord(path, name, record);
    writeToml(path, { hosts: hosts as unknown as TomlTable });
    return result;
  });
}
