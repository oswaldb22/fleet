import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(async () => {
  env = new FleetEnv();
  expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
});
afterEach(() => env.cleanup());

const open = async (label: string, host = "pi") =>
  expect((await env.run(["open", host, "--session", label, "--json"])).code).toBe(0);

/** Labels fleet sessions reports for a host. */
const labels = async (host = "pi"): Promise<string[]> => {
  const r = await env.run(["sessions", host, "--json"]);
  expect(r.code).toBe(0);
  return r.json.data.sessions.map((s: { label: string }) => s.label);
};

/** Create a tmux session directly on the fake host, outside Fleet. */
const tmuxNew = (name: string, destination = "me@pi") =>
  Bun.spawnSync([join(env.binDir, "ssh"), destination, `tmux new-session -d -s '${name}'`], {
    env: env.env(),
  });

describe("close --json", () => {
  test("ends the session and leaves the others, work-2 included", async () => {
    await open("work");
    await open("work-2");
    await open("other");
    env.clearCalls();
    const r = await env.run(["close", "pi", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toEqual({
      host: "pi",
      backend: "tmux",
      sessionId: "work",
      label: "work",
      closed: true,
    });
    expect(await labels()).toEqual(["work-2", "other"]);
    const kill = env.calls("tmux").find((c) => c.argv[0] === "kill-session");
    expect(kill?.argv).toEqual(["kill-session", "-t", "=work"]);
  });

  test("the label matches ignoring case and the result carries the backend's ID", async () => {
    tmuxNew("Work");
    const r = await env.run(["close", "pi", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ sessionId: "Work", label: "Work", closed: true });
    expect(await labels()).toEqual([]);
  });

  test("two matches exit 4 with session_ambiguous and end neither", async () => {
    tmuxNew("Work");
    tmuxNew("WORK");
    const r = await env.run(["close", "pi", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("session_ambiguous");
    expect(r.json.error.details.sessionIds).toEqual(["Work", "WORK"]);
    expect(await labels()).toEqual(["Work", "WORK"]);
  });

  test("an unknown label exits 3 with unknown_session", async () => {
    await open("work-2");
    const r = await env.run(["close", "pi", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("unknown_session");
    expect(await labels()).toEqual(["work-2"]);
  });

  test("a missing --session exits 2 and there is no default label", async () => {
    await open("main");
    const r = await env.run(["close", "pi", "--yes", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("invalid_usage");
    expect(await labels()).toEqual(["main"]);
  });

  test("without --yes, --json and --non-interactive exit 4 and the session stays", async () => {
    await open("work");
    const r = await env.run(["close", "pi", "--session", "work", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("confirmation_required");
    const n = await env.run(["close", "pi", "--session", "work", "--non-interactive"]);
    expect(n.code).toBe(4);
    expect(n.stderr).toContain("--yes");
    expect(await labels()).toEqual(["work"]);
  });

  test("an unknown host exits 3; an unreachable host exits 6", async () => {
    const ghost = await env.run(["close", "ghost", "--session", "work", "--yes", "--json"]);
    expect(ghost.code).toBe(3);
    expect(ghost.json.error.code).toBe("unknown_host");
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    const r = await env.run(["close", "pi", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("host_unreachable");
  });
});

describe("close in a terminal", () => {
  test("asks, and y ends the session", async () => {
    await open("work");
    const r = await env.runInTerminal(["close", "pi", "--session", "work"], { stdin: "y\n" });
    expect(r.stdout).toContain("End session work on pi? [y/N]");
    expect(r.stdout).toContain("Ended tmux session work (work) on pi.");
    expect(r.code).toBe(0);
    expect(await labels()).toEqual([]);
  });

  test("any other answer exits 4 and the session stays", async () => {
    await open("work");
    const r = await env.runInTerminal(["close", "pi", "--session", "work"], { stdin: "n\n" });
    expect(r.code).toBe(4);
    expect(r.stdout).toContain("was not confirmed; nothing changed");
    expect(await labels()).toEqual(["work"]);
  });

  test("--yes does not ask", async () => {
    await open("work");
    const r = await env.runInTerminal(["close", "pi", "--session", "work", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("[y/N]");
    expect(r.stdout).toContain("Ended tmux session work (work) on pi.");
  });
});

describe("close on a Rex host", () => {
  const REX = "studio";
  beforeEach(async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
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

  /** Create a Rex session directly on the fake server, outside Fleet. */
  const rexNew = (label: string) =>
    Bun.spawnSync([join(env.binDir, "rex"), "-S", REX, "new", label, "--json"], {
      env: env.env(),
    });
  const kills = () => env.calls("rex").filter((c) => c.argv.includes("kill"));

  test("--yes ends the session by its ID, names Rex, and leaves the others, work-2 included", async () => {
    await open("work", "rx");
    await open("work-2", "rx");
    await open("other", "rx");
    env.clearCalls();
    const r = await env.run(["close", "rx", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ host: "rx", backend: "rex", label: "work", closed: true });
    expect(r.json.data.sessionId).toMatch(/^session:[0-9a-f-]+$/);
    expect(kills().map((c) => c.argv)).toEqual([["-S", REX, "kill", r.json.data.sessionId]]);
    expect(await labels("rx")).toEqual(["work-2", "other"]);
  });

  test("the label matches ignoring case", async () => {
    rexNew("Work");
    const r = await env.run(["close", "rx", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({ backend: "rex", label: "Work", closed: true });
    expect(await labels("rx")).toEqual([]);
  });

  test("two matches exit 4 with session_ambiguous and end neither", async () => {
    rexNew("Work");
    rexNew("WORK");
    const r = await env.run(["close", "rx", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("session_ambiguous");
    expect(r.json.error.details.sessionIds).toHaveLength(2);
    expect(kills()).toEqual([]);
    expect(await labels("rx")).toEqual(["Work", "WORK"]);
  });

  test("an unknown label exits 3 with unknown_session", async () => {
    await open("work-2", "rx");
    const r = await env.run(["close", "rx", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("unknown_session");
    expect(kills()).toEqual([]);
    expect(await labels("rx")).toEqual(["work-2"]);
  });

  test("without --yes, --json and --non-interactive exit 4 and the session stays", async () => {
    await open("work", "rx");
    const r = await env.run(["close", "rx", "--session", "work", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("confirmation_required");
    const n = await env.run(["close", "rx", "--session", "work", "--non-interactive"]);
    expect(n.code).toBe(4);
    expect(n.stderr).toContain("--yes");
    expect(kills()).toEqual([]);
    expect(await labels("rx")).toEqual(["work"]);
  });

  test("in a terminal it asks, and y ends the session", async () => {
    await open("work", "rx");
    const r = await env.runInTerminal(["close", "rx", "--session", "work"], { stdin: "y\n" });
    expect(r.stdout).toContain("End session work on rx? [y/N]");
    expect(r.stdout).toMatch(/Ended rex session work \(session:[0-9a-f-]+\) on rx\./);
    expect(r.code).toBe(0);
    expect(await labels("rx")).toEqual([]);
  });

  test("a server without session.destroy exits 7 with rex_feature_missing before asking", async () => {
    await open("work", "rx");
    env.scenario("rex", { servers: { [REX]: { missing: ["session.destroy"] } } });
    env.clearCalls();
    const r = await env.run(["close", "rx", "--session", "work", "--yes", "--json"]);
    expect(r.code).toBe(7);
    expect(r.json.error.code).toBe("rex_feature_missing");
    expect(r.json.error.message).toContain("session.destroy");
    expect(r.json.error.details.remedy).toContain("rex server install ssh://me@rx");
    const asked = await env.runInTerminal(["close", "rx", "--session", "work"]);
    expect(asked.code).toBe(7);
    expect(asked.stdout).not.toContain("[y/N]");
    expect(kills()).toEqual([]);
    expect(await labels("rx")).toEqual(["work"]);
  });
});
