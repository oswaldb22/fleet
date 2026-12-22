import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  env.clearCalls();
});
afterEach(() => env.cleanup());

/** Sessions the fake tmux holds for a destination. */
const tmuxState = (destination = "me@pi"): { name: string; path: string }[] => {
  try {
    return JSON.parse(readFileSync(join(env.fakeDir, "remote", destination, "tmux.json"), "utf8"))
      .sessions;
  } catch {
    return [];
  }
};

/** Create a tmux session directly on the fake host, outside Fleet. */
const tmuxNew = (name: string, destination = "me@pi") =>
  Bun.spawnSync([join(env.binDir, "ssh"), destination, `tmux new-session -d -s '${name}'`], {
    env: env.env(),
  });

describe("open --json", () => {
  test("creates the session once, then reuses it", async () => {
    const first = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(first.code).toBe(0);
    expect(first.json.data).toEqual({
      host: "pi",
      backend: "tmux",
      sessionId: "review",
      label: "review",
      created: true,
      presentation: "none",
      attach: ["ssh", "-t", "me@pi", "tmux", "attach-session", "-t", "=review"],
      sshTarget: "me@pi",
    });
    const second = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(second.json.data).toMatchObject({ created: false, sessionId: "review" });
    expect(tmuxState().map((s) => s.name)).toEqual(["review"]);
    // JSON mode never presents.
    expect(env.calls("ssh").some((c) => c.tty)).toBe(false);
  });

  test("the default label is main", async () => {
    const r = await env.run(["open", "pi", "--json"]);
    expect(r.json.data).toMatchObject({ label: "main", sessionId: "main", created: true });
  });

  test("--cwd sets a new session's directory and is ignored for an existing one", async () => {
    const proj = join(env.remoteHome("me@pi"), "proj");
    mkdirSync(proj);
    const r = await env.run(["open", "pi", "--session", "work", "--cwd", "proj", "--json"]);
    expect(r.code).toBe(0);
    expect(tmuxState()[0]?.path).toBe(proj);
    const again = await env.run(["open", "pi", "--session", "work", "--cwd", "/nope", "--json"]);
    expect(again.code).toBe(0);
    expect(again.json.data.created).toBe(false);
  });

  test("a missing --cwd for a new session exits 2 and creates nothing", async () => {
    const r = await env.run(["open", "pi", "--session", "work", "--cwd", "/no/such", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("remote_cwd_missing");
    expect(tmuxState()).toEqual([]);
  });

  test("review-2 is not matched by review", async () => {
    tmuxNew("review-2");
    const r = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(r.json.data).toMatchObject({ sessionId: "review", created: true });
    expect(tmuxState().map((s) => s.name)).toEqual(["review-2", "review"]);
  });

  test("a label matches ignoring case, and two matches are a conflict listing both", async () => {
    tmuxNew("Review");
    const one = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(one.json.data).toMatchObject({ sessionId: "Review", created: false });
    tmuxNew("REVIEW");
    const r = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("session_ambiguous");
    expect(r.json.error.details.sessionIds).toEqual(["Review", "REVIEW"]);
  });

  test("ten concurrent opens of one new label leave one session with one ID", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => env.run(["open", "pi", "--session", "burst", "--json"])),
    );
    expect(results.map((r) => r.code)).toEqual(Array(10).fill(0));
    expect(new Set(results.map((r) => r.json.data.sessionId))).toEqual(new Set(["burst"]));
    expect(results.filter((r) => r.json.data.created)).toHaveLength(1);
    expect(tmuxState().map((s) => s.name)).toEqual(["burst"]);
  }, 60_000);

  test("the attach argv, run by hand, attaches to that session", async () => {
    const r = await env.run(["open", "pi", "--session", "review", "--json"]);
    const attach = r.json.data.attach as string[];
    const child = Bun.spawnSync([join(env.binDir, "ssh"), ...attach.slice(1)], {
      env: env.env(),
    });
    expect(child.stdout.toString()).toBe("[fake tmux attached to review]\n");
  });

  test("invalid labels exit 2; unknown hosts exit 3 and suggest add", async () => {
    expect((await env.run(["open", "pi", "--session", "Bad_Label"])).code).toBe(2);
    const r = await env.run(["open", "ghost", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.details.remedy).toContain("fleet add ghost");
  });

  test("an approval prompt exits 5 with ssh_approval_required", async () => {
    env.scenario("ssh", { hosts: { "*": "check" } });
    const r = await env.run(["open", "pi", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("ssh_approval_required");
  });
});

describe("open in a terminal", () => {
  test("attaches in the current terminal through ssh -t", async () => {
    const r = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Created tmux session review (review) on pi");
    expect(r.stdout).toContain("[fake tmux attached to review]");
    const attach = env.calls("ssh").find((c) => c.tty);
    expect(attach?.argv).toEqual(["-t", "me@pi", "tmux", "attach-session", "-t", "=review"]);
  });

  test("with no name and no terminal, open exits 2", async () => {
    const r = await env.run(["open"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("needs NAME");
  });

  test("with no name in a terminal, a picker offers the hosts", async () => {
    await env.run(["add", "other", "--ssh", "me@other"]);
    const r = await env.runInTerminal(["open"], { stdin: "2\n" });
    expect(r.stdout).toContain("1) other (tmux)");
    expect(r.stdout).toContain("2) pi (tmux)");
    expect(r.stdout).toContain("[fake tmux attached to main]");
    expect(r.code).toBe(0);
  });
});

describe("fleet sessions", () => {
  test("lists sessions across hosts and shows an unreachable host as unknown", async () => {
    await env.run(["add", "down", "--ssh", "me@down"]);
    await env.run(["open", "pi", "--session", "a", "--json"]);
    await env.run(["open", "pi", "--session", "b", "--json"]);
    env.scenario("ssh", { hosts: { "me@down": "unreachable" } });
    const r = await env.run(["sessions", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.sessions).toEqual([
      {
        host: "down",
        backend: "tmux",
        sessionId: null,
        label: null,
        state: "unknown",
        reason: "Cannot reach me@down over SSH.",
        reasonCode: "host_unreachable",
      },
      { host: "pi", backend: "tmux", sessionId: "a", label: "a", state: "detached" },
      { host: "pi", backend: "tmux", sessionId: "b", label: "b", state: "detached" },
    ]);
    const text = await env.run(["sessions"]);
    expect(text.stdout).toMatch(/pi\s+tmux\s+a\s+a\s+detached/);
    expect(text.stdout).toContain("unknown: Cannot reach");
  });

  test("a host with no tmux server has no sessions", async () => {
    const r = await env.run(["sessions", "pi", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data.sessions).toEqual([]);
  });

  test("a targeted listing of an unreachable host fails", async () => {
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    const r = await env.run(["sessions", "pi", "--json"]);
    expect(r.code).toBe(6);
  });
});
