import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError, usageError } from "../errors";
import { formatDuration } from "../progress";
import {
  approvalRequired,
  approvalWatcher,
  loginShell,
  sshCheck,
  sshFailure,
  sshOptionArgs,
} from "../ssh/transport";
import { parseSide, remotePath } from "./copy";
import { hostRef } from "./sessions";

export interface SyncRequest {
  src: string;
  dst: string;
  delete: boolean;
  dryRun: boolean;
  exclude: string[];
}

export interface SyncPlan extends SyncRequest {
  direction: "push" | "pull";
  host: string;
  /** The local side as typed. */
  local: string;
  /** The host side: no trailing slash, and `./` in front of a path relative to the remote home. */
  remote: string;
}

export interface SyncData {
  host: string;
  direction: "push" | "pull";
  src: string;
  dst: string;
  /** Paths sent or updated, relative to SRC; at most LIST_CAP of them. */
  changed: string[];
  /** Paths removed from DST; at most LIST_CAP of them. */
  deleted: string[];
  changedOmitted: number;
  deletedOmitted: number;
  /** Bytes rsync put on the wire towards DST. 0 in a dry run. */
  bytesSent: number;
  dryRun: boolean;
}

const LIST_CAP = 1000;
const HUMAN_CAP = 50;

const usage =
  "Usage: fleet sync SRC DST [--delete] [--dry-run] [--exclude PATTERN]..., where exactly one side is NAME:PATH";

function deleteRefused(dst: string, what: string) {
  return new FleetError(
    "invalidInput",
    "delete_refused",
    `--delete is refused: ${dst} is ${what}.`,
    {
      remedy: "Sync into a directory below it, or drop --delete.",
      details: { path: dst },
    },
  );
}

function deleteProtectionReason(path: string, home: string | undefined): string | undefined {
  if (path === "/") return "the filesystem root";
  if (path === home || /^\/(home|Users)\/[^/]+$/.test(path) || /^(\/var)?\/root$/.test(path))
    return "a home directory";
  return undefined;
}

/** Check the arguments without touching the host or the disk. */
export function planSync(req: SyncRequest): SyncPlan {
  const a = parseSide(req.src);
  const b = parseSide(req.dst);
  if (a.host && b.host) throw usageError("Both sides of fleet sync name a host.", usage);
  if (!a.host && !b.host) throw usageError("Neither side of fleet sync names a host.", usage);
  const side = (a.host ? a : b) as { host: string; path: string };
  if (!side.path) throw usageError("NAME:PATH needs a PATH.", usage);
  if (!(a.host ? b : a).path) throw usageError("The local path is empty.", usage);
  if (side.path.includes("\n")) throw usageError("A host path cannot hold a newline.", usage);
  if (req.exclude.some((p) => !p || p.includes("\n")))
    throw usageError("--exclude needs a pattern on one line.", usage);

  const trimmed = side.path.replace(/\/+$/, "");
  const remote =
    trimmed === ""
      ? "/"
      : trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/")
        ? trimmed
        : `./${trimmed.replace(/^(\.\/)+/, "")}`;
  const plan: SyncPlan = {
    ...req,
    direction: a.host ? "pull" : "push",
    host: side.host,
    local: (a.host ? b : a).path,
    remote,
  };
  if (plan.delete && plan.direction === "push") {
    if (remote === "/") throw deleteRefused(req.dst, "the filesystem root");
    if (remote === "~" || remote === "./.") throw deleteRefused(req.dst, "a home directory");
  }
  return plan;
}

function printfOctalEscapes(text: string): string {
  return Array.from(
    new TextEncoder().encode(text),
    (b) => `\\\\${b.toString(8).padStart(3, "0")}`,
  ).join("");
}

/**
 * It holds no quote character and only single spaces. openrsync splits --rsync-path into
 * words and drops quotes before ssh joins the words again; rsync 3 passes the text as it is.
 * Only text free of quotes reaches the remote shell the same from both. With IFS empty and
 * globbing off, an unquoted expansion stays one word. rsync 3.2.4 and later also escape the
 * path they are given, so that path is always ".", and the real one travels here.
 */
