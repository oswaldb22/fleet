/**
 * The aws provider adapter. Every call runs the installed aws program with an explicit
 * profile, region and JSON output, and never pages.
 */
import type { Context } from "../context";
import { FleetError } from "../errors";

export interface AwsScope {
  profile: string;
  region: string;
}

export const AWS_MIN_VERSION = "2.15.0";

export function reloginCommand(profile: string, stderr = ""): string {
  if (/sso/i.test(stderr)) return `aws sso login --profile ${profile}`;
  return `aws login --profile ${profile}`;
}

/** Turn a failed aws call into a FleetError with a stable code. */
export function awsFailure(
  scope: AwsScope,
  op: string,
  exitCode: number,
  stderr: string,
): FleetError {
  const line = stderr.trim().split("\n").filter(Boolean).pop() ?? `exit ${exitCode}`;
  const details = { profile: scope.profile, region: scope.region, operation: op, aws: line };
  if (
    /Unable to locate credentials|NoCredentialProviders|The config profile .* could not be found/i.test(
      stderr,
    )
  ) {
    return new FleetError(
      "access",
      "aws_no_credentials",
      `Profile ${scope.profile} has no usable AWS credentials.`,
      {
        remedy: `Configure the profile (aws configure sso --profile ${scope.profile}, or aws login --profile ${scope.profile}).`,
        details,
      },
    );
  }
  if (
    /expired|ExpiredToken|Error when retrieving token|refresh.*token|re-?authenticate/i.test(stderr)
  ) {
    return new FleetError(
      "access",
      "aws_login_expired",
      `The AWS login for profile ${scope.profile} has expired.`,
      {
        remedy: `Log in again: ${reloginCommand(scope.profile, stderr)}`,
        details,
      },
    );
  }
  if (/AccessDenied|UnauthorizedOperation|not authorized/i.test(stderr)) {
    return new FleetError(
      "access",
      "aws_access_denied",
      `Profile ${scope.profile} may not call ${op}.`,
      {
        remedy: "Grant the profile's role the EC2 permissions Fleet needs, or use another profile.",
        details,
      },
    );
  }
  if (/\.NotFound|InvalidInstanceType|does not exist|Invalid.*ID/i.test(stderr)) {
    return new FleetError("invalidInput", "aws_not_found", `${op} in ${scope.region}: ${line}`, {
      details,
    });
  }
  if (/Could not connect|EndpointConnectionError|timed out|Connection reset/i.test(stderr)) {
    return new FleetError(
      "unavailable",
      "aws_unreachable",
      `Cannot reach AWS in ${scope.region}: ${line}`,
      {
        retryable: true,
        details,
      },
    );
  }
  return new FleetError("other", "aws_failed", `aws ${op} failed: ${line}`, { details });
}

/** Run `aws SERVICE OP ARGS --profile P --region R --output json` and parse the result. */
export async function aws<T = Record<string, unknown>>(
  ctx: Context,
  scope: AwsScope,
  service: string,
  op: string,
  args: string[] = [],
  options: { deadlineMs?: number; stdin?: string } = {},
): Promise<T> {
  const argv = [
    service,
    op,
    ...args,
    "--profile",
    scope.profile,
    "--region",
    scope.region,
    "--output",
    "json",
  ];
  const result = await ctx.runner.run("aws", argv, {
    env: { ...ctx.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
    deadlineMs: options.deadlineMs ?? 60_000,
    phase: `aws ${service} ${op}`,
    stdin: options.stdin,
  });
  if (result.exitCode !== 0)
    throw awsFailure(scope, `${service} ${op}`, result.exitCode, result.stderr);
  try {
    return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
  } catch {
    throw new FleetError("other", "aws_bad_output", `aws ${service} ${op} did not print JSON.`, {
      details: { stdout: result.stdout.slice(0, 500) },
    });
  }
}

export async function listProfiles(ctx: Context): Promise<string[]> {
  const result = await ctx.runner.run("aws", ["configure", "list-profiles"], {
    env: { ...ctx.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
    deadlineMs: 30_000,
    phase: "aws configure list-profiles",
  });
  if (result.exitCode !== 0) {
    const line = result.stderr.trim().split("\n").filter(Boolean).pop() ?? "";
    throw new FleetError(
      "other",
      "aws_failed",
      `aws configure list-profiles failed: ${line || `exit ${result.exitCode}`}`,
      { remedy: "Check that aws configure list-profiles works in this terminal." },
    );
  }
  return result.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export interface Identity {
  account: string;
  arn: string;
}

export async function callerIdentity(ctx: Context, scope: AwsScope): Promise<Identity> {
  const r = await aws<{ Account?: string; Arn?: string }>(ctx, scope, "sts", "get-caller-identity");
  return { account: String(r.Account ?? ""), arn: String(r.Arn ?? "") };
}

/** Instance families with a g after the generation number (t4g, m7g, c7gn) are Graviton, arm64. */
export function guessArchitecture(instanceType: string): "arm64" | "x86_64" | null {
  const family = instanceType.split(".")[0] ?? "";
  if (/^[a-z]+\d+[a-z]*g[a-z]*$/.test(family) && !/^g\d/.test(family)) return "arm64";
  return /^[a-z]+\d/.test(family) ? "x86_64" : null;
}
