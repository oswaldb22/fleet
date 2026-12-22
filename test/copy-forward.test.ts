import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
let local: string;
let remote: string;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  env.clearCalls();
  local = join(env.root, "local");
  mkdirSync(local);
  remote = env.remoteHome("me@pi");
});
afterEach(() => env.cleanup());

const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) % 256));

/** Make the host's tar fail partway: extraction writes a partial file, creation emits garbage. */
function breakRemoteTar() {
  const dir = join(remote, "broken-bin");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "tar"),
    '#!/bin/sh\nif [ "$1" = "-xf" ]; then cat >/dev/null; echo partial > "$4/partial"; exit 2; fi\nprintf garbage; exit 2\n',
  );
  chmodSync(join(dir, "tar"), 0o755);
  writeFileSync(join(remote, ".fleet-test-profile"), `export PATH="${dir}:$PATH"\n`);
}

describe("fleet copy", () => {
  test("a file round-trips with identical bytes", async () => {
    const data = bytes(70_000);
    writeFileSync(join(local, "blob.bin"), data);
    const up = await env.run(["copy", join(local, "blob.bin"), "pi:blob.bin", "--json"]);
    expect(up.code).toBe(0);
    expect(up.json.data).toMatchObject({
      direction: "upload",
      destination: "pi:blob.bin",
      kind: "file",
      bytes: 70_000,
      overwritten: false,
    });
    expect(readFileSync(join(remote, "blob.bin")).equals(data)).toBe(true);

    const down = await env.run(["copy", "pi:blob.bin", join(local, "back.bin"), "--json"]);
    expect(down.code).toBe(0);
    expect(down.json.data).toMatchObject({ direction: "download", bytes: 70_000 });
    expect(readFileSync(join(local, "back.bin")).equals(data)).toBe(true);
  });

  test("a directory tree round-trips", async () => {
    const tree = join(local, "tree");
    mkdirSync(join(tree, "a", "b"), { recursive: true });
    writeFileSync(join(tree, "top.txt"), "top\n");
    writeFileSync(join(tree, "a", "b", "deep.bin"), bytes(5000));
    expect((await env.run(["copy", tree, "pi:tree-copy"])).code).toBe(0);
    expect(readFileSync(join(remote, "tree-copy", "a", "b", "deep.bin")).equals(bytes(5000))).toBe(
      true,
    );
    const r = await env.run(["copy", "pi:tree-copy", join(local, "tree-back"), "--json"]);
    expect(r.json.data).toMatchObject({ kind: "directory", bytes: 5004 });
    expect(readFileSync(join(local, "tree-back", "top.txt"), "utf8")).toBe("top\n");
    expect(readFileSync(join(local, "tree-back", "a", "b", "deep.bin")).equals(bytes(5000))).toBe(
      true,
    );
  });

  test("an existing destination exits 4 unless --overwrite", async () => {
    writeFileSync(join(local, "new.txt"), "new\n");
    writeFileSync(join(remote, "dst.txt"), "old\n");
    const r = await env.run(["copy", join(local, "new.txt"), "pi:dst.txt", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("destination_exists");
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("old\n");
    const o = await env.run([
      "copy",
      join(local, "new.txt"),
      "pi:dst.txt",
      "--overwrite",
      "--json",
    ]);
    expect(o.code).toBe(0);
    expect(o.json.data.overwritten).toBe(true);
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("new\n");

    writeFileSync(join(local, "here.txt"), "local\n");
    const d = await env.run(["copy", "pi:dst.txt", join(local, "here.txt")]);
    expect(d.code).toBe(4);
    expect(readFileSync(join(local, "here.txt"), "utf8")).toBe("local\n");
    const od = await env.run(["copy", "pi:dst.txt", join(local, "here.txt"), "--overwrite"]);
    expect(od.code).toBe(0);
    expect(readFileSync(join(local, "here.txt"), "utf8")).toBe("new\n");
  });

  test("an upload that fails partway leaves the original and no temporary data", async () => {
    writeFileSync(join(local, "new.txt"), "new\n");
    writeFileSync(join(remote, "dst.txt"), "old\n");
    breakRemoteTar();
    for (const target of ["pi:dst.txt", "pi:fresh.txt"]) {
      const r = await env.run(["copy", join(local, "new.txt"), target, "--overwrite", "--json"]);
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe("copy_failed");
    }
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("old\n");
    expect(existsSync(join(remote, "fresh.txt"))).toBe(false);
    expect(readdirSync(remote).filter((f) => f.startsWith(".fleet-copy"))).toEqual([]);
  });

  test("a download that fails partway leaves the original and no temporary data", async () => {
    writeFileSync(join(remote, "src.txt"), "remote\n");
    writeFileSync(join(local, "dst.txt"), "original\n");
    breakRemoteTar();
    const r = await env.run(["copy", "pi:src.txt", join(local, "dst.txt"), "--overwrite"]);
    expect(r.code).toBe(1);
    expect(readFileSync(join(local, "dst.txt"), "utf8")).toBe("original\n");
    const fresh = await env.run(["copy", "pi:src.txt", join(local, "fresh.txt")]);
    expect(fresh.code).toBe(1);
    expect(readdirSync(local).sort()).toEqual(["dst.txt"]);
  });

  test("paths with spaces, quotes and Unicode copy both ways", async () => {
    const name = `it's a "quoted" ünï ✓.txt`;
    writeFileSync(join(local, name), "tricky\n");
    const up = await env.run(["copy", join(local, name), `pi:${name}`]);
    expect(up.code).toBe(0);
    expect(readFileSync(join(remote, name), "utf8")).toBe("tricky\n");
    const down = await env.run(["copy", `pi:${name}`, join(local, `back ${name}`)]);
    expect(down.code).toBe(0);
    expect(readFileSync(join(local, `back ${name}`), "utf8")).toBe("tricky\n");
  });

  test("~ on the host side means the remote home", async () => {
    writeFileSync(join(local, "f.txt"), "f\n");
    expect((await env.run(["copy", join(local, "f.txt"), "pi:~/in-home.txt"])).code).toBe(0);
    expect(readFileSync(join(remote, "in-home.txt"), "utf8")).toBe("f\n");
  });

  test("zero or two host sides exit 2 with a remedy", async () => {
    const none = await env.run(["copy", "a", "b", "--json"]);
    expect(none.code).toBe(2);
    expect(none.json.error.details.remedy).toContain("NAME:PATH");
    const both = await env.run(["copy", "pi:a", "pi:b"]);
    expect(both.code).toBe(2);
  });

  test("a missing source exits 2 naming the path", async () => {
    const localMissing = await env.run(["copy", join(local, "nope"), "pi:x", "--json"]);
    expect(localMissing.code).toBe(2);
    expect(localMissing.json.error.message).toContain(join(local, "nope"));
    const remoteMissing = await env.run(["copy", "pi:nope.txt", join(local, "x"), "--json"]);
    expect(remoteMissing.code).toBe(2);
    expect(remoteMissing.json.error.code).toBe("source_missing");
    expect(remoteMissing.json.error.message).toContain("nope.txt");
    expect(existsSync(join(local, "x"))).toBe(false);
  });

  test("an unreachable host and an approval prompt use the common codes", async () => {
    writeFileSync(join(local, "f.txt"), "f\n");
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    const down = await env.run(["copy", join(local, "f.txt"), "pi:f.txt", "--json"]);
    expect([down.code, down.json.error.code]).toEqual([6, "host_unreachable"]);
    env.scenario("ssh", { hosts: { "*": "check" } });
    const gated = await env.run(["copy", "pi:f.txt", join(local, "g"), "--json"]);
    expect([gated.code, gated.json.error.code]).toEqual([5, "ssh_approval_required"]);
  });
});

describe("fleet copy with - for stdin or stdout", () => {
  const withNul = Buffer.concat([bytes(70_000), Buffer.from([0, 0, 10, 0]), Buffer.from("end")]);

  test("copy - NAME:PATH writes stdin's exact bytes, NUL bytes included and no newline added", async () => {
    const r = await env.run(["copy", "-", "pi:from-stdin.bin", "--json"], { stdin: withNul });
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      direction: "upload",
      source: "-",
      destination: "pi:from-stdin.bin",
      kind: "file",
      bytes: withNul.length,
      overwritten: false,
    });
    expect(readFileSync(join(remote, "from-stdin.bin")).equals(withNul)).toBe(true);
    expect(readdirSync(remote).filter((f) => f.startsWith(".fleet-copy"))).toEqual([]);

    const human = await env.run(["copy", "-", "pi:note.txt"], { stdin: "no newline" });
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("Copied file from stdin to pi:note.txt (10 bytes)\n");
    expect(readFileSync(join(remote, "note.txt"), "utf8")).toBe("no newline");
  });

  test("an empty stdin writes an empty file", async () => {
    const r = await env.run(["copy", "-", "pi:empty.txt", "--json"], { stdin: "" });
    expect(r.code).toBe(0);
    expect(r.json.data.bytes).toBe(0);
    expect(readFileSync(join(remote, "empty.txt")).length).toBe(0);
  });

  test("an existing destination exits 4 unless --overwrite, which replaces it", async () => {
    writeFileSync(join(remote, "dst.txt"), "old\n");
    const r = await env.run(["copy", "-", "pi:dst.txt", "--json"], { stdin: "new\n" });
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("destination_exists");
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("old\n");
    const o = await env.run(["copy", "-", "pi:dst.txt", "--overwrite", "--json"], {
      stdin: "new\n",
    });
    expect(o.code).toBe(0);
    expect(o.json.data.overwritten).toBe(true);
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("new\n");
    expect(readdirSync(remote).filter((f) => f.startsWith(".fleet-copy"))).toEqual([]);
  });

  test("a directory destination exits 2, even with --overwrite", async () => {
    mkdirSync(join(remote, "dir"));
    for (const flags of [[], ["--overwrite"]]) {
      const r = await env.run(["copy", "-", "pi:dir", ...flags, "--json"], { stdin: "x" });
      expect(r.code).toBe(2);
      expect(r.json.error.code).toBe("destination_is_directory");
    }
    expect(readdirSync(join(remote, "dir"))).toEqual([]);
  });

  test("a missing parent exits 2 and writes nothing", async () => {
    const r = await env.run(["copy", "-", "pi:nowhere/x.txt", "--json"], { stdin: "x" });
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("destination_parent_missing");
    expect(existsSync(join(remote, "nowhere"))).toBe(false);
  });

  test("a write that fails partway leaves the original and no temporary file", async () => {
    writeFileSync(join(remote, "dst.txt"), "old\n");
    const dir = join(remote, "broken-bin");
    mkdirSync(dir);
    writeFileSync(join(dir, "cat"), "#!/bin/sh\nprintf partial; exit 1\n");
    chmodSync(join(dir, "cat"), 0o755);
    writeFileSync(join(remote, ".fleet-test-profile"), `export PATH="${dir}:$PATH"\n`);
    const r = await env.run(["copy", "-", "pi:dst.txt", "--overwrite", "--json"], {
      stdin: "new\n",
    });
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("copy_failed");
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("old\n");
    expect(readdirSync(remote).filter((f) => f.startsWith(".fleet-copy"))).toEqual([]);
  });

  test("a stream cut short is refused: the old destination survives and no temporary file stays", async () => {
    writeFileSync(join(remote, "dst.txt"), "old\n");
    env.scenario("ssh", { stdinBytes: 5 });
    const r = await env.run(["copy", "-", "pi:dst.txt", "--overwrite", "--json"], {
      stdin: "new contents\n",
    });
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("copy_incomplete");
    expect(r.json.error.details).toMatchObject({ sent: 13, received: 5 });
    expect(readFileSync(join(remote, "dst.txt"), "utf8")).toBe("old\n");
    const fresh = await env.run(["copy", "-", "pi:fresh.txt", "--json"], {
      stdin: "new contents\n",
    });
    expect(fresh.json.error.code).toBe("copy_incomplete");
    expect(existsSync(join(remote, "fresh.txt"))).toBe(false);
    expect(readdirSync(remote).filter((f) => f.startsWith(".fleet-copy"))).toEqual([]);
  });

  test("the temporary file is 0600 while stdin is written into it", async () => {
    const dir = join(remote, "spy-bin");
    mkdirSync(dir);
    const realCat = join(env.fakeDir, "sysbin", "cat");
    writeFileSync(
      join(dir, "cat"),
      `#!/bin/sh\nls -l .fleet-copy.* > seen-mode\nexec "${realCat}" "$@"\n`,
    );
    chmodSync(join(dir, "cat"), 0o755);
    writeFileSync(join(remote, ".fleet-test-profile"), `export PATH="${dir}:$PATH"\numask 022\n`);
    const r = await env.run(["copy", "-", "pi:secret.env"], { stdin: "TOKEN=x\n" });
    expect(r.code).toBe(0);
    expect(readFileSync(join(remote, "seen-mode"), "utf8")).toMatch(/^-rw-------[ @+.]/);
    expect(statSync(join(remote, "secret.env")).mode & 0o777).toBe(0o644);
  });

  test("a new file follows the host's umask; a replaced file keeps the old file's mode", async () => {
    writeFileSync(join(remote, ".fleet-test-profile"), "umask 027\n");
    expect((await env.run(["copy", "-", "pi:new.txt"], { stdin: "n\n" })).code).toBe(0);
    expect(statSync(join(remote, "new.txt")).mode & 0o777).toBe(0o640);

    writeFileSync(join(remote, "run.sh"), "old\n");
    chmodSync(join(remote, "run.sh"), 0o755);
    const r = await env.run(["copy", "-", "pi:run.sh", "--overwrite"], { stdin: "echo new\n" });
    expect(r.code).toBe(0);
    expect(readFileSync(join(remote, "run.sh"), "utf8")).toBe("echo new\n");
    expect(statSync(join(remote, "run.sh")).mode & 0o777).toBe(0o755);
  });

  test("a replaced setuid file keeps only its permission bits", async () => {
    writeFileSync(join(remote, "tool"), "old\n");
    chmodSync(join(remote, "tool"), 0o4755);
    expect(statSync(join(remote, "tool")).mode & 0o7777).toBe(0o4755);
    const r = await env.run(["copy", "-", "pi:tool", "--overwrite"], { stdin: "new\n" });
    expect(r.code).toBe(0);
    expect(statSync(join(remote, "tool")).mode & 0o7777).toBe(0o755);
  });

  test("a replaced symlink becomes a file with the default mode; its target is untouched", async () => {
    writeFileSync(join(remote, ".fleet-test-profile"), "umask 022\n");
    writeFileSync(join(remote, "target.sh"), "target\n");
    chmodSync(join(remote, "target.sh"), 0o700);
    symlinkSync("target.sh", join(remote, "link.sh"));
    const r = await env.run(["copy", "-", "pi:link.sh", "--overwrite"], { stdin: "new\n" });
    expect(r.code).toBe(0);
    expect(lstatSync(join(remote, "link.sh")).isFile()).toBe(true);
    expect(statSync(join(remote, "link.sh")).mode & 0o7777).toBe(0o644);
    expect(readFileSync(join(remote, "link.sh"), "utf8")).toBe("new\n");
    expect(readFileSync(join(remote, "target.sh"), "utf8")).toBe("target\n");
  });

  test("more than 64 MiB on stdin exits 2 before any ssh call", async () => {
    const r = await env.run(["copy", "-", "pi:big.bin", "--json"], {
      stdin: Buffer.alloc(64 * 1024 * 1024 + 1),
    });
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("stdin_too_large");
    expect(env.calls("ssh")).toEqual([]);
  });

  test("copy NAME:PATH - prints the file's exact bytes and nothing else", async () => {
    writeFileSync(join(remote, "blob.bin"), withNul);
    const r = await env.run(["copy", "pi:blob.bin", "-"]);
    expect(r.code).toBe(0);
    expect(r.stdoutBytes?.equals(withNul)).toBe(true);
    expect(r.stderr).toBe("");

    writeFileSync(join(remote, "empty.txt"), "");
    const empty = await env.run(["copy", "pi:empty.txt", "-"]);
    expect([empty.code, empty.stdoutBytes?.length]).toEqual([0, 0]);
  });

  test("copy NAME:PATH - refuses --json, a directory and a missing file with exit 2", async () => {
    writeFileSync(join(remote, "f.txt"), "f\n");
    const json = await env.run(["copy", "pi:f.txt", "-", "--json"]);
    expect(json.code).toBe(2);
    expect(json.json.error.code).toBe("invalid_usage");
    expect(env.calls("ssh")).toEqual([]);

    mkdirSync(join(remote, "dir"));
    const dir = await env.run(["copy", "pi:dir", "-"]);
    expect([dir.code, dir.stdout]).toEqual([2, ""]);
    expect(dir.stderr).toContain("directory");

    const missing = await env.run(["copy", "pi:nope.txt", "-"]);
    expect([missing.code, missing.stdout]).toEqual([2, ""]);
    expect(missing.stderr).toContain("nope.txt");
  });

  test("- on both sides names no host and exits 2; ./- is a local file named -", async () => {
    expect((await env.run(["copy", "-", "-"])).code).toBe(2);
    writeFileSync(join(local, "-"), "dash\n");
    const r = await env.run(["copy", "./-", "pi:dash.txt"], { cwd: local });
    expect(r.code).toBe(0);
    expect(readFileSync(join(remote, "dash.txt"), "utf8")).toBe("dash\n");
  });
});

