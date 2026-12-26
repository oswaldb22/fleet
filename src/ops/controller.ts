import type { Context } from "../context";
import { FleetError } from "../errors";
import { loadAccounts } from "../state/accounts";

export interface ToolReport {
  program: string;
  path: string | null;
  version: string | null;
  error?: string;
}

const PROBES: { program: string; args: string[] }[] = [
  { program: "ssh", args: ["-V"] },
  { program: "tmux", args: ["-V"] },
  { program: "rex", args: ["version"] },
  { program: "aws", args: ["--version"] },
];

/** Start each system tool with a local version probe. Nothing here touches the network. */
export async function probeTools(ctx: Context): Promise<ToolReport[]> {
  // az is asked for only once an azure account exists, so others never see it reported missing.
  let probes = PROBES;
  try {
    if (Object.values(loadAccounts(ctx).accounts).some((a) => a.provider === "azure"))
      probes = [...PROBES, { program: "az", args: ["version", "--output", "tsv"] }];
  } catch {
    // A broken accounts file is reported by the commands that need it.
  }
  return Promise.all(
    probes.map(async ({ program, args }): Promise<ToolReport> => {
      const path = ctx.runner.which(program);
      if (!path) return { program, path: null, version: null, error: "not found on PATH" };
      try {
        const result = await ctx.runner.run(program, args, {
          deadlineMs: 10_000,
          phase: `${program} version probe`,
        });
        const text = `${result.stdout}\n${result.stderr}`.trim().split("\n")[0]?.trim() ?? "";
        if (result.exitCode !== 0) {
          return { program, path, version: null, error: `exit ${result.exitCode}: ${text}` };
        }
        return { program, path, version: text };
      } catch (error) {
        const message = error instanceof FleetError ? error.message : String(error);
        return { program, path, version: null, error: message };
      }
    }),
  );
}

export interface ControllerReport {
  fleetVersion: string;
  bunVersion: string;
  platform: string;
  arch: string;
  configDir: string;
  tools: ToolReport[];
}

export async function controllerDoctor(
  ctx: Context,
  fleetVersion: string,
): Promise<ControllerReport> {
  return {
    fleetVersion,
    bunVersion: Bun.version,
    platform: process.platform,
    arch: process.arch,
    configDir: ctx.configDir,
    tools: await probeTools(ctx),
  };
}
