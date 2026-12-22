import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetEnv } from "./harness";

let env: FleetEnv;
beforeEach(() => {
  env = new FleetEnv();
});
afterEach(() => env.cleanup());

const ARM_AMI = "ami-0a1b2c3d4e5f60718";
const X86_AMI = "ami-0f9e8d7c6b5a40312";
const VPC_A = "vpc-0aaaaaaaaaaaaaaa1";
const VPC_B = "vpc-0bbbbbbbbbbbbbbb2";
const SUBNET_A1 = "subnet-0aaaaaaaaaaaaaaa1";
const SUBNET_A2 = "subnet-0aaaaaaaaaaaaaaa2";
const SUBNET_B1 = "subnet-0bbbbbbbbbbbbbbb1";
const SG_DEFAULT = "sg-0123456789abcdef0";
const SG_A_CLOSED = "sg-0aaaaaaaaaaaaaaa1";
const SG_A_OPEN = "sg-0aaaaaaaaaaaaaaa2";
const SG_B_CLOSED = "sg-0bbbbbbbbbbbbbbb1";
const SSH_RULE = { IpProtocol: "tcp", FromPort: 22, ToPort: 22 };

const INVENTORY = {
  subnets: {
    [SUBNET_B1]: { name: "other", zone: "eu-west-3a", vpc: VPC_B },
    [SUBNET_A2]: { zone: "eu-west-3b", vpc: VPC_A },
    [SUBNET_A1]: { name: "fleet-private", zone: "eu-west-3a", vpc: VPC_A },
  },
  securityGroups: {
    [SG_A_CLOSED]: { name: "fleet-closed", vpc: VPC_A },
    [SG_A_OPEN]: { name: "web", vpc: VPC_A, inbound: [SSH_RULE] },
    [SG_B_CLOSED]: { name: "other-closed", vpc: VPC_B },
  },
};

type Turn = [after: string, text: string];
const answer = (after: string, text = ""): Turn => [after, `${text}\n`];
const TAIL: Turn[] = [
  answer("Root volume size in GiB [50]: "),
  answer("SSH user [ubuntu]: "),
  answer("SSH public key file [~/.ssh/id_ed25519.pub]: "),
  answer("Setup script (optional, empty for none): "),
];
const HEAD = (type = ""): Turn[] => [
  answer("AWS region: ", "eu-west-3"),
  answer("Instance type [t4g.small]: ", type),
];
const NUMBER = "Number [1]: ";

async function addAccount(alias = "work", profile = "work-dev") {
  const r = await env.run(["account", "add", alias, "--provider", "aws", "--profile", profile]);
  expect(r.code).toBe(0);
  env.clearCalls();
}

async function create(typed: Turn[], args: string[] = []) {
  const r = await env.runInTerminal(["preset", "create", "browser", ...args], {
    typed,
    timeoutMs: 60_000,
  });
  return { ...r, text: r.stdout.replaceAll("\r\n", "\n") };
}

const saved = () =>
  (
    Bun.TOML.parse(readFileSync(join(env.configDir, "presets", "browser.toml"), "utf8")) as {
      aws: Record<string, unknown>;
    }
  ).aws;

const READ_ONLY = /^(describe-|get-caller-identity$)/;