const DROP_LAST_ARGUMENT =
  "n=$#; for a in $@; do n=$((n-1)); shift; [ $n -gt 0 ] && set -- $@ $a; done";

function remoteRsync(plan: SyncPlan, program: string, kind: "directory" | "file"): string {
  const path =
    plan.remote === "~"
      ? "$HOME"
      : plan.remote.startsWith("~/")
        ? `$HOME/$(printf ${printfOctalEscapes(plan.remote.slice(2))})`
        : `$(printf ${printfOctalEscapes(plan.remote)})`;
  const prepare =
    plan.direction === "pull" || plan.dryRun
      ? ""
      : kind === "directory"
        ? "mkdir -p -- $p && "
        : "mkdir -p -- $(dirname -- $p) && ";
  const target = kind === "directory" ? "$p/" : "$p";
  return `fleet_sync() { set -f; IFS=; p=${path}; r=$(printf ${printfOctalEscapes(program)}); ${DROP_LAST_ARGUMENT}; ${prepare}exec $r $@ ${target}; }; fleet_sync`;
}

/** One word of rsync's -e value. Both rsyncs read quotes there and neither reads escapes. */
function rshWord(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  if (!word.includes('"')) return `"${word}"`;
  throw new FleetError("other", "sync_failed", `Cannot pass the SSH option ${word} to rsync.`);
}

const MARK = "fleet-sync:";

interface Probe {
  kind: "directory" | "file" | "missing";
  physicalDir?: string;
  home?: string;
  rsync?: string;
}

async function probe(ctx: Context, target: string, plan: SyncPlan): Promise<Probe> {
  const script = `p=${remotePath(plan.remote)}
r=$(command -v rsync 2>/dev/null) && printf '${MARK}rsync=%s\\n' "$r"
if [ -d "$p" ]; then printf '${MARK}kind=directory\\n${MARK}real=%s\\n' "$(cd -- "$p" 2>/dev/null && pwd -P)"
elif [ -e "$p" ] || [ -L "$p" ]; then echo '${MARK}kind=file'
else echo '${MARK}kind=missing'; fi
printf '${MARK}home=%s\\n' "$(cd -- "$HOME" 2>/dev/null && pwd -P)"`;
  const result = await sshCheck(ctx, {
    target,
    command: loginShell(script),
    phase: "sync probe",
    run: { captureLimit: 1024 * 1024 },
  });
  const found: Record<string, string> = {};
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith(MARK)) continue;
    const eq = line.indexOf("=");
    found[line.slice(MARK.length, eq)] = line.slice(eq + 1);
  }
  const kind = found.kind;
  if (kind !== "directory" && kind !== "file" && kind !== "missing") {
    throw new FleetError(
      "other",
      "sync_failed",
      `Could not inspect ${plan.remote} on ${plan.host} (exit ${result.exitCode}).`,
      { retryable: true, details: { stderr: result.stderr.trim().slice(0, 2000) } },
    );
  }
  return {
    kind,
    physicalDir: found.real || undefined,
    home: found.home || undefined,
    rsync: found.rsync,
  };
}

function rsyncMissing(side: "local" | "remote", host: string) {
  const install =
    side === "remote"
      ? `fleet exec ${host} -- sudo apt-get install -y rsync`
      : process.platform === "darwin"
        ? "brew install rsync"
        : "sudo apt-get install -y rsync";
  return new FleetError(
    "unavailable",
    "rsync_missing",
    side === "remote" ? `rsync is not installed on ${host}.` : "rsync is not on this machine.",
    { remedy: `Install it: ${install}`, details: { side, host } },
  );
}

