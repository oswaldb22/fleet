import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FleetEnv, type RunOutput } from "./harness";

const MARKERS = ["SYNTH-7f3a-ONE", "SYNTH-41b8-TWO", "SYNTH-c9d0-THREE", "SYNTH-e5a2-FOUR"];
const API_KEY = `${MARKERS[0]}-plain`;
const DB_URL = `  ${MARKERS[1]} it's "quoted" $HOME \`id\` \\ ; # -t =other '' `;
const GH_TOKEN = `-${MARKERS[2]}'`;
const OTHER_KEY = `${MARKERS[3]}`;

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  for (const [set, name, value] of [
    ["app", "API_KEY", API_KEY],
    ["app", "DB_URL", DB_URL],
    ["gh", "GH_TOKEN", GH_TOKEN],
    ["clash", "API_KEY", OTHER_KEY],
  ]) {
    const r = await env.run(["secrets", "set", set as string, name as string], {
      stdin: `${value}\n`,
    });
    expect(r.code).toBe(0);
  }
  env.clearCalls();
});
afterEach(() => env.cleanup());

interface FakeSession {
  name: string;
  path: string;
  environment: Record<string, string>;
  firstPaneEnvironment: Record<string, string>;
}
const tmux = (): {
  sessions: FakeSession[];
  globalEnvironmentFromStartingClient?: Record<string, string>;
} => {
  const file = join(env.fakeDir, "remote", "me@pi", "tmux.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { sessions: [] };
};
const session = (name: string) => tmux().sessions.find((s) => s.name === name);
const keychainFile = () => join(env.fakeDir, "keychain.json");
const keychainReads = () =>
  env.calls("security").filter((c) => c.argv[0] === "find-generic-password");
const controlCalls = () => env.calls("tmux").filter((c) => c.argv[0] === "-C");
const walk = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      )
    : [];

const isFakeTmuxServerMemory = (file: string) => basename(file) === "tmux.json";

function expectNoLeak(...outputs: RunOutput[]) {
  for (const marker of MARKERS) {
    for (const call of env.calls()) {
      expect(JSON.stringify(call.argv)).not.toContain(marker);
      expect(call.command ?? "").not.toContain(marker);
    }
    for (const r of outputs) expect(r.stdout + r.stderr).not.toContain(marker);
    for (const file of [...walk(env.configDir), ...walk(join(env.fakeDir, "remote"))]) {
      if (isFakeTmuxServerMemory(file)) continue;
      expect(readFileSync(file, "utf8").includes(marker)).toBe(false);
    }
  }
}

