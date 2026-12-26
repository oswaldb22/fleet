import { ask } from "../cli/prompt";
import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { PROVIDER_NAMES } from "../providers";
import { type AwsScope, guessArchitecture } from "../providers/aws";
import {
  type Architecture,
  currentUbuntuLts,
  type GroupOffer,
  type ImageOffer,
  listGroupsWithoutInbound,
  listSubnets,
  type SubnetOffer,
} from "../providers/lookups";
import type { ProviderName } from "../providers/provider";
import { resolveAccount } from "../state/accounts";
import { readToml } from "../state/files";
import { validateName } from "../state/hosts";
import { withLock } from "../state/lock";
import {
  type AwsPreset,
  loadProviderPreset,
  PRESET_FIELDS,
  presetFields,
  presetPath,
  readPresetDoc,
  readPresetFile,
  validatePreset,
  writePreset,
} from "../state/presets";
import type { TomlTable } from "../state/toml";

type Looked<T> = { ok: true; value: T } | { ok: false; reason: string };

interface Lookups {
  architecture: Architecture | null;
  image: Promise<Looked<ImageOffer | null>>;
  subnets: Promise<Looked<SubnetOffer[]>>;
  groups: Promise<Looked<GroupOffer[]>>;
}

const oneLine = (error: unknown) => {
  const e = toFleetError(error);
  return `${e.message}${e.remedy ? ` ${e.remedy}` : ""}`.replace(/\s*\n\s*/g, " ");
};

const settle = <T>(work: Promise<T>): Promise<Looked<T>> =>
  work.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, reason: oneLine(error) }),
  );

function startLookups(
  ctx: Context,
  region: string,
  instanceType: string,
  account: string | undefined,
): Lookups {
  const architecture = guessArchitecture(instanceType);
  let scope: AwsScope;
  try {
    scope = { profile: resolveAccount(ctx, account).record.profile, region };
  } catch (error) {
    const failed = Promise.resolve({ ok: false as const, reason: oneLine(error) });
    return { architecture, image: failed, subnets: failed, groups: failed };
  }
  return {
    architecture,
    image: architecture
      ? settle(currentUbuntuLts(ctx, scope, architecture))
      : Promise.resolve({
          ok: false as const,
          reason: `Fleet cannot tell the architecture of ${instanceType}.`,
        }),
    subnets: settle(listSubnets(ctx, scope)),
    groups: settle(listGroupsWithoutInbound(ctx, scope)),
  };
}

const TYPE_IT = "Type it myself";

async function pickOffer<T extends { id: string }>(
  ctx: Context,
  title: string,
  offers: T[],
  describe: (offer: T) => string,
  line: (question: string) => Promise<string>,
): Promise<{ picked: T } | "typeItMyself"> {
  ctx.io.stderr(`${title}\n`);
  const width = Math.max(...offers.map((o) => o.id.length));
  offers.forEach((offer, i) => {
    ctx.io.stderr(`  ${i + 1}. ${offer.id.padEnd(width)}  ${describe(offer)}\n`);
  });
  ctx.io.stderr(`  ${offers.length + 1}. ${TYPE_IT}\n`);
  for (;;) {
    const text = await line("Number [1]: ");
    const n = text === "" ? 1 : /^\d+$/.test(text) ? Number(text) : 0;
    if (n === offers.length + 1) return "typeItMyself";
    const picked = offers[n - 1];
    if (picked !== undefined) return { picked };
    ctx.io.stderr(`  Type a number from 1 to ${offers.length + 1}.\n`);
  }
}

const listed = (...parts: (string | null)[]) => parts.filter(Boolean).join(", ");

