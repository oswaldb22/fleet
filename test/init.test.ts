import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_PROGRAMS, FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const STEPS = [
  "tools",
  "account",
  "preset",
  "defaults",
  "hosts",
  "tailscale_key",
  "secrets",
  "skill",
];
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUserKeyUserKeyUserKeyUserKeyUserKeyUs me@mac";
const PRESET = `schema_version = 1
[aws]
region = "eu-west-3"
instance_type = "t4g.small"
image = "ami-0a1b2c3d4e5f60718"
subnet = "subnet-0123456789abcdef0"
security_group = "sg-0123456789abcdef0"
disk_gib = 50
ssh_user = "ubuntu"
ssh_public_key = "~/.ssh/id_ed25519.pub"
`;

const settingsFile = () => join(env.configDir, "config.toml");
function writeSettings(body: string) {
  mkdirSync(env.configDir, { recursive: true });
  writeFileSync(settingsFile(), body);
}
const defaults = (lines: string) => writeSettings(`schema_version = 1\n[defaults]\n${lines}\n`);

async function ok(args: string[], options: Parameters<FleetEnv["run"]>[1] = {}) {
  const r = await env.run(args, options);
  expect(r.code).toBe(0);
  return r;
}

async function addAccountAndPresets() {
  mkdirSync(join(env.home, ".ssh"), { recursive: true });
  writeFileSync(join(env.home, ".ssh", "id_ed25519.pub"), `${PUBKEY}\n`);
  writeFileSync(join(env.home, "p.toml"), PRESET);
  writeFileSync(join(env.home, "p2.toml"), PRESET.replace("disk_gib = 50", "disk_gib = 80"));
  await ok(["account", "add", "work", "--provider", "aws", "--profile", "work-dev"]);
  await ok(["preset", "create", "browser", "--from-file", join(env.home, "p.toml")]);
  await ok(["preset", "create", "bigger", "--from-file", join(env.home, "p2.toml")]);
}

const step = (r: { json: any }, id: string) =>
  r.json.data.steps.find((s: { id: string }) => s.id === id);