describe("open --secrets creates a session with the set in its environment", () => {
  test("the new session, its first pane and nothing else have the variables", async () => {
    const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "app", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      sessionId: "myapp",
      created: true,
      secrets: { sets: ["app"], names: ["API_KEY", "DB_URL"], delivered: true },
    });
    expect(r.json.data.secrets).not.toHaveProperty("reason");
    expect(session("myapp")?.environment).toEqual({ API_KEY, DB_URL });
    expect(session("myapp")?.firstPaneEnvironment).toEqual({ API_KEY, DB_URL });
    expect(Object.keys(tmux().globalEnvironmentFromStartingClient ?? {})).toContain("HOME");
    for (const marker of MARKERS)
      expect(JSON.stringify(tmux().globalEnvironmentFromStartingClient)).not.toContain(marker);
    expect(
      Object.keys(tmux().globalEnvironmentFromStartingClient ?? {}).filter((k) =>
        /^fleet_|API_KEY|DB_URL/.test(k),
      ),
    ).toEqual([]);

    const control = controlCalls();
    expect(control.map((c) => c.argv)).toEqual([["-C", "new-session", "-s", "myapp"]]);
    expect(control[0]?.stdin?.split("\n").slice(-3)).toEqual([
      "respawn-pane -k -t =myapp:",
      "detach",
      "",
    ]);
    const create = env.calls("ssh").find((c) => c.command?.includes("tmux -C new-session"));
    expect(create?.stdin).toContain(MARKERS[0]);
    expect(create?.command).not.toContain("export");
    expectNoLeak(r);

    const other = await env.run(["open", "pi", "--session", "other", "--json"]);
    expect(other.json.data).not.toHaveProperty("secrets");
    expect(session("other")?.environment).toEqual({});
    expect(session("other")?.firstPaneEnvironment).toEqual({});
  });

  test("Keychain is read after the listing shows no session, and before creation", async () => {
    const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "app", "--json"]);
    expect(r.code).toBe(0);
    const calls = env.calls();
    const firstRead = calls.findIndex((c) => c.argv[0] === "find-generic-password");
    const firstListing = calls.findIndex((c) => c.argv[0] === "list-sessions");
    const creation = calls.findIndex((c) => c.program === "tmux" && c.argv[0] === "-C");
    expect(firstListing).toBeGreaterThanOrEqual(0);
    expect(firstRead).toBeGreaterThan(firstListing);
    expect(creation).toBeGreaterThan(firstRead);
    expectNoLeak(r);
  });

  test("--cwd still places the session, and a person sees the names, not the values", async () => {
    const proj = join(env.remoteHome("me@pi"), "proj");
    mkdirSync(proj);
    const r = await env.run([
      "open",
      "pi",
      "--session",
      "work",
      "--cwd",
      "proj",
      "--secrets",
      "gh",
    ]);
    expect(r.code).toBe(0);
    expect(session("work")?.path).toBe(proj);
    expect(session("work")?.environment).toEqual({ GH_TOKEN });
    expect(r.stdout).toContain("In the session's environment: GH_TOKEN (from gh)");
    expect(r.stderr).not.toContain("already exists");
    expectNoLeak(r);

    const missing = await env.run([
      "open",
      "pi",
      "--session",
      "nodir",
      "--cwd",
      "/no/such",
      "--secrets",
      "gh",
      "--json",
    ]);
    expect(missing.code).toBe(2);
    expect(missing.json.error.code).toBe("remote_cwd_missing");
    expect(session("nodir")).toBeUndefined();
    expectNoLeak(missing);
  });

  test("several sets merge into one environment", async () => {
    const r = await env.run([
      "open",
      "pi",
      "--session",
      "myapp",
      "--secrets",
      "app",
      "--secrets=gh",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data.secrets).toEqual({
      sets: ["app", "gh"],
      names: ["API_KEY", "DB_URL", "GH_TOKEN"],
      delivered: true,
    });
    expect(session("myapp")?.environment).toEqual({ API_KEY, DB_URL, GH_TOKEN });
    expect(session("myapp")?.firstPaneEnvironment).toEqual({ API_KEY, DB_URL, GH_TOKEN });
    expectNoLeak(r);
  });

  test("open without --secrets sends the same creation command as before", async () => {
    const r = await env.run(["open", "pi", "--session", "plain", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).not.toHaveProperty("secrets");
    expect(env.calls("tmux").map((c) => c.argv)).toEqual([
      [
        "list-sessions",
        "-F",
        "fleet-session\t#{session_name}\t#{session_attached}\t#{session_path}",
      ],
      ["new-session", "-d", "-s", "plain"],
      [
        "list-sessions",
        "-F",
        "fleet-session\t#{session_name}\t#{session_attached}\t#{session_path}",
      ],
    ]);
    expect(env.calls("ssh").every((c) => c.stdin === "")).toBe(true);
    expect(keychainReads()).toEqual([]);
    expectNoLeak(r);
  });
});

