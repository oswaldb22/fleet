import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
const APP = { id: "client:01aa", label: "macbook", kind: "app" };
const CLI = { id: "client:01bb", label: "cli", kind: "cli" };

const rexServer = (spec: Record<string, unknown>) =>
  env.scenario("rex", { servers: { studio: spec } });

beforeEach(async () => {
  env = new FleetEnv();
  env.scenario("ssh", { hosts: { "*": { tools: ["rex"] } } });
  const r = await env.run([
    "add",
    "pi",
    "--ssh",
    "me@pi",
    "--sessions",
    "rex",
    "--rex-host",
    "studio",
  ]);
  expect(r.code).toBe(0);
});
afterEach(() => env.cleanup());

describe("registration", () => {
  test("add records the Rex backend and label, and list shows rex", async () => {
    const hosts = Bun.TOML.parse(readFileSync(join(env.configDir, "hosts.toml"), "utf8")) as any;
    expect(hosts.hosts.pi).toMatchObject({ sessions: "rex", rex_host: "studio" });
    const list = await env.run(["list", "--json"]);
    expect(list.json.data.hosts[0].backend).toBe("rex");
  });

  test("without --rex-host the selector is an ssh:// address", async () => {
    await env.run(["add", "other", "--ssh", "me@other"]);
    const r = await env.run(["open", "other", "--json"]);
    expect(r.json.data.rexServer).toBe("ssh://me@other");
  });
});

describe("open --json", () => {
  test("returns the session:<uuid>, the selector and a fleet open attach", async () => {
    const r = await env.run(["open", "pi", "--session", "review", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      host: "pi",
      backend: "rex",
      label: "review",
      created: true,
      presentation: "none",
      rexServer: "studio",
      attach: ["fleet", "open", "pi", "--session", "review"],
      sshTarget: "me@pi",
    });
    expect(r.json.data.sessionId).toMatch(/^session:[0-9a-f-]{36}$/);
    // JSON mode never asks a client to do anything.
    expect(env.calls("rex").some((c) => c.argv.includes("do"))).toBe(false);
  });
});

