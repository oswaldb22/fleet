import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { FAKE_PROGRAMS, FleetEnv, REPO } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const SECRET = "synthetic-init-token-7f3a9c";
const PERMISSIONS = "Contents read and write, Pull requests read and write, Issues read";
const SKILL = readFileSync(join(REPO, "skills", "fleet", "SKILL.md"), "utf8");
const STEPS = ["account", "preset", "defaults", "hosts", "tailscale_key", "secrets", "skill"];
const OFFERS: Record<string, string> = {
  account: "Set up an AWS account now? [Y/n] ",
  preset: "Set up a preset now? [Y/n] ",
  defaults: "Set the defaults now? [Y/n] ",
  hosts: "Add a host now? [Y/n] ",
  tailscale_key: "Record a Tailscale key file now? [Y/n] ",
  secrets: "Store a token in a secret set now? [Y/n] ",
  skill: "Install the agent skill for Claude now? [Y/n] ",
};

type Turn = [after: string, text: string];
const answer = (after: string, text = ""): Turn => [after, `${text}\n`];
const declineAllExcept = (acted: Record<string, Turn[]>): Turn[] =>
  STEPS.flatMap((id) => acted[id] ?? [answer(OFFERS[id] as string, "n")]);

const ACCOUNT: Turn[] = [
  answer(OFFERS.account as string),
  answer("Number [1]: ", "1"),
  answer("Fleet alias for this account [work-dev]: ", "work"),
];
const PRESET: Turn[] = [
  answer(OFFERS.preset as string, "y"),
  answer("Preset name (for example browser): ", "browser"),
  answer("AWS region: ", "eu-west-3"),
  answer("Instance type [t4g.small]: "),
  answer("Image (AMI ID) [ami-0a1b2c3d4e5f60718]: "),
  answer("  2. Type it myself\r\nNumber [1]: "),
  answer("  2. Type it myself\r\nNumber [1]: "),
  answer("Root volume size in GiB [50]: "),
  answer("SSH user [ubuntu]: "),
  answer("SSH public key file [~/.ssh/id_ed25519.pub]: "),
  answer("Setup script (optional, empty for none): "),
];
const DEFAULTS: Turn[] = [
  answer(OFFERS.defaults as string),
  answer("Session backend, tmux or rex [tmux]: "),
  answer("Number [1]: "),
];
const HOSTS: Turn[] = [
  answer(OFFERS.hosts as string),
  answer("Host name in Fleet (for example home-pi): ", "home-pi"),
  answer("SSH target, as USER@HOST: ", "me@pi"),
  answer("Add another host? [y/N] "),
];
const KEY: Turn[] = [
  answer(OFFERS.tailscale_key as string),
  answer("Path of the Tailscale auth key file: ", "~/ts.key"),
];
const secretTurns = (name: string, value = SECRET): Turn[] => [
  answer(OFFERS.secrets as string),
  answer("Secret set name (for example work): ", "work"),
  answer("Variable name [GH_TOKEN]: ", name),
  ["(not shown): ", `${value}\r`],
];
const SKILL_TURNS: Turn[] = [answer(OFFERS.skill as string)];
const EVERYTHING: Turn[] = [
  ...ACCOUNT,
  ...PRESET,
  ...DEFAULTS,
  ...HOSTS,
  ...KEY,
  ...secretTurns(""),
  ...SKILL_TURNS,
];

async function init(typed: Turn[] = []) {
  const r = await env.runInTerminal(["init"], { typed, timeoutMs: 60_000 });
  return { ...r, text: r.stdout.replaceAll("\r\n", "\n") };
}

async function states(): Promise<Record<string, string>> {
  const r = await env.run(["init", "--json"]);
  expect(r.code).toBe(0);
  return Object.fromEntries(
    r.json.data.steps.map((s: { id: string; state: string }) => [s.id, s.state]),
  );
}

function writeKeyFile(mode = 0o600) {
  const file = join(env.home, "ts.key");
  writeFileSync(file, "tskey-auth-kFLEETTESTkey-0123456789abcdefSECRET\n");
  chmodSync(file, mode);
  return file;
}

function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path] = `${statSync(path).mtimeMs} ${readFileSync(path, "utf8")}`;
    }
  };
  walk(env.configDir);
  walk(env.home);
  return out;
}

const keychain = () =>
  JSON.parse(readFileSync(join(env.fakeDir, "keychain.json"), "utf8")) as {
    items: Record<string, string>;
  };
const installedSkill = () => join(env.home, ".claude", "skills", "fleet", "SKILL.md");
const lastChecklist = (text: string) => text.slice(text.lastIndexOf("Fleet setup"));

