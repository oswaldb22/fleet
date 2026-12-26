/**
 * Offline test harness: runs the real fleet CLI as a child process with a temporary
 * home, a temporary config directory and fake ssh, tmux, rex, aws, az, security and rsync first on PATH.
 *
 * Set FLEET_TEST_BIN to a compiled binary to run the suite against it instead of the source.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "..");
const FAKES = join(REPO, "test", "fakes");
export const FAKE_PROGRAMS = [
  "ssh",
  "tmux",
  "rex",
  "aws",
  "az",
  "security",
  "tailscale",
  "rsync",
] as const;
export type FakeProgram = (typeof FAKE_PROGRAMS)[number];
const SYSTEM_UTILITIES = [
  // Debian and Ubuntu call run-parts from /etc/profile, which every login shell reads.
  "run-parts",
  "bash",
  "sh",
  "cat",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "rmdir",
  "ls",
  "ln",
  "chmod",
  "touch",
  "tar",
  "sleep",
  "env",
  "printf",
  "echo",
  "test",
  "true",
  "false",
  "head",
  "tail",
  "wc",
  "tr",
  "sed",
  "grep",
  "dirname",
  "basename",
  "mktemp",
  "stat",
  "id",
  "uname",
  "od",
  "cmp",
  "sha256sum",
  "shasum",
  "date",
  "find",
  "sort",
  "xargs",
  "kill",
  "ps",
  "pwd",
  "seq",
  "cut",
  "tee",
];

export interface FakeCall {
  program: string;
  argv: string[];
  cwd: string;
  host?: string;
  destination?: string;
  command?: string;
  stdin?: string;
  tty?: boolean;
  /** The ssh -O control command, when the call is one. */
  control?: string;
}

export interface RunOutput {
  code: number;
  stdout: string;
  stderr: string;
  /** Parsed stdout when it is one JSON document. */
  json: any;
  /** run only: stdout exactly as written, for output that is not text. */
  stdoutBytes?: Buffer;
}

export interface RunOptions {
  stdin?: string | Uint8Array;
  env?: Record<string, string | undefined>;
  /** Binary to run instead of `bun src/main.ts`. */
  bin?: string;
  cwd?: string;
  timeoutMs?: number;
  /** runInTerminal only: type stdin once this text has appeared on the terminal, as a person would. */
  stdinAfter?: string;
}

export interface TerminalRunOptions extends RunOptions {
  /** Typed as a person would, so text only. */
  stdin?: string;
  typed?: [after: string, text: string][];
}

function writeWrapper(dir: string, program: string) {
  const path = join(dir, program);
  writeFileSync(
    path,
    `#!/bin/sh\nexec "${process.execPath}" "${join(FAKES, `${program}.ts`)}" "$@"\n`,
  );
  chmodSync(path, 0o755);
}

const RECORD_SSH_ARGV_WITHOUT_REUSE = { FLEET_SSH_REUSE: "0" };
const shortConfigDirForControlSockets = () => realpathSync(mkdtempSync("/tmp/fl-"));

export class FleetEnv {
  // The physical path: on macOS the temporary directory sits behind a symlink, and a shell's
  // pwd on the fake host reports the resolved one.
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-test-")));
  readonly home = join(this.root, "home");
  readonly configDir: string;
  readonly binDir = join(this.root, "bin");
  readonly fakeDir = join(this.root, "fake");
  readonly logFile = join(this.root, "fake-calls.jsonl");
  private terminals = 0;
  private readonly sshReuse: boolean;

