import type { OptionSpec } from "./args";

export interface PositionalSpec {
  name: string;
  required: boolean;
}

export interface CommandSpec {
  /** One or two words, e.g. "list" or "account add". */
  name: string;
  usage: string;
  summary: string;
  positionals: PositionalSpec[];
  options: Record<string, OptionSpec>;
  /** Accepts `-- PROGRAM ARG...`. */
  passthrough?: boolean;
}

const str = (value?: string): OptionSpec => ({ type: "string", value });
const many = (value?: string): OptionSpec => ({ type: "string", value, repeatable: true });
const bool: OptionSpec = { type: "boolean" };
const req = (name: string): PositionalSpec => ({ name, required: true });
const opt = (name: string): PositionalSpec => ({ name, required: false });

/** The command contract of docs/cli.md. Handlers live in handlers.ts. */
export const COMMANDS: CommandSpec[] = [
  {
    name: "init",
    usage: "fleet init",
    summary: "Show the setup checklist and, at a terminal, offer each missing step",
    positionals: [],
    options: {},
  },
  {
    name: "add",
    usage:
      "fleet add NAME --ssh USER@HOST [--sessions tmux|rex] [--rex-host LABEL]\n       fleet add NAME --account A --id ID --region R --ssh TARGET [--sessions tmux|rex]",
    summary: "Register an existing SSH host, or import an EC2 instance by ID",
    positionals: [req("NAME")],
    options: {
      ssh: str("USER@HOST"),
      sessions: str("tmux|rex"),
      "rex-host": str("LABEL"),
      account: str("A"),
      id: str("ID"),
      region: str("R"),
    },
  },
  {
    name: "set",
    usage: "fleet set NAME --sessions tmux|rex [--rex-host LABEL]",
    summary: "Change a host's session backend in place",
    positionals: [req("NAME")],
    options: { sessions: str("tmux|rex"), "rex-host": str("LABEL") },
  },
  {
    name: "list",
    usage: "fleet list",
    summary: "Show every machine with its state and reachability",
    positionals: [],
    options: {},
  },
  {
    name: "open",
    usage: "fleet open [NAME] [--session LABEL] [--cwd PATH] [--secrets SET]... [--start]",
    summary: "Ensure a session exists and present it",
    positionals: [opt("NAME")],
    options: { session: str("LABEL"), cwd: str("PATH"), secrets: many("SET"), start: bool },
  },
  {
    name: "sessions",
    usage: "fleet sessions [NAME]",
    summary: "List sessions on one host or all hosts",
    positionals: [opt("NAME")],
    options: {},
  },
  {
    name: "close",
    usage: "fleet close NAME --session LABEL [--yes]",
    summary: "End one session on a host",
    positionals: [req("NAME")],
    options: { session: str("LABEL"), yes: bool },
  },
  {
    name: "send",
    usage:
      "fleet send NAME --session LABEL TEXT [--no-enter]\n       fleet send NAME --session LABEL --key KEY",
    summary: "Type text or one key into a session",
    positionals: [req("NAME"), opt("TEXT")],
    options: { session: str("LABEL"), key: str("KEY"), "no-enter": bool },
    passthrough: true,
  },
  {
    name: "read",
    usage: "fleet read NAME --session LABEL [--lines N]",
    summary: "Print the last lines of a session's screen",
    positionals: [req("NAME")],
    options: { session: str("LABEL"), lines: str("N") },
  },
  {
    name: "run",
    usage: "fleet run NAME --session LABEL [--cwd PATH] [--secrets SET]... -- PROGRAM ARG...",
    summary: "Start a program as a session's job and return at once",
    positionals: [req("NAME")],
    options: { session: str("LABEL"), cwd: str("PATH"), secrets: many("SET") },
    passthrough: true,
  },
  {
    name: "wait",
    usage: "fleet wait NAME --session LABEL [--timeout SECONDS] [--lines N]",
    summary: "Wait for a session's job to end and exit with its status",
    positionals: [req("NAME")],
    options: { session: str("LABEL"), timeout: str("SECONDS"), lines: str("N") },
  },
  {
    name: "exec",
    usage: "fleet exec NAME [--cwd PATH] [--secrets SET]... [--max-output BYTES] -- PROGRAM ARG...",
    summary: "Run a foreground command over SSH",
    positionals: [req("NAME")],
    options: { cwd: str("PATH"), secrets: many("SET"), "max-output": str("BYTES") },
    passthrough: true,
  },
  {
    name: "copy",
    usage: "fleet copy SRC DST [--overwrite]",
    summary: "Copy a file or directory to or from a host; - is stdin or stdout",
    positionals: [req("SRC"), req("DST")],
    options: { overwrite: bool },
  },
  {
    name: "sync",
    usage: "fleet sync SRC DST [--delete] [--dry-run] [--exclude PATTERN]...",
    summary: "Make DST match SRC, sending only what changed",
    positionals: [req("SRC"), req("DST")],
    options: {
      delete: bool,
      "dry-run": bool,
      exclude: { type: "string", value: "PATTERN", repeatable: true },
    },
  },
  {
    name: "forward",
    usage: "fleet forward NAME [LOCAL:]REMOTE",
    summary: "Forward a local port to a host's loopback port",
    positionals: [req("NAME"), req("[LOCAL:]REMOTE")],
    options: {},
  },
  {
    name: "doctor",
    usage: "fleet doctor [NAME] [--worker [--agent claude|codex|pi]]",
    summary: "Diagnose a host, or with no NAME the controller's tools",
    positionals: [opt("NAME")],
    options: { worker: bool, agent: str("claude|codex|pi") },
  },
  {
    name: "worker start",
    usage:
      "fleet worker start NAME --repo PATH --branch BRANCH --brief FILE [--agent claude|codex|pi] [--base REF] [--secrets SET]... [--install COMMAND]",
    summary: "Start a coding agent on a host on a new branch and worktree, with a brief",
    positionals: [req("NAME")],
    options: {
      repo: str("PATH"),
      branch: str("BRANCH"),
      brief: str("FILE"),
      agent: str("claude|codex|pi"),
      base: str("REF"),
      secrets: many("SET"),
      install: str("COMMAND"),
    },
  },
  {
    name: "create",
    usage:
      "fleet create NAME [--preset PRESET] [--tailscale-auth-key-file PATH] [--account A] [--sessions tmux|rex] [--dry-run]",
    summary: "Create an EC2 instance and enroll it in the tailnet",
    positionals: [req("NAME")],
    options: {
      preset: str("PRESET"),
      "tailscale-auth-key-file": str("PATH"),
      account: str("A"),
      sessions: str("tmux|rex"),
      "dry-run": bool,
    },
  },
  {
    name: "start",
    usage: "fleet start NAME",
    summary: "Start a stopped managed machine",
    positionals: [req("NAME")],
    options: {},
  },
  {
    name: "stop",
    usage: "fleet stop NAME [--yes]",
    summary: "Stop a managed machine",
    positionals: [req("NAME")],
    options: { yes: bool },
  },
  {
    name: "remove",
    usage: "fleet remove NAME [--yes]",
    summary: "Forget a local binding",
    positionals: [req("NAME")],
    options: { yes: bool },
  },
  {
    name: "destroy",
    usage: "fleet destroy NAME --confirm NAME",
    summary: "Delete a Fleet-created instance and its root volume",
    positionals: [req("NAME")],
    options: { confirm: str("NAME") },
  },
  {
    name: "account add",
    usage: "fleet account add ALIAS --provider aws|azure --profile PROFILE [--default]",
    summary: "Record a reference to an AWS profile or an Azure subscription",
    positionals: [req("ALIAS")],
    options: { provider: str("aws|azure"), profile: str("PROFILE"), default: bool },
  },
  {
    name: "account list",
    usage: "fleet account list",
    summary: "List account references",
    positionals: [],
    options: {},
  },
  {
    name: "preset create",
    usage: "fleet preset create NAME [--from-file PATH] [--account A]",
    summary: "Create a launch preset interactively or from a file",
    positionals: [req("NAME")],
    options: { "from-file": str("PATH"), account: str("A") },
  },
  {
    name: "preset show",
    usage: "fleet preset show NAME",
    summary: "Show a launch preset",
    positionals: [req("NAME")],
    options: {},
  },
  {
    name: "preset save",
    usage: "fleet preset save NAME --from HOST",
    summary: "Save a bound instance's launch settings as a preset",
    positionals: [req("NAME")],
    options: { from: str("HOST") },
  },
  {
    name: "secrets set",
    usage: "fleet secrets set SET ENV_NAME",
    summary: "Store a secret value in Keychain",
    positionals: [req("SET"), req("ENV_NAME")],
    options: {},
  },
  {
    name: "secrets list",
    usage: "fleet secrets list [SET]",
    summary: "List the secret sets and their names, or the names in one set",
    positionals: [opt("SET")],
    options: {},
  },
];

