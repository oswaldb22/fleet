import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Context } from "../context";
import { loadAccounts } from "../state/accounts";
import { loadHosts } from "../state/hosts";
import { presetPath } from "../state/presets";
import { loadSecretSets } from "../state/secrets";
import { defaultAuthKeyFile, loadSettings } from "../state/settings";
import { probeTools } from "./controller";
import { tailscaleState } from "./doctor";
import { skillDir, skillState } from "./skill";

export type StepId =
  | "tools"
  | "account"
  | "preset"
  | "defaults"
  | "hosts"
  | "tailscale_key"
  | "secrets"
  | "skill";

export interface Step {
  id: StepId;
  title: string;
  state: "done" | "missing";
  optional: boolean;
  observed: string;
  /** What completes the step: a Fleet command where one exists, otherwise the edit to make. */
  command: string;
}

export interface Checklist {
  /** True when no required step is missing. */
  ready: boolean;
  steps: Step[];
}

const shortVersion = (text: string) => text.match(/\d+(?:\.\d+)+[a-z0-9]*/)?.[0] ?? text;

export async function toolsStep(ctx: Context): Promise<Step> {
  const [tools, tailscale] = await Promise.all([probeTools(ctx), tailscaleState(ctx)]);
  const parts = tools.map((t) =>
    t.path === null
      ? `${t.program} missing`
      : `${t.program} ${t.version === null ? "not working" : shortVersion(t.version)}`,
  );
  parts.push(
    tailscale === null
      ? "Tailscale not found"
      : tailscale === "Running"
        ? "Tailscale running"
        : `Tailscale not connected (${tailscale})`,
  );
  return {
    id: "tools",
    title: "Local tools",
    state: tools.some((t) => t.program === "ssh" && t.path !== null) ? "done" : "missing",
    optional: false,
    observed: parts.join(", "),
    command: "fleet doctor",
  };
}

function accountStep(ctx: Context): Step {
  const { accounts, default: marked } = loadAccounts(ctx);
  const aliases = Object.keys(accounts).sort();
  const def = marked ?? (aliases.length === 1 ? aliases[0] : undefined);
  return {
    id: "account",
    title: "Account",
    state: aliases.length > 0 ? "done" : "missing",
    optional: false,
    observed: aliases.map((a) => (a === def ? `${a} (default)` : a)).join(", ") || "none",
    command: "fleet account add ALIAS --provider aws --profile PROFILE",
  };
}

export function presetNames(ctx: Context): string[] {
  const dir = dirname(presetPath(ctx, "x"));
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".toml") && !f.startsWith("."))
        .map((f) => f.slice(0, -".toml".length))
        .sort()
    : [];
}

function presetStep(ctx: Context): Step {
  const names = presetNames(ctx);
  return {
    id: "preset",
    title: "Preset",
    state: names.length > 0 ? "done" : "missing",
    optional: false,
    observed: names.join(", ") || "none",
    command: "fleet preset create NAME",
  };
}

export function keyFileState(path: string): { exists: boolean; groupOrOthersCanRead: boolean } {
  try {
    const mode = statSync(path).mode;
    return { exists: true, groupOrOthersCanRead: (mode & 0o044) !== 0 };
  } catch {
    return { exists: false, groupOrOthersCanRead: false };
  }
}

export async function checklist(ctx: Context, probedTools?: Step): Promise<Checklist> {
  const settings = loadSettings(ctx);
  const { defaults } = settings;
  const steps: Step[] = [probedTools ?? (await toolsStep(ctx)), accountStep(ctx), presetStep(ctx)];

  const recorded = (["sessions", "preset", "tailscale_auth_key_file"] as const)
    .filter((k) => defaults[k] !== undefined)
    .map((k) => `${k} ${defaults[k]}`);
  steps.push({
    id: "defaults",
    title: "Defaults",
    state: settings.exists ? "done" : "missing",
    optional: false,
    observed: settings.exists ? recorded.join(", ") || "no default recorded" : "no settings file",
    command: `fleet init at a terminal, or create ${settings.file} with schema_version = 1 and a [defaults] table (sessions, preset, tailscale_auth_key_file)`,
  });

  const hosts = Object.keys(loadHosts(ctx));
  steps.push({
    id: "hosts",
    title: "Hosts",
    state: hosts.length > 0 ? "done" : "missing",
    optional: false,
    observed: hosts.length > 0 ? `${hosts.length} bound` : "none bound",
    command: "fleet add NAME --ssh USER@HOST",
  });

  const written = defaults.tailscale_auth_key_file;
  const keyPath = defaultAuthKeyFile(ctx, defaults);
  const key = keyPath === undefined ? undefined : keyFileState(keyPath);
  steps.push({
    id: "tailscale_key",
    title: "Tailscale key",
    state: key?.exists ? "done" : "missing",
    optional: false,
    observed:
      key === undefined
        ? "no key file recorded"
        : !key.exists
          ? `${written} does not exist`
          : key.groupOrOthersCanRead
            ? `${written}, readable by others`
            : `${written}`,
    command:
      key === undefined
        ? `fleet init at a terminal, or set tailscale_auth_key_file = "PATH" under [defaults] in ${settings.file}`
        : !key.exists
          ? `Save a Tailscale auth key in ${written}, then chmod 600 ${written}`
          : `chmod 600 ${written}`,
  });

  const sets = loadSecretSets(ctx);
  const setNames = Object.keys(sets).sort();
  steps.push({
    id: "secrets",
    title: "Secrets",
    state: setNames.length > 0 ? "done" : "missing",
    optional: true,
    observed:
      setNames
        .map((s) => `${s} (${Object.keys(sets[s] as Record<string, string>).join(", ")})`)
        .join(", ") || "no secret set",
    command: "fleet secrets set SET ENV_NAME",
  });

  const skill = skillState(ctx);
  steps.push({
    id: "skill",
    title: "Agent skill",
    state: skill === "installed" ? "done" : "missing",
    optional: true,
    observed:
      skill === "installed"
        ? `installed in ${skillDir(ctx)}`
        : skill === "differs"
          ? `${skillDir(ctx)} differs from this version's skill`
          : "not installed",
    command: "fleet init at a terminal",
  });

  return { ready: steps.every((s) => s.state === "done" || s.optional), steps };
}

export function renderChecklist(list: Checklist): string {
  const width = Math.max(...list.steps.map((s) => s.title.length));
  const lines = ["Fleet setup", ""];
  for (const step of list.steps) {
    const done = step.state === "done";
    lines.push(
      `  ${done ? "✓" : "✗"} ${step.title.padEnd(width)}  ${step.observed}${step.optional && !done ? " (optional)" : ""}`,
    );
    if (!done) lines.push(`    ${" ".repeat(width)}  ${step.command}`);
  }
  const missing = list.steps.filter((s) => s.state === "missing" && !s.optional).length;
  lines.push(
    "",
    list.ready
      ? "Ready: no required step is missing."
      : `Not ready: ${missing} required step${missing === 1 ? " is" : "s are"} missing.`,
  );
  return lines.join("\n");
}
