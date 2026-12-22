/**
 * Fake rex CLI with sessions and clients kept per server selector (-S).
 *
 * $FLEET_FAKE_DIR/rex.json scripts it:
 *   { "servers": { "<selector>": { "clients": [{ "id": "client:1", "label": "mac", "kind": "app" }],
 *                                  "missing": ["session.create"], "refuse": true, "down": true } },
 *     "hosts": ["studio"],
 *     "rules": [{ "args": ["ls"], "exit": 4, "stderr": "..." }] }
 * Rules match the arguments after the global -S/-C options.
 * "hosts" are the labels `rex hosts list --json` prints; a "down" server exits 4 to every call.
 * A server's "screens" maps a session label to the text capture prints; otherwise capture
 * prints what send typed. Lines wider than 80 wrap unless capture gets --unwrap.
 *
 * run starts its command for real, detached, in the world of the fake SSH host the server
 * stands for: "host" in the server's spec, or the selector without ssh://. While it runs its
 * output is the session's screen; kill hangs it up.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyRules,
  fakeDir,
  hostDir,
  loadState,
  readStdinSync,
  record,
  saveState,
  scenario,
} from "./common";

const FLAGS_TAKING_A_VALUE = ["-s", "-b", "-w", "-c", "--label", "--action", "--format"];

const argv = process.argv.slice(2);

let server: string | undefined;
let client: string | undefined;
const rest: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] as string;
  if (a === "--") {
    // What follows is a command for the server to run, not options of rex.
    rest.push(...argv.slice(i));
    break;
  }
  if (a === "-S" || a === "--server") server = argv[++i];
  else if (a === "-C" || a === "--client") client = argv[++i];
  else rest.push(a);
}
const sendStdin = rest[0] === "send" && operands().length === 0 ? readStdinSync() : undefined;
record("rex", argv, sendStdin === undefined ? {} : { stdin: sendStdin });
await applyRules("rex", rest);

if (rest[0] === "version") {
  console.log("rex 0.1.0-preview.19 (fake)");
  process.exit(0);
}
if (rest[0] === "server" && rest[1] === "install") {
  // Installing a Rex server on a host is controller-side and needs no -S.
  const target = rest.find((a) => a.startsWith("ssh://")) ?? "";
  const rule = (scenario("rex").install ?? "ok") as string;
  if (rule === "fail") {
    process.stderr.write(`rex: could not install on ${target}: ssh exited 255\n`);
    process.exit(1);
  }
  console.log(`Installed Rex server on ${target}`);
  process.exit(0);
}
if (rest[0] === "hosts" && rest[1] === "list") {
  // Stored hosts belong to this machine and its home; -S does not change them.
  const labels = (scenario("rex").hosts ?? []) as string[];
  console.log(JSON.stringify({ hosts: labels.map((label) => ({ id: `host:${label}`, label })) }));
  process.exit(0);
}
if (!server) {
  process.stderr.write("fake rex: no -S given; Fleet must always pass one\n");
  process.exit(2);
}

interface ServerSpec {
  clients?: { id: string; label?: string; kind?: string; actions?: string[]; state?: string }[];
  missing?: string[];
  refuse?: boolean;
  down?: boolean;
  screens?: Record<string, string>;
  host?: string;
}
const spec = ((scenario("rex").servers ?? {}) as Record<string, ServerSpec>)[server] ?? {};
if (spec.down) {
  process.stderr.write(`Error: connecting to Rex server ${server}: EOF\n`);
  process.exit(4);
}
const stateFile = join(fakeDir(), "rex", `${server.replace(/[^A-Za-z0-9@._-]/g, "_")}.json`);
const state = loadState<{
  sessions: {
    session_id: string;
    label: string;
    cwd: string;
    sent?: ({ text: string } | { key: string })[];
    blocks?: { label: string; pid: number; log: string }[];
  }[];
  selected: string[];
}>(stateFile, { sessions: [], selected: [] });

function findSession() {
  const want = flag("-s");
  const found = state.sessions.find((s) => s.session_id === want || s.label === want);
  if (!found) {
    process.stderr.write(`Error: session "${want ?? ""}" not found\n`);
    process.exit(3);
  }
  return found;
}

function operands(): string[] {
  const out: string[] = [];
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === "--") break;
    if (FLAGS_TAKING_A_VALUE.includes(a)) i++;
    else if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

const METHODS = [
  "client.list",
  "client.perform",
  "session.create",
  "session.destroy",
  "session.list",
  "session.new_window",
  "session.view",
];
const CLIENT_ACTIONS = ["session.new", "session.select"];
const missing = new Set(spec.missing ?? []);
const unknown = (what: string) => {
  process.stderr.write(`rex: unknown method ${what}\n`);
  process.exit(1);
};
function findClient() {
  const found = (spec.clients ?? []).find((c) => c.id === client || c.label === client);
  if (!found) {
    process.stderr.write(`Error: client target "${client}" not found\n`);
    process.exit(3);
  }
  return found;
}
const flag = (name: string) => {
  const end = rest.indexOf("--");
  const i = rest.indexOf(name);
  return i >= 0 && (end < 0 || i < end) ? rest[i + 1] : undefined;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

switch (rest[0]) {
  case "api":
    if (rest[1] === "list") {
      for (const m of METHODS) if (!missing.has(m)) console.log(m);
      break;
    }
    process.exit(2);
    break;
  case "ls":
  case "list":
    if (missing.has("session.list")) unknown("session.list");
    console.log(
      JSON.stringify({
        sessions: state.sessions.map(({ session_id, label }) => ({ session_id, label })),
      }),
    );
    break;
  case "new": {
    if (missing.has("session.create")) unknown("session.create");
    const label = rest[1] && !rest[1].startsWith("-") ? rest[1] : "";
    const id = `session:${crypto.randomUUID()}`;
    state.sessions.push({ session_id: id, label, cwd: flag("-c") ?? "~" });
    saveState(stateFile, state);
    console.log(JSON.stringify({ session_id: id, label, initial_windows: [] }));
    break;
  }
  case "kill": {
    // rex kill SESSION... calls session.destroy for each, by ID or label.
    if (missing.has("session.destroy")) unknown("session.destroy");
    const targets = operands();
    if (targets.length === 0) process.exit(2);
    for (const want of targets) {
      const i = state.sessions.findIndex((s) => s.session_id === want || s.label === want);
      if (i < 0) {
        process.stderr.write(`Error: session "${want}" not found\n`);
        process.exit(3);
      }
      for (const block of state.sessions[i]?.blocks ?? []) {
        try {
          process.kill(-block.pid, "SIGHUP");
        } catch {}
      }
      state.sessions.splice(i, 1);
    }
    saveState(stateFile, state);
    break;
  }
  case "run": {
    // rex run [-s SESSION] [-c DIR] [--label TEXT] [--json] -- COMMAND...: a new window.
    if (missing.has("session.new_window")) unknown("session.new_window");
    const s = findSession();
    const at = rest.indexOf("--");
    const command = at < 0 ? [] : rest.slice(at + 1);
    if (command.length === 0) process.exit(2);
    const host = hostDir(spec.host ?? server.replace(/^ssh:\/\//, ""));
    const home = join(host, "home");
    const dir = flag("-c") ?? (s.cwd === "~" ? home : s.cwd);
    mkdirSync(join(host, "blocks"), { recursive: true });
    s.blocks ??= [];
    const log = join(
      host,
      "blocks",
      `${s.session_id.replace(/[^A-Za-z0-9-]/g, "_")}-${s.blocks.length}.log`,
    );
    const out = openSync(log, "a");
    const child = spawn(command[0] as string, command.slice(1), {
      cwd: existsSync(dir) ? dir : home,
      env: {
        HOME: home,
        USER: "me",
        PATH: `${join(host, "bin")}:${join(fakeDir(), "sysbin")}`,
        SHELL: "/bin/bash",
        LANG: "C.UTF-8",
      },
      stdio: ["ignore", out, out],
      detached: true,
    });
    child.unref();
    closeSync(out);
    const blockId = `block:${crypto.randomUUID()}`;
    s.blocks.push({ label: flag("--label") ?? "", pid: child.pid as number, log });
    saveState(stateFile, state);
    if (rest.slice(0, at).includes("--json")) {
      console.log(
        JSON.stringify({ window_id: `window:${crypto.randomUUID()}`, block_ids: [blockId] }),
      );
    }
    break;
  }
  case "client":
    if (rest[1] === "ls") {
      if (missing.has("client.list")) unknown("client.list");
      console.log(
        JSON.stringify({
          clients: (spec.clients ?? []).map((c) => ({
            client_id: c.id,
            ...(c.kind === undefined
              ? {}
              : { info: { kind: c.kind, platform: "macos", name: "Rex", label: c.label ?? c.id } }),
            principal: { kind: "peer", transport: "unix" },
            connection_state: c.state ?? "connected",
          })),
        }),
      );
      break;
    }
    process.exit(2);
    break;
  case "actions": {
    const target = findClient();
    console.log(
      JSON.stringify({
        actions: (target.actions ?? CLIENT_ACTIONS).map((name) => ({ name, kind: "client" })),
      }),
    );
    break;
  }
  case "do": {
    if (rest[1] !== "session.select") process.exit(2);
    const target = findClient();
    if (!(target.actions ?? CLIENT_ACTIONS).includes("session.select")) {
      process.stderr.write(
        `Error: "${target.label ?? target.id}" does not offer "session.select". Run "rex -C ${target.label ?? target.id} actions" to see what it offers.\n`,
      );
      process.exit(1);
    }
    if (spec.refuse) {
      process.stderr.write("rex: client refused the action: Remote Control is off\n");
      process.exit(1);
    }
    const id = rest.find((a) => a.startsWith("session_id="))?.slice("session_id=".length) ?? "";
    if (!state.sessions.some((s) => s.session_id === id)) {
      process.stderr.write(`rex: no session matches ${id}\n`);
      process.exit(3);
    }
    state.selected.push(id);
    saveState(stateFile, state);
    break;
  }
  case "send": {
    const s = findSession();
    const words = operands();
    s.sent ??= [];
    s.sent.push({ text: words.length ? words.join(" ") : (sendStdin ?? "") });
    saveState(stateFile, state);
    break;
  }
  case "send-key": {
    const s = findSession();
    const keys = operands();
    if (keys.length === 0) process.exit(2);
    s.sent ??= [];
    for (const key of keys) s.sent.push({ key });
    saveState(stateFile, state);
    break;
  }
  case "capture": {
    const s = findSession();
    const typed = (s.sent ?? [])
      .map((x) => ("text" in x ? x.text : x.key === "enter" ? "\n" : ""))
      .join("");
    // A block whose program still runs has the focus, as a new window does.
    const running = [...(s.blocks ?? [])].reverse().find((b) => alive(b.pid));
    const shown = running ? readFileSync(running.log, "utf8").replace(/\n$/, "") : typed;
    let lines = (spec.screens?.[s.label] ?? shown).split("\n");
    while (lines.length < 24) lines.push("");
    if (!rest.includes("--unwrap"))
      lines = lines.flatMap((l) => (l.length <= 80 ? [l] : (l.match(/.{1,80}/g) ?? [l])));
    if (rest.includes("--trim")) while (lines.length && lines[lines.length - 1] === "") lines.pop();
    process.stdout.write(`${lines.join("\n")}\n`);
    break;
  }
  default:
    process.stderr.write(`fake rex: unsupported call ${argv.join(" ")}\n`);
    process.exit(2);
}
