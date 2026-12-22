import { FleetError, usageError } from "../errors";
import type { ProcessRunner } from "../process/runner";

/** A Keychain item: service `fleet/<set>`, account `<ENV_NAME>`. */
export interface SecretRef {
  set: string;
  name: string;
}

export const refName = (ref: SecretRef) => `keychain://fleet/${ref.set}/${ref.name}`;

/** Keychain access sits behind this interface so the mechanism can change without touching callers. */
export interface SecretResolver {
  get(ref: SecretRef): Promise<string>;
}

/**
 * Reads items with /usr/bin/security. The value arrives on the child's stdout
 * and never appears in a process argument list.
 */
export function securityCliResolver(runner: ProcessRunner, program = "security"): SecretResolver {
  return {
    async get(ref) {
      const result = await runner.run(
        program,
        ["find-generic-password", "-s", `fleet/${ref.set}`, "-a", ref.name, "-w"],
        { deadlineMs: 10_000, phase: "Keychain read" },
      );
      if (result.exitCode === 0) return result.stdout.replace(/\n$/, "");
      throw keychainFailure(ref, result.exitCode, result.stderr);
    },
  };
}

/**
 * Create or replace an item with `security -i`, which reads the command from stdin, so the
 * value is never in a process argument list. Keychain values here are single-line.
 */
export async function securityCliStore(
  runner: ProcessRunner,
  ref: SecretRef,
  value: string,
  program = "security",
): Promise<void> {
  if (value === "") throw usageError("The secret value is empty.", "Type or pipe a value.");
  if (/[\r\n\0]/.test(value)) {
    throw usageError(
      "The secret value spans more than one line.",
      "Store a single-line value; encode multi-line material (for example with base64) first.",
    );
  }
  const q = (s: string) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  const line = `add-generic-password -U -s ${q(`fleet/${ref.set}`)} -a ${q(ref.name)} -w ${q(value)}\n`;
  const result = await runner.run(program, ["-i"], {
    stdin: line,
    deadlineMs: 10_000,
    phase: "Keychain write",
  });
  const complaint = result.stderr.split("\n").find((l) => /^security: /.test(l));
  if (result.exitCode === 0 && !complaint) return;
  const name = refName(ref);
  if (/interaction is not allowed|locked/i.test(result.stderr)) {
    throw new FleetError(
      "access",
      "keychain_locked",
      `The Keychain is locked; ${name} was not stored.`,
      {
        remedy: "Unlock it with: security unlock-keychain",
        details: { reference: name },
      },
    );
  }
  throw new FleetError("access", "keychain_write_failed", `Keychain did not store ${name}.`, {
    remedy: "Check Keychain Access for a conflicting item, then retry.",
    details: { reference: name, exitCode: result.exitCode },
  });
}

/** Map a failed read to a safe error: the reference and the remedy, never the value. */
export function keychainFailure(ref: SecretRef, exitCode: number, stderr: string): FleetError {
  const name = refName(ref);
  if (exitCode === 44 || /could not be found/i.test(stderr)) {
    return new FleetError("access", "secret_missing", `Keychain item ${name} does not exist.`, {
      remedy: `Run fleet secrets set ${ref.set} ${ref.name}.`,
      details: { reference: name },
    });
  }
  if (/interaction is not allowed|locked/i.test(stderr)) {
    return new FleetError("access", "keychain_locked", `The Keychain holding ${name} is locked.`, {
      remedy: "Unlock it with: security unlock-keychain",
      details: { reference: name },
    });
  }
  return new FleetError("access", "keychain_denied", `Keychain refused to read ${name}.`, {
    remedy: "Allow Fleet in the item's access control in Keychain Access, then retry.",
    details: { reference: name, exitCode },
  });
}
