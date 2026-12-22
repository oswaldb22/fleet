/**
 * secrets.toml: named sets mapping environment names to Keychain references.
 * It never holds a value.
 */
import { join } from "node:path";
import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import { refName } from "../secrets/resolver";
import { readToml, writeToml } from "./files";
import { validateName } from "./hosts";
import { withLock } from "./lock";
import type { TomlTable } from "./toml";

export const secretsPath = (ctx: Context) => join(ctx.configDir, "secrets.toml");

/** Portable environment names: uppercase letters, digits and underscores, not starting with a digit. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** Names the shell, SSH, the dynamic loader or Fleet's runner control; a set may not override them. */
const RESERVED = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "IFS",
  "ENV",
  "BASH_ENV",
  "CDPATH",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "SHLVL",
  "TERM",
  "TMPDIR",
  "MAIL",
  "_",
]);
const RESERVED_PREFIXES = ["FLEET_", "SSH_", "LD_", "DYLD_", "BASH_FUNC_"];

export function validateEnvName(name: string): string {
  if (!ENV_NAME.test(name)) {
    throw usageError(
      `${JSON.stringify(name)} is not a portable environment name.`,
      "Use uppercase letters, digits and underscores, not starting with a digit, such as CLERK_SECRET_KEY.",
      { name },
    );
  }
  if (RESERVED.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
    throw usageError(
      `${name} is reserved: the shell, SSH or Fleet's runner sets it.`,
      "Choose another name.",
      {
        name,
        reserved: true,
      },
    );
  }
  return name;
}

function definitionError(problem: string, details: Record<string, unknown>): FleetError {
  return new FleetError("invalidInput", "secret_definition_invalid", `secrets.toml: ${problem}`, {
    remedy: "Correct secrets.toml by hand, or remove the entry and use fleet secrets set.",
    details,
  });
}

/** All sets, validated: every name portable and unreserved, every reference its own. */
export function loadSecretSets(ctx: Context): Record<string, Record<string, string>> {
  const doc = readToml(secretsPath(ctx));
  if (!doc) return {};
  const sets: Record<string, Record<string, string>> = {};
  for (const [set, raw] of Object.entries((doc.sets ?? {}) as TomlTable)) {
    validateName(set, "secret set");
    const entries = Object.entries(raw as Record<string, unknown>);
    const seen = new Map<string, string>();
    for (const [name, ref] of entries) {
      validateEnvName(name);
      const expected = refName({ set, name });
      if (ref !== expected) {
        throw definitionError(
          `sets.${set}.${name} must be ${JSON.stringify(expected)}, not ${JSON.stringify(ref)}.`,
          {
            set,
            name,
          },
        );
      }
      const other = seen.get(String(ref));
      if (other)
        throw definitionError(`sets.${set} defines ${ref} twice (${other} and ${name}).`, {
          set,
          name,
          other,
        });
      seen.set(String(ref), name);
    }
    sets[set] = Object.fromEntries(entries) as Record<string, string>;
  }
  return sets;
}

export function loadSecretSet(ctx: Context, rawSet: string): Record<string, string> {
  const set = validateName(rawSet, "secret set");
  const sets = loadSecretSets(ctx);
  const found = sets[set];
  if (!found) {
    const known = Object.keys(sets).sort();
    throw new FleetError("unknownTarget", "unknown_secret_set", `No secret set named ${set}.`, {
      remedy: known.length
        ? `Use one of: ${known.join(", ")}, or define it with fleet secrets set ${set} ENV_NAME.`
        : `Define it with fleet secrets set ${set} ENV_NAME.`,
      details: { set, sets: known },
    });
  }
  return found;
}

/** Record NAME in SET, under the config lock. Values live only in Keychain. */
export async function defineSecret(ctx: Context, set: string, name: string) {
  await withLock(ctx, "config", async () => {
    const sets = loadSecretSets(ctx);
    sets[set] = { ...sets[set], [name]: refName({ set, name }) };
    writeToml(secretsPath(ctx), { sets: sets as unknown as TomlTable });
  });
}