describe("open --secrets refuses before anything is created", () => {
  test("a variable two sets define exits 2 before any remote work", async () => {
    const r = await env.run([
      "open",
      "pi",
      "--session",
      "myapp",
      "--secrets",
      "app",
      "--secrets",
      "clash",
      "--json",
    ]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("secret_sets_conflict");
    expect(r.json.error.details).toMatchObject({ name: "API_KEY", sets: ["app", "clash"] });
    expect(env.calls("ssh")).toEqual([]);
    expect(keychainReads()).toEqual([]);
    expectNoLeak(r);
  });

  test("an unknown set exits 3 before any remote work", async () => {
    const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "nope", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("unknown_secret_set");
    expect(env.calls("ssh")).toEqual([]);
    expectNoLeak(r);
  });

  test("a missing item, a locked Keychain and a denied read fail with no session", async () => {
    const original = JSON.parse(readFileSync(keychainFile(), "utf8"));
    const withoutItem = { ...original, items: { ...original.items } };
    delete withoutItem.items["fleet/app\tDB_URL"];
    for (const [keychain, code] of [
      [withoutItem, "secret_missing"],
      [{ ...original, locked: true }, "keychain_locked"],
      [{ ...original, deny: ["fleet/app\tAPI_KEY"] }, "keychain_denied"],
    ] as const) {
      writeFileSync(keychainFile(), JSON.stringify(keychain));
      env.clearCalls();
      const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "app", "--json"]);
      expect(r.code).toBe(5);
      expect(r.json.error.code).toBe(code);
      expect(r.json.error.message).toContain("keychain://fleet/app/");
      expect(tmux().sessions).toEqual([]);
      expect(env.calls("tmux").map((c) => c.argv[0])).toEqual(["list-sessions"]);
      expectNoLeak(r);
    }
  });

  test("a value that spans lines is refused before creation", async () => {
    const keychain = JSON.parse(readFileSync(keychainFile(), "utf8"));
    keychain.items["fleet/gh\tGH_TOKEN"] = `${MARKERS[2]}\nsecond line`;
    writeFileSync(keychainFile(), JSON.stringify(keychain));
    const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "gh", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("secret_delivery_failed");
    expect(r.json.error.message).toContain("GH_TOKEN");
    expect(tmux().sessions).toEqual([]);
    expect(controlCalls()).toEqual([]);
    expectNoLeak(r);
  });

  test("a Rex host exits 7 before any remote work", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
    const add = await env.run([
      "add",
      "studio",
      "--ssh",
      "me@studio",
      "--sessions",
      "rex",
      "--rex-host",
      "studio",
    ]);
    expect(add.code).toBe(0);
    env.clearCalls();
    const r = await env.run(["open", "studio", "--session", "myapp", "--secrets", "app", "--json"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("secrets_unsupported_backend");
    expect(r.json.error.details).toMatchObject({ host: "studio", backend: "rex" });
    expect(env.calls()).toEqual([]);
    const plain = await env.run(["open", "studio", "--session", "myapp", "--secrets", "app"]);
    expect(plain.code).toBe(7);
    expect(plain.stderr).toContain("rex backend");
    expectNoLeak(r, plain);
  });
});

describe("open --secrets when delivery fails", () => {
  const expectFailedAndGone = (r: RunOutput) => {
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("secret_delivery_failed");
    expect(r.json.error.details).toMatchObject({ host: "pi", backend: "tmux", label: "myapp" });
    expect(tmux().sessions).toEqual([]);
    expectNoLeak(r);
  };
  const open = () => env.run(["open", "pi", "--session", "myapp", "--secrets", "app", "--json"]);
  const openWhileListingMissesTheSession = async () => {
    env.scenario("tmux", { rules: [{ args: ["list-sessions"], exit: 0 }] });
    const blind = open();
    while (controlCalls().length === 0) await Bun.sleep(5);
    env.scenario("tmux", {});
    return blind;
  };

  test("a %error from tmux removes the session this call created", async () => {
    env.scenario("tmux", { controlError: "set-environment" });
    expectFailedAndGone(await open());
    expect(controlCalls()).toHaveLength(1);
    expect(env.calls("tmux").map((c) => c.argv)).toContainEqual(["kill-session", "-t", "=myapp"]);
  });

  test("a failed restart of the first pane removes the session too", async () => {
    env.scenario("tmux", { controlError: "respawn-pane" });
    expectFailedAndGone(await open());
    expect(env.calls("tmux").map((c) => c.argv)).toContainEqual(["kill-session", "-t", "=myapp"]);
  });

  test("a non-zero exit after creation removes the session", async () => {
    env.scenario("tmux", { controlExit: 1 });
    expectFailedAndGone(await open());
    expect(env.calls("tmux").map((c) => c.argv)).toContainEqual(["kill-session", "-t", "=myapp"]);
  });

  test("a non-zero exit before creation leaves nothing", async () => {
    env.scenario("tmux", { rules: [{ args: ["-C", "new-session"], exit: 1 }] });
    expectFailedAndGone(await open());
  });

  test("a frame the login shell did not receive whole creates nothing", async () => {
    writeFileSync(join(env.remoteHome("me@pi"), ".fleet-test-profile"), "read -r swallowed\n");
    expectFailedAndGone(await open());
    expect(controlCalls()).toEqual([]);
  });

  test("a session someone else made in between is kept and reported as existing", async () => {
    Bun.spawnSync([join(env.binDir, "ssh"), "me@pi", "tmux new-session -d -s myapp"], {
      env: env.env(),
    });
    env.clearCalls();
    const r = await openWhileListingMissesTheSession();
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      created: false,
      secrets: { delivered: false, reason: "session_exists" },
    });
    expect(session("myapp")?.environment).toEqual({});
    expect(env.calls("tmux").some((c) => c.argv[0] === "kill-session")).toBe(false);
    expectNoLeak(r);
  });
});

