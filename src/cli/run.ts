import { type Clock, type Context, type Io, resolveConfigDir, resolveHome } from "../context";
import { ExitCode, FleetError, toFleetError, usageError } from "../errors";
import type { ProcessRunner } from "../process/runner";
import { VERSION } from "../version";
import { type GlobalOptions, parseCommand, parseGlobal, requestedOutput } from "./args";
import { COMMANDS, commandHelp, findCommand, GROUPS, groupHelp, helpText } from "./commands";
import { HANDLERS } from "./handlers";
import { type CommandResult, fieldMissing, printError, printResult } from "./output";

export interface RunDeps {
  env: Record<string, string | undefined>;
  io: Io;
  runner: ProcessRunner;
  clock: Clock;
}

const built = (name: string) => name in HANDLERS;

/** Parse argv, run one command, print its result, and return the exit status. */
export async function runCli(argv: string[], deps: RunDeps): Promise<number> {
  let global: GlobalOptions = {
    help: false,
    version: false,
    nonInteractive: false,
    ...requestedOutput(argv),
  };
  let isExec = false;
  try {
    const parsed = parseGlobal(argv);
    global = parsed.global;

    if (global.version && parsed.words.length === 0) {
      if (global.json) return finish(deps, global, { data: { version: VERSION } }, false);
      deps.io.stdout(`fleet ${VERSION}\n`);
      return 0;
    }
    if (parsed.tokens.length === 0 && parsed.rest === undefined) {
      if (global.help) {
        deps.io.stdout(helpText(VERSION, built));
        return 0;
      }
      throw usageError("No command given.", "Run fleet --help to see the commands.");
    }

    const found = findCommand(parsed.words);
    if (!found) {
      const word = parsed.words[0] ?? parsed.tokens[0] ?? "";
      if (GROUPS.includes(word)) {
        if (global.help && parsed.words.length === 1) {
          deps.io.stdout(groupHelp(word, built));
          return 0;
        }
        const subs = COMMANDS.filter((c) => c.name.startsWith(`${word} `)).map((c) => c.name);
        throw usageError(
          parsed.words[1]
            ? `Unknown command fleet ${word} ${parsed.words[1]}.`
            : `fleet ${word} needs a subcommand.`,
          `Use one of: ${subs.join(", ")}.`,
        );
      }
      throw usageError(
        `Unknown command ${JSON.stringify(word)}.`,
        "Run fleet --help to see the commands.",
        {
          command: word,
        },
      );
    }
    const { spec, consumed } = found;
    isExec = spec.name === "exec";
    const isBuilt = built(spec.name);

    if (global.help) {
      deps.io.stdout(commandHelp(spec, isBuilt));
      return 0;
    }

    const args = parseCommand(parsed.tokens.slice(consumed), spec.options, spec.usage);
    if (parsed.rest !== undefined) {
      if (!spec.passthrough)
        throw usageError(`fleet ${spec.name} takes no -- arguments.`, `Usage: ${spec.usage}`);
      args.rest = parsed.rest;
    }
    const missing = spec.positionals.filter(
      (p, i) => p.required && args.positionals[i] === undefined,
    );
    if (missing.length > 0) {
      throw usageError(
        `Missing ${missing.map((p) => p.name).join(" and ")}.`,
        `Usage: ${spec.usage}`,
      );
    }
    if (args.positionals.length > spec.positionals.length) {
      throw usageError(`Too many arguments for fleet ${spec.name}.`, `Usage: ${spec.usage}`);
    }

    const handler = HANDLERS[spec.name];
    if (!handler) {
      throw new FleetError(
        "unsupported",
        "not_implemented",
        `fleet ${spec.name} is not built yet.`,
        {
          remedy: "See docs/delivery.md for the milestone that adds it.",
          details: { command: spec.name },
        },
      );
    }

    const env = deps.env;
    const ctx: Context = {
      env,
      home: resolveHome(env),
      configDir: resolveConfigDir(global.configDir, env),
      runner: deps.runner,
      clock: deps.clock,
      io: deps.io,
      json: global.json,
      interactive:
        !global.json && !global.nonInteractive && deps.io.stdinIsTTY && deps.io.stdoutIsTTY,
    };
    return finish(deps, global, await handler(ctx, args), isExec);
  } catch (error) {
    const failure = toFleetError(error);
    printError(deps.io, global, failure);
    if (isExec && failure.exitCode !== ExitCode.interrupted) return ExitCode.execFleetFailure;
    return failure.exitCode;
  }
}

/** Print a successful result and return the exit status. */
function finish(deps: RunDeps, global: GlobalOptions, result: CommandResult, isExec: boolean) {
  if (printResult(deps.io, global, result)) return result.exitCode ?? 0;
  // --field named nothing in a success document: Fleet's own failure, so exec says 125.
  const missing = fieldMissing(global.field as string);
  printError(deps.io, { json: true }, missing);
  return isExec ? ExitCode.execFleetFailure : missing.exitCode;
}
