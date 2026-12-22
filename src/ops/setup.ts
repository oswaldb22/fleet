import { ask } from "../cli/prompt";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError, toFleetError } from "../errors";
import { listProfiles } from "../providers/aws";
import { BACKENDS, type Backend, validateName } from "../state/hosts";
import { loadSecretSets, validateEnvName } from "../state/secrets";
import { type Defaults, rewriteDefaults } from "../state/settings";
import { addAccount } from "./accounts";
import { addedText, addHost } from "./hosts";
import {
  type Checklist,
  checklist,
  keyFileState,
  presetNames,
  type Step,
  type StepId,
} from "./init";
import { createPreset, renderPreset } from "./presets";
import { setSecret } from "./secrets";
import { installSkill } from "./skill";

export const GH_TOKEN_PERMISSIONS =
  "Contents read and write, Pull requests read and write, Issues read";

class InputEnded extends Error {}

const say = (ctx: Context, text: string) => ctx.io.stdout(`${text}\n`);
const note = (ctx: Context, text: string) => ctx.io.stderr(`${text}\n`);

async function line(ctx: Context, question: string): Promise<string> {
  const answer = await ask(ctx, question);
  if (answer === null) throw new InputEnded();
  return answer.trim();
}

async function yesNo(ctx: Context, question: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    const answer = (await line(ctx, `${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
    if (answer === "") return fallback;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    note(ctx, "  Answer y or n.");
  }
}

async function askUntilValid<T>(
  ctx: Context,
  question: string,
  parse: (text: string) => T,
): Promise<T> {
  for (;;) {
    const text = await line(ctx, question);
    try {
      return parse(text);
    } catch (error) {
      const e = toFleetError(error);
      note(ctx, `  ${e.message}${e.remedy ? ` ${e.remedy}` : ""}`);
    }
  }
}

async function pick(ctx: Context, title: string, options: string[]): Promise<string> {
  note(ctx, title);
  options.forEach((option, i) => {
    note(ctx, `  ${i + 1}. ${option}`);
  });
  for (;;) {
    const text = await line(ctx, "Number [1]: ");
    const n = text === "" ? 1 : /^\d+$/.test(text) ? Number(text) : 0;
    const chosen = options[n - 1];
    if (chosen !== undefined) return chosen;
    note(ctx, `  Type a number from 1 to ${options.length}.`);
  }
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

async function account(ctx: Context) {
  const profiles = await listProfiles(ctx);
  if (profiles.length === 0) {
    throw new FleetError(
      "invalidInput",
      "aws_no_profiles",
      "No AWS profile was found on this Mac.",
      {
        remedy:
          "Create one with aws configure sso (or aws login --profile PROFILE), then run fleet init again.",
      },
    );
  }
  const profile = await pick(ctx, "AWS profiles on this Mac:", profiles);
  const suggested = NAME.test(profile.toLowerCase()) ? profile.toLowerCase() : undefined;
  const alias = await askUntilValid(
    ctx,
    `Fleet alias for this account${suggested ? ` [${suggested}]` : ""}: `,
    (text) => validateName(text || suggested || "", "account alias"),
  );
  const data = await addAccount(ctx, { alias, provider: "aws", profile, makeDefault: false });
  if (data.warning) note(ctx, `warning: ${data.warning}`);
  say(
    ctx,
    `Added account ${data.alias} (aws profile ${data.profile}, ${data.accountId ? `account ${data.accountId}` : "account not resolved yet"})${data.default ? ", the default" : ""}`,
  );
}

async function preset(ctx: Context) {
  const name = await askUntilValid(ctx, "Preset name (for example browser): ", (text) =>
    validateName(text, "preset name"),
  );
  say(ctx, `Saved ${renderPreset(await createPreset(ctx, name))}`);
}

async function defaults(ctx: Context) {
  const sessions = await askUntilValid(ctx, "Session backend, tmux or rex [tmux]: ", (text) => {
    const value = text || "tmux";
    if (!BACKENDS.includes(value as Backend))
      throw new FleetError("invalidInput", "invalid_usage", "Type tmux or rex.");
    return value as Backend;
  });
  const patch: Defaults = { sessions };
  const presets = presetNames(ctx);
  if (presets.length > 0) patch.preset = await pick(ctx, "Default preset:", presets);
  else note(ctx, "No preset exists yet, so no default preset is recorded.");
  const saved = await rewriteDefaults(ctx, patch);
  say(
    ctx,
    `Wrote ${saved.file}: sessions ${sessions}${patch.preset ? `, preset ${patch.preset}` : ""}`,
  );
}

async function hosts(ctx: Context) {
  do {
    const name = await askUntilValid(ctx, "Host name in Fleet (for example home-pi): ", (text) =>
      validateName(text, "host name"),
    );
    const ssh = await line(ctx, "SSH target, as USER@HOST: ");
    say(ctx, addedText(await addHost(ctx, { name, ssh })));
  } while (await yesNo(ctx, "Add another host?", false));
}

async function tailscaleKey(ctx: Context) {
  const written = await askUntilValid(ctx, "Path of the Tailscale auth key file: ", (text) => {
    if (!text.startsWith("/") && !text.startsWith("~/"))
      throw new FleetError(
        "invalidInput",
        "invalid_usage",
        "Type an absolute path, or one starting with ~/.",
      );
    return text;
  });
  const path = expandHome(written, ctx.env);
  const state = keyFileState(path);
  if (!state.exists) {
    throw new FleetError("invalidInput", "key_file_missing", `${written} does not exist.`, {
      remedy: `Save a Tailscale auth key in ${written}, run chmod 600 ${written}, then run fleet init again. Nothing was recorded.`,
      details: { file: path },
    });
  }
  if (state.groupOrOthersCanRead)
    note(ctx, `warning: ${written} is readable by others. Run chmod 600 ${written}.`);
  const saved = await rewriteDefaults(ctx, { tailscale_auth_key_file: written });
  say(ctx, `Recorded ${written} in ${saved.file}. Fleet reads the file only during create.`);
}

async function secrets(ctx: Context) {
  const sets = loadSecretSets(ctx);
  const names = Object.keys(sets).sort();
  note(ctx, names.length === 0 ? "Secret sets: none" : "Secret sets:");
  for (const set of names)
    note(ctx, `  ${set}: ${Object.keys(sets[set] as object).join(", ") || "no names"}`);
  const set = await askUntilValid(ctx, "Secret set name (for example work): ", (text) =>
    validateName(text, "secret set"),
  );
  const name = await askUntilValid(ctx, "Variable name [GH_TOKEN]: ", (text) =>
    validateEnvName(text || "GH_TOKEN"),
  );
  if (name === "GH_TOKEN")
    note(ctx, `A GitHub token for a worker needs these permissions: ${GH_TOKEN_PERMISSIONS}.`);
  const data = await setSecret(ctx, set, name);
  say(ctx, `Stored ${data.name} in set ${data.set} (${data.reference}).`);
}

async function skill(ctx: Context) {
  const { dir, replaced } = installSkill(ctx);
  say(ctx, `${replaced ? "Replaced" : "Installed"} the Fleet skill in ${dir}`);
  note(ctx, 'For other agents (Codex, Pi, Cursor and more), see "The agent skill" in the README.');
}

const STEPS: {
  id: StepId;
  question: (step: Step) => string;
  act: (ctx: Context) => Promise<void>;
}[] = [
  { id: "account", question: () => "Set up an AWS account now?", act: account },
  { id: "preset", question: () => "Set up a preset now?", act: preset },
  { id: "defaults", question: () => "Set the defaults now?", act: defaults },
  { id: "hosts", question: () => "Add a host now?", act: hosts },
  { id: "tailscale_key", question: () => "Record a Tailscale key file now?", act: tailscaleKey },
  { id: "secrets", question: () => "Store a token in a secret set now?", act: secrets },
  {
    id: "skill",
    question: (step) =>
      step.observed === "not installed"
        ? "Install the agent skill for Claude now?"
        : `${step.observed}. Replace it?`,
    act: skill,
  },
];

const find = (list: Checklist, id: StepId) => list.steps.find((s) => s.id === id) as Step;

const sshIsInstalled = (list: Checklist) => find(list, "tools").state === "done";

export function canOffer(list: Checklist): boolean {
  return sshIsInstalled(list) && STEPS.some((s) => find(list, s.id).state === "missing");
}

export async function setup(ctx: Context, first: Checklist): Promise<Checklist> {
  const tools = find(first, "tools");
  let list = first;
  for (const { id, question, act } of STEPS) {
    const step = find(list, id);
    if (step.state === "done") continue;
    try {
      if (!(await yesNo(ctx, question(step), true))) {
        note(ctx, "");
        continue;
      }
      await act(ctx);
    } catch (error) {
      if (error instanceof InputEnded) {
        note(ctx, "\nInput ended; the remaining steps are left as they are.");
        break;
      }
      const e = toFleetError(error);
      if (e.code === "interrupted") throw e;
      note(ctx, `fleet: ${e.message}${e.remedy ? `\n${e.remedy}` : ""}`);
      note(ctx, "Continuing with the next step.");
    }
    note(ctx, "");
    list = await checklist(ctx, tools);
  }
  return checklist(ctx, tools);
}
