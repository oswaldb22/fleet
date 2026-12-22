#!/usr/bin/env bun
import { requestedOutput } from "./cli/args";
import { printError } from "./cli/output";
import { runCli } from "./cli/run";
import { systemClock } from "./context";
import { ExitCode, FleetError } from "./errors";
import { createProcessRunner, killAllChildren } from "./process/runner";

const argv = process.argv.slice(2);
const output = requestedOutput(argv);
let stdoutWritten = false;
const pending: Promise<void>[] = [];

function write(stream: NodeJS.WriteStream, data: string | Uint8Array) {
  pending.push(new Promise((resolve) => stream.write(data, () => resolve())));
}

const io = {
  stdout(text: string | Uint8Array) {
    stdoutWritten = true;
    write(process.stdout, text);
  },
  stderr(text: string | Uint8Array) {
    write(process.stderr, text);
  },
  stdinIsTTY: Boolean(process.stdin.isTTY),
  stdoutIsTTY: Boolean(process.stdout.isTTY),
};

/** Exit once everything written has been flushed, so large output is never cut short. */
async function exit(code: number): Promise<never> {
  await Promise.all(pending);
  process.exit(code);
}

process.on("SIGINT", () => {
  killAllChildren();
  const error = new FleetError("interrupted", "interrupted", "Interrupted.");
  if (output.json && !stdoutWritten) printError(io, output, error);
  else io.stderr("\nfleet: interrupted\n");
  void exit(ExitCode.interrupted);
});

const env = { ...process.env };
const code = await runCli(argv, {
  env,
  io,
  runner: createProcessRunner(env),
  clock: systemClock,
});
// Exit explicitly: a pipe a grandchild still holds must not keep Fleet alive.
await exit(code);
