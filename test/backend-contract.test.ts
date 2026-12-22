/** One capability matrix for every session backend: tmux and Rex are held to the same contract. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

const REX_SELECTOR = "studio";

interface BackendFixture {
  name: "tmux" | "rex";
  add: string[];
  /** Create a session outside Fleet. */
  createOutside(env: FleetEnv, label: string): void;
  /** Labels of the sessions the fake backend holds. */
  labels(env: FleetEnv): string[];
  /** Directory a session was created in. */
  cwdOf(env: FleetEnv, label: string): string | undefined;
}

const read = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { sessions: [] };
  }
};

const fixtures: BackendFixture[] = [
  {
    name: "tmux",
    add: ["add", "pi", "--ssh", "me@pi"],
    createOutside: (env, label) =>
      Bun.spawnSync([join(env.binDir, "ssh"), "me@pi", `tmux new-session -d -s '${label}'`], {
        env: env.env(),
      }),
    labels: (env) =>
      read(join(env.fakeDir, "remote", "me@pi", "tmux.json")).sessions.map((s: any) => s.name),
    cwdOf: (env, label) =>
      read(join(env.fakeDir, "remote", "me@pi", "tmux.json")).sessions.find(
        (s: any) => s.name === label,
      )?.path,
  },
  {
    name: "rex",
    add: ["add", "pi", "--ssh", "me@pi", "--sessions", "rex", "--rex-host", REX_SELECTOR],
    createOutside: (env, label) =>
      Bun.spawnSync([join(env.binDir, "rex"), "-S", REX_SELECTOR, "new", label, "--json"], {
        env: env.env(),
      }),
    labels: (env) =>
      read(join(env.fakeDir, "rex", `${REX_SELECTOR}.json`)).sessions.map((s: any) => s.label),
    cwdOf: (env, label) =>
      read(join(env.fakeDir, "rex", `${REX_SELECTOR}.json`)).sessions.find(
        (s: any) => s.label === label,
      )?.cwd,
  },
];

for (const backend of fixtures) {
  describe(`${backend.name} backend contract`, () => {
    let env: FleetEnv;
    beforeEach(async () => {
      env = new FleetEnv();
      env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
      const sessions = backend.name === "tmux" ? ["--sessions", "tmux"] : [];
      expect((await env.run([...backend.add, ...sessions])).code).toBe(0);
    });
    afterEach(() => env.cleanup());

    test("ensure creates once, then returns the same ID", async () => {
      const a = await env.run(["open", "pi", "--session", "review", "--json"]);
      expect(a.code).toBe(0);
      expect(a.json.data).toMatchObject({ backend: backend.name, label: "review", created: true });
      const b = await env.run(["open", "pi", "--session", "review", "--json"]);
      expect(b.json.data).toMatchObject({ created: false, sessionId: a.json.data.sessionId });
      expect(backend.labels(env)).toEqual(["review"]);
    });

    test("the default label is main", async () => {
      const r = await env.run(["open", "pi", "--json"]);
      expect(r.json.data.label).toBe("main");
    });

    test("--cwd applies at creation; a missing directory exits 2 and creates nothing", async () => {
      const missing = await env.run([
        "open",
        "pi",
        "--session",
        "w",
        "--cwd",
        "/no/such",
        "--json",
      ]);
      expect(missing.code).toBe(2);
      expect(backend.labels(env)).toEqual([]);
      const dir = join(env.remoteHome("me@pi"), "proj");
      mkdirSync(dir);
      expect(
        (await env.run(["open", "pi", "--session", "w", "--cwd", "proj", "--json"])).code,
      ).toBe(0);
      expect(backend.cwdOf(env, "w")).toBe(dir);
      const again = await env.run(["open", "pi", "--session", "w", "--cwd", "/no/such", "--json"]);
      expect(again.json.data.created).toBe(false);
    });

    test("labels match ignoring case, never by prefix, and two matches exit 4 with both IDs", async () => {
      backend.createOutside(env, "review-2");
      backend.createOutside(env, "Review");
      const one = await env.run(["open", "pi", "--session", "review", "--json"]);
      expect(one.json.data).toMatchObject({ label: "Review", created: false });
      backend.createOutside(env, "REVIEW");
      const r = await env.run(["open", "pi", "--session", "review", "--json"]);
      expect(r.code).toBe(4);
      expect(r.json.error.details.sessionIds).toHaveLength(2);
    });

    test("ten concurrent opens of one new label create exactly one session", async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => env.run(["open", "pi", "--session", "burst", "--json"])),
      );
      expect(results.map((r) => r.code)).toEqual(Array(10).fill(0));
      expect(new Set(results.map((r) => r.json.data.sessionId)).size).toBe(1);
      expect(backend.labels(env)).toEqual(["burst"]);
    }, 60_000);

    test("sessions lists host, backend, ID, label and state", async () => {
      await env.run(["open", "pi", "--session", "a", "--json"]);
      const r = await env.run(["sessions", "--json"]);
      expect(r.json.data.sessions).toHaveLength(1);
      expect(r.json.data.sessions[0]).toMatchObject({
        host: "pi",
        backend: backend.name,
        label: "a",
      });
      expect(typeof r.json.data.sessions[0].sessionId).toBe("string");
      expect(typeof r.json.data.sessions[0].state).toBe("string");
    });
  });
}
