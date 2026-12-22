import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../src/cli/commands";
import { FAKE_RSYNC_PROTOCOL_BYTES } from "./fakes/common";
import { FAKE_PROGRAMS, FleetEnv } from "./harness";

let env: FleetEnv;
let local: string;
let remote: string;

const withRsync = { hosts: { "*": { tools: ["tmux", "rsync"] } } };

beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  env.scenario("ssh", withRsync);
  env.clearCalls();
  local = join(env.root, "local");
  mkdirSync(local);
  remote = env.remoteHome("me@pi");
});
afterEach(() => env.cleanup());

function tree(root: string) {
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "a.txt"), "alpha\n");
  writeFileSync(join(root, "b.txt"), "bravo\n");
  writeFileSync(join(root, "sub", "deep.txt"), "deep\n");
  writeFileSync(join(root, "node_modules", "dep.js"), "dep\n");
  symlinkSync("a.txt", join(root, "link"));
}

function files(root: string, rel = ""): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(root, join(rel, e.name)) : [join(rel, e.name)]))
    .sort();
}

const clientCalls = () => env.calls("rsync").filter((c) => c.host === undefined);
const serverCalls = () => env.calls("rsync").filter((c) => c.host !== undefined);

describe("fleet sync", () => {
  test("a push creates the missing destination, then sends only what changed", async () => {
    const src = join(local, "skills");
    tree(src);
    const first = await env.run(["sync", src, "pi:deep/er/skills", "--json"]);
    expect(first.code).toBe(0);
    expect(first.json.data).toMatchObject({
      host: "pi",
      direction: "push",
      src,
      dst: "pi:deep/er/skills",
      deleted: [],
      dryRun: false,
    });
    expect(first.json.data.changed.sort()).toEqual(
      [
        "a.txt",
        "b.txt",
        "link",
        "node_modules/",
        "node_modules/dep.js",
        "sub/",
        "sub/deep.txt",
      ].sort(),
    );
    const dst = join(remote, "deep", "er", "skills");
    expect(files(dst)).toEqual(files(src));
    expect(readlinkSync(join(dst, "link"))).toBe("a.txt");

    const again = await env.run(["sync", src, "pi:deep/er/skills", "--json"]);
    expect(again.json.data.changed).toEqual([]);

    writeFileSync(join(src, "b.txt"), "bravo, edited\n");
    const edited = await env.run(["sync", src, "pi:deep/er/skills", "--json"]);
    expect(edited.json.data.changed).toEqual(["b.txt"]);
    expect(edited.json.data.bytesSent).toBe(114);
    expect(readFileSync(join(dst, "b.txt"), "utf8")).toBe("bravo, edited\n");
  });

  test("a pull works the other way and creates the missing local directory", async () => {
    tree(join(remote, "data"));
    const dst = join(local, "new", "data");
    const r = await env.run(["sync", "pi:data", dst, "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ direction: "pull", src: "pi:data", dst, dryRun: false });
    expect(files(dst)).toEqual(files(join(remote, "data")));
    expect(r.json.data.bytesSent).toBe(21 + FAKE_RSYNC_PROTOCOL_BYTES);
    expect((await env.run(["sync", "pi:data", dst, "--json"])).json.data.changed).toEqual([]);
  });

  test("DST becomes a copy of SRC with or without trailing slashes", async () => {
    const src = join(local, "skills");
    tree(src);
    const cases: [string, string][] = [
      [src, "pi:s1"],
      [`${src}/`, "pi:s2"],
      [src, "pi:s3/"],
      [`${src}/`, "pi:s4/"],
    ];
    for (const [from, to] of cases) {
      expect((await env.run(["sync", from, to])).code).toBe(0);
      const dst = join(remote, to.slice(3).replace("/", ""));
      expect(files(dst)).toEqual(files(src));
      expect((await env.run(["sync", from, to])).code).toBe(0);
      expect(existsSync(join(dst, "skills"))).toBe(false);
    }
    tree(join(remote, "data"));
    for (const [from, to] of [
      ["pi:data", join(local, "d1")],
      ["pi:data/", join(local, "d2")],
      ["pi:data", `${join(local, "d3")}/`],
    ] as [string, string][]) {
      expect((await env.run(["sync", from, to])).code).toBe(0);
      expect((await env.run(["sync", from, to])).code).toBe(0);
      expect(files(to)).toEqual(files(join(remote, "data")));
    }
  });

  test("a file syncs to a file path, in both directions", async () => {
    writeFileSync(join(local, "notes.txt"), "notes\n");
    const up = await env.run([
      "sync",
      join(local, "notes.txt"),
      "pi:made/up/renamed.txt",
      "--json",
    ]);
    expect(up.code).toBe(0);
    expect(up.json.data.changed).toEqual(["notes.txt"]);
    expect(readFileSync(join(remote, "made", "up", "renamed.txt"), "utf8")).toBe("notes\n");

    const down = await env.run(["sync", "pi:made/up/renamed.txt", join(local, "in", "back.txt")]);
    expect(down.code).toBe(0);
    expect(readFileSync(join(local, "in", "back.txt"), "utf8")).toBe("notes\n");
  });

  test("a file never lands inside a directory, and a directory never replaces a file", async () => {
    writeFileSync(join(local, "notes.txt"), "notes\n");
    mkdirSync(join(remote, "dir"));
    const intoDir = await env.run(["sync", join(local, "notes.txt"), "pi:dir", "--json"]);
    expect([intoDir.code, intoDir.json.error.code]).toEqual([4, "destination_kind_mismatch"]);
    expect(readdirSync(join(remote, "dir"))).toEqual([]);
    const slash = await env.run(["sync", join(local, "notes.txt"), "pi:fresh/", "--json"]);
    expect([slash.code, slash.json.error.code]).toEqual([2, "invalid_usage"]);

    writeFileSync(join(remote, "file.txt"), "remote\n");
    mkdirSync(join(local, "tree"));
    const overFile = await env.run(["sync", join(local, "tree"), "pi:file.txt", "--json"]);
    expect([overFile.code, overFile.json.error.code]).toEqual([4, "destination_kind_mismatch"]);
    const pullIntoDir = await env.run(["sync", "pi:file.txt", join(local, "tree"), "--json"]);
    expect([pullIntoDir.code, pullIntoDir.json.error.code]).toEqual([
      4,
      "destination_kind_mismatch",
    ]);
    expect(clientCalls()).toEqual([]);
  });

  test("nothing at DST is removed without --delete", async () => {
    const src = join(local, "skills");
    tree(src);
    mkdirSync(join(remote, "skills", "old"), { recursive: true });
    writeFileSync(join(remote, "skills", "extra.txt"), "keep me\n");
    writeFileSync(join(remote, "skills", "old", "x.txt"), "keep me too\n");

    const kept = await env.run(["sync", src, "pi:skills", "--json"]);
    expect(kept.json.data.deleted).toEqual([]);
    expect(readFileSync(join(remote, "skills", "extra.txt"), "utf8")).toBe("keep me\n");
    expect(clientCalls()[0]?.argv).not.toContain("--delete");

    const cleaned = await env.run(["sync", src, "pi:skills", "--delete", "--json"]);
    expect(cleaned.code).toBe(0);
    expect(cleaned.json.data.deleted.sort()).toEqual(["extra.txt", "old/", "old/x.txt"]);
    expect(files(join(remote, "skills"))).toEqual(files(src));

    writeFileSync(join(src, "local-only.txt"), "mine\n");
    const pulled = await env.run(["sync", "pi:skills", src, "--delete", "--json"]);
    expect(pulled.json.data.deleted).toEqual(["local-only.txt"]);
    expect(existsSync(join(src, "local-only.txt"))).toBe(false);
  });

  test("--delete is refused for a home directory or / on the host", async () => {
    const src = join(local, "skills");
    tree(src);
    writeFileSync(join(remote, "precious.txt"), "precious\n");
    mkdirSync(join(remote, "sub"));
    for (const dst of ["pi:~", "pi:~/", "pi:/", "pi://", "pi:.", "pi:./"]) {
      const r = await env.run(["sync", src, dst, "--delete", "--json"]);
      expect([dst, r.code, r.json.error.code]).toEqual([dst, 2, "delete_refused"]);
    }
    expect(env.calls()).toEqual([]);

    for (const dst of [`pi:${remote}`, "pi:sub/..", "pi:~/sub/../"]) {
      const r = await env.run(["sync", src, dst, "--delete", "--json"]);
      expect([dst, r.code, r.json.error.code]).toEqual([dst, 2, "delete_refused"]);
    }
    expect(env.calls("rsync")).toEqual([]);
    expect(readFileSync(join(remote, "precious.txt"), "utf8")).toBe("precious\n");

    expect((await env.run(["sync", src, "pi:~"])).code).toBe(0);
    expect(readFileSync(join(remote, "precious.txt"), "utf8")).toBe("precious\n");
    expect(readFileSync(join(remote, "a.txt"), "utf8")).toBe("alpha\n");
  });

  test("--delete is refused for a home directory or / on this machine", async () => {
    tree(join(remote, "data"));
    writeFileSync(join(env.home, "precious.txt"), "precious\n");
    mkdirSync(join(env.home, "sub"));
    for (const dst of ["~", "~/", env.home, join(env.home, "sub", ".."), "/", "."]) {
      const r = await env.run(["sync", "pi:data", dst, "--delete", "--json"]);
      expect([dst, r.code, r.json.error.code]).toEqual([dst, 2, "delete_refused"]);
    }
    expect(env.calls()).toEqual([]);
    expect(readFileSync(join(env.home, "precious.txt"), "utf8")).toBe("precious\n");
  });

  test("--dry-run changes nothing and lists what would be sent and deleted", async () => {
    const src = join(local, "skills");
    tree(src);
    mkdirSync(join(remote, "skills"));
    writeFileSync(join(remote, "skills", "extra.txt"), "extra\n");
    writeFileSync(join(remote, "skills", "a.txt"), "old alpha, longer\n");

    const r = await env.run(["sync", src, "pi:skills", "--delete", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ dryRun: true, deleted: ["extra.txt"], bytesSent: 0 });
    expect(r.json.data.changed).toContain("a.txt");
    expect(r.json.data.changed).toContain("sub/deep.txt");
    expect(files(join(remote, "skills"))).toEqual(["a.txt", "extra.txt"]);
    expect(readFileSync(join(remote, "skills", "a.txt"), "utf8")).toBe("old alpha, longer\n");
    expect(clientCalls()[0]?.argv).toContain("-n");

    const human = await env.run(["sync", src, "pi:skills", "--delete", "--dry-run"]);
    expect(human.stdout).toContain("Dry run, nothing changed.");
    expect(human.stdout).toContain("would send 7 and delete 1.");
    expect(human.stdout).toContain("  send    sub/deep.txt");
    expect(human.stdout).toContain("  delete  extra.txt");

    writeFileSync(join(src, "pulled-over.txt"), "local\n");
    const pull = await env.run(["sync", "pi:skills", src, "--delete", "--dry-run", "--json"]);
    expect(pull.json.data.deleted).toContain("pulled-over.txt");
    expect(pull.json.data.changed).toContain("extra.txt");
    expect(existsSync(join(src, "pulled-over.txt"))).toBe(true);
    expect(existsSync(join(src, "extra.txt"))).toBe(false);
  });

  test("--dry-run to a destination that does not exist creates nothing", async () => {
    const src = join(local, "skills");
    tree(src);
    const push = await env.run(["sync", src, "pi:not/yet/there", "--dry-run", "--json"]);
    expect(push.code).toBe(0);
    expect(push.json.data.changed).toContain("sub/deep.txt");
    expect(push.json.data.dst).toBe("pi:not/yet/there");
    expect(existsSync(join(remote, "not"))).toBe(false);
    expect(readdirSync(env.root).filter((f) => f.startsWith("fleet-sync-"))).toEqual([]);

    tree(join(remote, "data"));
    const pull = await env.run([
      "sync",
      "pi:data",
      join(local, "no", "such"),
      "--dry-run",
      "--json",
    ]);
    expect(pull.code).toBe(0);
    expect(pull.json.data.changed).toContain("a.txt");
    expect(existsSync(join(local, "no"))).toBe(false);

    writeFileSync(join(local, "one.txt"), "one\n");
    const file = await env.run([
      "sync",
      join(local, "one.txt"),
      "pi:x/y.txt",
      "--dry-run",
      "--json",
    ]);
    expect(file.json.data.changed).toEqual(["one.txt"]);
    expect(existsSync(join(remote, "x"))).toBe(false);
  });

  test("--exclude is repeatable", async () => {
    const src = join(local, "skills");
    tree(src);
    const r = await env.run([
      "sync",
      src,
      "pi:skills",
      "--exclude",
      "node_modules",
      "--exclude=*.txt",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(files(join(remote, "skills"))).toEqual(["link"]);
    const argv = clientCalls()[0]?.argv ?? [];
    expect(argv).toContain("--exclude=node_modules");
    expect(argv).toContain("--exclude=*.txt");

    mkdirSync(join(remote, "skills", "node_modules"));
    writeFileSync(join(remote, "skills", "node_modules", "kept.js"), "kept\n");
    const d = await env.run(["sync", src, "pi:skills", "--delete", "--exclude", "node_modules"]);
    expect(d.code).toBe(0);
    expect(existsSync(join(remote, "skills", "node_modules", "kept.js"))).toBe(true);

    const empty = await env.run(["sync", src, "pi:skills", "--exclude", ""]);
    expect(empty.code).toBe(2);
  });

  test("rsync gets only the shared flags, and its remote shell is Fleet's ssh options", async () => {
    const src = join(local, "skills");
    tree(src);
    expect((await env.run(["sync", src, "pi:skills", "--delete", "--exclude", "x"])).code).toBe(0);
    const argv = clientCalls()[0]?.argv ?? [];
    const rsyncPath = argv.find((a) => a.startsWith("--rsync-path=")) as string;
    expect(argv).toEqual([
      "-a",
      "-i",
      "--stats",
      "--delete",
      "--exclude=x",
      "-e",
      "ssh -o ConnectTimeout=10 -a -x -o BatchMode=yes -T",
      rsyncPath,
      `${src}/`,
      "me@pi:.",
    ]);
    const probe = env.calls("ssh")[0]?.argv ?? [];
    expect(`ssh ${probe.slice(0, probe.indexOf("me@pi")).join(" ")}`).toBe(argv[6] as string);
    expect(rsyncPath).not.toMatch(/['"]/);
    expect(rsyncPath).not.toContain("skills");
    expect(serverCalls()[0]?.argv.at(-1)).toBe("./skills/");
    expect(serverCalls()[0]?.argv.slice(0, 2)).toEqual(["--server", "-logDtpre.iLsf"]);
  });

  test("paths with spaces, quotes, $ and Unicode sync both ways", async () => {
    const name = `it's a "quoted" ünï $HOME * ✓`;
    const src = join(local, name);
    tree(src);
    writeFileSync(join(src, `file ${name}.txt`), "tricky\n");
    const up = await env.run(["sync", src, `pi:~/in home/${name}`, "--json"]);
    expect(up.code).toBe(0);
    expect(files(join(remote, "in home", name))).toEqual(files(src));
    expect(readdirSync(join(remote, "in home"))).toEqual([name]);

    const back = join(local, `back ${name}`);
    const down = await env.run(["sync", `pi:in home/${name}`, back, "--json"]);
    expect(down.code).toBe(0);
    expect(files(back)).toEqual(files(src));

    const one = `file ${name}.txt`;
    expect((await env.run(["sync", `pi:~/in home/${name}/${one}`, join(local, one)])).code).toBe(0);
    expect(readFileSync(join(local, one), "utf8")).toBe("tricky\n");
    expect((await env.run(["sync", join(local, one), `pi:-dash ${one}`])).code).toBe(0);
    expect(readFileSync(join(remote, `-dash ${one}`), "utf8")).toBe("tricky\n");
  });

  test("an absolute host path is used as it is", async () => {
    const src = join(local, "skills");
    tree(src);
    const abs = join(env.root, "srv", "skills");
    expect((await env.run(["sync", src, `pi:${abs}`])).code).toBe(0);
    expect(files(abs)).toEqual(files(src));
  });

  test("the result is one line for a person and the documented fields in JSON", async () => {
    const src = join(local, "skills");
    tree(src);
    const human = await env.run(["sync", src, "pi:skills"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(
      new RegExp(
        `^Synced .*/skills to pi:skills: 7 changed, 0 deleted, ${21 + FAKE_RSYNC_PROTOCOL_BYTES} B sent in \\d+s\\n$`,
      ),
    );

    writeFileSync(join(src, "a.txt"), "alpha, edited\n");
    const r = await env.run(["sync", src, "pi:skills", "--json"]);
    expect(Object.keys(r.json.data).sort()).toEqual(
      [
        "host",
        "direction",
        "src",
        "dst",
        "changed",
        "deleted",
        "changedOmitted",
        "deletedOmitted",
        "bytesSent",
        "dryRun",
        "durationMs",
        "steps",
      ].sort(),
    );
    expect(r.json.data).toMatchObject({
      host: "pi",
      direction: "push",
      changed: ["a.txt"],
      deleted: [],
      changedOmitted: 0,
      deletedOmitted: 0,
      bytesSent: 114,
      dryRun: false,
    });
    expect(typeof r.json.data.durationMs).toBe("number");
  });

  test("rsync 3 output, with 11-character items and grouped digits, reads the same", async () => {
    env.scenario("rsync", { style: "rsync3" });
    const src = join(local, "skills");
    tree(src);
    writeFileSync(join(src, "big.bin"), Buffer.alloc(1_234_567, 7));
    mkdirSync(join(remote, "skills"));
    writeFileSync(join(remote, "skills", "extra.txt"), "extra\n");
    const r = await env.run(["sync", src, "pi:skills", "--delete", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.changed).toContain("big.bin");
    expect(r.json.data.changed).toContain("link");
    expect(r.json.data.deleted).toEqual(["extra.txt"]);
    expect(r.json.data.bytesSent).toBe(1_234_567 + 21 + FAKE_RSYNC_PROTOCOL_BYTES);
    const human = await env.run(["sync", "pi:skills", join(local, "back")]);
    expect(human.stdout).toContain("8 changed, 0 deleted, 1.2 MB sent in ");
  });

  test("a long list is capped with a count of the rest", async () => {
    const src = join(local, "many");
    mkdirSync(src);
    for (let i = 0; i < 1010; i++) writeFileSync(join(src, `f${i}`), "");
    const r = await env.run(["sync", src, "pi:many", "--json"]);
    expect(r.json.data.changed.length).toBe(1000);
    expect(r.json.data.changedOmitted).toBe(10);
    const human = await env.run(["sync", src, "pi:many2", "--dry-run"]);
    expect(human.stdout).toContain("would send 1010 and delete 0.");
    expect(human.stdout).toContain("  ... and 960 more");
  });

  test("missing rsync exits 6 naming the side and the install command", async () => {
    const src = join(local, "skills");
    tree(src);
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux"] } } });
    const onHost = await env.run(["sync", src, "pi:skills", "--json"]);
    expect([onHost.code, onHost.json.error.code]).toEqual([6, "rsync_missing"]);
    expect(onHost.json.error.message).toContain("on pi");
    expect(onHost.json.error.details).toMatchObject({ side: "remote", host: "pi" });
    expect(onHost.json.error.details.remedy).toContain("apt-get install -y rsync");
    expect(existsSync(join(remote, "skills"))).toBe(false);
    expect(clientCalls()).toEqual([]);

    const bare = new FleetEnv(FAKE_PROGRAMS.filter((p) => p !== "rsync"));
    try {
      expect((await bare.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
      bare.clearCalls();
      const here = await bare.run(["sync", src, "pi:skills", "--json"]);
      expect([here.code, here.json.error.code]).toEqual([6, "rsync_missing"]);
      expect(here.json.error.message).toContain("this machine");
      expect(here.json.error.details.side).toBe("local");
      expect(here.json.error.details.remedy).toMatch(/install.* rsync/);
      expect(bare.calls()).toEqual([]);
    } finally {
      bare.cleanup();
    }
  });

  test("a missing source, an unknown host and an unreachable host fail as fleet copy does", async () => {
    const localMissing = await env.run(["sync", join(local, "nope"), "pi:x", "--json"]);
    expect([localMissing.code, localMissing.json.error.code]).toEqual([2, "source_missing"]);
    expect(localMissing.json.error.message).toContain(join(local, "nope"));
    const remoteMissing = await env.run(["sync", "pi:nope.txt", join(local, "x"), "--json"]);
    expect([remoteMissing.code, remoteMissing.json.error.code]).toEqual([2, "source_missing"]);
    expect(remoteMissing.json.error.message).toContain("nope.txt");
    expect(existsSync(join(local, "x"))).toBe(false);

    mkdirSync(join(local, "skills"));
    for (const args of [
      ["sync", join(local, "skills"), "ghost:skills", "--json"],
      ["copy", join(local, "skills"), "ghost:skills", "--json"],
    ]) {
      const unknown = await env.run(args);
      expect([unknown.code, unknown.json.error.code]).toEqual([3, "unknown_host"]);
    }

    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    for (const verb of ["sync", "copy"]) {
      const down = await env.run([verb, join(local, "skills"), "pi:skills", "--json"]);
      expect([down.code, down.json.error.code]).toEqual([6, "host_unreachable"]);
    }
    env.scenario("ssh", { hosts: { "*": "check" } });
    const gated = await env.run(["sync", "pi:skills", join(local, "g"), "--json"]);
    expect([gated.code, gated.json.error.code]).toEqual([5, "ssh_approval_required"]);
    expect(clientCalls()).toEqual([]);
  });

  test("zero or two host sides, and NAME: without a path, exit 2", async () => {
    const none = await env.run(["sync", "a", "b", "--json"]);
    expect(none.code).toBe(2);
    expect(none.json.error.details.remedy).toContain("NAME:PATH");
    expect((await env.run(["sync", "pi:a", "pi:b"])).code).toBe(2);
    expect((await env.run(["sync", "pi:", join(local, "x")])).code).toBe(2);
    expect((await env.run(["sync", join(local, "x"), "pi:"])).code).toBe(2);
    expect((await env.run(["sync", "pi:a"])).code).toBe(2);
    expect((await env.run(["sync", "pi:a", "b", "--overwrite"])).code).toBe(2);
    expect(env.calls()).toEqual([]);
  });

  test("an rsync failure reports its exit status and last line", async () => {
    const src = join(local, "skills");
    tree(src);
    env.scenario("rsync", {
      rules: [
        {
          args: ["-a"],
          stderr:
            'rsync: write failed on "/srv/x": No space left on device (28)\nrsync error: error in file IO (code 11) at receiver.c(380)\n',
          exit: 11,
        },
      ],
    });
    const r = await env.run(["sync", src, "pi:skills", "--json"]);
    expect([r.code, r.json.error.code]).toEqual([1, "sync_failed"]);
    expect(r.json.error.message).toBe(
      "rsync exited 11: rsync error: error in file IO (code 11) at receiver.c(380)",
    );
    expect(r.json.error.details.stderr).toContain("No space left on device");
  });

  test("ssh failing under rsync uses the common SSH codes", async () => {
    const src = join(local, "skills");
    tree(src);
    env.scenario("ssh", {
      ...withRsync,
      rules: [
        {
          args: ["fleet_sync()"],
          stderr: "ssh: connect to host pi port 22: Connection refused\n",
          exit: 255,
        },
      ],
    });
    const down = await env.run(["sync", src, "pi:skills", "--json"]);
    expect([down.code, down.json.error.code]).toEqual([6, "host_unreachable"]);

    env.scenario("ssh", {
      ...withRsync,
      rules: [
        {
          args: ["fleet_sync()"],
          stderr:
            "# Tailscale SSH requires an additional check.\n# To authenticate, visit: https://login.tailscale.com/a/fake123\n",
          holdMs: 600_000,
          exit: 255,
        },
      ],
    });
    const gated = await env.run(["sync", src, "pi:skills", "--json"]);
    expect([gated.code, gated.json.error.code]).toEqual([5, "ssh_approval_required"]);
    expect(gated.json.error.details.link).toBe("https://login.tailscale.com/a/fake123");
  });

  test("every run is timed and appended to the history file", async () => {
    const src = join(local, "skills");
    tree(src);
    expect((await env.run(["sync", src, "pi:skills"])).code).toBe(0);
    expect((await env.run(["sync", join(local, "nope"), "pi:skills"])).code).toBe(2);
    const history = readFileSync(join(env.configDir, "state", "history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ schema_version: 1, command: "sync", name: "pi", ok: true });
    expect(typeof history[0].duration_ms).toBe("number");
    expect(history[1]).toMatchObject({ command: "sync", ok: false, error_code: "source_missing" });
  });

  test("--help lists sync and shows its usage", async () => {
    expect(COMMANDS.map((c) => c.name)).toContain("sync");
    const all = await env.run(["--help"]);
    expect(all.stdout).toMatch(/\n {2}sync +Make DST match SRC, sending only what changed\n/);
    const one = await env.run(["sync", "--help"]);
    expect(one.stdout).toContain(
      "Usage: fleet sync SRC DST [--delete] [--dry-run] [--exclude PATTERN]...",
    );
  });
});
