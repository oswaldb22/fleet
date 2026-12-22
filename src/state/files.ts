import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FleetError } from "../errors";
import { stringifyToml, type TomlTable } from "./toml";

export const SCHEMA_VERSION = 1;

/** Create a directory and its missing parents, owner-only. */
export function ensureDir(path: string) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Replace a file whole through a temporary file in the same directory, owner-only. */
export function atomicWrite(path: string, content: string) {
  ensureDir(dirname(path));
  const temp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${Date.now()}`);
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, path);
}

export function configError(path: string, problem: string, remedy: string): FleetError {
  return new FleetError("other", "config_invalid", `${path}: ${problem}`, {
    remedy,
    details: { file: path },
  });
}

/**
 * Read a schema-versioned TOML file. A missing file is `undefined`.
 * Malformed TOML and a newer schema are rejected and the file is left as it was.
 */
export function readToml(path: string): TomlTable | undefined {
  if (!existsSync(path)) return undefined;
  let doc: unknown;
  try {
    doc = Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw configError(
      path,
      `is not valid TOML (${error instanceof Error ? error.message : String(error)}).`,
      `Fix the syntax by hand, or move the file aside and recreate its entries. Fleet has not changed it.`,
    );
  }
  const table = doc as TomlTable;
  const version = table.schema_version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw configError(
      path,
      "has no integer schema_version.",
      `Add schema_version = ${SCHEMA_VERSION} at the top of the file.`,
    );
  }
  if (version > SCHEMA_VERSION) {
    throw configError(
      path,
      `has schema_version ${version}, newer than this Fleet understands (${SCHEMA_VERSION}).`,
      "Upgrade Fleet, or restore the file from a backup written by this version.",
    );
  }
  return table;
}

export function writeToml(path: string, doc: TomlTable) {
  atomicWrite(path, stringifyToml({ schema_version: SCHEMA_VERSION, ...doc }));
}
