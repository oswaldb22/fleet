import { join } from "node:path";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError } from "../errors";
import { readToml, writeToml } from "./files";
import { BACKENDS, type Backend } from "./hosts";
import { withLock } from "./lock";

export interface Defaults {
  sessions?: Backend;
  preset?: string;
  /** As written in the file: an absolute path, or one starting with ~/. */
  tailscale_auth_key_file?: string;
}

export interface Settings {
  file: string;
  exists: boolean;
  defaults: Defaults;
}

export const settingsPath = (ctx: Context) => join(ctx.configDir, "config.toml");

const PRESET_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const RULES: Record<keyof Defaults, { check: (v: unknown) => boolean; rule: string }> = {
  sessions: {
    check: (v) => BACKENDS.includes(v as Backend),
    rule: '"tmux" or "rex"',
  },
  preset: {
    check: (v) => typeof v === "string" && PRESET_NAME.test(v),
    rule: "a preset name such as browser",
  },
  tailscale_auth_key_file: {
    check: (v) => typeof v === "string" && (v.startsWith("/") || v.startsWith("~/")),
    rule: "an absolute path, or one starting with ~/",
  },
};

function settingsError(file: string, key: string, problem: string): FleetError {
  return new FleetError("invalidInput", "settings_invalid", `${file}: ${key} ${problem}`, {
    remedy: `Correct ${key} in ${file}, or remove it.`,
    details: { file, key },
  });
}

/** Read and validate the settings file. An unknown key or a bad value is exit 2. */
export function loadSettings(ctx: Context): Settings {
  const file = settingsPath(ctx);
  const doc = readToml(file);
  if (!doc) return { file, exists: false, defaults: {} };
  for (const key of Object.keys(doc)) {
    if (key !== "schema_version" && key !== "defaults")
      throw settingsError(
        file,
        key,
        "is not a known key (the file holds schema_version and [defaults]).",
      );
  }
  const table = doc.defaults ?? {};
  if (typeof table !== "object" || Array.isArray(table))
    throw settingsError(file, "defaults", "must be a table.");
  const defaults: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(table)) {
    const rule = RULES[key as keyof Defaults];
    if (!rule)
      throw settingsError(
        file,
        `defaults.${key}`,
        `is not a known key (use ${Object.keys(RULES).join(", ")}).`,
      );
    if (!rule.check(value))
      throw settingsError(
        file,
        `defaults.${key}`,
        `must be ${rule.rule} (got ${JSON.stringify(value)}).`,
      );
    defaults[key] = value;
  }
  return { file, exists: true, defaults: defaults as Defaults };
}

export async function rewriteDefaults(ctx: Context, patch: Defaults): Promise<Settings> {
  return withLock(ctx, "config", async () => {
    const current = loadSettings(ctx);
    const defaults: Defaults = { ...current.defaults };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const rule = RULES[key as keyof Defaults];
      if (!rule.check(value))
        throw settingsError(
          current.file,
          `defaults.${key}`,
          `must be ${rule.rule} (got ${JSON.stringify(value)}).`,
        );
      (defaults as Record<string, unknown>)[key] = value;
    }
    writeToml(current.file, { defaults: { ...defaults } });
    return { file: current.file, exists: true, defaults };
  });
}

/** The recorded key file path, with ~ expanded. */
export function defaultAuthKeyFile(ctx: Context, defaults: Defaults): string | undefined {
  const path = defaults.tailscale_auth_key_file;
  return path === undefined ? undefined : expandHome(path, ctx.env);
}

/** A required value found in neither its flag nor the defaults. */
export function missingValue(flag: string, value: string, key: string): FleetError {
  return new FleetError(
    "invalidInput",
    "invalid_usage",
    `--${flag} is required: no flag and no default.`,
    {
      remedy: `Pass --${flag} ${value}, or set defaults.${key} in config.toml. fleet init shows what is set.`,
      details: { flag: `--${flag}`, default: `defaults.${key}` },
    },
  );
}
