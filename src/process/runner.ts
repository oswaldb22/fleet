import type { FileSink } from "bun";
import { FleetError } from "../errors";

export type StdioMode = "pipe" | "inherit" | "ignore";

export interface RunOptions {
  /**
   * Data for the child's stdin, or "inherit" to hand over Fleet's own stdin. Defaults to no input.
   * `{ prefix, rest }` writes prefix first, then (rest "inherit") copies Fleet's stdin after it.
   */
  stdin?: string | Uint8Array | "inherit" | { file: string } | StreamedStdin;
  stdout?: StdioMode;
  stderr?: StdioMode;
  /** Milliseconds before the child is killed and the call fails with `timeout`. */
  deadlineMs?: number;
  /** Named in a timeout error, e.g. "ssh login". */
  phase?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Called for each stderr line while the child runs. Returning "kill" stops the child. */
  onStderrLine?: (line: string) => "kill" | undefined;
  /** Forward each stdout/stderr chunk as it arrives (stream mode) while still capturing up to captureLimit bytes. */
  onStdout?: (chunk: Uint8Array) => void;
  onStderr?: (chunk: Uint8Array) => void;
  /** Bytes kept per captured stream. Default: unlimited. */
  captureLimit?: number;
  /** Aborting kills the child; the result then has `aborted` set. */
  signal?: AbortSignal;
}

export interface StreamedStdin {
  prefix: Uint8Array;
  rest: "inherit" | "none";
}

/** Write the prefix, then copy Fleet's stdin until it ends or the child exits. */
async function feedStdin(sink: FileSink, input: StreamedStdin, exited: Promise<number>) {
  try {
    sink.write(input.prefix);
    await sink.flush();
    if (input.rest === "inherit") {
      const reader = Bun.stdin.stream().getReader();
      const done = exited.then(() => ({ done: true as const, value: undefined }));
      for (;;) {
        const chunk = await Promise.race([reader.read(), done]);
        if (chunk.done || !chunk.value) break;
        sink.write(chunk.value);
        await sink.flush();
      }
      reader.releaseLock();
    }
    await sink.end();
  } catch {
    // The child closed its stdin or exited; nothing more to deliver.
  }
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** Set when onStderrLine asked to stop the child. */
  killedByWatcher: boolean;
  aborted: boolean;
}

/** Every child process Fleet starts goes through this seam. */
export interface ProcessRunner {
  /** Absolute path of a program found on PATH, or null. */
  which(program: string): string | null;
  run(program: string, args: string[], options?: RunOptions): Promise<RunResult>;
  /** Replace the Fleet process with the program. Never returns on success. */
  replace(program: string, args: string[]): never;
}

export function missingTool(program: string): FleetError {
  return new FleetError("unavailable", "tool_missing", `${program} was not found on PATH.`, {
    remedy: `Install ${program} or add its directory to PATH.`,
    details: { program },
  });
}

class Capture {
  private chunks: Uint8Array[] = [];
  private size = 0;
  truncated = false;
  constructor(private limit: number) {}
  push(chunk: Uint8Array) {
    const room = this.limit - this.size;
    if (room <= 0) {
      if (chunk.length > 0) this.truncated = true;
      return;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (kept.length < chunk.length) this.truncated = true;
    this.chunks.push(kept);
    this.size += kept.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

const running = new Set<{ kill(signal?: number | NodeJS.Signals): void }>();

/** Stop every child still running, e.g. on Ctrl-C. */
export function killAllChildren() {
  for (const child of running) child.kill("SIGTERM");
}

export function createProcessRunner(env: Record<string, string | undefined>): ProcessRunner {
  const which = (program: string) => {
    if (program.includes("/")) return program;
    return Bun.which(program, { PATH: env.PATH ?? "" });
  };

  return {
    which,

    async run(program, args, options = {}) {
      const path = which(program);
      if (!path) throw missingTool(program);
      const stdinOpt = options.stdin;
      const streamed = typeof stdinOpt === "object" && stdinOpt !== null && "prefix" in stdinOpt;
      const child = Bun.spawn([path, ...args], {
        cwd: options.cwd,
        env: options.env ?? (env as Record<string, string>),
        stdin: streamed
          ? "pipe"
          : stdinOpt === "inherit"
            ? "inherit"
            : stdinOpt === undefined
              ? "ignore"
              : typeof stdinOpt === "object" && "file" in stdinOpt
                ? Bun.file(stdinOpt.file)
                : Buffer.from(stdinOpt as string | Uint8Array),
        stdout: options.stdout ?? "pipe",
        stderr: options.stderr ?? "pipe",
      });
      running.add(child);
      if (streamed)
        void feedStdin(child.stdin as FileSink, stdinOpt as StreamedStdin, child.exited);

      let timedOut = false;
      let killedByWatcher = false;
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        child.kill("SIGTERM");
      };
      if (options.signal?.aborted) onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer =
        options.deadlineMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              child.kill("SIGKILL");
            }, options.deadlineMs);

      const limit = options.captureLimit ?? Number.POSITIVE_INFINITY;
      const out = new Capture(limit);
      const err = new Capture(limit);

      const pump = async (
        stream: ReadableStream<Uint8Array> | number | undefined | null,
        capture: Capture,
        forward?: (c: Uint8Array) => void,
        onLine?: (line: string) => void,
      ) => {
        if (!stream || typeof stream === "number") return;
        let pending = "";
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
          capture.push(chunk);
          forward?.(chunk);
          if (onLine) {
            pending += decoder.decode(chunk, { stream: true });
            let newline = pending.indexOf("\n");
            while (newline >= 0) {
              onLine(pending.slice(0, newline));
              pending = pending.slice(newline + 1);
              newline = pending.indexOf("\n");
            }
          }
        }
        if (onLine && pending) onLine(pending);
      };

      const watcher = options.onStderrLine;
      const onLine = watcher
        ? (line: string) => {
            if (watcher(line) === "kill" && !killedByWatcher) {
              killedByWatcher = true;
              child.kill("SIGTERM");
            }
          }
        : undefined;

      try {
        const pumps = Promise.all([
          pump(child.stdout, out, options.onStdout),
          pump(child.stderr, err, options.onStderr, onLine),
        ]);
        await child.exited;
        // A grandchild may keep a pipe open after the child is gone; stop waiting for it.
        const grace = timedOut || killedByWatcher || aborted ? 100 : 2_000;
        await Promise.race([pumps, Bun.sleep(grace)]);
      } finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        running.delete(child);
      }

      if (timedOut) {
        const phase = options.phase ?? `${program} ${args[0] ?? ""}`.trim();
        throw new FleetError("unavailable", "timeout", `Timed out during ${phase}.`, {
          retryable: true,
          details: { phase, deadlineMs: options.deadlineMs },
        });
      }

      return {
        exitCode:
          child.exitCode ?? (child.signalCode ? 128 + signalNumber(String(child.signalCode)) : 1),
        stdout: out.text(),
        stderr: err.text(),
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        killedByWatcher,
        aborted,
      };
    },

    replace(program, args) {
      const path = which(program);
      if (!path) throw missingTool(program);
      if (!process.execve) throw new Error("This Bun has no process.execve.");
      process.execve(path, [program, ...args], env as Record<string, string>);
      throw new Error("execve returned");
    },
  };
}

function signalNumber(signal: string): number {
  const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  return table[signal] ?? 0;
}
