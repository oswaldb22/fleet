/**
 * Host keys from the EC2 console output, checked against and appended to ~/.ssh/known_hosts.
 * Fleet only accepts keys read through the AWS API, and never replaces an entry.
 */
import { createHmac } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context";
import { FleetError } from "../errors";
import { atomicWrite, ensureDir } from "../state/files";

export interface HostKey {
  type: string;
  key: string;
}

const KEY_TYPES = /^(ssh-ed25519|ecdsa-sha2-nistp\d+|ssh-rsa|sk-\S+)$/;

/** Keys between cloud-init's BEGIN/END SSH HOST KEY KEYS markers, or none. */
export function parseConsoleHostKeys(output: string): HostKey[] {
  const match = output.match(
    /-----BEGIN SSH HOST KEY KEYS-----([\s\S]*?)-----END SSH HOST KEY KEYS-----/,
  );
  if (!match) return [];
  return (match[1] ?? "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\[[^\]]*\]\s*/, "")
        .trim()
        .split(/\s+/),
    )
    .filter(([type, key]) => type && key && KEY_TYPES.test(type))
    .map(([type, key]) => ({ type: type as string, key: key as string }));
}

export const knownHostsPath = (ctx: Context) => join(ctx.home, ".ssh", "known_hosts");

function hostMatches(field: string, host: string): boolean {
  for (const pattern of field.split(",")) {
    if (pattern.startsWith("|1|")) {
      const [, , salt, hash] = pattern.split("|");
      if (!salt || !hash) continue;
      const digest = createHmac("sha1", Buffer.from(salt, "base64")).update(host).digest("base64");
      if (digest === hash) return true;
    } else if (pattern === host || pattern === `[${host}]:22`) {
      return true;
    }
  }
  return false;
}

/** Existing known_hosts keys for a host name, hashed entries included. */
export function knownKeys(ctx: Context, host: string): HostKey[] {
  const path = knownHostsPath(ctx);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      (parts) => parts.length >= 3 && !parts[0]?.startsWith("#") && !parts[0]?.startsWith("@"),
    )
    .filter(([field]) => hostMatches(field as string, host))
    .map(([, type, key]) => ({ type: type as string, key: key as string }));
}

export function fingerprint(key: HostKey): string {
  const digest = new Bun.CryptoHasher("sha256")
    .update(Buffer.from(key.key, "base64"))
    .digest("base64");
  return `${key.type} SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Compare the console keys with what known_hosts already holds for the name. Any existing
 * entry that differs is a mismatch and nothing is written. Returns the keys that are new.
 */
export function checkHostKeys(
  ctx: Context,
  host: string,
  instanceId: string,
  keys: HostKey[],
): HostKey[] {
  const existing = knownKeys(ctx, host);
  const mismatched = existing.filter((e) => {
    const same = keys.find((k) => k.type === e.type);
    return same ? same.key !== e.key : !keys.some((k) => k.key === e.key);
  });
  if (mismatched.length > 0) {
    throw new FleetError(
      "conflict",
      "host_key_mismatch",
      `${knownHostsPath(ctx)} already holds a different host key for ${host}; the new instance ${instanceId} presents ${keys.map(fingerprint).join(", ")}.`,
      {
        remedy: `If ${host} was an older machine that is gone, remove its entry with ssh-keygen -R ${host} and run the same create again. Fleet never replaces a key itself.`,
        details: {
          host,
          instanceId,
          known: mismatched.map(fingerprint),
          presented: keys.map(fingerprint),
        },
      },
    );
  }
  return keys.filter((k) => !existing.some((e) => e.type === k.type && e.key === k.key));
}

/** Remove the plain entries for exactly this host name, as create wrote them. Returns how many. */
export function removeHostKeys(ctx: Context, host: string): number {
  const path = knownHostsPath(ctx);
  if (!existsSync(path)) return 0;
  const lines = readFileSync(path, "utf8").split("\n");
  const kept = lines.filter((line) => line.trim().split(/\s+/)[0] !== host);
  const removed = lines.length - kept.length;
  if (removed > 0) atomicWrite(path, kept.join("\n"));
  return removed;
}

export function appendHostKeys(ctx: Context, host: string, keys: HostKey[]) {
  if (keys.length === 0) return;
  const path = knownHostsPath(ctx);
  ensureDir(join(ctx.home, ".ssh"));
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  appendFileSync(path, prefix + keys.map((k) => `${host} ${k.type} ${k.key}\n`).join(""), {
    mode: 0o600,
  });
  if (!current) chmodSync(path, 0o600);
}
