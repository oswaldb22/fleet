/**
 * Fake tmux with sessions kept in a JSON file per fake host.
 * Supports -V, new-session, new-window, has-session, list-sessions, attach-session,
 * kill-session, send-keys and capture-pane.
 *
 * new-window runs its command for real, through bash, detached from the fake ssh call that
 * started it, as a tmux server's child outlives the client. Its output is the window's screen
 * while it runs; kill-session hangs it up.
 *
 * A session's screen is its history and visible lines, HEIGHT rows visible, as text. A
 * test sets it with `tmux.json` { "screens": { "<session>": "line\nline..." } }; otherwise it
 * is what send-keys typed. Lines wider than WIDTH wrap unless capture-pane gets -J.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyRules,
  hostDir,
  loadState,
  readStdinSync,
  record,
  saveState,
  scenario,
} from "./common";

interface Session {
  name: string;
  path: string;
  created: number;
  attached: number;
  environment: Record<string, string>;
  firstPaneEnvironment: Record<string, string>;
  sent?: ({ text: string } | { key: string })[];
  windows?: { name: string; pid: number; log: string }[];
}

const HEIGHT = 24;
const WIDTH = 80;

const rawArgv = process.argv.slice(2);
const control = rawArgv[0] === "-C";
const argv = control ? rawArgv.slice(1) : rawArgv;
const controlInput = control ? readStdinSync() : "";
record("tmux", rawArgv, control ? { stdin: controlInput } : {});
await applyRules("tmux", rawArgv, process.env.FAKE_HOST);

const stateFile = join(hostDir(process.env.FAKE_HOST ?? "local"), "tmux.json");
const state = loadState<{
  sessions: Session[];
  globalEnvironmentFromStartingClient?: Record<string, string>;
}>(stateFile, {
  sessions: [],
});

interface ControlScenario {
  controlError?: string;
  controlExit?: number;
}
const controlScenario = scenario("tmux") as ControlScenario;

function flag(name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const sessionPartOfTarget = (target: string) => target.replace(/:.*$/, "");

function target(): Session | undefined {
  const t = sessionPartOfTarget(flag("-t") ?? "");
  const exact = t.startsWith("=");
  const name = exact ? t.slice(1) : t;
  return state.sessions.find((s) => (exact ? s.name === name : s.name.startsWith(name)));
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The newest window whose program still runs: the one tmux shows after new-window. */
const liveWindow = (s: Session) => [...(s.windows ?? [])].reverse().find((w) => alive(w.pid));

function format(fmt: string, s: Session): string {
  return fmt
    .replaceAll("#{session_name}", s.name)
    .replaceAll("#{session_path}", s.path)
    .replaceAll("#{session_created}", String(s.created))
    .replaceAll("#{session_attached}", String(s.attached))
    .replaceAll("#{session_windows}", "1");
}