describe("open --secrets on a session that already exists", () => {
  beforeEach(async () => {
    expect((await env.run(["open", "pi", "--session", "myapp", "--json"])).code).toBe(0);
    env.clearCalls();
  });

  const expectNothingSent = () => {
    expect(keychainReads()).toEqual([]);
    expect(controlCalls()).toEqual([]);
    expect(env.calls("ssh").every((c) => c.stdin === "")).toBe(true);
    expect(session("myapp")?.environment).toEqual({});
  };

  test("sends nothing, says so in one line and exits 0", async () => {
    const r = await env.run(["open", "pi", "--session", "myapp", "--secrets", "app"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("Session myapp already exists; secrets were not sent.\n");
    expect(r.stdout).toContain("tmux session myapp (myapp) on pi");
    expect(r.stdout).not.toContain("In the session's environment");
    expectNothingSent();
    expectNoLeak(r);
  });

  test("JSON reports the sets and names with delivered false", async () => {
    const r = await env.run([
      "open",
      "pi",
      "--session",
      "myapp",
      "--secrets",
      "app",
      "--secrets",
      "gh",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.json.data).toMatchObject({
      created: false,
      secrets: {
        sets: ["app", "gh"],
        names: ["API_KEY", "DB_URL", "GH_TOKEN"],
        delivered: false,
        reason: "session_exists",
      },
    });
    expectNothingSent();
    expectNoLeak(r);
  });

  test("in a terminal it prints the line and attaches", async () => {
    const r = await env.runInTerminal(["open", "pi", "--session", "myapp", "--secrets", "app"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Session myapp already exists; secrets were not sent.");
    expect(r.stdout).toContain("[fake tmux attached to myapp]");
    expectNothingSent();
    expectNoLeak(r);
  });

  test("reattaching without --secrets keeps working", async () => {
    const r = await env.run(["open", "pi", "--session", "myapp", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ created: false });
    expect(r.json.data).not.toHaveProperty("secrets");
  });
});

describe("exec --secrets is repeatable", () => {
  const print = ["sh", "-c", 'printf "%s|%s|%s" "$API_KEY" "$DB_URL" "$GH_TOKEN"'];

  test("several sets reach the program together", async () => {
    const r = await env.run([
      "exec",
      "pi",
      "--secrets",
      "app",
      "--secrets",
      "gh",
      "--json",
      "--",
      ...print,
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data.stdout).toBe(`${API_KEY}|${DB_URL}|${GH_TOKEN}`);
    for (const marker of MARKERS) {
      for (const call of env.calls()) {
        expect(JSON.stringify(call.argv)).not.toContain(marker);
        expect(call.command ?? "").not.toContain(marker);
      }
      expect(r.stderr).not.toContain(marker);
    }
  });

  test("a variable two sets define fails before ssh starts", async () => {
    const r = await env.run([
      "exec",
      "pi",
      "--secrets",
      "app",
      "--secrets",
      "clash",
      "--json",
      "--",
      "true",
    ]);
    expect(r.code).toBe(125);
    expect(r.json.error.code).toBe("secret_sets_conflict");
    expect(env.calls("ssh")).toEqual([]);
    expect(keychainReads()).toEqual([]);
    expectNoLeak(r);
    const plain = await env.run([
      "exec",
      "pi",
      "--secrets",
      "app",
      "--secrets",
      "clash",
      "--",
      "true",
    ]);
    expect(plain.code).toBe(125);
    expect(plain.stderr).toContain("both define API_KEY");
    expectNoLeak(plain);
  });
});