describe("fleet init at a terminal", () => {
  test("typed answers take every step from missing to done, then a rerun asks nothing", async () => {
    writeKeyFile();
    const r = await init(EVERYTHING);
    expect(r.code).toBe(0);

    expect(r.text.indexOf("Fleet setup")).toBeLessThan(r.text.indexOf(OFFERS.account as string));
    expect(r.text).toMatch(/✗ Account\s+none/);
    const final = lastChecklist(r.text);
    expect(final).not.toContain("✗");
    expect(final).toMatch(/✓ Account\s+work \(default\)/);
    expect(final).toMatch(/✓ Preset\s+browser/);
    expect(final).toMatch(
      /✓ Defaults\s+sessions tmux, preset browser, tailscale_auth_key_file ~\/ts.key/,
    );
    expect(final).toMatch(/✓ Hosts\s+1 bound/);
    expect(final).toMatch(/✓ Tailscale key\s+~\/ts.key/);
    expect(final).toMatch(/✓ Secrets\s+work \(GH_TOKEN\)/);
    expect(final).toMatch(/✓ Agent skill\s+installed in /);
    expect(final).toContain("Ready: no required step is missing.");
    expect(Object.values(await states()).every((s) => s === "done")).toBe(true);

    const list = await env.run(["account", "list", "--json"]);
    expect(list.json.data.accounts).toMatchObject([{ alias: "work", profile: "work-dev" }]);
    const preset = await env.run(["preset", "show", "browser", "--json"]);
    expect(preset.json.data.aws).toMatchObject({
      region: "eu-west-3",
      image: "ami-0a1b2c3d4e5f60718",
      subnet: "subnet-0123456789abcdef0",
      security_group: "sg-0123456789abcdef0",
      disk_gib: 50,
    });
    expect(r.text).toContain("  1. subnet-0123456789abcdef0  fleet-private, eu-west-3a, vpc-");
    expect(readFileSync(join(env.configDir, "config.toml"), "utf8")).toBe(
      'schema_version = 1\n\n[defaults]\nsessions = "tmux"\npreset = "browser"\ntailscale_auth_key_file = "~/ts.key"\n',
    );
    expect(readFileSync(installedSkill(), "utf8")).toBe(SKILL);
    expect(existsSync(join(env.configDir, "state", "locks", "config.lock"))).toBe(false);

    expect(keychain().items["fleet/work\tGH_TOKEN"]).toBe(SECRET);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).not.toContain("tskey-auth");
    for (const [file, content] of Object.entries(snapshot())) {
      if (content.includes(SECRET)) throw new Error(`${file} holds the secret value`);
    }
    expect(r.text).toContain(PERMISSIONS);

    const before = snapshot();
    const again = await init();
    expect(again.code).toBe(0);
    expect(again.text).not.toContain("[Y/n]");
    expect(again.text.match(/Fleet setup/g)?.length).toBe(1);
    expect(again.text).toContain("Ready: no required step is missing.");
    expect(snapshot()).toEqual(before);
  }, 90_000);

  test("n leaves a step missing, changes nothing for it, and the run continues", async () => {
    const all = await init(declineAllExcept({}));
    expect(all.code).toBe(0);
    for (const offer of Object.values(OFFERS)) expect(all.text).toContain(offer);
    expect(existsSync(env.configDir)).toBe(false);
    expect(existsSync(installedSkill())).toBe(false);
    expect(lastChecklist(all.text)).toContain("Not ready: 5 required steps are missing.");

    const one = await init(declineAllExcept({ hosts: HOSTS }));
    expect(one.code).toBe(0);
    expect(one.text).toContain("Added home-pi (me@pi, sessions: tmux)");
    expect(await states()).toMatchObject({
      account: "missing",
      preset: "missing",
      defaults: "missing",
      hosts: "done",
      tailscale_key: "missing",
      secrets: "missing",
      skill: "missing",
    });
    expect(readdirSync(env.configDir).sort()).toEqual(["hosts.toml", "state"]);

    const next = await init(declineAllExcept({}).filter(([after]) => after !== OFFERS.hosts));
    expect(next.text).toContain(OFFERS.account as string);
    expect(next.text).not.toContain(OFFERS.hosts as string);
  }, 60_000);

  test("--json and --non-interactive never prompt and change no file, even at a terminal", async () => {
    await init(declineAllExcept({ hosts: HOSTS }));
    const before = snapshot();
    for (const flag of ["--json", "--non-interactive"]) {
      const r = await env.runInTerminal(["init", flag]);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("[Y/n]");
      expect(r.stdout).toContain(flag === "--json" ? '"ready":false' : "Not ready");
    }
    const piped = await env.run(["init"], { stdin: "y\ny\ny\n" });
    expect(piped.code).toBe(0);
    expect(piped.stdout + piped.stderr).not.toContain("[Y/n]");
    expect(snapshot()).toEqual(before);
  }, 60_000);

  test("the GH_TOKEN permissions are printed for that name only", async () => {
    const other = await init(declineAllExcept({ secrets: secretTurns("NPM_TOKEN") }));
    expect(other.code).toBe(0);
    expect(other.text).toContain("Secret sets: none");
    expect(other.text).toContain("Stored NPM_TOKEN in set work (keychain://fleet/work/NPM_TOKEN).");
    expect(other.text).not.toContain("Contents read and write");
    expect(other.text).not.toContain(SECRET);
    expect(keychain().items["fleet/work\tNPM_TOKEN"]).toBe(SECRET);
    expect((await states()).secrets).toBe("done");

    env.cleanup();
    env = new FleetEnv();
    const gh = await init(declineAllExcept({ secrets: secretTurns("GH_TOKEN") }));
    expect(gh.text).toContain(PERMISSIONS);
    expect(gh.text.indexOf(PERMISSIONS)).toBeLessThan(gh.text.indexOf("(not shown)"));
  }, 60_000);

  test("a differing installed skill is replaced only after a yes", async () => {
    mkdirSync(join(env.home, ".claude", "skills", "fleet"), { recursive: true });
    writeFileSync(installedSkill(), "an older copy\n");
    const json = await env.run(["init", "--json"]);
    const step = json.json.data.steps.find((s: { id: string }) => s.id === "skill");
    expect(step).toMatchObject({ state: "missing" });
    expect(step.observed).toContain("differs from this version's skill");

    const replace = "differs from this version's skill. Replace it? [Y/n] ";
    const kept = await init(declineAllExcept({ skill: [answer(replace, "n")] }));
    expect(kept.code).toBe(0);
    expect(readFileSync(installedSkill(), "utf8")).toBe("an older copy\n");

    const replaced = await init(declineAllExcept({ skill: [answer(replace, "y")] }));
    expect(replaced.text).toContain(`Replaced the Fleet skill in ${dirname(installedSkill())}`);
    expect(readFileSync(installedSkill(), "utf8")).toBe(SKILL);
    expect((await states()).skill).toBe("done");
  }, 60_000);

  test("a skill missing one of its pages differs", async () => {
    await init(declineAllExcept({ skill: [answer(OFFERS.skill as string, "y")] }));
    expect((await states()).skill).toBe("done");
    for (const page of ["worker.md", "many-sessions.md"]) {
      expect(readFileSync(join(dirname(installedSkill()), page), "utf8")).toBe(
        readFileSync(join(REPO, "skills", "fleet", page), "utf8"),
      );
    }
    rmSync(join(dirname(installedSkill()), "worker.md"));
    expect((await states()).skill).toBe("missing");
  }, 60_000);

  test("an expired AWS login is reported with its remedy and the run continues", async () => {
    env.scenario("aws", { profiles: { "work-dev": { expired: "login" } } });
    const account: Turn[] = [
      answer(OFFERS.account as string),
      answer("Number [1]: "),
      answer("Fleet alias for this account [work-dev]: "),
    ];
    const r = await init(declineAllExcept({ account }));
    expect(r.code).toBe(0);
    expect(r.text).toContain("The AWS login for profile work-dev has expired.");
    expect(r.text).toContain("Log in again: aws login --profile work-dev");
    expect(r.text.indexOf("has expired")).toBeLessThan(r.text.indexOf(OFFERS.preset as string));
    expect(r.text).toContain(OFFERS.skill as string);
  }, 60_000);

  test("a step that fails reports its error and remedy, and the next step is offered", async () => {
    env.scenario("ssh", { hosts: { "*": "unreachable" } });
    writeKeyFile(0o644);
    const hosts = HOSTS.slice(0, 3);
    const r = await init(declineAllExcept({ hosts, tailscale_key: KEY }));
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/fleet: .*me@pi/);
    expect(r.text).toContain("Continuing with the next step.");
    expect(r.text).toContain("warning: ~/ts.key is readable by others. Run chmod 600 ~/ts.key.");
    expect(await states()).toMatchObject({ hosts: "missing", tailscale_key: "done" });
    expect(r.stdout).not.toContain("tskey-auth");

    env.cleanup();
    env = new FleetEnv();
    const absent = await init(declineAllExcept({ tailscale_key: KEY }));
    expect(absent.text).toContain("fleet: ~/ts.key does not exist.");
    expect(absent.text).toContain("Nothing was recorded.");
    expect(absent.text).toContain(OFFERS.secrets as string);
    expect(existsSync(join(env.configDir, "config.toml"))).toBe(false);
  }, 60_000);

  test("no AWS profile on this Mac is a failing account step, not the end of the run", async () => {
    env.scenario("aws", { configured: [] });
    const r = await init(declineAllExcept({ account: [answer(OFFERS.account as string)] }));
    expect(r.code).toBe(0);
    expect(r.text).toContain("fleet: No AWS profile was found on this Mac.");
    expect(r.text).toContain("aws configure sso");
    expect(r.text).toContain(OFFERS.preset as string);
  }, 60_000);

  test("without ssh the run stops at tools and offers nothing", async () => {
    env.cleanup();
    env = new FleetEnv(FAKE_PROGRAMS.filter((p) => p !== "ssh"));
    const r = await init();
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/✗ Local tools\s+ssh missing/);
    expect(r.text).not.toContain("[Y/n]");
    expect(existsSync(env.configDir)).toBe(false);
  });

  test("input that ends mid-run leaves the remaining steps as they are", async () => {
    const r = await env.runInTerminal(["init"], { stdin: "n\n\u0004" });
    expect(r.code).toBe(0);
    expect(existsSync(env.configDir)).toBe(false);
  });
});