async function guide(ctx: Context, name: string, account?: string): Promise<AwsPreset> {
  ctx.io.stderr(`Creating preset ${name}. Press Enter to accept a default in [brackets].\n`);
  const line = async (question: string) => {
    const answer = await ask(ctx, question);
    if (answer === null)
      throw usageError(
        "Input ended before the preset was complete.",
        "Run it again, or use --from-file PATH.",
      );
    return answer.trim();
  };
  const preset: Record<string, unknown> = {};
  let found: Lookups | undefined;
  let pickedVpc: string | undefined;
  const shown = new Set<string>();
  const failed = (what: string, reason: string) => {
    ctx.io.stderr(
      `  Could not look up ${what}: ${shown.has(reason) ? "same reason." : reason} Type it instead.\n`,
    );
    shown.add(reason);
  };
  for (const field of PRESET_FIELDS) {
    let suggested = field.default;
    if (field.key === "image" || field.key === "subnet" || field.key === "security_group") {
      const region = preset.region as string;
      found ??= startLookups(ctx, region, preset.instance_type as string, account);
      if (field.key === "image") {
        const image = await found.image;
        if (!image.ok) failed("the image", image.reason);
        else if (!image.value)
          ctx.io.stderr(
            `  No Ubuntu LTS image for ${found.architecture} was found in ${region}. Type an AMI ID.\n`,
          );
        else {
          ctx.io.stderr(
            `  Current Ubuntu LTS for ${image.value.architecture}: ${image.value.id} (${image.value.name.split("/").pop()})\n`,
          );
          suggested = image.value.id;
        }
      } else if (field.key === "subnet") {
        const subnets = await found.subnets;
        if (!subnets.ok) failed("subnets", subnets.reason);
        else if (subnets.value.length === 0)
          ctx.io.stderr(
            `  No subnet was found in ${region}. Create one in the AWS console, or type an ID.\n`,
          );
        else {
          const choice = await pickOffer(
            ctx,
            `Subnets in ${region}:`,
            subnets.value,
            (s) => listed(s.name, s.zone, s.vpc),
            line,
          );
          if (choice !== "typeItMyself") {
            preset.subnet = choice.picked.id;
            pickedVpc = choice.picked.vpc;
            continue;
          }
        }
      } else {
        const groups = await found.groups;
        const where = pickedVpc || region;
        const offers = groups.ok
          ? groups.value.filter((g) => !pickedVpc || g.vpc === pickedVpc)
          : [];
        if (!groups.ok) failed("security groups", groups.reason);
        else if (offers.length === 0)
          ctx.io.stderr(
            `  No security group without an inbound rule was found in ${where}. Create one in the AWS console, or type an ID.\n`,
          );
        else {
          const choice = await pickOffer(
            ctx,
            `Security groups with no inbound rule in ${where}:`,
            offers,
            (g) => listed(g.name, g.vpc),
            line,
          );
          if (choice !== "typeItMyself") {
            preset.security_group = choice.picked.id;
            continue;
          }
        }
      }
    }
    for (;;) {
      const text =
        (await line(`${field.prompt}${suggested ? ` [${suggested}]` : ""}: `)) || suggested || "";
      if (text === "" && field.optional) break;
      const value = field.key === "disk_gib" && /^\d+$/.test(text) ? Number(text) : text;
      if (field.check(value)) {
        preset[field.key] = value;
        break;
      }
      ctx.io.stderr(`  ${field.prompt} must be ${field.rule}.\n`);
    }
  }
  return validatePreset(`preset ${name}`, { aws: preset as TomlTable });
}

const same = (a: AwsPreset, b: AwsPreset) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export async function createPreset(
  ctx: Context,
  rawName: string,
  fromFile?: string,
  account?: string,
) {
  const name = validateName(rawName, "preset name");
  let preset: AwsPreset;
  let provider: ProviderName = "aws";
  if (fromFile !== undefined) {
    if (account !== undefined)
      throw usageError(
        "--account does not go with --from-file.",
        "--account chooses the account the guided questions look values up in; a file needs none.",
      );
    ({ provider, preset } = readPresetFile(fromFile));
  } else if (ctx.interactive) {
    if (account !== undefined) resolveAccount(ctx, account);
    preset = await guide(ctx, name, account);
  } else {
    throw usageError(
      "fleet preset create needs a person at a terminal, or --from-file.",
      `Run it in a terminal, or pass --from-file PATH (same format as ${presetPath(ctx, name)}).`,
    );
  }
  const path = presetPath(ctx, name);
  await withLock(ctx, "config", async () => {
    const existing = readToml(path);
    if (existing) {
      const current = readPresetDoc(path, existing);
      if (current.provider === provider && same(current.preset, preset)) return;
      throw new FleetError(
        "conflict",
        "preset_exists",
        `Preset ${name} already exists with other settings.`,
        {
          remedy: `Choose another name, or delete ${path} first.`,
          details: { preset: name, file: path },
        },
      );
    }
    writePreset(ctx, name, preset, provider);
  });
  return { name, file: path, [provider]: preset } as PresetView;
}

/** A preset as commands report it: its settings under its provider's name. */
export type PresetView = { name: string; file: string } & Partial<Record<ProviderName, AwsPreset>>;

export function showPreset(ctx: Context, rawName: string): PresetView {
  const name = validateName(rawName, "preset name");
  const { provider, preset } = loadProviderPreset(ctx, name);
  return { name, file: presetPath(ctx, name), [provider]: preset } as PresetView;
}

export function renderPreset(p: PresetView): string {
  const provider = PROVIDER_NAMES.find((name) => p[name] !== undefined) ?? "aws";
  const preset = p[provider] as AwsPreset;
  const fields = presetFields(provider);
  const width = Math.max(...fields.map((f) => f.key.length));
  const lines = fields
    .filter((f) => preset[f.key] !== undefined)
    .map((f) => `  ${f.key.padEnd(width)}  ${String(preset[f.key])}`);
  return `preset ${p.name} (${p.file})\n${lines.join("\n")}`;
}