function splitTmuxCommand(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("unterminated quote");
      current += line.slice(i + 1, end);
      started = true;
      i = end;
    } else if (c === "\\" && i + 1 < line.length) {
      current += line[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (started) out.push(current);
  return out;
}

function controlCommand(line: string): "continue" | "detach" {
  const [name, ...args] = splitTmuxCommand(line);
  if (name === controlScenario.controlError) throw new Error(`${name} failed`);
  const t = args[args.indexOf("-t") + 1]?.replace(/:$/, "");
  const session = state.sessions.find((s) => `=${s.name}` === t);
  switch (name) {
    case "set-environment": {
      if (args[0] !== "-t" || !session) throw new Error(`can't find session: ${t}`);
      const [variable, value] = args.slice(2);
      if (variable === undefined || value === undefined || args.length !== 4)
        throw new Error("usage: set-environment [-t target-session] name value");
      session.environment[variable] = value;
      return "continue";
    }
    case "respawn-pane":
      if (!session) throw new Error(`can't find pane: ${t}`);
      session.firstPaneEnvironment = { ...session.environment };
      return "continue";
    case "detach":
      return "detach";
    default:
      throw new Error(`unknown command: ${name}`);
  }
}

function runControl(): never {
  let n = 0;
  const reply = (ok: boolean, text = "") => {
    process.stdout.write(`%begin 0 ${++n} 1\n${text}${ok ? "%end" : "%error"} 0 ${n} 1\n`);
  };
  for (const line of controlInput.split("\n")) {
    if (!line.trim()) continue;
    try {
      const next = controlCommand(line);
      reply(true);
      if (next === "detach") break;
    } catch (error) {
      reply(false, `${(error as Error).message}\n`);
    }
  }
  saveState(stateFile, state);
  process.stdout.write("%exit\n");
  process.exit(Number(controlScenario.controlExit ?? 0));
}

const noServer = () => {
  process.stderr.write(`no server running on /tmp/tmux-1000/default\n`);
  process.exit(1);
};

switch (argv[0]) {
  case "-V":
    console.log("tmux 3.6a");
    break;
  case "new-session":
  case "new": {
    const name = flag("-s") ?? String(state.sessions.length);
    if (state.sessions.some((s) => s.name === name)) {
      if (control) {
        process.stdout.write(`%begin 0 0 0\nduplicate session: ${name}\n%error 0 0 0\n%exit\n`);
      } else process.stderr.write(`duplicate session: ${name}\n`);
      process.exit(1);
    }
    const dir = flag("-c") ?? process.env.HOME ?? "/";
    if (!existsSync(dir)) {
      process.stderr.write(`can't use directory ${dir}\n`);
      process.exit(1);
    }
    const session: Session = {
      name,
      path: dir,
      created: Math.floor(Date.now() / 1000),
      attached: 0,
      environment: {},
      firstPaneEnvironment: {},
    };
    if (state.sessions.length === 0)
      state.globalEnvironmentFromStartingClient = { ...process.env } as Record<string, string>;
    state.sessions.push(session);
    saveState(stateFile, state);
    if (control) {
      process.stdout.write(`%begin 0 0 0\n%end 0 0 0\n%session-changed $0 ${name}\n`);
      runControl();
    }
    const fmt = flag("-F");
    if (argv.includes("-P")) console.log(fmt ? format(fmt, session) : `${name}:`);
    break;
  }
  case "new-window":
  case "neww": {
    const s = target();
    if (!s) {
      process.stderr.write(`can't find session: ${flag("-t") ?? ""}\n`);
      process.exit(1);
    }
    const command = argv[argv.length - 1] as string;
    const dir = flag("-c") ?? s.path;
    if (!existsSync(dir)) {
      process.stderr.write(`can't use directory ${dir}\n`);
      process.exit(1);
    }
    const logs = join(hostDir(process.env.FAKE_HOST ?? "local"), "windows");
    mkdirSync(logs, { recursive: true });
    s.windows ??= [];
    const log = join(logs, `${s.name}-${s.windows.length}.log`);
    const out = openSync(log, "a");
    const child = spawn("/bin/bash", ["-c", command], {
      cwd: dir,
      env: { ...process.env, ...s.environment },
      stdio: ["ignore", out, out],
      detached: true,
    });
    child.unref();
    closeSync(out);
    s.windows.push({ name: flag("-n") ?? String(s.windows.length), pid: child.pid as number, log });
    saveState(stateFile, state);
    if (argv.includes("-P")) {
      console.log((flag("-F") ?? "#{pane_pid}").replaceAll("#{pane_pid}", String(child.pid)));
    }
    break;
  }
  case "has-session":
  case "has":
    if (state.sessions.length === 0) noServer();
    if (!target()) {
      process.stderr.write(`can't find session: ${(flag("-t") ?? "").replace(/^=/, "")}\n`);
      process.exit(1);
    }
    break;
  case "list-sessions":
  case "ls": {
    if (state.sessions.length === 0) noServer();
    const fmt = flag("-F") ?? "#{session_name}: 1 windows";
    for (const s of state.sessions) console.log(format(fmt, s));
    break;
  }
  case "attach-session":
  case "attach": {
    const s = target();
    if (!s) {
      process.stderr.write(`can't find session: ${(flag("-t") ?? "").replace(/^=/, "")}\n`);
      process.exit(1);
    }
    console.log(`[fake tmux attached to ${s.name}]`);
    break;
  }
  case "send-keys":
  case "send": {
    const s = target();
    if (!s) {
      process.stderr.write(`can't find pane: ${flag("-t") ?? ""}\n`);
      process.exit(1);
    }
    const words: string[] = [];
    let literal = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i] as string;
      if (a === "--") {
        words.push(...argv.slice(i + 1));
        break;
      }
      if (a === "-t") i++;
      else if (a === "-l") literal = true;
      else if (a.startsWith("-") && words.length === 0) {
        process.stderr.write(`unknown flag ${a}\n`);
        process.exit(1);
      } else words.push(a);
    }
    s.sent ??= [];
    for (const w of words) s.sent.push(literal ? { text: w } : { key: w });
    saveState(stateFile, state);
    break;
  }
  case "capture-pane":
  case "capturep": {
    const s = target();
    if (!s) {
      process.stderr.write(`can't find pane: ${flag("-t") ?? ""}\n`);
      process.exit(1);
    }
    if (!argv.includes("-p")) process.exit(1);
    const typed = (s.sent ?? [])
      .map((x) => ("text" in x ? x.text : x.key === "Enter" ? "\n" : ""))
      .join("");
    const screens = (scenario("tmux").screens ?? {}) as Record<string, string>;
    const window = liveWindow(s);
    const shown = window ? readFileSync(window.log, "utf8") : (screens[s.name] ?? typed);
    const all = shown.split("\n");
    while (all.length < HEIGHT) all.push("");
    const start = Number(flag("-S") ?? 0);
    const from = Math.max(0, all.length - HEIGHT + Math.min(start, 0));
    const join = argv.includes("-J");
    const out = all
      .slice(from)
      .flatMap((l) =>
        join || l.length <= WIDTH ? [l] : (l.match(new RegExp(`.{1,${WIDTH}}`, "g")) ?? [l]),
      );
    process.stdout.write(`${out.join("\n")}\n`);
    break;
  }
  case "kill-session": {
    const s = target();
    if (!s) process.exit(1);
    for (const w of s.windows ?? []) {
      try {
        process.kill(-w.pid, "SIGHUP");
      } catch {}
    }
    state.sessions = state.sessions.filter((x) => x !== s);
    saveState(stateFile, state);
    break;
  }
  default:
    process.stderr.write(`unknown command: ${argv[0]}\n`);
    process.exit(1);
}
