import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context";
import { FleetError } from "../errors";
import { readToml, writeToml } from "./files";
import { validateName } from "./hosts";
import type { TomlTable } from "./toml";

export interface AwsPreset {
  region: string;
  instance_type: string;
  image: string;
  subnet: string;
  security_group: string;
  disk_gib: number;
  ssh_user: string;
  ssh_public_key: string;
  setup_script?: string;
}

/** Field rules, in the order a person is asked for them. */
export const PRESET_FIELDS: {
  key: keyof AwsPreset;
  prompt: string;
  default?: string;
  optional?: boolean;
  check: (v: unknown) => boolean;
  rule: string;
}[] = [
  {
    key: "region",
    prompt: "AWS region",
    check: (v) => typeof v === "string" && /^[a-z]{2}(-[a-z]+)+-\d$/.test(v),
    rule: "a region such as eu-west-3",
  },
  {
    key: "instance_type",
    prompt: "Instance type",
    default: "t4g.small",
    check: (v) => typeof v === "string" && /^[a-z0-9-]+\.[a-z0-9]+$/.test(v),
    rule: "an instance type such as t4g.small",
  },
  {
    key: "image",
    prompt: "Image (AMI ID)",
    check: (v) => typeof v === "string" && /^ami-[0-9a-f]{8,17}$/.test(v),
    rule: "an AMI ID such as ami-0123456789abcdef0",
  },
  {
    key: "subnet",
    prompt: "Subnet ID",
    check: (v) => typeof v === "string" && /^subnet-[0-9a-f]{8,17}$/.test(v),
    rule: "a subnet ID such as subnet-0123456789abcdef0",
  },
  {
    key: "security_group",
    prompt: "Security group ID",
    check: (v) => typeof v === "string" && /^sg-[0-9a-f]{8,17}$/.test(v),
    rule: "a security group ID such as sg-0123456789abcdef0",
  },
  {
    key: "disk_gib",
    prompt: "Root volume size in GiB",
    default: "50",
    check: (v) => Number.isInteger(v) && (v as number) >= 8 && (v as number) <= 16384,
    rule: "a whole number of GiB from 8 to 16384",
  },
  {
    key: "ssh_user",
    prompt: "SSH user",
    default: "ubuntu",
    check: (v) => typeof v === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(v),
    rule: "a Unix user name such as ubuntu",
  },
  {
    key: "ssh_public_key",
    prompt: "SSH public key file",
    default: "~/.ssh/id_ed25519.pub",
    check: (v) => typeof v === "string" && v.length > 0,
    rule: "a path to a .pub file",
  },
  {
    key: "setup_script",
    prompt: "Setup script (optional, empty for none)",
    optional: true,
    check: (v) => v === undefined || (typeof v === "string" && v.length > 0),
    rule: "a path to a script, or nothing",
  },
];

export const presetPath = (ctx: Context, name: string) =>
  join(ctx.configDir, "presets", `${name}.toml`);

function presetError(path: string, field: string, rule: string, value: unknown): FleetError {
  return new FleetError(
    "invalidInput",
    "preset_invalid",
    `${path}: aws.${field} must be ${rule} (got ${JSON.stringify(value)}).`,
    {
      remedy: `Correct aws.${field} in ${path}.`,
      details: { file: path, field: `aws.${field}` },
    },
  );
}

/** Validate a parsed preset document's [aws] table. */
export function validatePreset(path: string, doc: TomlTable): AwsPreset {
  const table = doc.aws;
  if (typeof table !== "object" || table === null || Array.isArray(table)) {
    throw new FleetError("invalidInput", "preset_invalid", `${path}: no [aws] table.`, {
      remedy: "A preset holds one [aws] table; see docs/architecture.md.",
      details: { file: path },
    });
  }
  const raw = table as Record<string, unknown>;
  const known = new Set(PRESET_FIELDS.map((f) => f.key as string));
  for (const key of Object.keys(raw)) {
    if (!known.has(key))
      throw presetError(path, key, "one of the known fields (this one is unknown)", raw[key]);
  }
  for (const field of PRESET_FIELDS) {
    const value = raw[field.key];
    if (value === undefined && field.optional) continue;
    if (!field.check(value)) throw presetError(path, field.key, field.rule, value);
  }
  return raw as unknown as AwsPreset;
}

export function loadPreset(ctx: Context, rawName: string): AwsPreset {
  const name = validateName(rawName, "preset name");
  const path = presetPath(ctx, name);
  const doc = readToml(path);
  if (!doc) {
    throw new FleetError("unknownTarget", "unknown_preset", `No preset named ${name}.`, {
      remedy: `Create it with fleet preset create ${name}.`,
      details: { preset: name },
    });
  }
  return validatePreset(path, doc);
}

/** Parse and validate a preset from an import file, which uses the same format. */
export function readPresetFile(path: string): AwsPreset {
  if (!existsSync(path)) {
    throw new FleetError("invalidInput", "preset_file_missing", `${path} does not exist.`, {
      details: { file: path },
    });
  }
  let doc: TomlTable;
  try {
    doc = Bun.TOML.parse(readFileSync(path, "utf8")) as TomlTable;
  } catch (error) {
    throw new FleetError(
      "invalidInput",
      "preset_invalid",
      `${path} is not valid TOML: ${error instanceof Error ? error.message : error}`,
      {
        details: { file: path },
      },
    );
  }
  if (doc.schema_version !== undefined && doc.schema_version !== 1) {
    throw new FleetError(
      "invalidInput",
      "preset_invalid",
      `${path} has schema_version ${String(doc.schema_version)}; this Fleet reads 1.`,
      {
        remedy: "Upgrade Fleet, or rewrite the file for schema_version 1.",
        details: { file: path },
      },
    );
  }
  return validatePreset(path, doc);
}

export function writePreset(ctx: Context, name: string, preset: AwsPreset) {
  const path = presetPath(ctx, name);
  validatePreset(path, { aws: preset as unknown as TomlTable });
  writeToml(path, { aws: preset as unknown as TomlTable });
}