  constructor(programs: readonly string[] = FAKE_PROGRAMS, { sshReuse = false } = {}) {
    this.sshReuse = sshReuse;
    this.configDir = sshReuse ? shortConfigDirForControlSockets() : join(this.root, "config");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.binDir, { recursive: true });
    for (const program of programs) writeWrapper(this.binDir, program);
    // Real local tools Fleet runs on the controller itself.
    for (const tool of ["tar"]) {
      const real = Bun.which(tool, { PATH: "/usr/bin:/bin" });
      if (real) symlinkSync(real, join(this.binDir, tool));
    }
    // Basic utilities for fake hosts, without the real tmux or rex.
    const sysbin = join(this.fakeDir, "sysbin");
    mkdirSync(sysbin, { recursive: true });
    for (const util of SYSTEM_UTILITIES) {
      const real = Bun.which(util, { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
      if (real) symlinkSync(real, join(sysbin, util));
    }
  }

  /** Environment for the fleet child: nothing from the real user leaks in. */
  env(extra: Record<string, string | undefined> = {}): Record<string, string> {
    const env: Record<string, string | undefined> = {
      HOME: this.home,
      PATH: this.binDir,
      FLEET_CONFIG_DIR: this.configDir,
      FLEET_FAKE_DIR: this.fakeDir,
      FLEET_FAKE_LOG: this.logFile,
      LANG: "C.UTF-8",
      TMPDIR: this.root,
      ...(this.sshReuse ? {} : RECORD_SSH_ARGV_WITHOUT_REUSE),
      ...extra,
    };
    return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<
      string,
      string
    >;
  }

  command(args: string[], options: RunOptions = {}): string[] {
    const bin = options.bin ?? process.env.FLEET_TEST_BIN;
    return bin ? [bin, ...args] : [process.execPath, join(REPO, "src", "main.ts"), ...args];
  }

  spawn(args: string[], options: RunOptions = {}) {
    return Bun.spawn(this.command(args, options), {
      cwd: options.cwd ?? this.home,
      env: this.env(options.env),
      stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  async run(args: string[], options: RunOptions = {}): Promise<RunOutput> {
    const child = this.spawn(args, options);
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 20_000);
    const [stdoutBytes, stderr] = await Promise.all([
      new Response(child.stdout).arrayBuffer().then((b) => Buffer.from(b)),
      new Response(child.stderr).text(),
    ]);
    const stdout = stdoutBytes.toString("utf8");
    const code = await child.exited;
    clearTimeout(timer);
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { code, stdout, stderr, json, stdoutBytes };
  }

  /**
   * Run fleet under `script`, so stdin and stdout are a real terminal.
   * Returns the terminal transcript (with \r\n line ends).
   */
  async runInTerminal(args: string[], options: TerminalRunOptions = {}): Promise<RunOutput> {
    const command = this.command(args, options)
      .map((a) => `'${a.replaceAll("'", "'\\''")}'`)
      .join(" ");
    const script = Bun.which("script") ?? "/usr/bin/script";
    const turns: [string, string][] =
      options.typed ??
      (options.stdinAfter !== undefined && options.stdin !== undefined
        ? [[options.stdinAfter, options.stdin]]
        : []);
    const delayed = turns.length > 0;
    // macOS script refuses a socket as its stdin, and a spawned pipe is one. It also sends
    // end-of-input ahead of text that arrives with it. So there a relay copies the typed text
    // into a shell pipe that stays open until fleet exits.
    const relayed = process.platform === "darwin" && (options.stdin !== undefined || delayed);
    let argv: string[];
    if (relayed) {
      const relay = `/bin/sh -c 'echo $$ > "$1"; exec /bin/cat' relay "$2"`;
      const run = `"$0" -q /dev/null /bin/sh -c "$1"; rc=$?; read pid < "$2" && kill -PIPE "$pid"; exit $rc`;
      const pidFile = join(this.root, `terminal-relay-${++this.terminals}`);
      argv = ["/bin/sh", "-c", `${relay} | { ${run}; }`, script, command, pidFile];
    } else if (process.platform === "darwin") {
      argv = [script, "-q", "/dev/null", "/bin/sh", "-c", command];
    } else {
      argv = [script, "-qec", command, "/dev/null"];
    }
    const child = Bun.spawn(argv, {
      cwd: options.cwd ?? this.home,
      env: this.env(options.env),
      stdin:
        delayed || relayed
          ? "pipe"
          : options.stdin === undefined
            ? "ignore"
            : Buffer.from(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (relayed && !delayed) {
      const sink = child.stdin as import("bun").FileSink;
      sink.write(options.stdin as string);
      await sink.flush();
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 20_000);
    const readOut = async () => {
      let text = "";
      let from = 0;
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        text += decoder.decode(chunk, { stream: true });
        for (let turn = turns[0]; turn !== undefined; turn = turns[0]) {
          const at = text.indexOf(turn[0], from);
          if (at < 0) break;
          from = at + turn[0].length;
          turns.shift();
          await Bun.sleep(100);
          const sink = child.stdin as import("bun").FileSink;
          sink.write(turn[1]);
          await sink.flush();
        }
      }
      if (relayed) await (child.stdin as import("bun").FileSink).end();
      return text;
    };
    const [stdout, stderr] = await Promise.all([readOut(), new Response(child.stderr).text()]);
    const code = await child.exited;
    clearTimeout(timer);
    return { code, stdout, stderr, json: undefined };
  }

  /** Every recorded call to the fake programs, optionally for one program. */
  calls(program?: string): FakeCall[] {
    if (!existsSync(this.logFile)) return [];
    const all = readFileSync(this.logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCall);
    return program ? all.filter((c) => c.program === program) : all;
  }

  clearCalls() {
    rmSync(this.logFile, { force: true });
  }

  /** Script a fake: writes $FLEET_FAKE_DIR/<program>.json. */
  scenario(program: string, value: unknown) {
    writeFileSync(join(this.fakeDir, `${program}.json`), JSON.stringify(value));
  }

  /** The fake remote home directory of an SSH destination. */
  remoteHome(destination: string): string {
    const dir = join(this.fakeDir, "remote", destination.replace(/[^A-Za-z0-9@._-]/g, "_"), "home");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  cleanup() {
    rmSync(this.root, { recursive: true, force: true });
    rmSync(this.configDir, { recursive: true, force: true });
  }
}