describe("fleet init", () => {
  test("an empty config directory: eight steps in order, not ready, no file created", async () => {
    const r = await ok(["init", "--json"]);
    expect(r.json.ok).toBe(true);
    expect(r.json.data.ready).toBe(false);
    expect(r.json.data.steps.map((s: { id: string }) => s.id)).toEqual(STEPS);
    for (const s of r.json.data.steps) {
      expect(Object.keys(s).sort()).toEqual([
        "command",
        "id",
        "observed",
        "optional",
        "state",
        "title",
      ]);
      expect(["done", "missing"]).toContain(s.state);
    }
    expect(
      r.json.data.steps.filter((s: { optional: boolean }) => s.optional).map((s: any) => s.id),
    ).toEqual(["secrets", "skill"]);
    expect(step(r, "tools").state).toBe("done");
    expect(step(r, "tools").observed).toContain("Tailscale running");
    expect(step(r, "tools").observed).toMatch(/^ssh \S+, tmux \S+, rex \S+, aws \S+, /);
    for (const id of STEPS.slice(1)) expect(step(r, id).state).toBe("missing");
    expect(step(r, "account").command).toContain("fleet account add");
    expect(step(r, "preset").command).toContain("fleet preset create");
    expect(step(r, "defaults").observed).toBe("no settings file");
    expect(step(r, "defaults").command).toContain(settingsFile());
    expect(step(r, "hosts").command).toContain("fleet add");
    expect(step(r, "tailscale_key").observed).toBe("no key file recorded");
    expect(step(r, "secrets").command).toContain("fleet secrets set");
    expect(step(r, "skill")).toMatchObject({
      observed: "not installed",
      command: "fleet init at a terminal",
    });
    expect(existsSync(env.configDir)).toBe(false);

    const human = await ok(["init"]);
    expect(human.stdout).toContain("Fleet setup");
    expect(human.stdout).toMatch(/✓ Local tools\s+ssh /);
    expect(human.stdout).toMatch(/✗ Account\s+none\n\s+fleet account add/);
    expect(human.stdout).toMatch(/✗ Secrets\s+no secret set \(optional\)/);
    expect(human.stdout).toMatch(/✗ Agent skill\s+not installed \(optional\)/);
    expect(human.stdout).toContain("Not ready: 5 required steps are missing.");
    expect(existsSync(env.configDir)).toBe(false);
  });

  test("each step reads done after its command, and ready turns true", async () => {
    await addAccountAndPresets();
    let r = await ok(["init", "--json"]);
    expect(step(r, "account")).toMatchObject({ state: "done", observed: "work (default)" });
    expect(step(r, "preset")).toMatchObject({ state: "done", observed: "bigger, browser" });
    expect(step(r, "hosts").state).toBe("missing");
    expect(r.json.data.ready).toBe(false);

    await ok(["add", "home-pi", "--ssh", "me@pi"]);
    r = await ok(["init", "--json"]);
    expect(step(r, "hosts")).toMatchObject({ state: "done", observed: "1 bound" });
    expect(step(r, "defaults").state).toBe("missing");

    const keyFile = join(env.home, "ts.key");
    writeFileSync(keyFile, "tskey-auth-kFLEETTESTkey-0123456789abcdefSECRET\n", { mode: 0o600 });
    defaults('sessions = "tmux"\npreset = "browser"\ntailscale_auth_key_file = "~/ts.key"');
    const before = readdirSync(env.configDir).sort();
    r = await ok(["init", "--json"]);
    expect(step(r, "defaults")).toMatchObject({
      state: "done",
      observed: "sessions tmux, preset browser, tailscale_auth_key_file ~/ts.key",
    });
    expect(step(r, "tailscale_key")).toMatchObject({ state: "done", observed: "~/ts.key" });
    expect(step(r, "secrets").state).toBe("missing");
    expect(step(r, "skill").state).toBe("missing");
    expect(r.json.data.ready).toBe(true);
    expect(r.stdout).not.toContain("tskey-auth");
    expect(readdirSync(env.configDir).sort()).toEqual(before);

    const human = await ok(["init", "--non-interactive"]);
    expect(human.stdout).toContain("Ready: no required step is missing.");

    await ok(["secrets", "set", "work", "GH_TOKEN"], { stdin: "synthetic-token-value\n" });
    r = await ok(["init", "--json"]);
    expect(step(r, "secrets")).toMatchObject({ state: "done", observed: "work (GH_TOKEN)" });
    expect(r.stdout).not.toContain("synthetic-token-value");
  });

  test("the Tailscale key file is never read: an unreadable file still reports the step", async () => {
    const keyFile = join(env.home, "ts.key");
    writeFileSync(keyFile, "tskey-auth-kFLEETTESTkey-0123456789abcdefSECRET\n");
    chmodSync(keyFile, 0o000);
    defaults(`tailscale_auth_key_file = "${keyFile}"`);
    let r = await ok(["init", "--json"]);
    expect(step(r, "tailscale_key")).toMatchObject({ state: "done", observed: keyFile });

    chmodSync(keyFile, 0o644);
    r = await ok(["init", "--json"]);
    expect(step(r, "tailscale_key")).toMatchObject({
      state: "done",
      observed: `${keyFile}, readable by others`,
      command: `chmod 600 ${keyFile}`,
    });

    defaults('tailscale_auth_key_file = "~/absent.key"');
    r = await ok(["init", "--json"]);
    expect(step(r, "tailscale_key")).toMatchObject({
      state: "missing",
      observed: "~/absent.key does not exist",
    });
  });

  test("tools is missing without ssh, and says when Tailscale is not connected", async () => {
    env.scenario("tailscale", { state: "Stopped" });
    let r = await ok(["init", "--json"]);
    expect(step(r, "tools").state).toBe("done");
    expect(step(r, "tools").observed).toContain("Tailscale not connected (Stopped)");

    env.cleanup();
    env = new FleetEnv(FAKE_PROGRAMS.filter((p) => p !== "ssh" && p !== "tailscale"));
    r = await ok(["init", "--json"]);
    expect(step(r, "tools")).toMatchObject({ state: "missing", command: "fleet doctor" });
    expect(step(r, "tools").observed).toContain("ssh missing");
    expect(step(r, "tools").observed).toContain("Tailscale not found");
    expect(r.json.data.ready).toBe(false);
  });

  test("init makes no ssh, aws or Keychain call", async () => {
    await addAccountAndPresets();
    await ok(["add", "home-pi", "--ssh", "me@pi"]);
    env.clearCalls();
    await ok(["init", "--json"]);
    const calls = env.calls().map((c) => `${c.program} ${c.argv.join(" ")}`);
    expect(calls.sort()).toEqual(
      ["aws --version", "rex version", "ssh -V", "tailscale status --json", "tmux -V"].sort(),
    );
  });

  test("fleet --help lists init", async () => {
    const r = await ok(["--help"]);
    expect(r.stdout).toMatch(/\n {2}init\s+Show the setup checklist/);
    expect(r.stdout).not.toMatch(/init .*not built yet/);
  });
});

