import type { Io } from "../context";
import { FleetError } from "../errors";

export const SCHEMA_VERSION = 1;

/** What a service operation hands back. Presentation decides how to show it. */
export interface CommandResult {
  data: unknown;
  /** Text for a human on stdout. Omitted when the command already wrote its output. */
  human?: string;
  /** Exit status when not 0, e.g. exec passing the remote status through. */
  exitCode?: number;
}

export function successEnvelope(data: unknown) {
  return { schemaVersion: SCHEMA_VERSION, ok: true, data };
}

export function errorEnvelope(error: FleetError) {
  const details = { ...(error.details ?? {}) };
  if (error.remedy) details.remedy = error.remedy;
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    },
  };
}

/** How a result is printed: for a human, as JSON, or as one field of the JSON document. */
export interface OutputMode {
  json: boolean;
  field?: string;
}

/** Look up a dot-separated path, such as `data.hosts.0.name`, in a JSON document. */
export function pickField(document: unknown, path: string): { value: unknown } | undefined {
  // Through JSON, so the lookup sees exactly the document --json prints.
  let value: unknown = JSON.parse(JSON.stringify(document));
  for (const key of path.split(".")) {
    if (Array.isArray(value)) {
      if (!/^\d+$/.test(key) || Number(key) >= value.length) return undefined;
      value = value[Number(key)];
    } else if (value !== null && typeof value === "object" && Object.hasOwn(value, key)) {
      value = (value as Record<string, unknown>)[key];
    } else return undefined;
  }
  return { value };
}

/** A string prints bare, anything else as JSON; either is followed by a newline. */
function printField(io: Io, value: unknown) {
  io.stdout(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
}

export function fieldMissing(field: string): FleetError {
  return new FleetError("other", "field_missing", `The result has no field ${field}.`, {
    remedy: "Run the command with --json instead of --field to see the whole document.",
    details: { field },
  });
}

/**
 * Print a command's result. Returns false, having printed nothing, when `--field` names
 * no value in the document; the caller reports that.
 */
export function printResult(io: Io, mode: OutputMode, result: CommandResult): boolean {
  if (mode.field !== undefined) {
    const picked = pickField(successEnvelope(result.data), mode.field);
    if (!picked) return false;
    printField(io, picked.value);
    return true;
  }
  if (mode.json) {
    io.stdout(`${JSON.stringify(successEnvelope(result.data))}\n`);
    return true;
  }
  if (result.human !== undefined && result.human !== "") {
    io.stdout(result.human.endsWith("\n") ? result.human : `${result.human}\n`);
  }
  return true;
}

/**
 * Print a failure. With `--field`, the field of the error document; when it has no such
 * field, the whole error document, since the failure is what explains the missing value.
 */
export function printError(io: Io, mode: OutputMode, error: FleetError) {
  if (mode.field !== undefined) {
    const picked = pickField(errorEnvelope(error), mode.field);
    if (picked) {
      printField(io, picked.value);
      return;
    }
  }
  if (mode.json) {
    io.stdout(`${JSON.stringify(errorEnvelope(error))}\n`);
    return;
  }
  let text = `fleet: ${error.message}\n`;
  if (error.remedy) text += `${error.remedy}\n`;
  io.stderr(text);
}

/** Render rows as space-padded columns. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}
