import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

const REX = "studio";
const TRICKY = `-rf it's "$HOME" \`id\` $(whoami) \\n *
second line`;

interface Fixture {
  name: "tmux" | "rex";
  add: string[];
  sent(env: FleetEnv, label: string): unknown[];
  enter: string;
  ctrlC: string;
  screen(env: FleetEnv, label: string, text: string): void;
}

const json = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { sessions: [] };
  }
};

const fixtures: Fixture[] = [
  {
    name: "tmux",
    add: ["add", "pi", "--ssh", "me@pi", "--sessions", "tmux"],
    sent: (env, label) =>
      json(join(env.fakeDir, "remote", "me@pi", "tmux.json")).sessions.find(
        (s: any) => s.name === label,
      )?.sent ?? [],
    enter: "Enter",
    ctrlC: "C-c",
    screen: (env, label, text) => env.scenario("tmux", { screens: { [label]: text } }),
  },
  {
    name: "rex",
    add: ["add", "pi", "--ssh", "me@pi", "--sessions", "rex", "--rex-host", REX],
    sent: (env, label) =>
      json(join(env.fakeDir, "rex", `${REX}.json`)).sessions.find((s: any) => s.label === label)
        ?.sent ?? [],
    enter: "enter",
    ctrlC: "ctrl+c",
    screen: (env, label, text) =>
      env.scenario("rex", { servers: { [REX]: { screens: { [label]: text } } } }),
  },
];

