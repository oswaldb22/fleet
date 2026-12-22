/**
 * Failure classes and their exit codes, as fixed by docs/cli.md.
 * `exec` is the one command that does not use these numbers for its own exit.
 */
export const ExitCode = {
  ok: 0,
  other: 1,
  invalidInput: 2,
  unknownTarget: 3,
  conflict: 4,
  access: 5,
  unavailable: 6,
  unsupported: 7,
  execFleetFailure: 125,
  interrupted: 130,
} as const;

export type FailureClass = Exclude<keyof typeof ExitCode, "ok" | "execFleetFailure">;

export interface FleetErrorOptions {
  retryable?: boolean;
  details?: Record<string, unknown>;
  remedy?: string;
}

/** An expected failure with a stable code. Anything else that escapes is reported as `internal_error`. */
export class FleetError extends Error {
  readonly code: string;
  readonly failureClass: FailureClass;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly remedy?: string;

  constructor(
    failureClass: FailureClass,
    code: string,
    message: string,
    options: FleetErrorOptions = {},
  ) {
    super(message);
    this.name = "FleetError";
    this.failureClass = failureClass;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    this.remedy = options.remedy;
  }

  get exitCode(): number {
    return ExitCode[this.failureClass];
  }
}

export function usageError(message: string, remedy: string, details?: Record<string, unknown>) {
  return new FleetError("invalidInput", "invalid_usage", message, { remedy, details });
}

export function toFleetError(error: unknown): FleetError {
  if (error instanceof FleetError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new FleetError("other", "internal_error", message);
}
