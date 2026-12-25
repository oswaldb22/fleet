import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context";
import { FleetError } from "../errors";
import type { ProviderName } from "../providers/provider";
import { readToml, writeToml } from "./files";
import { validateName } from "./hosts";
import type { TomlTable } from "./toml";

/**
 * A preset's launch settings. Every provider uses the same field names for the same idea:
 * region is an Azure location, instance_type a VM size, security_group a network security
 * group. resource_group exists only for azure.
 */
export interface Preset {
  region: string;
  instance_type: string;
  image: string;
  subnet: string;
  security_group: string;
  disk_gib: number;
  ssh_user: string;
  ssh_public_key: string;
  setup_script?: string;
  resource_group?: string;
}
export type AwsPreset = Preset;

export interface PresetField {
  key: keyof Preset;
  prompt: string;
  default?: string;
  optional?: boolean;
  check: (v: unknown) => boolean;
  rule: string;
}

/** Field rules for aws, in the order a person is asked for them. */
export const PRESET_FIELDS: PresetField[] = [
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

const text = (pattern: RegExp) => (v: unknown) => typeof v === "string" && pattern.test(v);
const ARM_ID =
  "/subscriptions/[0-9a-f-]{36}/resourceGroups/[-\\w.()]+/providers/Microsoft\\.Network";

/** Field rules for azure. Presets for it are written as files; nothing asks for them. */
export const AZURE_PRESET_FIELDS: PresetField[] = [
  {
    key: "region",
    prompt: "Azure location",
    check: text(/^[a-z][a-z0-9]{2,40}$/),
    rule: "a location such as westeurope",
  },
  {
    key: "resource_group",
    prompt: "Resource group",
    check: text(/^[-\w.()]{1,90}$/),
    rule: "the name of an existing resource group",
  },
  {
    key: "instance_type",
    prompt: "VM size",
    check: text(/^[A-Z][A-Za-z]*_[A-Za-z0-9_]+$/),
    rule: "a VM size such as Standard_B2pls_v2",
  },
  {
    key: "image",
    prompt: "Image (URN)",
    check: text(/^[^:\s]+:[^:\s]+:[^:\s]+:[^:\s]+$/),
    rule: "an image URN such as Canonical:ubuntu-24_04-lts:server-arm64:latest",
  },
  {
    key: "subnet",
    prompt: "Subnet ID",
    check: text(new RegExp(`^${ARM_ID}/virtualNetworks/[-\\w.]+/subnets/[-\\w.]+$`, "i")),
    rule: "a subnet's resource ID (az network vnet subnet show --query id)",
  },
  {
    key: "security_group",
    prompt: "Network security group ID",
    check: text(new RegExp(`^${ARM_ID}/networkSecurityGroups/[-\\w.]+$`, "i")),
    rule: "a network security group's resource ID (az network nsg show --query id)",
  },
  {
    key: "disk_gib",
    prompt: "OS disk size in GiB",
    check: (v) => Number.isInteger(v) && (v as number) >= 30 && (v as number) <= 4095,
    rule: "a whole number of GiB from 30 to 4095",
  },
  ...PRESET_FIELDS.filter((f) => ["ssh_user", "ssh_public_key", "setup_script"].includes(f.key)),
];

const FIELDS: Record<ProviderName, PresetField[]> = {
  aws: PRESET_FIELDS,
  azure: AZURE_PRESET_FIELDS,
};
export const presetFields = (provider: ProviderName) => FIELDS[provider];

export const presetPath = (ctx: Context, name: string) =>
  join(ctx.configDir, "presets", `${name}.toml`);

function presetError(
  path: string,
  provider: ProviderName,
  field: string,
  rule: string,
  value: unknown,
): FleetError {
  return new FleetError(
    "invalidInput",
    "preset_invalid",
    `${path}: ${provider}.${field} must be ${rule} (got ${JSON.stringify(value)}).`,
    {
      remedy: `Correct ${provider}.${field} in ${path}.`,
      details: { file: path, field: `${provider}.${field}` },
    },
  );
}

export interface ProviderPreset {
  provider: ProviderName;
  preset: Preset;
}

const isTable = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a parsed preset document: one table, named after its provider. */
export function readPresetDoc(path: string, doc: TomlTable): ProviderPreset {
  const present = (Object.keys(FIELDS) as ProviderName[]).filter((name) => isTable(doc[name]));
  const provider = present[0];
  if (!provider || present.length > 1) {
    throw new FleetError(
      "invalidInput",
      "preset_invalid",
      present.length > 1
        ? `${path}: more than one provider table (${present.join(", ")}).`
        : `${path}: no [aws] table.`,
      {
        remedy: "A preset holds one [aws] or one [azure] table; see docs/architecture.md.",
        details: { file: path },
      },
    );
  }
  const raw = doc[provider] as Record<string, unknown>;
  const fields = FIELDS[provider];
  const known = new Set(fields.map((f) => f.key as string));
  for (const key of Object.keys(raw)) {
    if (!known.has(key))
      throw presetError(
        path,
        provider,
        key,
        "one of the known fields (this one is unknown)",
        raw[key],
      );
  }
  for (const field of fields) {
    const value = raw[field.key];
    if (value === undefined && field.optional) continue;
    if (!field.check(value)) throw presetError(path, provider, field.key, field.rule, value);
  }
  return { provider, preset: raw as unknown as Preset };
}

/** Validate a parsed preset document and return its settings. */
export function validatePreset(path: string, doc: TomlTable): Preset {
  return readPresetDoc(path, doc).preset;
}

/** A preset with the provider its file names. */
export function loadProviderPreset(ctx: Context, rawName: string): ProviderPreset {
  const name = validateName(rawName, "preset name");
  const path = presetPath(ctx, name);
  const doc = readToml(path);
  if (!doc) {
    throw new FleetError("unknownTarget", "unknown_preset", `No preset named ${name}.`, {
      remedy: `Create it with fleet preset create ${name}.`,
      details: { preset: name },
    });
  }
  return readPresetDoc(path, doc);
}

export function loadPreset(ctx: Context, rawName: string): Preset {
  return loadProviderPreset(ctx, rawName).preset;
}

/** Parse and validate a preset from an import file, which uses the same format. */
export function readPresetFile(path: string): ProviderPreset {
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
  return readPresetDoc(path, doc);
}

export function writePreset(
  ctx: Context,
  name: string,
  preset: Preset,
  provider: ProviderName = "aws",
) {
  const path = presetPath(ctx, name);
  validatePreset(path, { [provider]: preset as unknown as TomlTable });
  writeToml(path, { [provider]: preset as unknown as TomlTable });
}
