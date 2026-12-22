/**
 * fleet copy: a tar stream over SSH. The data lands in a temporary sibling of the destination
 * and is renamed into place only after the whole copy succeeded. A side of `-` is Fleet's own
 * stdin or stdout, carried as the file's raw bytes instead of a tar stream.
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "../context";
import { expandHome } from "../context";
import { FleetError, usageError } from "../errors";
import { loginShell, shQuote, ssh, sshFailure } from "../ssh/transport";
import { hostRef } from "./sessions";

export interface CopyRequest {
  src: string;
  dst: string;
  overwrite: boolean;
}

export interface CopyData {
  direction: "upload" | "download";
  host: string;
  /** `-` for stdin. */
  source: string;
  /** `-` for stdout. */
  destination: string;
  kind: "file" | "directory";
  bytes: number;
  overwritten: boolean;
}

export interface Side {
  host?: string;
  path: string;
}

const HOST_SIDE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?):(.*)$/;

/** NAME:PATH is a host side; anything else (use ./a:b for a local path with a colon) is local. */
export function parseSide(arg: string): Side {
  const m = arg.match(HOST_SIDE);
  if (m && !arg.startsWith("/") && !arg.startsWith("."))
    return { host: m[1], path: m[2] as string };
  return { path: arg };
}

/** A remote path as a shell word: ~ and ~/ expand to $HOME, everything else is literal. */
export function remotePath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${shQuote(path.slice(2))}`;
  return shQuote(path);
}

const usage =
  "Usage: fleet copy SRC DST [--overwrite], where exactly one side is NAME:PATH and the other may be - for stdin or stdout";

/** The side that stands for Fleet's stdin (as SRC) or stdout (as DST). */
export const STDIO = "-";
const isStdio = (side: Side) => !side.host && side.path === STDIO;

function sourceMissing(where: string, path: string) {
  return new FleetError("invalidInput", "source_missing", `${where} has no ${path} to copy.`, {
    details: { path },
    remedy: "Check the source path.",
  });
}

function isDirectory(where: string, path: string, side: "source" | "destination") {
  return new FleetError(
    "invalidInput",
    `${side}_is_directory`,
    `${path} on ${where} is a directory, and - carries one file.`,
    {
      remedy:
        side === "source"
          ? "Name a file, or copy the directory to a local path instead of -."
          : "Name the file's path inside the directory, or copy from a local path instead of -.",
      details: { path },
    },
  );
}

function parentMissing(where: string, path: string) {
  return new FleetError(
    "invalidInput",
    "destination_parent_missing",
    `The directory holding ${path} does not exist on ${where}.`,
    {
      remedy: `Create it first: fleet exec ${where} -- mkdir -p ${dirname(path)}`,
      details: { path },
    },
  );
}

function destinationExists(where: string, path: string) {
  return new FleetError("conflict", "destination_exists", `${path} already exists on ${where}.`, {
    remedy: "Pass --overwrite to replace it, or choose another destination.",
    details: { path },
  });
}

/** Total size of the regular files under a path. */
function sizeOf(path: string): number {
  const st = lstatSync(path);
  if (!st.isDirectory()) return st.isFile() ? st.size : 0;
  return readdirSync(path).reduce((sum, entry) => sum + sizeOf(join(path, entry)), 0);
}

function localTarEnv(ctx: Context): Record<string, string | undefined> {
  // macOS tar would otherwise add AppleDouble files and extended attributes.
  return { ...ctx.env, COPYFILE_DISABLE: "1" };
}

/** Markers the remote scripts print on stderr. */
const MARK = "fleet-copy:";

function remoteMarker(stderr: string): string | undefined {
  return stderr
    .split("\n")
    .find((l) => l.startsWith(MARK))
    ?.slice(MARK.length)
    .trim();
}

export async function copy(ctx: Context, req: CopyRequest): Promise<CopyData> {
  const a = parseSide(req.src);
  const b = parseSide(req.dst);
  if (a.host && b.host) throw usageError("Both sides of fleet copy name a host.", usage);
  if (!a.host && !b.host) throw usageError("Neither side of fleet copy names a host.", usage);
  if ((a.host && !a.path) || (b.host && !b.path))
    throw usageError("NAME:PATH needs a PATH.", usage);
  if (a.host && isStdio(b)) {
    if (ctx.json)
      throw usageError(
        "fleet copy NAME:PATH - prints the file itself on stdout, so it takes no --json.",
        "Drop --json, or copy to a local path to get a JSON report.",
      );
    return toStdout(ctx, a as Required<Side>);
  }
  if (b.host && isStdio(a)) return fromStdin(ctx, b as Required<Side>, req.overwrite);
  return a.host
    ? download(ctx, a as Required<Side>, b.path, req.overwrite)
    : upload(ctx, a.path, b as Required<Side>, req.overwrite);
}

async function upload(
  ctx: Context,
  localSrc: string,
  dst: Required<Side>,
  overwrite: boolean,
): Promise<CopyData> {
  const host = hostRef(ctx, dst.host);
  const src = resolve(expandHome(localSrc, ctx.env));
  if (!existsSync(src)) throw sourceMissing("This machine", src);
  const kind = lstatSync(src).isDirectory() ? "directory" : "file";
  const name = basename(src);

  const work = mkdtempSync(join(tmpdir(), "fleet-copy-"));
  try {
    const archive = join(work, "copy.tar");
    const tarArgs = ["-cf", archive, "-C", dirname(src), "--", name];
    if (process.platform === "darwin") tarArgs.unshift("--no-mac-metadata");
    const tar = await ctx.runner.run("tar", tarArgs, { env: localTarEnv(ctx), phase: "local tar" });
    if (tar.exitCode !== 0) {
      throw new FleetError("other", "copy_failed", `Could not read ${src}: ${tar.stderr.trim()}`, {
        details: { path: src },
      });
    }

    const script = `dst=${remotePath(dst.path)}
