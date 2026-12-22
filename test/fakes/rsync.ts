/**
 * $FLEET_FAKE_DIR/rsync.json: { "style": "openrsync" | "rsync3", "rules": [...] }.
 * The style picks the output format: 9 or 11 characters per item, and plain or grouped digits.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { applyRules, FAKE_RSYNC_PROTOCOL_BYTES, record, scenario } from "./common";

const argv = process.argv.slice(2);
record("rsync", argv);
await applyRules("rsync", argv);

if (argv[0] === "--version") {
  console.log("rsync  version 3.4.1-fake  protocol version 32");
  process.exit(0);
}

if (argv[0] === "--server") {
  const raw = argv.at(-1) as string;
  console.log(JSON.stringify({ path: resolve(raw) + (raw.endsWith("/") ? "/" : "") }));
  process.exit(0);
}

const fail = (message: string, code: number): never => {
  process.stderr.write(`rsync: ${message}\nrsync error: fake failure (code ${code})\n`);
  process.exit(code);
};

function words(text: string): string[] {
  const out: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (ch === " " || ch === "\t") {
      if (word !== undefined) out.push(word);
      word = undefined;
    } else word = (word ?? "") + ch;
  }
  if (quote) fail("Missing terminating quote in specified remote-shell command", 1);
  if (word !== undefined) out.push(word);
  return out;
}

let dryRun = false;
let del = false;
let itemize = false;
let stats = false;
let rsh = "ssh";
let rsyncPath = "rsync";
const excludes: string[] = [];
const paths: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i] as string;
  if (arg === "-e") rsh = argv[++i] ?? "";
  else if (arg.startsWith("--rsh=")) rsh = arg.slice(6);
  else if (arg.startsWith("--rsync-path=")) rsyncPath = arg.slice(13);
  else if (arg.startsWith("--exclude=")) excludes.push(arg.slice(10));
  else if (arg === "--exclude") excludes.push(argv[++i] ?? "");
  else if (arg === "--delete") del = true;
  else if (arg === "--dry-run") dryRun = true;
  else if (arg === "--itemize-changes") itemize = true;
  else if (arg === "--stats") stats = true;
  else if (arg === "--archive") continue;
  else if (/^-[ain]+$/.test(arg)) {
    if (arg.includes("n")) dryRun = true;
    if (arg.includes("i")) itemize = true;
  } else if (arg.startsWith("-")) fail(`unrecognized option \`${arg}'`, 1);
  else paths.push(arg);
}
if (paths.length !== 2) fail("expected SRC and DST", 1);

const REMOTE = /^([^/:]+):(.*)$/;
async function diskPathOfSide(spec: string, sender: boolean): Promise<string> {
  const m = spec.match(REMOTE);
  if (!m) return spec;
  const command = [
    ...words(rsh),
    m[1] as string,
    ...words(rsyncPath),
    "--server",
    ...(sender ? ["--sender"] : []),
    `-${dryRun ? "n" : ""}logDtpre.iLsf`,
    ...(del ? ["--delete"] : []),
    ".",
    m[2] as string,
  ];
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const stop = () => {
    child.kill("SIGTERM");
    process.exit(20);
  };
  process.on("SIGTERM", stop);
  const out = await new Response(child.stdout).text();
  const code = await child.exited;
  process.off("SIGTERM", stop);
  if (code !== 0) {
    process.stderr.write(`rsync(${process.pid}): error: unexpected end of file\n`);
    process.exit(code === 255 || code === 127 ? code : 12);
  }
  return (JSON.parse(out.trim().split("\n").at(-1) as string) as { path: string }).path;
}

const push = !REMOTE.test(paths[0] as string);
const srcArg = await diskPathOfSide(paths[0] as string, true);
const dstArg = await diskPathOfSide(paths[1] as string, false);

const rsync3 = scenario("rsync").style === "rsync3";
const width = rsync3 ? 9 : 7;
const lines: string[] = [];
const item = (kind: string, attrs: string, path: string) =>
  lines.push(`${kind}${attrs.padEnd(width, attrs.at(-1))} ${path}`);
const fileArrow = () => (push ? "<f" : ">f");
let fileCount = 0;
let totalSize = 0;
let transferred = 0;

const excluded = (rel: string) =>
  excludes.some((raw) => {
    const pattern = raw.replace(/\/$/, "");
    const glob = new Bun.Glob(pattern.replace(/^\//, ""));
    return pattern.includes("/") ? glob.match(rel) : glob.match(basename(rel));
  });

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function remove(path: string, rel: string) {
  const isDir = lstatSync(path).isDirectory();
  if (isDir)
    for (const name of readdirSync(path).sort()) remove(join(path, name), `${rel}/${name}`);
  lines.push(`*deleting${rsync3 ? "   " : " "}${rel}${isDir ? "/" : ""}`);
  if (!dryRun) rmSync(path, { recursive: true, force: true });
}

function sendFile(from: string, to: string, rel: string) {
  const st = statSync(from);
  fileCount++;
  totalSize += st.size;
  const old = lexists(to) ? lstatSync(to) : undefined;
  const same =
    old?.isFile() &&
    old.size === st.size &&
    Math.floor(old.mtimeMs / 1000) === Math.floor(st.mtimeMs / 1000);
  if (same) return;
  item(fileArrow(), old ? ".st." : "+", rel);
  transferred += st.size;
  if (dryRun) return;
  if (old && !old.isFile()) rmSync(to, { recursive: true, force: true });
  copyFileSync(from, to);
  utimesSync(to, st.atime, st.mtime);
}

function sendDir(from: string, to: string, rel: string) {
  const names = readdirSync(from)
    .sort()
    .filter((name) => !excluded(rel + name));
  if (del && existsSync(to)) {
    for (const name of readdirSync(to).sort()) {
      if (!names.includes(name) && !excluded(rel + name)) remove(join(to, name), rel + name);
    }
  }
  for (const name of names) {
    const source = join(from, name);
    const target = join(to, name);
    const st = lstatSync(source);
    if (st.isSymbolicLink()) {
      const link = readlinkSync(source);
      fileCount++;
      if (lexists(target) && lstatSync(target).isSymbolicLink() && readlinkSync(target) === link)
        continue;
      item("cL", "+", `${rel}${name} -> ${link}`);
      if (dryRun) continue;
      rmSync(target, { recursive: true, force: true });
      symlinkSync(link, target);
    } else if (st.isDirectory()) {
      fileCount++;
      if (!existsSync(target)) {
        item("cd", "+", `${rel}${name}/`);
        if (!dryRun) mkdirSync(target);
      }
      sendDir(source, target, `${rel}${name}/`);
    } else sendFile(source, target, rel + name);
  }
}

const src = resolve(srcArg);
if (!existsSync(src)) fail(`link_stat "${src}" failed: No such file or directory (2)`, 23);
const dstIsDir = existsSync(dstArg) && statSync(dstArg).isDirectory();
/** rsync 3 creates the last directory of DST and stops at a missing parent. */
const needParent = (path: string) => {
  if (!dryRun && !existsSync(dirname(resolve(path))))
    fail(`mkdir "${resolve(path)}" failed: No such file or directory (2)`, 11);
};
if (statSync(src).isDirectory()) {
  const root = srcArg.endsWith("/") ? resolve(dstArg) : join(dstArg, basename(src));
  const rel = srcArg.endsWith("/") ? "" : `${basename(src)}/`;
  if (existsSync(root) && !statSync(root).isDirectory())
    fail(`ERROR: cannot overwrite non-directory with a directory`, 11);
  fileCount++;
  if (!existsSync(root)) {
    needParent(root);
    item("cd", "+", rel || "./");
    if (!dryRun) mkdirSync(root);
  }
  sendDir(src, root, rel);
} else {
  const target = dstArg.endsWith("/") || dstIsDir ? join(dstArg, basename(src)) : resolve(dstArg);
  needParent(target);
  sendFile(src, target, basename(src));
}

if (itemize) for (const line of lines) console.log(line);
if (stats) {
  const n = (value: number) => (rsync3 ? value.toLocaleString("en-US") : String(value));
  const wire = (dryRun ? 0 : transferred) + FAKE_RSYNC_PROTOCOL_BYTES;
  const [sent, received] = push ? [wire, 42] : [42, wire];
  console.log(
    `Number of files: ${n(fileCount)}\nTotal transferred file size: ${n(transferred)} ${rsync3 ? "bytes" : "B"}\n\nsent ${n(sent)} bytes  received ${n(received)} bytes  ${n(sent + received)}${rsync3 ? ".00" : ""} bytes/sec\ntotal size is ${n(totalSize)}  speedup is 1.00`,
  );
}
