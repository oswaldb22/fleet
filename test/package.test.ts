/** Packaging smoke test: compile the binary and run it, not the source. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { FleetEnv, REPO } from "./harness";

let env: FleetEnv;
let bin: string;

beforeAll(() => {
  env = new FleetEnv();
  bin = join(env.root, "fleet-compiled");
  const build = Bun.spawnSync(
    [process.execPath, "build", join(REPO, "src/main.ts"), "--compile", "--outfile", bin],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}, 120_000);
afterAll(() => env.cleanup());

test("the compiled binary prints its version from another directory", async () => {
  const r = await env.run(["--version"], { bin, cwd: env.root });
  expect(r).toMatchObject({ code: 0, stdout: `fleet ${pkg.version}\n` });
});

test("the compiled binary starts ssh, tmux, rex and aws", async () => {
  const r = await env.run(["doctor", "--json"], { bin });
  expect(r.code).toBe(0);
  expect(r.json.data.tools.every((t: { version: string | null }) => t.version)).toBe(true);
  expect(
    env
      .calls()
      .map((c) => c.program)
      .sort(),
  ).toEqual(["aws", "rex", "ssh", "tmux"]);
});

test("the compiled binary fails in the contract's JSON shape", async () => {
  const r = await env.run(["nope", "--json"], { bin });
  expect(r.code).toBe(2);
  expect(r.json).toMatchObject({ schemaVersion: 1, ok: false, error: { code: "invalid_usage" } });
});

test("the compiled binary carries the skill file and installs it without the checkout", async () => {
  const offers = ["AWS account", "preset", "defaults", "host", "Tailscale key file", "token"];
  const r = await env.runInTerminal(["init"], {
    bin,
    cwd: env.root,
    typed: [
      ...offers.map((o): [string, string] => [
        `${o}${o === "token" ? " in a secret set" : ""} now? [Y/n] `,
        "n\n",
      ]),
      ["Install the agent skill for Claude now? [Y/n] ", "y\n"],
    ],
    timeoutMs: 60_000,
  });
  expect(r.code).toBe(0);
  const installed = join(env.home, ".claude", "skills", "fleet");
  expect(r.stdout).toContain(`Installed the Fleet skill in ${installed}`);
  for (const name of ["SKILL.md", "worker.md", "many-sessions.md"]) {
    expect(readFileSync(join(installed, name), "utf8")).toBe(
      readFileSync(join(REPO, "skills", "fleet", name), "utf8"),
    );
  }
  expect(r.stdout).toMatch(/✓ Agent skill\s+installed in /);
}, 60_000);

test("the skill's frontmatter is strict YAML: the description holds a colon, so it is quoted", () => {
  const lines = readFileSync(join(REPO, "skills", "fleet", "SKILL.md"), "utf8").split("\n");
  expect(lines[0]).toBe("---");
  expect(lines[1]).toBe("name: fleet");
  expect(lines[2]).toMatch(/^description: "[^"]+"$/);
  expect(lines[3]).toBe("---");
});