if [ -e "$dst" ] || [ -L "$dst" ]; then [ ${overwrite ? 1 : 0} = 1 ] || { echo "${MARK}exists" >&2; exit 1; }; fi
parent=$(dirname -- "$dst")
[ -d "$parent" ] || { echo "${MARK}no-parent" >&2; exit 1; }
tmp=$(mktemp -d "$parent/.fleet-copy.XXXXXX") || { echo "${MARK}no-temp" >&2; exit 1; }
trap 'rm -rf "$tmp"' EXIT
tar -xf - -C "$tmp" || { echo "${MARK}extract-failed" >&2; exit 1; }
if [ -e "$dst" ] || [ -L "$dst" ]; then
  mv -- "$dst" "$tmp/.fleet-old" || { echo "${MARK}replace-failed" >&2; exit 1; }
  mv -- "$tmp"/${shQuote(name)} "$dst" || { mv -- "$tmp/.fleet-old" "$dst"; echo "${MARK}replace-failed" >&2; exit 1; }
  echo "${MARK}replaced" >&2
else
  mv -- "$tmp"/${shQuote(name)} "$dst" || { echo "${MARK}rename-failed" >&2; exit 1; }
fi
echo "${MARK}done" >&2`;

    const result = await ssh(ctx, {
      target: host.record.ssh_target,
      command: loginShell(script),
      phase: "copy upload",
      deadlineMs: null,
      run: { stdin: { file: archive }, captureLimit: 1024 * 1024 },
    });
    const failure = sshFailure(host.record.ssh_target, result);
    if (failure) throw failure;
    const lines = result.stderr.split("\n").filter((l) => l.startsWith(MARK));
    const marks = lines.map((l) => l.slice(MARK.length).trim());
    if (marks.includes("exists")) throw destinationExists(host.name, dst.path);
    if (marks.includes("no-parent")) throw parentMissing(host.name, dst.path);
    if (result.exitCode !== 0 || !marks.includes("done")) {
      throw new FleetError(
        "other",
        "copy_failed",
        `Copy to ${host.name}:${dst.path} failed (${remoteMarker(result.stderr) ?? `exit ${result.exitCode}`}). The destination was left as it was.`,
        {
          retryable: true,
          details: { host: host.name, path: dst.path, stderr: result.stderr.trim().slice(0, 2000) },
        },
      );
    }
    return {
      direction: "upload",
      host: host.name,
      source: src,
      destination: `${host.name}:${dst.path}`,
      kind,
      bytes: sizeOf(src),
      overwritten: marks.includes("replaced"),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function download(
  ctx: Context,
  src: Required<Side>,
  localDst: string,
  overwrite: boolean,
): Promise<CopyData> {
  const host = hostRef(ctx, src.host);
  const dst = resolve(expandHome(localDst, ctx.env));
  const exists = () => existsSync(dst) || lstatExists(dst);
  if (exists() && !overwrite) throw destinationExists("this machine", dst);
  const parent = dirname(dst);
  if (!existsSync(parent)) {
    throw new FleetError(
      "invalidInput",
      "destination_parent_missing",
      `${parent} does not exist on this machine.`,
      {
        remedy: `Create it first: mkdir -p ${parent}`,
        details: { path: dst },
      },
    );
  }

  const tmp = mkdtempSync(join(parent, ".fleet-copy."));
  try {
    const archive = join(tmp, ".fleet-copy.tar");
    const script = `src=${remotePath(src.path)}