describe("guided preset lookups", () => {
  test("subnets and security groups are numbered picks, and the chosen IDs are saved", async () => {
    env.scenario("aws", INVENTORY);
    await addAccount();
    const r = await create([
      ...HEAD(),
      answer(`Image (AMI ID) [${ARM_AMI}]: `),
      answer(NUMBER, "2"),
      answer(NUMBER, "1"),
      ...TAIL,
    ]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(
      `Current Ubuntu LTS for arm64: ${ARM_AMI} (ubuntu-noble-24.04-arm64-server-20261101)`,
    );
    expect(r.text).toContain(
      [
        "Subnets in eu-west-3:",
        `  1. ${SUBNET_A1}  fleet-private, eu-west-3a, ${VPC_A}`,
        `  2. ${SUBNET_A2}  eu-west-3b, ${VPC_A}`,
        `  3. ${SUBNET_B1}  other, eu-west-3a, ${VPC_B}`,
        "  4. Type it myself",
      ].join("\n"),
    );
    expect(r.text).toContain(
      [
        `Security groups with no inbound rule in ${VPC_A}:`,
        `  1. ${SG_A_CLOSED}  fleet-closed, ${VPC_A}`,
        "  2. Type it myself",
      ].join("\n"),
    );
    expect(r.text).not.toContain(SG_A_OPEN);
    expect(r.text).not.toContain(SG_B_CLOSED);
    expect(saved()).toEqual({
      region: "eu-west-3",
      instance_type: "t4g.small",
      image: ARM_AMI,
      subnet: SUBNET_A2,
      security_group: SG_A_CLOSED,
      disk_gib: 50,
      ssh_user: "ubuntu",
      ssh_public_key: "~/.ssh/id_ed25519.pub",
    });
  }, 60_000);

  test("the flow makes three read-only aws calls with the account's profile and the region", async () => {
    env.scenario("aws", INVENTORY);
    await addAccount();
    const r = await create([
      ...HEAD(),
      answer(`Image (AMI ID) [${ARM_AMI}]: `),
      answer(NUMBER),
      answer(NUMBER),
      ...TAIL,
    ]);
    expect(r.code).toBe(0);
    const calls = env.calls("aws");
    expect(calls.map((c) => `${c.argv[0]} ${c.argv[1]}`).sort()).toEqual([
      "ec2 describe-images",
      "ec2 describe-security-groups",
      "ec2 describe-subnets",
    ]);
    for (const call of calls) {
      expect(call.argv[1]).toMatch(READ_ONLY);
      expect(call.argv.slice(-6)).toEqual([
        "--profile",
        "work-dev",
        "--region",
        "eu-west-3",
        "--output",
        "json",
      ]);
    }
    expect(existsSync(join(env.fakeDir, "aws", "inventory.json"))).toBe(false);
  }, 60_000);

  test("a security group with an inbound rule is not offered", async () => {
    env.scenario("aws", {
      securityGroups: { [SG_A_OPEN]: { name: "web", inbound: [SSH_RULE] } },
    });
    await addAccount();
    const r = await create([
      ...HEAD(),
      answer(`Image (AMI ID) [${ARM_AMI}]: `),
      answer(NUMBER),
      answer(NUMBER),
      ...TAIL,
    ]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`  1. ${SG_DEFAULT}  fleet-no-inbound, vpc-0123456789abcdef0`);
    expect(r.text).toContain("  2. Type it myself");
    expect(r.text).not.toContain(SG_A_OPEN);
    expect(saved().security_group).toBe(SG_DEFAULT);
  }, 60_000);

  test("the image offered matches the instance type's architecture", async () => {
    await addAccount();
    const r = await create([
      ...HEAD("t3.small"),
      answer(`Image (AMI ID) [${X86_AMI}]: `),
      answer(NUMBER),
      answer(NUMBER),
      ...TAIL,
    ]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(
      `Current Ubuntu LTS for x86_64: ${X86_AMI} (ubuntu-noble-24.04-amd64-server-20261101)`,
    );
    expect(r.text).not.toContain(ARM_AMI);
    expect(saved()).toMatchObject({ instance_type: "t3.small", image: X86_AMI });
    const images = env.calls("aws").find((c) => c.argv[1] === "describe-images");
    expect(images?.argv).toContain("Name=architecture,Values=x86_64");
  }, 60_000);

  test("type it myself takes a typed ID, validated as before", async () => {
    env.scenario("aws", INVENTORY);
    await addAccount();
    const r = await create([
      ...HEAD(),
      answer(`Image (AMI ID) [${ARM_AMI}]: `, "ami-0123456789abcdef0"),
      answer(NUMBER, "9"),
      answer(NUMBER, "4"),
      answer("Subnet ID: ", "my-subnet"),
      answer("Subnet ID: ", "subnet-0fedcba9876543210"),
      answer(NUMBER, "4"),
      answer("Security group ID: ", "sg-0fedcba9876543210"),
      ...TAIL,
    ]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("Type a number from 1 to 4.");
    expect(r.text).toContain("Subnet ID must be a subnet ID such as subnet-0123456789abcdef0.");
    expect(r.text).toContain("Security groups with no inbound rule in eu-west-3:");
    expect(r.text).toContain(`  3. ${SG_B_CLOSED}  other-closed, ${VPC_B}`);
    expect(saved()).toMatchObject({
      image: "ami-0123456789abcdef0",
      subnet: "subnet-0fedcba9876543210",
      security_group: "sg-0fedcba9876543210",
    });
  }, 60_000);

  const TYPED: Turn[] = [
    answer("Image (AMI ID): ", ARM_AMI),
    answer("Subnet ID: ", SUBNET_A1),
    answer("Security group ID: ", SG_A_CLOSED),
  ];

  test("an expired login shows its reason once and the flow completes by typing", async () => {
    await addAccount();
    env.scenario("aws", { profiles: { "work-dev": { expired: "login" } } });
    const r = await create([...HEAD(), ...TYPED, ...TAIL]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(
      "  Could not look up the image: The AWS login for profile work-dev has expired. Log in again: aws login --profile work-dev Type it instead.\n",
    );
    expect(r.text).toContain("  Could not look up subnets: same reason. Type it instead.\n");
    expect(r.text).toContain(
      "  Could not look up security groups: same reason. Type it instead.\n",
    );
    expect(r.text).not.toContain(NUMBER);
    expect(saved()).toMatchObject({
      image: ARM_AMI,
      subnet: SUBNET_A1,
      security_group: SG_A_CLOSED,
    });
  }, 60_000);

  test("denied access and an unreachable endpoint each fall back to typing", async () => {
    await addAccount();
    env.scenario("aws", { profiles: { "work-dev": { denied: true } } });
    const denied = await create([...HEAD(), ...TYPED, ...TAIL]);
    expect(denied.code).toBe(0);
    expect(denied.text).toContain(
      "Could not look up the image: Profile work-dev may not call ec2 describe-images.",
    );
    expect(denied.text).toContain(
      "Could not look up subnets: Profile work-dev may not call ec2 describe-subnets.",
    );
    expect(saved().subnet).toBe(SUBNET_A1);

    env.scenario("aws", {
      rules: [
        {
          args: ["ec2", "describe-subnets"],
          stderr:
            '\nCould not connect to the endpoint URL: "https://ec2.eu-west-3.amazonaws.com/"\n',
          exit: 255,
        },
      ],
    });
    const r = await env.runInTerminal(["preset", "create", "offline"], {
      typed: [
        ...HEAD(),
        answer(`Image (AMI ID) [${ARM_AMI}]: `),
        answer("Subnet ID: ", SUBNET_A1),
        answer(NUMBER),
        ...TAIL,
      ],
      timeoutMs: 60_000,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Could not look up subnets: Cannot reach AWS in eu-west-3:");
    const show = await env.run(["preset", "show", "offline", "--json"]);
    expect(show.json.data.aws).toMatchObject({ subnet: SUBNET_A1, security_group: SG_DEFAULT });
  }, 60_000);

  test("an empty list says so and falls back to typing", async () => {
    env.scenario("aws", {
      subnets: {},
      securityGroups: { [SG_DEFAULT]: { inbound: [SSH_RULE] } },
      images: {
        [ARM_AMI]: { arch: "arm64", name: "custom/not-ubuntu" },
        "ami-0a1b2c3d4e5f60001": { arch: "arm64", name: "custom/not-ubuntu-1" },
        "ami-0a1b2c3d4e5f60002": { arch: "arm64", name: "custom/not-ubuntu-2" },
      },
    });
    await addAccount();
    const r = await create([...HEAD(), ...TYPED, ...TAIL]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(
      "No Ubuntu LTS image for arm64 was found in eu-west-3. Type an AMI ID.",
    );
    expect(r.text).toContain(
      "No subnet was found in eu-west-3. Create one in the AWS console, or type an ID.",
    );
    expect(r.text).toContain(
      "No security group without an inbound rule was found in eu-west-3. Create one in the AWS console, or type an ID.",
    );
    expect(r.text).not.toContain(NUMBER);
    expect(saved().security_group).toBe(SG_A_CLOSED);
  }, 60_000);

  test("without an account the flow says so, makes no aws call and completes by typing", async () => {
    const r = await create([...HEAD(), ...TYPED, ...TAIL]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("Could not look up the image: No AWS account is configured.");
    expect(env.calls("aws")).toEqual([]);
    expect(saved().image).toBe(ARM_AMI);
  }, 60_000);

  test("--account chooses the account to look in, and does not go with --from-file", async () => {
    await addAccount("work", "work-dev");
    await addAccount("play", "play");
    const r = await create(
      [...HEAD(), answer(`Image (AMI ID) [${ARM_AMI}]: `), answer(NUMBER), answer(NUMBER), ...TAIL],
      ["--account", "play"],
    );
    expect(r.code).toBe(0);
    const calls = env.calls("aws");
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.argv).toContain("play");

    const unknown = await create([], ["--account", "nope"]);
    expect(unknown.code).toBe(3);
    expect(unknown.text).toContain("No account named nope.");

    const both = await env.run([
      "preset",
      "create",
      "x",
      "--from-file",
      join(env.configDir, "presets", "browser.toml"),
      "--account",
      "play",
      "--json",
    ]);
    expect(both.code).toBe(2);
    expect(both.json.error.message).toContain("--account does not go with --from-file");
  }, 60_000);
});