export const GROUPS = ["account", "preset", "secrets", "worker"];

export function findCommand(words: string[]): { spec: CommandSpec; consumed: number } | undefined {
  const [first, second] = words;
  if (first && second) {
    const two = COMMANDS.find((c) => c.name === `${first} ${second}`);
    if (two) return { spec: two, consumed: 2 };
  }
  const one = COMMANDS.find((c) => c.name === first);
  return one ? { spec: one, consumed: 1 } : undefined;
}

export function helpText(version: string, built: (name: string) => boolean): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  const lines = COMMANDS.map(
    (c) => `  ${c.name.padEnd(width)}  ${c.summary}${built(c.name) ? "" : " (not built yet)"}`,
  );
  return `fleet ${version}: named machines with tmux or Rex sessions

Usage: fleet [global options] COMMAND [ARGS]

Commands:
${lines.join("\n")}

Global options:
  --help              Show help, or a command's usage
  --version           Print the Fleet version
  --json              Print one JSON document on stdout; never prompt
  --field PATH        Print one value of that document, e.g. data.sessionId; implies --json
  --non-interactive   Never wait for input
  --config-dir PATH   Use PATH for all Fleet state (default ~/.config/fleet; env FLEET_CONFIG_DIR)

Exit status: 0 ok, 1 other, 2 invalid input, 3 unknown target, 4 conflict or
confirmation required, 5 credentials or access, 6 unavailable or timeout,
7 unsupported, 130 interrupted. exec passes the remote status through and
exits 125 when Fleet itself failed. wait exits with the job's status.
`;
}

/** Help for a command group such as `fleet secrets`: each subcommand's usage and summary. */
export function groupHelp(group: string, built: (name: string) => boolean): string {
  const entries = COMMANDS.filter((c) => c.name.startsWith(`${group} `)).map(
    (c) =>
      `  ${c.usage.replace(/\n\s*/g, "\n  ")}\n      ${c.summary}${built(c.name) ? "" : " (not built yet)"}`,
  );
  return `Usage: fleet ${group} COMMAND [ARGS]\n\nCommands:\n${entries.join("\n")}\n`;
}

export function commandHelp(spec: CommandSpec, built: boolean): string {
  return `Usage: ${spec.usage}\n\n${spec.summary}.${built ? "" : "\nThis command is not built yet."}\n`;
}
