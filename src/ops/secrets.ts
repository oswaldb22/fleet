import { readHiddenFromTty } from "../cli/prompt";
import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import {
  refName,
  type SecretRef,
  securityCliResolver,
  securityCliStore,
} from "../secrets/resolver";
import { validateName } from "../state/hosts";
import { defineSecret, loadSecretSet, loadSecretSets, validateEnvName } from "../state/secrets";

/** Read a value a person types without echo, or the whole of a piped stdin. */
async function readValue(ctx: Context, set: string, name: string): Promise<string> {
  if (ctx.io.readHidden) {
    ctx.io.stderr(`Value for ${name} in ${set} (not shown): `);
    const value = await ctx.io.readHidden();
    ctx.io.stderr("\n");
    if (value === null)
      throw usageError("No value was entered.", "Run it again and type the value.");
    return value;
  }
  if (ctx.io.stdinIsTTY) {
    if (ctx.json)
      throw usageError(
        "fleet secrets set --json needs the value on stdin.",
        `printf %s VALUE | fleet secrets set ${set} ${name} --json`,
      );
    ctx.io.stderr(`Value for ${name} in ${set} (not shown): `);
    const value = await readHiddenFromTty();
    ctx.io.stderr("\n");
    if (value === null)
      throw usageError("No value was entered.", "Run it again and type the value.");
    return value;
  }
  const text = await Bun.stdin.text();
  return text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : text;
}

export async function setSecret(ctx: Context, rawSet: string, rawName: string) {
  const set = validateName(rawSet, "secret set");
  const name = validateEnvName(rawName);
  // A broken secrets.toml fails here, before anything is stored.
  try {
    loadSecretSet(ctx, set);
  } catch (error) {
    if (!(error instanceof FleetError) || error.code !== "unknown_secret_set") throw error;
  }
  const value = await readValue(ctx, set, name);
  await securityCliStore(ctx.runner, { set, name }, value);
  await defineSecret(ctx, set, name);
  return { set, name, reference: refName({ set, name }) };
}

export function listSecrets(ctx: Context, rawSet: string) {
  const set = validateName(rawSet, "secret set");
  const entries = loadSecretSet(ctx, set);
  const names = Object.keys(entries).sort();
  return { set, names, references: names.map((n) => entries[n] as string) };
}

/** Every set with its variable names, sorted. Reads secrets.toml only, never Keychain. */
export function listSecretSets(ctx: Context) {
  const all = loadSecretSets(ctx);
  const sets = Object.keys(all)
    .sort()
    .map((set) => ({ set, names: Object.keys(all[set] ?? {}).sort() }));
  return { sets };
}

export interface SecretPlan {
  sets: string[];
  /** Every variable the sets define, sorted. */
  names: string[];
  refs: SecretRef[];
}

/**
 * Merge the named sets from secrets.toml without touching Keychain. An unknown set fails
 * here, and so does a variable two sets define: no order decides which value wins.
 */
export function planSecretSets(ctx: Context, rawSets: string[]): SecretPlan {
  const sets = [...new Set(rawSets.map((s) => validateName(s, "secret set")))];
  const owner = new Map<string, string>();
  for (const set of sets) {
    for (const name of Object.keys(loadSecretSet(ctx, set))) {
      const other = owner.get(name);
      if (other !== undefined) {
        throw new FleetError(
          "invalidInput",
          "secret_sets_conflict",
          `The secret sets ${other} and ${set} both define ${name}.`,
          {
            remedy: `Pass only one of them, or remove ${name} from one set in secrets.toml.`,
            details: { name, sets: [other, set] },
          },
        );
      }
      owner.set(name, set);
    }
  }
  const names = [...owner.keys()].sort();
  return {
    sets,
    names,
    refs: names.map((name) => ({ set: owner.get(name) as string, name })),
  };
}

/**
 * Read every value of a plan from Keychain, just before launch. A missing item, a locked
 * Keychain or a denied read fails here, naming the reference and never the value.
 */
export async function resolveSecrets(
  ctx: Context,
  plan: SecretPlan,
): Promise<Record<string, string>> {
  const resolver = securityCliResolver(ctx.runner);
  const env: Record<string, string> = {};
  for (const ref of plan.refs) env[ref.name] = await resolver.get(ref);
  return env;
}