[ -e "$src" ] || { echo "${MARK}missing" >&2; exit 1; }
cd -- "$(dirname -- "$src")" || exit 1
tar -cf - -- "$(basename -- "$src")"`;
    const fd = openSync(archive, "w", 0o600);
    let result: Awaited<ReturnType<typeof ssh>>;
    try {
      result = await ssh(ctx, {
        target: host.record.ssh_target,
        command: loginShell(script),
        phase: "copy download",
        deadlineMs: null,
        run: { onStdout: (chunk) => writeSync(fd, chunk), captureLimit: 1024 * 1024 },
      });
    } finally {
      closeSync(fd);
    }
    const failure = sshFailure(host.record.ssh_target, result);
    if (failure) throw failure;
    if (remoteMarker(result.stderr) === "missing") throw sourceMissing(host.name, src.path);
    if (result.exitCode !== 0) {
      throw new FleetError(
        "other",
        "copy_failed",
        `Copy from ${host.name}:${src.path} failed (exit ${result.exitCode}). ${dst} was left as it was.`,
        {
          retryable: true,
          details: { host: host.name, path: src.path, stderr: result.stderr.trim().slice(0, 2000) },
        },
      );
    }

    const tar = await ctx.runner.run("tar", ["-xf", archive, "-C", tmp], {
      env: localTarEnv(ctx),
      phase: "local tar",
    });
    rmSync(archive, { force: true });
    const entries = readdirSync(tmp);
    if (tar.exitCode !== 0 || entries.length !== 1) {
      throw new FleetError(
        "other",
        "copy_failed",
        `Could not unpack the copy of ${host.name}:${src.path}. ${dst} was left as it was.`,
        {
          details: { stderr: tar.stderr.trim().slice(0, 2000) },
        },
      );
    }
    const unpacked = join(tmp, entries[0] as string);
    const kind = lstatSync(unpacked).isDirectory() ? "directory" : "file";
    const bytes = sizeOf(unpacked);
    let overwritten = false;
    if (exists()) {
      if (!overwrite) throw destinationExists("this machine", dst);
      const old = join(tmp, ".fleet-old");
      renameSync(dst, old);
      try {
        renameSync(unpacked, dst);
      } catch (error) {
        renameSync(old, dst);
        throw error;
      }
      overwritten = true;
    } else {
      renameSync(unpacked, dst);
    }
    return {
      direction: "download",
      host: host.name,
      source: `${host.name}:${src.path}`,
      destination: dst,
      kind,
      bytes,
      overwritten,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The most stdin `copy -` takes. It is held in memory, never written to a local file. */
export const STDIN_LIMIT = 64 * 1024 * 1024;

/** Read Fleet's stdin to its end, in memory, refusing more than STDIN_LIMIT bytes. */
async function readStdin(limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of Bun.stdin.stream()) {
    length += chunk.length;
    if (length > limit) {
      throw new FleetError(
        "invalidInput",
        "stdin_too_large",
        `fleet copy - takes at most ${limit} bytes on stdin.`,
        {
          remedy: "Write the data to a local file and copy that path instead of -.",
          details: { limit },
        },
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Write stdin to one file on the host, checked as an upload is. Stdin is read into memory first
 * so its length is known: the host writes a 0600 temporary sibling, refuses it unless that many
 * bytes arrived (a dropped connection reads as an early end of input), gives it the old regular
 * file's permission bits or, otherwise, the mode a shell redirect would, and only then renames it
 * over the destination.
 */
async function fromStdin(ctx: Context, dst: Required<Side>, overwrite: boolean): Promise<CopyData> {
  const host = hostRef(ctx, dst.host);
  const data = await readStdin(STDIN_LIMIT);
  const length = data.length;
  const script = `dst=${remotePath(dst.path)}
[ -d "$dst" ] && { echo "${MARK}is-dir" >&2; exit 1; }
existed=0
if [ -e "$dst" ] || [ -L "$dst" ]; then [ ${overwrite ? 1 : 0} = 1 ] || { echo "${MARK}exists" >&2; exit 1; }; existed=1; fi
parent=$(dirname -- "$dst")
[ -d "$parent" ] || { echo "${MARK}no-parent" >&2; exit 1; }
tmp=$(mktemp "$parent/.fleet-copy.XXXXXX") || { echo "${MARK}no-temp" >&2; exit 1; }
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || { echo "${MARK}write-failed" >&2; exit 1; }
got=$(wc -c < "$tmp" | tr -d ' ')
[ "$got" = ${length} ] || { echo "${MARK}incomplete $got" >&2; exit 1; }
mode=
if [ "$existed" = 1 ] && [ ! -L "$dst" ]; then
  mode=$(stat -c %a -- "$dst" 2>/dev/null || stat -f %Lp -- "$dst" 2>/dev/null)
  mode=\${mode#"\${mode%???}"}
  case $mode in [0-7][0-7][0-7]) ;; *) mode= ;; esac
