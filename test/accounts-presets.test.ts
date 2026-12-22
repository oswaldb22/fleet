import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli/run";
import { createProcessRunner } from "../src/process/runner";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const ARM_AMI = "ami-0a1b2c3d4e5f60718";
const X86_AMI = "ami-0f9e8d7c6b5a40312";
const SUBNET = "subnet-0123456789abcdef0";
const SG = "sg-0123456789abcdef0";
const PUBKEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFake me@mac";

function presetToml(overrides: Record<string, string | number> = {}, schema = 1) {
  const fields: Record<string, string | number> = {
    region: "eu-west-3",
    instance_type: "t4g.small",
    image: ARM_AMI,
    subnet: SUBNET,
    security_group: SG,
    disk_gib: 50,
    ssh_user: "ubuntu",
    ssh_public_key: "~/.ssh/id_ed25519.pub",
    ...overrides,
  };
  const body = Object.entries(fields)
    .map(([k, v]) => `${k} = ${typeof v === "number" ? v : JSON.stringify(v)}`)
    .join("\n");
  return `schema_version = ${schema}\n[aws]\n${body}\n`;
}

function writeFile(name: string, content: string) {
  const path = join(env.home, name);
  writeFileSync(path, content);
  return path;
}

async function setup(presetOverrides: Record<string, string | number> = {}) {
  mkdirSync(join(env.home, ".ssh"), { recursive: true });
  writeFileSync(join(env.home, ".ssh", "id_ed25519.pub"), `${PUBKEY}\n`);
  expect(
    (await env.run(["account", "add", "work", "--provider", "aws", "--profile", "work-dev"])).code,
  ).toBe(0);
  const file = writeFile("browser.toml", presetToml(presetOverrides));
  const r = await env.run(["preset", "create", "browser", "--from-file", file, "--json"]);
  expect(r.code).toBe(0);
}

const MUTATING =
  /^(run-instances|start-instances|stop-instances|terminate-instances|create-|delete-|modify-|authorize-|revoke-)/;