function kindMismatch(dst: string, src: "directory" | "file") {
  const other = src === "file" ? "directory" : "file";
  return new FleetError(
    "conflict",
    "destination_kind_mismatch",
    `SRC is a ${src} and ${dst} is a ${other}.`,
    {
      remedy:
        src === "file"
          ? "Name the file path as DST, not the directory to put it in."
          : "Choose another DST, or remove the file first.",
      details: { path: dst },
    },
  );
}

const ITEM = /^[<>ch.][fdLDS][^ ]{7,9} (.*)$/;
const DELETED = /^\*deleting +(.*)$/;
const TOTALS = /^sent ([\d,.]+) bytes\s+received ([\d,.]+) bytes/;

class Itemised {
  changed: string[] = [];
  deleted: string[] = [];
  changedCount = 0;
  deletedCount = 0;
  sent = 0;
  received = 0;
  private pending = "";
  private decoder = new TextDecoder();

  push(chunk: Uint8Array) {
    this.pending += this.decoder.decode(chunk, { stream: true });
    let newline = this.pending.indexOf("\n");
    while (newline >= 0) {
      this.line(this.pending.slice(0, newline));
      this.pending = this.pending.slice(newline + 1);
      newline = this.pending.indexOf("\n");
    }
  }

  end() {
    if (this.pending) this.line(this.pending);
    this.pending = "";
  }

  private line(line: string) {
    const gone = line.match(DELETED);
    if (gone) {
      if (++this.deletedCount <= LIST_CAP) this.deleted.push(gone[1] as string);
      return;
    }
    const item = line.match(ITEM);
    if (item) {
      let path = item[1] as string;
      if (line[1] === "L") path = path.split(" -> ")[0] as string;
      if (path === "./") return;
      if (++this.changedCount <= LIST_CAP) this.changed.push(path);
      return;
    }
    const totals = line.match(TOTALS);
    if (totals) {
      this.sent = Number((totals[1] as string).replace(/\D/g, ""));
      this.received = Number((totals[2] as string).replace(/\D/g, ""));
    }
  }
}