describe("the settings file", () => {
  test("an unknown key exits 2 naming the file and the key", async () => {
    defaults('session = "tmux"');
    for (const args of [["init"], ["add", "home-pi", "--ssh", "me@pi"]]) {
      const r = await env.run([...args, "--json"]);
      expect(r.code).toBe(2);
      expect(r.json.error.code).toBe("settings_invalid");
      expect(r.json.error.message).toContain(settingsFile());
      expect(r.json.error.message).toContain("defaults.session ");
      expect(r.json.error.details).toMatchObject({ file: settingsFile(), key: "defaults.session" });
    }
    writeSettings('schema_version = 1\n[default]\nsessions = "tmux"\n');
    const top = await env.run(["init"]);
    expect(top.code).toBe(2);
    expect(top.stderr).toContain(settingsFile());
    expect(top.stderr).toContain("default is not a known key");
  });

  test('sessions = "screen" exits 2 naming the file and the key', async () => {
    defaults('sessions = "screen"');
    const r = await env.run(["init"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`${settingsFile()}: defaults.sessions must be "tmux" or "rex"`);
    expect(r.stderr).toContain('"screen"');

    defaults('tailscale_auth_key_file = "relative/key"');
    const rel = await env.run(["init", "--json"]);
    expect(rel.code).toBe(2);
    expect(rel.json.error.details.key).toBe("defaults.tailscale_auth_key_file");

    defaults("preset = 7");
    const preset = await env.run(["create", "dev-1", "--dry-run", "--json"]);
    expect(preset.code).toBe(2);
    expect(preset.json.error.details.key).toBe("defaults.preset");
  });
});

type CreatePlanJson = { checks: { id: string }[] };

const ignoringCheckOrder = (plan: CreatePlanJson) => ({
  ...plan,
  checks: [...plan.checks].sort((a, b) => a.id.localeCompare(b.id)),
});

describe("defaults in create", () => {
  beforeEach(addAccountAndPresets);

  test("a dry run with defaults behaves as if the flags were passed", async () => {
    const keyFile = join(env.home, "ts.key");
    defaults(`sessions = "rex"\npreset = "browser"\ntailscale_auth_key_file = "~/ts.key"`);
    const byDefault = await ok(["create", "dev-1", "--dry-run", "--json"]);
    const byFlag = await ok([
      "create",
      "dev-1",
      "--dry-run",
      "--json",
      "--preset",
      "browser",
      "--tailscale-auth-key-file",
      keyFile,
      "--sessions",
      "rex",
    ]);
    expect(ignoringCheckOrder(byDefault.json.data)).toEqual(ignoringCheckOrder(byFlag.json.data));
    expect(byDefault.json.data.volume.sizeGib).toBe(50);
    expect(byDefault.json.data.sessions).toBe("rex");
    expect(byDefault.json.data.tailscale.authKeyFile).toBe(keyFile);
  });

  test("a flag overrides a default", async () => {
    defaults(`sessions = "rex"\npreset = "browser"\ntailscale_auth_key_file = "~/ts.key"`);
    const other = join(env.home, "other.key");
    const r = await ok([
      "create",
      "dev-1",
      "--dry-run",
      "--json",
      "--preset",
      "bigger",
      "--tailscale-auth-key-file",
      other,
      "--sessions",
      "tmux",
    ]);
    expect(r.json.data.volume.sizeGib).toBe(80);
    expect(r.json.data.sessions).toBe("tmux");
    expect(r.json.data.tailscale.authKeyFile).toBe(other);
  });

  test("a real create takes the preset and the key file from defaults", async () => {
    writeFileSync(join(env.home, "ts.key"), "tskey-auth-kFLEETTESTkey-0123456789abcdefSECRET\n");
    defaults('preset = "bigger"\ntailscale_auth_key_file = "~/ts.key"');
    const r = await env.run(["create", "dev-1", "--json"], {
      env: {
        FLEET_POLL_MS: "20",
        FLEET_CONSOLE_TIMEOUT_MS: "3000",
        FLEET_BOOT_TIMEOUT_MS: "3000",
      },
    });
    expect(r.json.error.code).toBe("host_verification_required");
    const list = await ok(["list", "--json"]);
    expect(list.json.data.hosts.map((h: { name: string }) => h.name)).toEqual(["dev-1"]);
    expect(r.stdout).not.toContain("tskey-auth");
  });

  test("neither flag nor default exits 2 and names the flag and fleet init", async () => {
    const preset = await env.run(["create", "dev-1"]);
    expect(preset.code).toBe(2);
    expect(preset.stderr).toContain("--preset");
    expect(preset.stderr).toContain("fleet init");

    const key = await env.run(["create", "dev-1", "--preset", "browser", "--json"]);
    expect(key.code).toBe(2);
    expect(key.json.error.message).toContain("--tailscale-auth-key-file");
    expect(key.json.error.details.remedy).toContain("fleet init");
    expect(key.json.error.details.flag).toBe("--tailscale-auth-key-file");

    const dry = await env.run(["create", "dev-1", "--dry-run", "--json"]);
    expect(dry.code).toBe(2);
    expect(dry.json.error.details.flag).toBe("--preset");
    expect(existsSync(join(env.configDir, "hosts.toml"))).toBe(false);
  });
});

describe("defaults in add", () => {
  test("add uses defaults.sessions where a host has both backends", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
    const none = await env.run(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(none.code).toBe(2);

    defaults('sessions = "rex"');
    const r = await ok(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(r.json.data.host.sessions).toBe("rex");
  });

  test("a --sessions flag wins over defaults.sessions in add", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
    defaults('sessions = "rex"');
    const flag = await ok(["add", "pi", "--ssh", "me@pi", "--sessions", "tmux", "--json"]);
    expect(flag.json.data.host.sessions).toBe("tmux");
  });

  test("repeating add without the flag keeps a binding the default contradicts", async () => {
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux", "rex"] } } });
    defaults('sessions = "rex"');
    await ok(["add", "pi", "--ssh", "me@pi", "--sessions", "tmux", "--json"]);
    const again = await ok(["add", "pi", "--ssh", "me@pi", "--json"]);
    expect(again.json.data.created).toBe(false);
    expect(again.json.data.host.sessions).toBe("tmux");
  });

  test("a default the host lacks fails as the flag does", async () => {
    defaults('sessions = "rex"');
    const byDefault = await env.run(["add", "home-pi", "--ssh", "me@pi", "--json"]);
    const byFlag = await env.run([
      "add",
      "home-pi",
      "--ssh",
      "me@pi",
      "--sessions",
      "rex",
      "--json",
    ]);
    expect(byDefault.code).not.toBe(0);
    expect(byDefault.code).toBe(byFlag.code);
    expect(byDefault.json.error).toEqual(byFlag.json.error);
  });
});