describe("accounts", () => {
  test("account add writes a reference with no credential, and account list shows it", async () => {
    const r = await env.run([
      "account",
      "add",
      "work",
      "--provider",
      "aws",
      "--profile",
      "work-dev",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data).toMatchObject({
      alias: "work",
      profile: "work-dev",
      accountId: "123456789012",
      default: true,
    });
    const text = readFileSync(join(env.configDir, "accounts.toml"), "utf8");
    expect(Bun.TOML.parse(text)).toEqual({
      schema_version: 1,
      accounts: { work: { provider: "aws", profile: "work-dev", account_id: "123456789012" } },
    });
    expect(text).not.toMatch(/key|secret|token|password/i);
    expect(statSync(join(env.configDir, "accounts.toml")).mode & 0o777).toBe(0o600);
    // Only an identity lookup, scoped to the named profile.
    const calls = env.calls("aws");
    expect(calls.map((c) => c.argv.slice(0, 2).join(" "))).toEqual(["sts get-caller-identity"]);
    expect(calls[0]?.argv).toContain("work-dev");
    const list = await env.run(["account", "list", "--json"]);
    expect(list.json.data.accounts).toEqual([
      {
        alias: "work",
        provider: "aws",
        profile: "work-dev",
        accountId: "123456789012",
        default: true,
      },
    ]);
    const plain = await env.run(["account", "list"]);
    expect(plain.stdout).toContain("work-dev");
  });

  test("an unresolvable profile is still saved, with a warning", async () => {
    env.scenario("aws", { profiles: { offline: { noCredentials: true } } });
    const r = await env.run([
      "account",
      "add",
      "o",
      "--provider",
      "aws",
      "--profile",
      "offline",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data.accountId).toBeNull();
    expect(r.json.data.warning).toContain("no usable AWS credentials");
  });

  test("a provider other than aws, or no profile, exits 2", async () => {
    expect(
      (await env.run(["account", "add", "x", "--provider", "gcp", "--profile", "p"])).code,
    ).toBe(2);
    expect((await env.run(["account", "add", "x", "--provider", "aws"])).code).toBe(2);
  });

  test("with two accounts and no --account, create --dry-run exits 2 and names both", async () => {
    await setup();
    await env.run(["account", "add", "play", "--provider", "aws", "--profile", "play"]);
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.message).toContain("play, work");
    expect(r.json.error.details.accounts).toEqual(["play", "work"]);
    const chosen = await env.run([
      "create",
      "dev-1",
      "--preset",
      "browser",
      "--account",
      "play",
      "--dry-run",
      "--json",
    ]);
    expect(chosen.code).toBe(0);
    expect(chosen.json.data.account.alias).toBe("play");
  });
});

describe("presets", () => {
  test("file import writes a valid preset, and preset show prints it", async () => {
    const file = writeFile("p.toml", presetToml({ setup_script: "browser-setup.sh" }));
    const r = await env.run(["preset", "create", "browser", "--from-file", file, "--json"]);
    expect(r.code).toBe(0);
    const saved = readFileSync(join(env.configDir, "presets", "browser.toml"), "utf8");
    expect(Bun.TOML.parse(saved)).toEqual(
      Bun.TOML.parse(presetToml({ setup_script: "browser-setup.sh" })),
    );
    const show = await env.run(["preset", "show", "browser"]);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("instance_type");
    expect(show.stdout).toContain("t4g.small");
    const json = await env.run(["preset", "show", "browser", "--json"]);
    expect(json.json.data.aws.image).toBe(ARM_AMI);
  });

  test("the guided create produces the same file as the import", async () => {
    const answers = ["eu-west-3", "", "ami-nope", ARM_AMI, SUBNET, SG, "fifty", "", "", "", ""];
    let stderr = "";
    const childEnv = env.env();
    const code = await runCli(["preset", "create", "guided", "--config-dir", env.configDir], {
      env: childEnv,
      io: {
        stdout: () => {},
        stderr: (t) => {
          stderr += t;
        },
        stdinIsTTY: true,
        stdoutIsTTY: true,
        readLine: async () => answers.shift() ?? null,
      },
      runner: createProcessRunner(childEnv),
      clock: { now: () => new Date() },
    });
    expect(code).toBe(0);
    expect(stderr).toContain("Image (AMI ID) must be an AMI ID");
    expect(stderr).toContain("Root volume size in GiB must be");
    const file = writeFile("same.toml", presetToml());
    await env.run(["preset", "create", "imported", "--from-file", file]);
    const read = (n: string) => readFileSync(join(env.configDir, "presets", `${n}.toml`), "utf8");
    expect(read("guided")).toBe(read("imported"));
  });

  test("without a terminal and without --from-file, preset create exits 2", async () => {
    const r = await env.run(["preset", "create", "p", "--json"]);
    expect(r.code).toBe(2);
  });

  test("a malformed field is rejected with its name", async () => {
    for (const [field, value] of [
      ["disk_gib", "fifty"],
      ["image", "not-an-ami"],
      ["security_group", "default"],
    ] as const) {
      const file = writeFile(`${field}.toml`, presetToml({ [field]: value }));
      const r = await env.run(["preset", "create", "bad", "--from-file", file, "--json"]);
      expect(r.code).toBe(2);
      expect(r.json.error.details.field).toBe(`aws.${field}`);
      expect(r.json.error.message).toContain(`aws.${field}`);
    }
    expect(existsSync(join(env.configDir, "presets"))).toBe(false);
  });

  test("an unknown field and a missing [aws] table are rejected", async () => {
    const extra = writeFile("x.toml", `${presetToml()}token = "x"\n`);
    expect(
      (await env.run(["preset", "create", "x", "--from-file", extra, "--json"])).json.error.details
        .field,
    ).toBe("aws.token");
    const none = writeFile("n.toml", "schema_version = 1\n");
    expect((await env.run(["preset", "create", "x", "--from-file", none])).code).toBe(2);
  });

  test("a newer schema_version is rejected with recovery steps", async () => {
    const file = writeFile("new.toml", presetToml({}, 2));
    const r = await env.run(["preset", "create", "n", "--from-file", file, "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.remedy).toContain("Upgrade Fleet");
    // The same for a saved preset that was edited to a newer schema.
    mkdirSync(join(env.configDir, "presets"), { recursive: true });
    writeFileSync(join(env.configDir, "presets", "n.toml"), presetToml({}, 2));
    const show = await env.run(["preset", "show", "n", "--json"]);
    expect(show.json.error.code).toBe("config_invalid");
    expect(show.json.error.details.remedy).toContain("Upgrade Fleet");
  });

  test("re-importing identical settings succeeds; different settings conflict", async () => {
    const a = writeFile("a.toml", presetToml());
    const b = writeFile("b.toml", presetToml({ disk_gib: 80 }));
    expect((await env.run(["preset", "create", "p", "--from-file", a])).code).toBe(0);
    expect((await env.run(["preset", "create", "p", "--from-file", a])).code).toBe(0);
    expect((await env.run(["preset", "create", "p", "--from-file", b])).code).toBe(4);
  });

  test("preset save from an unknown host exits 3", async () => {
    expect((await env.run(["preset", "save", "p", "--from", "pi"])).code).toBe(3);
  });
});

describe("create --dry-run", () => {
  test("with working credentials, prints every resolved field and charge, using only read calls", async () => {
    await setup();
    env.clearCalls();
    const r = await env.run([
      "create",
      "dev-1",
      "--preset",
      "browser",
      "--tailscale-auth-key-file",
      "/nonexistent/key",
      "--dry-run",
    ]);
    expect(r.code).toBe(0);
    for (const text of [
      "work (profile work-dev, 123456789012)",
      "eu-west-3",
      ARM_AMI,
      "t4g.small (arm64)",
      SUBNET,
      `${SG} (no inbound rules)`,
      "50 GiB gp3, encrypted",
      "IMDSv2 required",
      "ubuntu@dev-1",
      "hostname dev-1",
      "sessions        tmux",
      "EC2 instance hours",
      "EBS gp3 storage",
    ]) {
      expect(r.stdout).toContain(text);
    }
    expect(r.stdout).not.toMatch(/\$\d|USD|per hour:/);
    const calls = env.calls("aws");
    expect(calls.length).toBe(5);
    for (const call of calls) {
      expect(call.argv[1]).toMatch(/^(get-caller-identity|describe-)/);
      expect(call.argv[1]).not.toMatch(MUTATING);
      expect(call.argv).toContain("--profile");
      expect(call.argv).toContain("work-dev");
      expect(call.argv.slice(-2)).toEqual(["--output", "json"]);
    }
  });

  test("--json returns the plan as one document", async () => {
    await setup();
    const r = await env.run([
      "create",
      "dev-1",
      "--preset",
      "browser",
      "--sessions",
      "rex",
      "--dry-run",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.json.data).toMatchObject({
      name: "dev-1",
      account: { alias: "work", accountId: "123456789012" },
      region: "eu-west-3",
      image: { id: ARM_AMI, architecture: "arm64" },
      instanceType: { type: "t4g.small", architecture: "arm64" },
      subnet: { id: SUBNET, availabilityZone: "eu-west-3a" },
      securityGroup: { id: SG, inboundRules: 0 },
      volume: { sizeGib: 50, encrypted: true, deleteOnTermination: true },
      ssh: { target: "ubuntu@dev-1" },
      sessions: "rex",
      allocated: false,
    });
    expect(r.json.data.checks.every((c: any) => c.status === "passed")).toBe(true);
    expect(r.json.data.chargeCategories.length).toBeGreaterThan(0);
  });

  test("with no credentials, a validated local plan comes back with provider checks unresolved", async () => {
    await setup();
    env.scenario("aws", { profiles: { "work-dev": { noCredentials: true } } });
    env.clearCalls();
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    const status = Object.fromEntries(r.json.data.checks.map((c: any) => [c.id, c.status]));
    expect(status).toMatchObject({
      identity: "unresolved",
      instance_type: "unresolved",
      image: "unresolved",
      subnet: "unresolved",
      security_group: "unresolved",
      architecture: "unresolved",
      ssh_public_key: "passed",
    });
    expect(env.calls("aws").every((c) => !MUTATING.test(c.argv[1] ?? ""))).toBe(true);
  });

  test("an ARM instance type with an x86 image is refused", async () => {
    await setup({ image: X86_AMI });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("architecture_mismatch");
    expect(r.json.error.message).toContain("t4g.small is arm64");
    expect(r.json.error.message).toContain("x86_64");
  });

  test("an image or instance type not in the region is refused", async () => {
    await setup({ image: "ami-00000000000000000" });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.failed).toContain("image");
  });

  test("a security group with an inbound rule is refused and the rule is named", async () => {
    await setup();
    env.scenario("aws", {
      securityGroups: {
        [SG]: {
          inbound: [
            { IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: "0.0.0.0/0" }] },
          ],
        },
      },
    });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("security_group_has_inbound");
    expect(r.json.error.message).toContain("tcp port 22 from 0.0.0.0/0");
  });

  test("dry-run never reads the auth key file", async () => {
    await setup();
    const missing = join(env.home, "no-such-key");
    const r = await env.run([
      "create",
      "dev-1",
      "--preset",
      "browser",
      "--tailscale-auth-key-file",
      missing,
      "--dry-run",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(r.json.data.tailscale.authKeyFile).toBe(missing);
  });

  test("an expired login exits 5 with the provider's re-login command", async () => {
    await setup();
    env.scenario("aws", { profiles: { "work-dev": { expired: "sso" } } });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("aws_login_expired");
    expect(r.json.error.details.remedy).toContain("aws sso login --profile work-dev");
    env.scenario("aws", { profiles: { "work-dev": { expired: "login" } } });
    const plain = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run"]);
    expect(plain.code).toBe(5);
    expect(plain.stderr).toContain("aws login --profile work-dev");
  });

  test("a profile resolving to another account exits 5", async () => {
    await setup();
    env.scenario("aws", { profiles: { "work-dev": { account: "999999999999" } } });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("account_mismatch");
  });

  test("contradictory or missing flags exit 2; a bound name exits 4", async () => {
    await setup();
    expect(
      (
        await env.run([
          "create",
          "dev-1",
          "--preset",
          "browser",
          "--sessions",
          "screen",
          "--dry-run",
        ])
      ).code,
    ).toBe(2);
    expect((await env.run(["create", "dev-1", "--dry-run"])).code).toBe(2);
    expect((await env.run(["create", "Bad Name", "--preset", "browser", "--dry-run"])).code).toBe(
      2,
    );
    env.scenario("ssh", { hosts: { "*": { tools: ["tmux"] } } });
    await env.run(["add", "dev-1", "--ssh", "me@dev-1"]);
    expect((await env.run(["create", "dev-1", "--preset", "browser", "--dry-run"])).code).toBe(4);
  });

  test("a missing SSH public key is refused before any allocation", async () => {
    await setup({ ssh_public_key: "~/.ssh/missing.pub" });
    const r = await env.run(["create", "dev-1", "--preset", "browser", "--dry-run", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json.error.details.failed).toEqual(["ssh_public_key"]);
  });

  test("dry-run makes no mutating call even when create is built", async () => {
    await setup();
    env.clearCalls();
    expect((await env.run(["create", "dev-1", "--preset", "browser", "--dry-run"])).code).toBe(0);
    expect(env.calls("aws").every((c) => !/^run-instances|^terminate/.test(c.argv[1] ?? ""))).toBe(
      true,
    );
  });
});