export async function sync(ctx: Context, plan: SyncPlan): Promise<SyncData> {
  const host = hostRef(ctx, plan.host);
  const target = host.record.ssh_target;
  const push = plan.direction === "push";
  const local = resolve(expandHome(plan.local, ctx.env));
  const shown = push ? { src: local, dst: plan.dst } : { src: plan.src, dst: local };
  const sourceMissing = (where: string, path: string) =>
    new FleetError("invalidInput", "source_missing", `${where} has no ${path} to sync.`, {
      details: { path },
      remedy: "Check the source path.",
    });

  if (!ctx.runner.which("rsync")) throw rsyncMissing("local", host.name);
  let kind: "directory" | "file" | undefined;
  if (push) {
    if (!existsSync(local)) throw sourceMissing("This machine", local);
    kind = statSync(local).isDirectory() ? "directory" : "file";
  } else if (plan.delete && existsSync(local)) {
    const what = deleteProtectionReason(realpathSync(local), realpathSync(ctx.home));
    if (what) throw deleteRefused(local, what);
  }

  const seen = await probe(ctx, target, plan);
  if (!seen.rsync) throw rsyncMissing("remote", host.name);
  if (!push) {
    if (seen.kind === "missing")
      throw sourceMissing(host.name, plan.src.slice(host.name.length + 1));
    kind = seen.kind;
    const there = existsSync(local) ? (statSync(local).isDirectory() ? "directory" : "file") : kind;
    if (there !== kind) throw kindMismatch(local, kind);
  } else {
    if (seen.kind !== "missing" && seen.kind !== kind)
      throw kindMismatch(shown.dst, kind as "directory" | "file");
    const what =
      plan.delete && seen.physicalDir
        ? deleteProtectionReason(seen.physicalDir, seen.home)
        : undefined;
    if (what) throw deleteRefused(shown.dst, what);
  }
  const isDir = kind === "directory";
  if (!isDir && (plan.src.endsWith("/") || plan.dst.endsWith("/")))
    throw usageError(`${shown.src} is a file, so neither side can end in a slash.`, usage);

  const args = ["-a", "-i", "--stats"];
  if (plan.dryRun) args.push("-n");
  if (plan.delete) args.push("--delete");
  for (const pattern of plan.exclude) args.push(`--exclude=${pattern}`);
  const localArg = isDir && !local.endsWith("/") ? `${local}/` : local;

  let emptyStandInForMissingDst: string | undefined;
  const dryRunPushToMissingDst = push && plan.dryRun && seen.kind === "missing";
  if (dryRunPushToMissingDst) {
    emptyStandInForMissingDst = mkdtempSync(join(tmpdir(), "fleet-sync-"));
    args.push(
      localArg,
      isDir ? `${emptyStandInForMissingDst}/` : join(emptyStandInForMissingDst, basename(local)),
    );
  } else {
    const options = sshOptionArgs(ctx, {});
    args.push("-e", ["ssh", ...options].map(rshWord).join(" "));
    const program = seen.rsync.startsWith("/") ? seen.rsync : "rsync";
    args.push(`--rsync-path=${remoteRsync(plan, program, isDir ? "directory" : "file")}`);
    if (push) args.push(localArg, `${target}:.`);
    else args.push(`${target}:.`, localArg);
    if (!push && !plan.dryRun) mkdirSync(isDir ? local : dirname(local), { recursive: true });
  }

  const items = new Itemised();
  const approval = approvalWatcher();
  let lastLine = "";
  try {
    const result = await ctx.runner.run("rsync", args, {
      phase: `rsync with ${host.name}`,
      captureLimit: 256 * 1024,
      onStdout: (chunk) => items.push(chunk),
      onStderrLine: (line) => {
        if (line.trim()) lastLine = line.trim();
        if (!approval.promptSeenAfter(line)) return undefined;
        if (!ctx.interactive) return approval.link ? "kill" : undefined;
        ctx.io.stderr(`${line}\n`);
        return undefined;
      },
    });
    items.end();
    if (result.killedByWatcher && approval.link) throw approvalRequired(target, approval.link);
    if (result.exitCode !== 0) {
      const failure = sshFailure(target, result);
      if (failure) throw failure;
      throw new FleetError(
        "other",
        "sync_failed",
        `rsync exited ${result.exitCode}${lastLine ? `: ${lastLine}` : "."}`,
        {
          retryable: true,
          details: {
            host: host.name,
            exitCode: result.exitCode,
            stderr: result.stderr.trim().slice(0, 2000),
          },
        },
      );
    }
  } finally {
    if (emptyStandInForMissingDst)
      rmSync(emptyStandInForMissingDst, { recursive: true, force: true });
  }

  return {
    host: host.name,
    direction: plan.direction,
    ...shown,
    changed: items.changed,
    deleted: items.deleted,
    changedOmitted: items.changedCount - items.changed.length,
    deletedOmitted: items.deletedCount - items.deleted.length,
    bytesSent: plan.dryRun ? 0 : push ? items.sent : items.received,
    dryRun: plan.dryRun,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export function renderSync(data: SyncData & { durationMs: number }): string {
  const changed = data.changed.length + data.changedOmitted;
  const deleted = data.deleted.length + data.deletedOmitted;
  if (!data.dryRun) {
    return `Synced ${data.src} to ${data.dst}: ${changed} changed, ${deleted} deleted, ${formatBytes(data.bytesSent)} sent in ${formatDuration(data.durationMs)}`;
  }
  const rows = [
    ...data.changed.map((p) => `  send    ${p}`),
    ...data.deleted.map((p) => `  delete  ${p}`),
  ];
  const more = changed + deleted - Math.min(rows.length, HUMAN_CAP);
  return [
    `Dry run, nothing changed. Syncing ${data.src} to ${data.dst} would send ${changed} and delete ${deleted}.`,
    ...rows.slice(0, HUMAN_CAP),
    ...(more > 0 ? [`  ... and ${more} more`] : []),
  ].join("\n");
}
