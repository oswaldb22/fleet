/** EC2 instance reads and power changes, over the aws adapter. */
import type { Context } from "../context";
import { FleetError, toFleetError } from "../errors";
import { type StepLabels, step, tick } from "../progress";
import { type AwsScope, aws, callerIdentity } from "./aws";

export const TAG_OWNER = "fleet:owner";
export const TAG_NAME = "fleet:name";
export const TAG_OPERATION = "fleet:operation-id";

export interface InstanceView {
  id: string;
  state: string;
  launchTime: string | null;
  tags: Record<string, string>;
  volumeId: string | null;
  instanceType: string | null;
  imageId: string | null;
  subnetId: string | null;
  securityGroups: string[];
}

// biome-ignore lint/suspicious/noExplicitAny: aws prints untyped JSON; each field is checked where it is read.
type Json = Record<string, any>;

export function toView(i: Json): InstanceView {
  return {
    id: String(i.InstanceId),
    state: String(i.State?.Name ?? "unknown"),
    launchTime: typeof i.LaunchTime === "string" ? i.LaunchTime : null,
    tags: Object.fromEntries((i.Tags ?? []).map((t: Json) => [t.Key, t.Value])),
    volumeId:
      i.BlockDeviceMappings?.find((m: Json) => m.DeviceName === (i.RootDeviceName ?? m.DeviceName))
        ?.Ebs?.VolumeId ?? null,
    instanceType: i.InstanceType ?? null,
    imageId: i.ImageId ?? null,
    subnetId: i.SubnetId ?? null,
    securityGroups: (i.SecurityGroups ?? []).map((g: Json) => String(g.GroupId)),
  };
}

/** The instance, or null when EC2 says it does not exist. */
export async function describeInstance(
  ctx: Context,
  scope: AwsScope,
  id: string,
): Promise<InstanceView | null> {
  try {
    const r = await aws<Json>(ctx, scope, "ec2", "describe-instances", ["--instance-ids", id]);
    const i = r.Reservations?.[0]?.Instances?.[0];
    return i ? toView(i) : null;
  } catch (error) {
    const e = toFleetError(error);
    if (e.code === "aws_not_found") return null;
    throw e;
  }
}

/** Fail with exit 5 unless the profile resolves to the expected account. */
export async function verifyAccount(
  ctx: Context,
  scope: AwsScope,
  expected: string | undefined,
): Promise<string> {
  const identity = await callerIdentity(ctx, scope);
  if (expected && identity.account !== expected) {
    throw new FleetError(
      "access",
      "account_mismatch",
      `Profile ${scope.profile} resolves to account ${identity.account}, not the recorded ${expected}. Nothing was changed.`,
      {
        remedy: `Log in to account ${expected} with this profile, or check the account reference.`,
        details: { recorded: expected, resolved: identity.account },
      },
    );
  }
  return identity.account;
}

export async function powerChange(
  ctx: Context,
  scope: AwsScope,
  action: "start" | "stop" | "terminate",
  id: string,
) {
  await aws(ctx, scope, "ec2", `${action}-instances`, ["--instance-ids", id]);
}

export async function volumeExists(
  ctx: Context,
  scope: AwsScope,
  id: string,
): Promise<{ size: number; state: string } | null> {
  try {
    const r = await aws<Json>(ctx, scope, "ec2", "describe-volumes", ["--volume-ids", id]);
    const v = r.Volumes?.[0];
    return v && v.State !== "deleted" ? { size: Number(v.Size), state: String(v.State) } : null;
  } catch (error) {
    const e = toFleetError(error);
    if (e.code === "aws_not_found") return null;
    throw e;
  }
}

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
  scope: AwsScope,
  id: string,
  wanted: string[],
): Promise<InstanceView> {
  return waitFor(
    ctx,
    STATE_STEPS[wanted[0] as string] ?? {
      id: `instance_${wanted[0]}`,
      doing: `Waiting for ${id} to be ${wanted.join(" or ")}`,
      done: `${id} is ${wanted[0]}`,
    },
    envMs(ctx, "FLEET_BOOT_TIMEOUT_MS", 600_000),
    async () => {
      const view = await describeInstance(ctx, scope, id);
      if (!view)
        return wanted.includes("terminated")
          ? ({ id, state: "terminated" } as InstanceView)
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
