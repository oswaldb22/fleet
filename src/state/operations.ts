/**
 * The create and destroy journal: one JSON file per operation under state/operations/.
 * An entry holds identities and a fingerprint of the request, never a secret.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../context";
import { atomicWrite, configError } from "./files";

export type OperationState =
  | "intent"
  | "allocated"
  | "bootstrapping"
  | "ready"
  | "abandoned"
  | "destroying"
  | "destroyed";

export interface Operation {
  schema_version: 1;
  operation_id: string;
  kind: "create" | "destroy";
  name: string;
  account: string;
  account_id: string;
  region: string;
  fingerprint: string;
  /** The request without any secret, for showing and comparing. */
  request: Record<string, unknown>;
  state: OperationState;
  instance_id: string | null;
  created_at: string;
  updated_at: string;
  last_error?: string;
}

export const operationsDir = (ctx: Context) => join(ctx.configDir, "state", "operations");

export function loadOperations(ctx: Context): Operation[] {
  const dir = operationsDir(ctx);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const path = join(dir, f);
      try {
        return JSON.parse(readFileSync(path, "utf8")) as Operation;
      } catch {
        throw configError(
          path,
          "is not a valid operation record.",
          "Move it aside and run the command again; Fleet reconciles by tags.",
        );
      }
    });
}

/** The unfinished operation of a kind for a name, if any. */
export function openOperation(
  ctx: Context,
  name: string,
  kind: Operation["kind"],
): Operation | undefined {
  const closed = kind === "create" ? ["ready", "abandoned"] : ["destroyed"];
  return loadOperations(ctx)
    .filter((op) => op.name === name && op.kind === kind && !closed.includes(op.state))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .pop();
}

/** Close a create that will never reach ready, so the name is free for a new one. */
export function abandonCreate(ctx: Context, name: string) {
  for (;;) {
    const op = openOperation(ctx, name, "create");
    if (!op) return;
    op.state = "abandoned";
    saveOperation(ctx, op);
  }
}

export function saveOperation(ctx: Context, op: Operation) {
  op.updated_at = new Date().toISOString();
  atomicWrite(
    join(operationsDir(ctx), `${op.operation_id}.json`),
    `${JSON.stringify(op, null, 2)}\n`,
  );
}