fi
if [ -n "$mode" ]; then chmod "$mode" "$tmp"; else chmod "$(umask -S)" "$tmp" && chmod a-x "$tmp"; fi || { echo "${MARK}mode-failed" >&2; exit 1; }
mv -f -- "$tmp" "$dst" || { echo "${MARK}rename-failed" >&2; exit 1; }
[ "$existed" = 1 ] && echo "${MARK}replaced" >&2
echo "${MARK}done" >&2`;

  const result = await ssh(ctx, {
    target: host.record.ssh_target,
    command: loginShell(script),
    phase: "copy upload",
    deadlineMs: null,
    run: { stdin: data, captureLimit: 1024 * 1024 },
  });
  const failure = sshFailure(host.record.ssh_target, result);
  if (failure) throw failure;
  const marks = result.stderr
    .split("\n")
    .filter((l) => l.startsWith(MARK))
    .map((l) => l.slice(MARK.length).trim());
  if (marks.includes("is-dir")) throw isDirectory(host.name, dst.path, "destination");
  if (marks.includes("exists")) throw destinationExists(host.name, dst.path);
  if (marks.includes("no-parent")) throw parentMissing(host.name, dst.path);
  const short = marks.find((m) => m.startsWith("incomplete "));
  if (short !== undefined) {
    const received = Number(short.slice("incomplete ".length));
    throw new FleetError(
      "other",
      "copy_incomplete",
      `Only ${received} of the ${length} bytes on stdin reached ${host.name}:${dst.path}. The destination was left as it was.`,
      {
        retryable: true,
        remedy: "Run the same command again.",
        details: { host: host.name, path: dst.path, sent: length, received },
      },
    );
  }
  if (result.exitCode !== 0 || !marks.includes("done")) {
    throw new FleetError(
      "other",
      "copy_failed",
      `Copy of stdin to ${host.name}:${dst.path} failed (${remoteMarker(result.stderr) ?? `exit ${result.exitCode}`}). The destination was left as it was.`,
      {
        retryable: true,
        details: {
          host: host.name,
          path: dst.path,
          stderr: result.stderr.trim().slice(0, 2000),
        },
      },
    );
  }
  return {
    direction: "upload",
    host: host.name,
    source: STDIO,
    destination: `${host.name}:${dst.path}`,
    kind: "file",
    bytes: length,
    overwritten: marks.includes("replaced"),
  };
}

/** Print one file of the host on Fleet's stdout: its bytes go straight from ssh, untouched. */
async function toStdout(ctx: Context, src: Required<Side>): Promise<CopyData> {
  const host = hostRef(ctx, src.host);
  const script = `src=${remotePath(src.path)}
[ -e "$src" ] || { echo "${MARK}missing" >&2; exit 1; }
[ -d "$src" ] && { echo "${MARK}is-dir" >&2; exit 1; }
exec cat -- "$src"`;
  const result = await ssh(ctx, {
    target: host.record.ssh_target,
    command: loginShell(script),
    phase: "copy download",
    deadlineMs: null,
    run: { stdout: "inherit", captureLimit: 1024 * 1024 },
  });
  const failure = sshFailure(host.record.ssh_target, result);
  if (failure) throw failure;
  const mark = remoteMarker(result.stderr);
  if (mark === "missing") throw sourceMissing(host.name, src.path);
  if (mark === "is-dir") throw isDirectory(host.name, src.path, "source");
  if (result.exitCode !== 0) {
    throw new FleetError(
      "other",
      "copy_failed",
      `Copy from ${host.name}:${src.path} to stdout failed (exit ${result.exitCode}): ${result.stderr.trim().split("\n").at(-1) ?? ""}`,
      {
        retryable: true,
        details: { host: host.name, path: src.path, stderr: result.stderr.trim().slice(0, 2000) },
      },
    );
  }
  return {
    direction: "download",
    host: host.name,
    source: `${host.name}:${src.path}`,
    destination: STDIO,
    kind: "file",
    bytes: 0,
    overwritten: false,
  };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
