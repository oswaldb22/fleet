import { usageError } from "../errors";

export interface OptionSpec {
  type: "string" | "boolean";
  /** Value placeholder shown in usage, e.g. PATH. */
  value?: string;
  /** May be given several times; the parsed value is then a list. */
  repeatable?: boolean;
}

export interface GlobalOptions {
  help: boolean;
  version: boolean;
  json: boolean;
  nonInteractive: boolean;
  configDir?: string;
  /** Print only this dot-separated path of the JSON document. Implies json. */
  field?: string;
}

export interface ParsedCommand {
  options: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
  /** Arguments after `--`, untouched. Undefined when `--` was absent. */
  rest?: string[];
}

export interface ParseResult {
  global: GlobalOptions;
  /** Words naming the command, e.g. ["account", "add"]. Empty when only global options were given. */
  words: string[];
  /** Tokens left for the command parser, with global options removed. */
  tokens: string[];
  rest?: string[];
}

const GLOBAL_BOOLEAN: Record<string, keyof GlobalOptions> = {
  "--help": "help",
  "-h": "help",
  "--version": "version",
  "--json": "json",
  "--non-interactive": "nonInteractive",
};

/**
 * Pull global options out of argv wherever they appear before `--`,
 * and split off everything after `--`.
 */
export function parseGlobal(argv: string[]): ParseResult {
  const global: GlobalOptions = { help: false, version: false, json: false, nonInteractive: false };
  const tokens: string[] = [];
  let rest: string[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    const flag = GLOBAL_BOOLEAN[token];
    if (flag) {
      (global as unknown as Record<string, boolean>)[flag] = true;
      continue;
    }
    if (token === "--config-dir") {
      const value = argv[i + 1];
      if (value === undefined || value === "--") {
        throw usageError("--config-dir needs a PATH.", "Pass --config-dir PATH.");
      }
      global.configDir = value;
      i++;
      continue;
    }
    if (token.startsWith("--config-dir=")) {
      global.configDir = token.slice("--config-dir=".length);
      continue;
    }
    if (token === "--field" || token.startsWith("--field=")) {
      const value = token === "--field" ? argv[++i] : token.slice("--field=".length);
      if (value === undefined || value === "--" || !validFieldPath(value)) {
        throw usageError(
          "--field needs a PATH of dot-separated keys, such as data.sessionId.",
          "Pass --field PATH, e.g. --field data.sessionId or --field error.code.",
        );
      }
      global.field = value;
      global.json = true;
      continue;
    }
    tokens.push(token);
  }

  const words: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("-")) break;
    words.push(token);
  }
  return { global, words, tokens, rest };
}

const validFieldPath = (path: string) => path.split(".").every((key) => key !== "");

/**
 * How output is wanted, read without failing: used before argv is parsed, and when parsing
 * fails, so even a usage error comes out as the document the caller asked for.
 */
export function requestedOutput(argv: string[]): Pick<GlobalOptions, "json" | "field"> {
  const end = argv.indexOf("--");
  const before = end >= 0 ? argv.slice(0, end) : argv;
  let field: string | undefined;
  for (let i = 0; i < before.length; i++) {
    const token = before[i] as string;
    if (token === "--field") field = before[i + 1];
    else if (token.startsWith("--field=")) field = token.slice("--field=".length);
  }
  const usable = field !== undefined && validFieldPath(field) ? field : undefined;
  return {
    json:
      argv.includes("--json") || before.some((t) => t === "--field" || t.startsWith("--field=")),
    field: usable,
  };
}

/** Parse a command's own options and positionals. `tokens` excludes the command words. */
export function parseCommand(
  tokens: string[],
  specs: Record<string, OptionSpec>,
  usage: string,
): ParsedCommand {
  const options: Record<string, string | boolean | string[] | undefined> = {};
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (!token.startsWith("--") || token === "--") {
      if (token.startsWith("-") && token.length > 1) {
        throw usageError(`Unknown option ${token}.`, `Usage: ${usage}`);
      }
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    const spec = specs[name];
    if (!spec) throw usageError(`Unknown option --${name}.`, `Usage: ${usage}`);
    if (spec.type === "boolean") {
      if (eq >= 0) throw usageError(`--${name} takes no value.`, `Usage: ${usage}`);
      options[name] = true;
      continue;
    }
    let value: string | undefined;
    if (eq >= 0) value = token.slice(eq + 1);
    else {
      value = tokens[i + 1];
      i++;
    }
    if (value === undefined) {
      throw usageError(`--${name} needs a value.`, `Usage: ${usage}`);
    }
    if (spec.repeatable) {
      const seen = options[name];
      options[name] = Array.isArray(seen) ? [...seen, value] : [value];
    } else options[name] = value;
  }
  return { options, positionals };
}
