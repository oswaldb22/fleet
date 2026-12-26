/** Polling waits shared by every provider: a deadline, one progress step, the poll interval. */
import type { Context } from "../context";
import { FleetError } from "../errors";
import { type StepLabels, step, tick } from "../progress";
import type { MachineView, Provider, Scope } from "./provider";

export const envMs = (ctx: Context, key: string, fallback: number) =>
  Number(ctx.env[key]) || fallback;
export const pollMs = (ctx: Context) => envMs(ctx, "FLEET_POLL_MS", 5_000);

/** Poll until attempt returns a value, or fail at the deadline, as one step of progress. */
export async function waitFor<T>(
  ctx: Context,
  labels: StepLabels,
  timeoutMs: number,
  attempt: () => Promise<T | undefined>,
  onTimeout: () => FleetError,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  return step(ctx, labels, async () => {
    for (;;) {
      const value = await attempt();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) throw onTimeout();
      tick(ctx);
      await Bun.sleep(pollMs(ctx));
    }
  });
}

const STATE_STEPS: Record<string, StepLabels> = {
  running: { id: "instance_running", doing: "Starting the instance", done: "Instance is running" },
  stopped: { id: "instance_stopped", doing: "Stopping the instance", done: "Instance stopped" },
  terminated: {
    id: "instance_deleted",
    doing: "Deleting the instance",
    done: "Instance deleted",
  },
};

/** Wait until the instance reaches one of the wanted states. */
export async function waitForState(
  ctx: Context,
  provider: Provider,
  scope: Scope,
  id: string,
  wanted: string[],
): Promise<MachineView> {
  return waitFor(
    ctx,
    STATE_STEPS[wanted[0] as string] ?? {
      id: `instance_${wanted[0]}`,
      doing: `Waiting for ${id} to be ${wanted.join(" or ")}`,
      done: `${id} is ${wanted[0]}`,
    },
    envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
    async () => {
      const view = await provider.inspect(ctx, scope, id);
      if (!view)
        return wanted.includes("terminated")
          ? ({ id, state: "terminated" } as MachineView)
          : undefined;
      return wanted.includes(view.state) ? view : undefined;
    },
    () =>
      new FleetError(
        "unavailable",
        "instance_state_timeout",
        `${id} did not become ${wanted.join(" or ")} in time.`,
        {
          retryable: true,
          remedy: "Run the same command again; it picks up where the instance is.",
        },
      ),
  );
}
