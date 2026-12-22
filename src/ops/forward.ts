import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import { ssh, sshFailure } from "../ssh/transport";
import { hostRef } from "./sessions";

export interface ForwardSpec {
  local: number;
  remote: number;
}

function port(text: string, spec: string): number {
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > 65535) {
    throw usageError(
      `Invalid port in ${JSON.stringify(spec)}.`,
      "Usage: fleet forward NAME [LOCAL:]REMOTE, ports 1-65535",
    );
  }
  return n;
}

export function parseForward(spec: string): ForwardSpec {
  const parts = spec.split(":");
  if (parts.length === 1) {
    const remote = port(parts[0] as string, spec);
    return { local: remote, remote };
  }
  if (parts.length === 2)
    return { local: port(parts[0] as string, spec), remote: port(parts[1] as string, spec) };
  throw usageError(
    `Invalid forward ${JSON.stringify(spec)}.`,
    "Usage: fleet forward NAME [LOCAL:]REMOTE",
  );
}

/** Fail at once when the local port is taken. Fleet never picks another port. */
export function assertPortFree(local: number) {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port: local, socket: { data() {} } });
    server.stop(true);
  } catch (error) {
    throw new FleetError("conflict", "port_in_use", `Local port ${local} is already in use.`, {
      remedy: `Stop what uses port ${local}, or choose another local port: fleet forward NAME OTHER:REMOTE`,
      details: { port: local, cause: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** Forward localhost:LOCAL to the host's loopback REMOTE in the foreground until interrupted. */
export async function forward(ctx: Context, name: string, spec: string) {
  const { local, remote } = parseForward(spec);
  const host = hostRef(ctx, name);
  assertPortFree(local);
  ctx.io.stderr(
    `Forwarding localhost:${local} to ${host.name}:${remote} (loopback). Press Ctrl-C to stop.\n`,
  );
  const result = await ssh(ctx, {
    target: host.record.ssh_target,
    phase: "port forward",
    deadlineMs: null,
    // A forward asked of the kept connection would outlive this command.
    ownConnection: true,
    sshOptions: [
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-L",
      `127.0.0.1:${local}:localhost:${remote}`,
    ],
    run: { stdin: undefined, captureLimit: 64 * 1024, onStderr: (c) => ctx.io.stderr(c) },
  });
  const failure = sshFailure(host.record.ssh_target, result);
  if (failure) throw failure;
  throw new FleetError(
    "unavailable",
    "forward_ended",
    `The forward to ${host.name}:${remote} ended (ssh exit ${result.exitCode}).`,
    {
      retryable: true,
      details: { host: host.name, local, remote, exitCode: result.exitCode },
    },
  );
}