describe("present", () => {
  test("with an app client connected, open asks it to select the session", async () => {
    rexServer({ clients: [CLI, APP] });
    const r = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Asked the Rex app (macbook) to show the session.");
    const select = env.calls("rex").find((c) => c.argv.includes("do"));
    expect(select?.argv.slice(0, 6)).toEqual([
      "-S",
      "studio",
      "-C",
      APP.id,
      "do",
      "session.select",
    ]);
    const state = JSON.parse(readFileSync(join(env.fakeDir, "rex", "studio.json"), "utf8"));
    expect(state.selected).toHaveLength(1);
    // The client is looked up on every call.
    await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(env.calls("rex").filter((c) => c.argv.includes("client")).length).toBe(2);
  });

  test("a client without info and a disconnected app are passed over", async () => {
    rexServer({
      clients: [{ id: "client:01cc" }, { ...APP, id: "client:01dd", state: "disconnected" }, APP],
    });
    const r = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Asked the Rex app (macbook) to show the session.");
    expect(env.calls("rex").find((c) => c.argv.includes("do"))?.argv[3]).toBe(APP.id);
  });

  test("with no app client, open prints manual steps and exits 0", async () => {
    rexServer({ clients: [CLI] });
    const r = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("No Rex app is connected to studio.");
    expect(r.stdout).toMatch(/choose session "review" \(session:[0-9a-f-]+\) on pi/);
  });

  test("a refused select (Remote Control off) is manual and exits 0", async () => {
    rexServer({ clients: [APP], refuse: true });
    const r = await env.runInTerminal(["open", "pi", "--session", "review"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Remote Control may be off");
    expect(r.stdout).toContain("To open it by hand");
  });
});

describe("features", () => {
  const cases: [string, string[]][] = [
    ["session.list", ["sessions", "pi", "--json"]],
    ["session.create", ["open", "pi", "--session", "x", "--json"]],
    ["session.destroy", ["close", "pi", "--session", "x", "--yes", "--json"]],
    ["session.new_window", ["run", "pi", "--session", "x", "--json", "--", "true"]],
  ];
  for (const [feature, args] of cases) {
    test(`without ${feature}, the dependent command exits 7 and doctor names it`, async () => {
      rexServer({ missing: [feature], clients: [APP] });
      const r = await env.run(args);
      expect(r.code).toBe(7);
      expect(r.json.error.code).toBe("rex_feature_missing");
      expect(r.json.error.message).toContain(feature);
      const d = await env.run(["doctor", "pi", "--json"]);
      expect(d.code).toBe(7);
      expect(d.json.error.message).toContain(feature);
      expect(d.json.error.details.remedy).toContain("rex server install ssh://me@pi");
    });
  }

  test("without client.list, interactive open exits 7 and doctor names it", async () => {
    rexServer({ missing: ["client.list"], clients: [APP] });
    const r = await env.runInTerminal(["open", "pi", "--session", "x"]);
    expect(r.code).toBe(7);
    expect(r.stdout).toContain("client.list");
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(7);
    expect(d.json.error.message).toContain("client.list");
  });

  test("doctor passes on a server with the server features, and names the app's action", async () => {
    rexServer({ clients: [CLI, APP] });
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(0);
    const backend = d.json.data.checks.find((c: any) => c.id === "backend");
    expect(backend.status).toBe("passed");
    expect(backend.observed).toContain(
      "session.create, session.list, client.list, session.destroy, session.new_window",
    );
    expect(backend.observed).toContain('Rex app "macbook" offers session.select');
  });

  test("doctor passes with no Rex app connected and says open will be manual", async () => {
    rexServer({ clients: [CLI] });
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(0);
    const backend = d.json.data.checks.find((c: any) => c.id === "backend");
    expect(backend.observed).toContain("no Rex app is connected");
  });

  test("doctor still passes when the app's actions cannot be read", async () => {
    env.scenario("rex", {
      servers: { studio: { clients: [APP] } },
      rules: [{ args: ["actions"], exit: 1, stderr: "Error: unknown command\n" }],
    });
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(0);
    const backend = d.json.data.checks.find((c: any) => c.id === "backend");
    expect(backend.status).toBe("passed");
    expect(backend.observed).toContain("actions could not be read");
  });

  test("doctor still passes when the app's actions are not JSON, and says so", async () => {
    env.scenario("rex", {
      servers: { studio: { clients: [APP] } },
      rules: [{ args: ["actions"], exit: 0, stdout: "NAME  TITLE\n" }],
    });
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(0);
    const backend = d.json.data.checks.find((c: any) => c.id === "backend");
    expect(backend.observed).toContain("actions could not be read");
    expect(backend.observed).toContain("other than JSON");
  });

  test("an app without session.select: open is manual and doctor says to update the app", async () => {
    rexServer({ clients: [{ ...APP, actions: ["session.new"] }] });
    const r = await env.runInTerminal(["open", "pi", "--session", "x"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('The Rex app (macbook) has no "Go to Session" action');
    expect(r.stdout).toContain("To open it by hand");
    const d = await env.run(["doctor", "pi", "--json"]);
    expect(d.code).toBe(0);
    const backend = d.json.data.checks.find((c: any) => c.id === "backend");
    expect(backend.observed).toContain('Rex app "macbook" lacks session.select');
  });
});

describe("rex exit codes", () => {
  const map: [number, number, string][] = [
    [1, 1, "rex_failed"],
    [2, 1, "rex_invalid_command"],
    [3, 3, "rex_target_not_found"],
    [4, 6, "rex_server_unreachable"],
  ];
  for (const [rexCode, fleetCode, code] of map) {
    test(`rex exit ${rexCode} → fleet exit ${fleetCode} (${code})`, async () => {
      env.scenario("rex", { rules: [{ args: ["ls"], exit: rexCode, stderr: "rex: boom\n" }] });
      const r = await env.run(["sessions", "pi", "--json"]);
      expect(r.code).toBe(fleetCode);
      expect(r.json.error.code).toBe(code);
      expect(r.json.error.details.rexExitCode).toBe(rexCode);
    });
  }
});

test("every rex call has an explicit -S and none installs, updates or restarts", async () => {
  rexServer({ clients: [APP] });
  await env.run(["open", "pi", "--session", "a", "--json"]);
  await env.run(["sessions", "--json"]);
  await env.run(["doctor", "pi", "--json"]);
  await env.runInTerminal(["open", "pi", "--session", "a"]);
  const calls = env.calls("rex");
  expect(calls.length).toBeGreaterThan(4);
  for (const call of calls) {
    expect(call.argv[0]).toBe("-S");
    expect(call.argv.join(" ")).not.toMatch(/\b(install|update|restart|upgrade|server|config)\b/);
  }
});
