import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
});
afterEach(async () => {
  // A job still running is ended with its session, so nothing outlives the test.
  for (const s of fakeSessions()) {
    await env.run(["close", "pi", "--session", s.name.toLowerCase(), "--yes", "--json"]);
  }
  env.cleanup();
});

interface FakeSession {
  name: string;
  windows?: { name: string; pid: number }[];
}
const fakeSessions = (): FakeSession[] => {
  const file = join(env.fakeDir, "remote", "me@pi", "tmux.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).sessions : [];
};
const jobDir = (id: string) => join(env.remoteHome("me@pi"), ".fleet", "jobs", id);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const run = (label: string, argv: string[], extra: string[] = []) =>
  env.run(["run", "pi", "--session", label, ...extra, "--json", "--", ...argv]);
const wait = (label: string, extra: string[] = []) =>
  env.run(["wait", "pi", "--session", label, ...extra, "--json"], { timeoutMs: 30_000 });
const sh = (script: string) => ["sh", "-c", script];

describe("run then wait on a tmux host", () => {
  test("run returns at once; wait returns the status 0 and the last lines", async () => {
    const r = await run("build", sh("echo one; echo two; echo three"));
    expect(r.code).toBe(0);
    expect(r.json.data).toEqual({
      host: "pi",
      backend: "tmux",
      sessionId: "build",
      label: "build",
      created: true,
      argv: sh("echo one; echo two; echo three"),
      cwd: null,
    });
    const w = await wait("build", ["--lines", "2"]);
    expect(w.code).toBe(0);
    expect(w.json.data).toMatchObject({
      host: "pi",
      backend: "tmux",
      sessionId: "build",
      label: "build",
      exitCode: 0,
      lines: 2,
      text: "two\nthree",
    });
    expect(w.json.data.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(Date.parse(w.json.data.endedAt)).toBeGreaterThanOrEqual(
      Date.parse(w.json.data.startedAt),
    );
  });

  test("a non-zero status is wait's exit status, in JSON and for a human", async () => {
    expect((await run("build", sh("echo failing >&2; exit 3"))).code).toBe(0);
    const w = await wait("build");
    expect(w.code).toBe(3);
    expect(w.json).toMatchObject({ ok: true, data: { exitCode: 3, text: "failing" } });
    const human = await env.run(["wait", "pi", "--session", "build"]);
    expect(human.code).toBe(3);
    expect(human.stdout).toBe("failing\n");
    expect(human.stderr).toContain("Job in tmux session build (build) on pi exited 3 after");
  });

  test("the program runs through the login shell, in --cwd, in a session run created", async () => {
    const home = env.remoteHome("me@pi");
    Bun.spawnSync(["mkdir", "-p", join(home, "src", "app")]);
    await Bun.write(join(home, ".fleet-test-profile"), "export FROM_PROFILE=yes\n");
    const r = await run("build", sh('pwd; echo "$FROM_PROFILE"'), ["--cwd", "src/app"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ created: true, cwd: "src/app" });
    const w = await wait("build");
    expect(w.json.data.text).toBe(`${join(home, "src", "app")}\nyes`);
  });

  test("a missing --cwd exits 2 and starts nothing", async () => {
    await env.run(["open", "pi", "--session", "build", "--json"]);
    const r = await run("build", ["touch", "started"], ["--cwd", "nowhere"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("remote_cwd_missing");
    expect(fakeSessions()[0]?.windows).toBeUndefined();
  });

  test("the job shows in the session while it runs, so fleet read sees it", async () => {
    expect((await run("build", sh("echo working; sleep 3"))).code).toBe(0);
    let text = "";
    for (let i = 0; i < 20 && !text.includes("working"); i++) {
      await Bun.sleep(100);
      text = (await env.run(["read", "pi", "--session", "build", "--json"])).json.data.text;
    }
    expect(text).toBe("working");
  });

  test("the human line names the backend and the wait command", async () => {
    const r = await env.run(["run", "pi", "--session", "build", "--", "true"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      "Started true in tmux session build (build) on pi, created.\nWait for it with: fleet wait pi --session build\n",
    );
  });
});

describe("wait", () => {
  test("a job that already ended answers at once, again and again", async () => {
    expect((await run("build", sh("echo done; exit 4"))).code).toBe(0);
    expect((await wait("build")).code).toBe(4);
    const again = await wait("build", ["--timeout", "0"]);
    expect(again.code).toBe(4);
    expect(again.json.data).toMatchObject({ exitCode: 4, text: "done" });
  });

  test("a session that never had a job exits 3 with no_job", async () => {
    await env.run(["open", "pi", "--session", "build", "--json"]);
    const w = await wait("build");
    expect(w.code).toBe(3);
    expect(w.json.error.code).toBe("no_job");
    expect(w.json.error.details.remedy).toContain("fleet run pi --session build");
  });

  test("an unknown session exits 3 with unknown_session", async () => {
    const w = await wait("build");
    expect(w.code).toBe(3);
    expect(w.json.error.code).toBe("unknown_session");
  });

  test("--timeout ends the wait with a retryable job_wait_timeout; the job runs on", async () => {
    expect((await run("build", sh("sleep 3; echo late; exit 5"))).code).toBe(0);
    const w = await wait("build", ["--timeout", "1"]);
    expect(w.code).toBe(6);
    expect(w.json.error).toMatchObject({ code: "job_wait_timeout", retryable: true });
    expect(w.json.error.details.remedy).toContain("fleet wait pi --session build");
    const later = await wait("build");
    expect(later.code).toBe(5);
    expect(later.json.data.text).toBe("late");
  }, 15_000);

  test("the job keeps running and records its result when the connection drops", async () => {
    expect((await run("build", sh("sleep 3; echo survived; exit 7"))).code).toBe(0);
    const waiting = env.spawn(["wait", "pi", "--session", "build", "--json"]);
    await Bun.sleep(700);
    waiting.kill("SIGINT");
    expect(await waiting.exited).toBe(130);
    const pid = fakeSessions()[0]?.windows?.[0]?.pid as number;
    expect(alive(pid)).toBe(true);
    const later = await wait("build");
    expect(later.code).toBe(7);
    expect(later.json.data.text).toBe("survived");
  }, 15_000);

  test("--lines and --timeout take whole numbers", async () => {
    for (const extra of [
      ["--lines", "0"],
      ["--timeout", "-1"],
      ["--timeout", "soon"],
    ]) {
      const w = await wait("build", extra);
      expect(w.code).toBe(2);
      expect(w.json.error.code).toBe("invalid_usage");
    }
  });
});

describe("one job per session", () => {
  test("a second run while one runs exits 4 and starts nothing", async () => {
    expect((await run("build", ["sleep", "5"])).code).toBe(0);
    const second = await run("build", ["touch", "second"]);
    expect(second.code).toBe(4);
    expect(second.json.error.code).toBe("job_running");
    expect(second.json.error.details.remedy).toContain("fleet wait pi --session build");
    expect(second.json.error.details.remedy).toContain("fleet close pi --session build");
    expect(fakeSessions()[0]?.windows).toHaveLength(1);
    expect(existsSync(join(env.remoteHome("me@pi"), "second"))).toBe(false);
  });

  test("a run after the job ended replaces its result", async () => {
    expect((await run("build", sh("exit 1"))).code).toBe(0);
    expect((await wait("build")).code).toBe(1);
    expect((await run("build", sh("echo again"))).code).toBe(0);
    const w = await wait("build");
    expect(w.json.data).toMatchObject({ exitCode: 0, text: "again" });
  });

  test("close ends a running job with its session, and its record with it", async () => {
    expect((await run("build", ["sleep", "30"])).code).toBe(0);
    const pid = fakeSessions()[0]?.windows?.[0]?.pid as number;
    expect(alive(pid)).toBe(true);
    const c = await env.run(["close", "pi", "--session", "build", "--yes", "--json"]);
    expect(c.code).toBe(0);
    for (let i = 0; i < 20 && alive(pid); i++) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
    expect(existsSync(jobDir("build"))).toBe(false);
    await env.run(["open", "pi", "--session", "build", "--json"]);
    expect((await wait("build")).json.error.code).toBe("no_job");
  });
});

describe("arguments and secrets", () => {
  const ARGS = [
    "two words",
    "it's",
    '"double"',
    "$HOME",
    "`id`",
    "$(whoami)",
    "line one\nline two",
    "ünïcödé ✓",
    "",
    "-n",
  ];

  test("arguments with spaces, quotes, $, newlines and Unicode arrive unchanged", async () => {
    const r = await run("args", [
      "sh",
      "-c",
      'for a in "$@"; do printf "[%s]\\n" "$a"; done',
      "sh",
      ...ARGS,
    ]);
    expect(r.code).toBe(0);
    const w = await wait("args");
    expect(w.code).toBe(0);
    expect(w.json.data.text).toBe(ARGS.map((a) => `[${a}]`).join("\n"));
    for (const call of env.calls()) expect(call.argv.join(" ")).not.toContain("whoami");
  });

  test("--secrets reach the job in a session run creates, and no value leaks", async () => {
    const SECRET = 'SYNTH-9c1e it\'s "quoted" $HOME';
    const set = await env.run(["secrets", "set", "app", "API_KEY"], { stdin: `${SECRET}\n` });
    expect(set.code).toBe(0);
    env.clearCalls();
    // The job prints the value without its dashes, so the marker never shows in its output.
    const r = await run("build", sh(`printf '%s\\n' "$API_KEY" | tr -d -`), ["--secrets", "app"]);
    expect(r.code).toBe(0);
    expect(r.json.data.secrets).toEqual({ sets: ["app"], names: ["API_KEY"], delivered: true });
    const w = await wait("build");
    expect(w.json.data).toMatchObject({ exitCode: 0, text: SECRET.replaceAll("-", "") });
    for (const call of env.calls()) {
      expect(JSON.stringify(call.argv)).not.toContain("SYNTH-9c1e");
      expect(call.command ?? "").not.toContain("SYNTH-9c1e");
    }
    for (const name of readdirSync(jobDir("build"))) {
      expect(readFileSync(join(jobDir("build"), name), "utf8")).not.toContain("SYNTH-9c1e");
    }
  });

  test("--secrets on an existing session are not sent, as with open", async () => {
    const set = await env.run(["secrets", "set", "app", "API_KEY"], { stdin: "SYNTH-x\n" });
    expect(set.code).toBe(0);
    await env.run(["open", "pi", "--session", "build", "--json"]);
    const r = await run("build", ["true"], ["--secrets", "app"]);
    expect(r.code).toBe(0);
    expect(r.json.data.secrets).toEqual({
      sets: ["app"],
      names: ["API_KEY"],
      delivered: false,
      reason: "session_exists",
    });
  });
});

describe("run and wait on a Rex host", () => {
  const REX = "studio";
  beforeEach(async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
    // The fake server "studio" runs its blocks in the world of the fake SSH host me@rx.
    env.scenario("rex", { servers: { [REX]: { host: "me@rx" } } });
    const add = await env.run([
      "add",
      "rx",
      "--ssh",
      "me@rx",
      "--sessions",
      "rex",
      "--rex-host",
      REX,
    ]);
    expect(add.code).toBe(0);
  });
  afterEach(async () => {
    env.scenario("rex", { servers: { [REX]: { host: "me@rx" } } });
    for (const s of await rexSessions()) {
      await env.run(["close", "rx", "--session", s.label, "--yes", "--json"]);
    }
  });

  const rexSessions = async (): Promise<{ label: string; sessionId: string }[]> =>
    (await env.run(["sessions", "rx", "--json"])).json?.data?.sessions ?? [];
  const rexRun = (label: string, argv: string[], extra: string[] = []) =>
    env.run(["run", "rx", "--session", label, ...extra, "--json", "--", ...argv]);
  const rexWait = (label: string, extra: string[] = []) =>
    env.run(["wait", "rx", "--session", label, ...extra, "--json"], { timeoutMs: 30_000 });
  const rexJobDir = (id: string) => join(env.remoteHome("me@rx"), ".fleet", "jobs", id);
  const rexRuns = () => env.calls("rex").filter((c) => c.argv[2] === "run");
  const jobPid = (id: string) => Number(readFileSync(join(rexJobDir(id), "pid"), "utf8"));

  test("run returns at once through rex run; wait returns the status 0 and the last lines", async () => {
    const r = await rexRun("build", sh("echo one; echo two; echo three"));
    expect(r.code).toBe(0);
    const id = r.json.data.sessionId;
    expect(id).toMatch(/^session:[0-9a-f-]+$/);
    expect(r.json.data).toEqual({
      host: "rx",
      backend: "rex",
      sessionId: id,
      label: "build",
      created: true,
      argv: sh("echo one; echo two; echo three"),
      cwd: null,
    });
    expect(rexRuns().map((c) => c.argv)).toEqual([
      [
        "-S",
        REX,
        "run",
        "-s",
        id,
        "--label",
        "run",
        "--json",
        "--",
        "/bin/sh",
        join(rexJobDir(id), "run"),
      ],
    ]);
    const w = await rexWait("build", ["--lines", "2"]);
    expect(w.code).toBe(0);
    expect(w.json.data).toMatchObject({
      host: "rx",
      backend: "rex",
      sessionId: id,
      label: "build",
      exitCode: 0,
      lines: 2,
      text: "two\nthree",
    });
    expect(w.json.data.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(Date.parse(w.json.data.endedAt)).toBeGreaterThanOrEqual(
      Date.parse(w.json.data.startedAt),
    );
  });

  test("a non-zero status is wait's exit status, in JSON and for a human", async () => {
    expect((await rexRun("build", sh("echo failing >&2; exit 3"))).code).toBe(0);
    const w = await rexWait("build");
    expect(w.code).toBe(3);
    expect(w.json).toMatchObject({
      ok: true,
      data: { backend: "rex", exitCode: 3, text: "failing" },
    });
    const human = await env.run(["wait", "rx", "--session", "build"]);
    expect(human.code).toBe(3);
    expect(human.stdout).toBe("failing\n");
    expect(human.stderr).toMatch(
      /Job in rex session build \(session:[0-9a-f-]+\) on rx exited 3 after/,
    );
  });

  test("the human line of run names Rex and the wait command", async () => {
    const r = await env.run(["run", "rx", "--session", "build", "--", "true"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(
      /^Started true in rex session build \(session:[0-9a-f-]+\) on rx, created\.\nWait for it with: fleet wait rx --session build\n$/,
    );
  });

  test("the program runs through the login shell, in --cwd, in a session run created", async () => {
    const home = env.remoteHome("me@rx");
    Bun.spawnSync(["mkdir", "-p", join(home, "src", "app")]);
    await Bun.write(join(home, ".fleet-test-profile"), "export FROM_PROFILE=yes\n");
    const r = await rexRun("build", sh('pwd; echo "$FROM_PROFILE"'), ["--cwd", "src/app"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ created: true, cwd: "src/app" });
    expect(rexRuns()[0]?.argv.slice(5, 7)).toEqual(["-c", join(home, "src", "app")]);
    const w = await rexWait("build");
    expect(w.json.data.text).toBe(`${join(home, "src", "app")}\nyes`);
  });

  test("a missing --cwd exits 2 and starts nothing", async () => {
    await env.run(["open", "rx", "--session", "build", "--json"]);
    const r = await rexRun("build", ["touch", "started"], ["--cwd", "nowhere"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("remote_cwd_missing");
    expect(rexRuns()).toEqual([]);
  });

  test("the job shows in the session while it runs, so fleet read sees it", async () => {
    expect((await rexRun("build", sh("echo working; sleep 3"))).code).toBe(0);
    let text = "";
    for (let i = 0; i < 20 && !text.includes("working"); i++) {
      await Bun.sleep(100);
      text = (await env.run(["read", "rx", "--session", "build", "--json"])).json.data.text;
    }
    expect(text).toBe("working");
  });

  test("a job that already ended answers at once, again and again", async () => {
    expect((await rexRun("build", sh("echo done; exit 4"))).code).toBe(0);
    expect((await rexWait("build")).code).toBe(4);
    const again = await rexWait("build", ["--timeout", "0"]);
    expect(again.code).toBe(4);
    expect(again.json.data).toMatchObject({ exitCode: 4, text: "done" });
  });

  test("a session that never had a job exits 3 with no_job; an unknown session with unknown_session", async () => {
    const unknown = await rexWait("build");
    expect(unknown.code).toBe(3);
    expect(unknown.json.error.code).toBe("unknown_session");
    await env.run(["open", "rx", "--session", "build", "--json"]);
    const w = await rexWait("build");
    expect(w.code).toBe(3);
    expect(w.json.error.code).toBe("no_job");
    expect(w.json.error.message).toContain("rex session build on rx");
    expect(w.json.error.details.remedy).toContain("fleet run rx --session build");
  });

  test("--timeout ends the wait with a retryable job_wait_timeout; the job runs on", async () => {
    expect((await rexRun("build", sh("sleep 3; echo late; exit 5"))).code).toBe(0);
    const w = await rexWait("build", ["--timeout", "1"]);
    expect(w.code).toBe(6);
    expect(w.json.error).toMatchObject({ code: "job_wait_timeout", retryable: true });
    expect(w.json.error.details.remedy).toContain("fleet wait rx --session build");
    const later = await rexWait("build");
    expect(later.code).toBe(5);
    expect(later.json.data.text).toBe("late");
  }, 15_000);

  test("the job keeps running and records its result when the connection drops", async () => {
    const r = await rexRun("build", sh("sleep 3; echo survived; exit 7"));
    expect(r.code).toBe(0);
    const waiting = env.spawn(["wait", "rx", "--session", "build", "--json"]);
    await Bun.sleep(700);
    waiting.kill("SIGINT");
    expect(await waiting.exited).toBe(130);
    expect(alive(jobPid(r.json.data.sessionId))).toBe(true);
    const later = await rexWait("build");
    expect(later.code).toBe(7);
    expect(later.json.data.text).toBe("survived");
  }, 15_000);

  test("a second run while one runs exits 4 with job_running and starts nothing", async () => {
    expect((await rexRun("build", ["sleep", "5"])).code).toBe(0);
    const second = await rexRun("build", ["touch", "second"]);
    expect(second.code).toBe(4);
    expect(second.json.error.code).toBe("job_running");
    expect(second.json.error.message).toContain("rex session build");
    expect(second.json.error.details.remedy).toContain("fleet wait rx --session build");
    expect(second.json.error.details.remedy).toContain("fleet close rx --session build");
    expect(rexRuns()).toHaveLength(1);
    expect(existsSync(join(env.remoteHome("me@rx"), "second"))).toBe(false);
  });

  test("a run after the job ended replaces its result", async () => {
    expect((await rexRun("build", sh("exit 1"))).code).toBe(0);
    expect((await rexWait("build")).code).toBe(1);
    const r = await rexRun("build", sh("echo again"));
    expect(r.code).toBe(0);
    expect(r.json.data.created).toBe(false);
    expect((await rexWait("build")).json.data).toMatchObject({ exitCode: 0, text: "again" });
  });

  test("close ends a running job with its session, and its record with it", async () => {
    const r = await rexRun("build", ["sleep", "30"]);
    expect(r.code).toBe(0);
    const id = r.json.data.sessionId;
    const pid = jobPid(id);
    expect(alive(pid)).toBe(true);
    const c = await env.run(["close", "rx", "--session", "build", "--yes", "--json"]);
    expect(c.code).toBe(0);
    for (let i = 0; i < 20 && alive(pid); i++) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
    expect(existsSync(rexJobDir(id))).toBe(false);
    await env.run(["open", "rx", "--session", "build", "--json"]);
    expect((await rexWait("build")).json.error.code).toBe("no_job");
  });

  test("a job whose session was ended outside Fleet exits 1 with job_lost", async () => {
    const r = await rexRun("build", ["sleep", "30"]);
    const id = r.json.data.sessionId;
    const pid = jobPid(id);
    process.kill(-pid, "SIGKILL");
    for (let i = 0; i < 20 && alive(pid); i++) await Bun.sleep(50);
    const w = await rexWait("build");
    expect(w.code).toBe(1);
    expect(w.json.error.code).toBe("job_lost");
  });

  test("arguments arrive unchanged and never enter rex's argument list", async () => {
    const args = [
      "two words",
      "it's",
      '"double"',
      "$HOME",
      "$(whoami)",
      "line one\nline two",
      "",
      "-S",
      "-n",
    ];
    const r = await rexRun("args", [
      "sh",
      "-c",
      'for a in "$@"; do printf "[%s]\\n" "$a"; done',
      "sh",
      ...args,
    ]);
    expect(r.code).toBe(0);
    const w = await rexWait("args");
    expect(w.code).toBe(0);
    expect(w.json.data.text).toBe(args.map((a) => `[${a}]`).join("\n"));
    for (const call of env.calls()) expect(call.argv.join(" ")).not.toContain("whoami");
  });

  test("--secrets is refused as open --secrets is, before any remote call", async () => {
    const set = await env.run(["secrets", "set", "app", "API_KEY"], { stdin: "SYNTH-x\n" });
    expect(set.code).toBe(0);
    env.clearCalls();
    const r = await rexRun("build", ["true"], ["--secrets", "app"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("secrets_unsupported_backend");
    const open = await env.run(["open", "rx", "--session", "build", "--secrets", "app", "--json"]);
    expect(open.json.error.code).toBe(r.json.error.code);
    expect(env.calls("rex")).toEqual([]);
    expect(env.calls("ssh")).toEqual([]);
  });

  test("a server without the method rex run needs exits 7 with rex_feature_missing and creates nothing", async () => {
    env.scenario("rex", { servers: { [REX]: { host: "me@rx", missing: ["session.new_window"] } } });
    env.clearCalls();
    const r = await rexRun("build", ["true"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("rex_feature_missing");
    expect(r.json.error.message).toContain("session.new_window");
    expect(r.json.error.details.remedy).toContain("rex server install ssh://me@rx");
    expect(env.calls("rex").map((c) => c.argv[2])).toEqual(["api"]);
    expect(env.calls("ssh")).toEqual([]);
    expect(await rexSessions()).toEqual([]);
  });

  test("a server without session.list makes wait exit 7 with rex_feature_missing", async () => {
    env.scenario("rex", { servers: { [REX]: { host: "me@rx", missing: ["session.list"] } } });
    const w = await rexWait("build");
    expect(w.code).toBe(7);
    expect(w.json.error.code).toBe("rex_feature_missing");
  });

  test("a rex run that fails leaves no record, so wait reports no_job", async () => {
    const opened = await env.run(["open", "rx", "--session", "build", "--json"]);
    env.scenario("rex", {
      servers: { [REX]: { host: "me@rx" } },
      rules: [{ args: ["run"], exit: 1, stderr: "Error: could not create the window\n" }],
    });
    const r = await rexRun("build", ["true"]);
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("rex_failed");
    expect(existsSync(rexJobDir(opened.json.data.sessionId))).toBe(false);
    expect((await rexWait("build")).json.error.code).toBe("no_job");
  });
});