for (const backend of fixtures) {
  describe(`send and read on a ${backend.name} host`, () => {
    let env: FleetEnv;
    let sessionId: string;
    beforeEach(async () => {
      env = new FleetEnv();
      env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
      expect((await env.run(backend.add)).code).toBe(0);
      const open = await env.run(["open", "pi", "--session", "work", "--json"]);
      expect(open.code).toBe(0);
      sessionId = open.json.data.sessionId;
      env.clearCalls();
    });
    afterEach(() => env.cleanup());

    test("send types the text, then Enter, and names the backend", async () => {
      const r = await env.run(["send", "pi", "--session", "work", "make test", "--json"]);
      expect(r.code).toBe(0);
      expect(r.json.data).toEqual({
        host: "pi",
        backend: backend.name,
        sessionId,
        label: "work",
        sent: "text",
      });
      expect(backend.sent(env, "work")).toEqual([{ text: "make test" }, { key: backend.enter }]);
    });

    test("--no-enter types the text alone; the human line names the backend", async () => {
      const r = await env.run(["send", "pi", "--session", "work", "ls", "--no-enter"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(`Sent text to ${backend.name} session work (${sessionId}) on pi.\n`);
      expect(backend.sent(env, "work")).toEqual([{ text: "ls" }]);
    });

    test("--key sends one key", async () => {
      const r = await env.run(["send", "pi", "--session", "work", "--key", "ctrl-c", "--json"]);
      expect(r.code).toBe(0);
      expect(r.json.data.sent).toBe("ctrl-c");
      expect(backend.sent(env, "work")).toEqual([{ key: backend.ctrlC }]);
    });

    test("text with quotes, $, backticks, a leading dash and a newline arrives unchanged", async () => {
      const r = await env.run(["send", "pi", "--session", "work", "--json", "--", TRICKY]);
      expect(r.code).toBe(0);
      expect(backend.sent(env, "work")).toEqual([{ text: TRICKY }, { key: backend.enter }]);
      for (const call of env.calls(backend.name === "tmux" ? "ssh" : "rex")) {
        expect(call.argv.join(" ")).not.toContain("whoami");
      }
    });

    test("TEXT of - reads stdin", async () => {
      const r = await env.run(["send", "pi", "--session", "work", "-", "--json"], {
        stdin: TRICKY,
      });
      expect(r.code).toBe(0);
      expect(backend.sent(env, "work")).toEqual([{ text: TRICKY }, { key: backend.enter }]);
    });

    test("TEXT and --key together, an unknown key, or neither exit 2 and send nothing", async () => {
      const both = await env.run([
        "send",
        "pi",
        "--session",
        "work",
        "hi",
        "--key",
        "enter",
        "--json",
      ]);
      expect(both.code).toBe(2);
      expect(both.json.error.code).toBe("invalid_usage");
      const bad = await env.run(["send", "pi", "--session", "work", "--key", "f13", "--json"]);
      expect(bad.code).toBe(2);
      expect(bad.json.error.details.remedy).toContain("ctrl-c");
      const none = await env.run(["send", "pi", "--session", "work", "--json"]);
      expect(none.code).toBe(2);
      expect(backend.sent(env, "work")).toEqual([]);
    });

    test("read returns the last 200 lines by default, wrapped lines joined, blank tail dropped", async () => {
      const long = "x".repeat(150);
      const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
      lines[298] = long;
      backend.screen(env, "work", [...lines, "", "", ""].join("\n"));
      const r = await env.run(["read", "pi", "--session", "work", "--json"]);
      expect(r.code).toBe(0);
      expect(r.json.data).toMatchObject({
        host: "pi",
        backend: backend.name,
        sessionId,
        label: "work",
        lines: 200,
      });
      expect(r.json.data.text).toBe(lines.slice(100).join("\n"));
    });

    test("read --lines N prints N lines; the identity goes to stderr", async () => {
      backend.screen(env, "work", "a\nb\nc\nd\n\n");
      const r = await env.run(["read", "pi", "--session", "work", "--lines", "2"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("c\nd\n");
      expect(r.stderr).toContain(`${backend.name} session work (${sessionId}) on pi`);
      const zero = await env.run(["read", "pi", "--session", "work", "--lines", "0", "--json"]);
      expect(zero.code).toBe(2);
    });

    test("read shows what send typed", async () => {
      await env.run(["send", "pi", "--session", "work", "echo hi"]);
      const r = await env.run(["read", "pi", "--session", "work", "--json"]);
      expect(r.json.data.text).toBe("echo hi");
    });

    test("an unknown host or session fails as close does", async () => {
      for (const cmd of [
        ["send", "ghost", "--session", "work", "hi"],
        ["read", "ghost", "--session", "work"],
      ]) {
        const r = await env.run([...cmd, "--json"]);
        expect(r.code).toBe(3);
        expect(r.json.error.code).toBe("unknown_host");
      }
      for (const cmd of [
        ["send", "pi", "--session", "nope", "hi"],
        ["read", "pi", "--session", "nope"],
      ]) {
        const r = await env.run([...cmd, "--json"]);
        expect(r.code).toBe(3);
        expect(r.json.error.code).toBe("unknown_session");
        expect(r.json.error.details.backend).toBe(backend.name);
      }
      for (const cmd of [
        ["send", "pi", "hi"],
        ["read", "pi"],
      ]) {
        const r = await env.run([...cmd, "--json"]);
        expect(r.code).toBe(2);
        expect(r.json.error.code).toBe("invalid_usage");
      }
    });
  });
}

describe("send on a tmux host", () => {
  let env: FleetEnv;
  beforeEach(async () => {
    env = new FleetEnv();
    expect((await env.run(["add", "pi", "--ssh", "me@pi"])).code).toBe(0);
  });
  afterEach(() => env.cleanup());

  test("uses send-keys -l with an exact target and capture-pane -p -J", async () => {
    await env.run(["open", "pi", "--session", "work", "--json"]);
    await env.run(["open", "pi", "--session", "work-2", "--json"]);
    env.clearCalls();
    await env.run(["send", "pi", "--session", "work", "hi", "--json"]);
    await env.run(["read", "pi", "--session", "work", "--lines", "50", "--json"]);
    const tmux = env.calls("tmux").map((c) => c.argv);
    expect(tmux).toContainEqual(["send-keys", "-t", "=work:", "-l", "--", "hi"]);
    expect(tmux).toContainEqual(["send-keys", "-t", "=work:", "Enter"]);
    expect(tmux).toContainEqual(["capture-pane", "-p", "-J", "-t", "=work:", "-S", "-50"]);
    const ssh = env.calls("ssh").find((c) => c.stdin === "hi");
    expect(ssh?.command).not.toContain("hi'");
  });

  test("two sessions matching the label exit 4", async () => {
    for (const name of ["Work", "WORK"]) {
      Bun.spawnSync([join(env.binDir, "ssh"), "me@pi", `tmux new-session -d -s '${name}'`], {
        env: env.env(),
      });
    }
    const r = await env.run(["send", "pi", "--session", "work", "hi", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("session_ambiguous");
  });
});

describe("send on a Rex host", () => {
  test("uses rex send on stdin, send-key and capture --trim with the session ID", async () => {
    const env = new FleetEnv();
    try {
      env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
      await env.run(["add", "rx", "--ssh", "me@rx", "--sessions", "rex", "--rex-host", REX]);
      const id = (await env.run(["open", "rx", "--session", "work", "--json"])).json.data.sessionId;
      env.clearCalls();
      await env.run(["send", "rx", "--session", "work", "hi", "--json"]);
      await env.run(["read", "rx", "--session", "work", "--json"]);
      const rex = env.calls("rex");
      expect(rex.map((c) => c.argv)).toContainEqual(["-S", REX, "send", "-s", id]);
      expect(rex.find((c) => c.argv[2] === "send")?.stdin).toBe("hi");
      expect(rex.map((c) => c.argv)).toContainEqual(["-S", REX, "send-key", "-s", id, "enter"]);
      expect(rex.map((c) => c.argv)).toContainEqual([
        "-S",
        REX,
        "capture",
        "-s",
        id,
        "--trim",
        "--unwrap",
      ]);
    } finally {
      env.cleanup();
    }
  });
});