describe("fleet forward", () => {
  async function startForward(args: string[]) {
    const child = env.spawn(["forward", "pi", ...args]);
    for (let i = 0; i < 200 && env.calls("ssh-forward").length === 0; i++) await Bun.sleep(25);
    return child;
  }

  test("forwards local 39123 to the host's loopback 39123 until interrupted (exit 130)", async () => {
    const child = await startForward(["39123"]);
    const call = env.calls("ssh").at(-1);
    expect(call?.argv).toContain("-N");
    expect(call?.argv).toContain("127.0.0.1:39123:localhost:39123");
    expect(env.calls("ssh-forward")[0]?.argv).toEqual(["127.0.0.1:39123:localhost:39123"]);
    await Bun.sleep(200);
    expect(child.exitCode).toBeNull();
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
  });

  test("LOCAL:REMOTE uses the local port given", async () => {
    const child = await startForward(["39124:3000"]);
    expect(env.calls("ssh-forward")[0]?.argv).toEqual(["127.0.0.1:39124:localhost:3000"]);
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
  });

  test("a local port in use fails at once, names it, and starts no ssh", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const r = await env.run(["forward", "pi", `${server.port}:3000`, "--json"]);
      expect(r.code).toBe(4);
      expect(r.json.error.code).toBe("port_in_use");
      expect(r.json.error.message).toContain(String(server.port));
      expect(env.calls("ssh")).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("an unreachable host and an approval prompt use the common codes", async () => {
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    const down = await env.run(["forward", "pi", "39125", "--json"]);
    expect([down.code, down.json.error.code]).toEqual([6, "host_unreachable"]);
    env.scenario("ssh", { hosts: { "*": "check" } });
    const gated = await env.run(["forward", "pi", "39125", "--json"]);
    expect([gated.code, gated.json.error.code]).toEqual([5, "ssh_approval_required"]);
  });

  test("bad port specs exit 2", async () => {
    for (const spec of ["0", "70000", "a:b", "1:2:3"]) {
      expect((await env.run(["forward", "pi", spec])).code).toBe(2);
    }
  });
});
