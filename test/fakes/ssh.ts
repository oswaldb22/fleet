/**
 * Fake ssh. Runs the remote command through a real bash inside a per-host sandbox
 * whose PATH starts with the fake tmux and rex, so quoting is checked by a real shell.
 *
 * $FLEET_FAKE_DIR/ssh.json may hold, per destination or "*":
 *   { "hosts": { "user@host": BEHAVIOR | { "behavior": BEHAVIOR, "tools": ["tmux", "rex"] } }, "rules": [...] }
 * BEHAVIOR is ok (default), unreachable, check (Tailscale approval prompt), hostkey, denied or hang.
 * "control": "hang" makes every control command (ssh -O) hang instead of finding no kept connection.
 * "stdinBytes": N delivers only the first N bytes of stdin to the remote command, which then
 * reads end of input, as when a connection drops partway through a transfer.
 * A host has only tmux unless "tools" says otherwise. Its login profile is ~/.bash_profile,
 * which also sources ~/.fleet-test-profile when a test writes one.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isatty } from "node:tty";
import { applyRules, fakeDir, hostDir, readStdinBytes, record, scenario } from "./common";

const WITH_ARG = new Set("BbcDEeFIiJLlmOoPpQRSWw".split(""));
const argv = process.argv.slice(2);

const options: { flag: string; value?: string }[] = [];
let i = 0;
for (; i < argv.length; i++) {
  const token = argv[i] as string;
  if (!token.startsWith("-") || token === "-") break;
  if (token === "--") {
    i++;
    break;
  }
  for (let j = 1; j < token.length; j++) {
    const flag = token[j] as string;
    if (WITH_ARG.has(flag)) {
      const inline = token.slice(j + 1);
      const value = inline || argv[++i];
      options.push({ flag, value });
      break;
    }
    options.push({ flag });
  }
}
const has = (flag: string) => options.some((o) => o.flag === flag);

if (has("V")) {
  record("ssh", argv);
  process.stderr.write("OpenSSH_10.5p1-fake, LibreSSL 3.3.6\n");
  process.exit(0);
}

let destination = argv[i++] ?? "";
destination = destination.replace(/^ssh:\/\//, "");

if (has("G")) {
  // Print the effective configuration, as ssh -G does, without connecting.
  record("ssh", argv, { destination });
  const [user, host] = destination.includes("@")
    ? (destination.split("@") as [string, string])
    : ["me", destination];
  process.stdout.write(`user ${user}\nhostname ${host}\nport 22\nbatchmode no\n`);
  process.exit(0);
}
async function answerControlCommandWithNoKeptConnection(control: string): Promise<never> {
  record("ssh", argv, { destination, control });
  if (scenario("ssh").control === "hang") await Bun.sleep(600_000);
  process.stderr.write("Control socket connect(fake): No such file or directory\n");
  process.exit(255);
}
const control = options.find((o) => o.flag === "O")?.value;
if (control) await answerControlCommandWithNoKeptConnection(control);
const command = argv.slice(i).join(" ");
const forwards = options.filter((o) => o.flag === "L").map((o) => o.value);
// A terminal is passed through, not read to its end: waiting for end-of-input there would
// hang until someone typed it.
const stdin = has("n") || has("N") || isatty(0) ? Buffer.alloc(0) : readStdinBytes();
record("ssh", argv, {
  destination,
  command,
  stdin: stdin.length > 65536 ? `<${stdin.length} bytes>` : stdin.toString("utf8"),
  tty: has("t"),
});

await applyRules("ssh", argv.slice(i), destination);

type HostSpec = string | { behavior?: string; tools?: string[] };
const hosts = (scenario("ssh").hosts ?? {}) as Record<string, HostSpec>;
const rawSpec = hosts[destination] ?? hosts["*"] ?? "ok";
const spec = typeof rawSpec === "string" ? { behavior: rawSpec } : rawSpec;
const behavior = spec.behavior ?? "ok";
const tools = spec.tools ?? ["tmux"];
const hostname = destination.split("@").pop() ?? destination;

switch (behavior) {
  case "unreachable":
    process.stderr.write(`ssh: connect to host ${hostname} port 22: Operation timed out\n`);
    process.exit(255);
    break;
  case "check":
    process.stderr.write(
      "# Tailscale SSH requires an additional check.\n# To authenticate, visit: https://login.tailscale.com/a/fake123\n",
    );
    await Bun.sleep(600_000);
    process.exit(255);
    break;
  case "hostkey":
    process.stderr.write(
      "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n",
    );
    process.exit(255);
    break;
  case "denied":
    process.stderr.write(`${destination}: Permission denied (publickey).\n`);
    process.exit(255);
    break;
  case "hang":
    await Bun.sleep(600_000);
    process.exit(255);
    break;
  case "unresolvable":
    process.stderr.write(
      `ssh: Could not resolve hostname ${hostname}: nodename nor servname provided, or not known\n`,
    );
    process.exit(255);
    break;
  case "refused":
    process.stderr.write(`ssh: connect to host ${hostname} port 22: Connection refused\n`);
    process.exit(255);
    break;
}

if (has("N")) {
  // Port forward only: stay up until interrupted.
  record(
    "ssh-forward",
    forwards.filter((f): f is string => f !== undefined),
  );
  await new Promise(() => {});
}

// The host's world: a home, the fake tools it has, and a login profile whose PATH holds
// only those tools and basic utilities, so the real tmux or rex never leaks in.
const home = join(hostDir(destination), "home");
const hostBin = join(hostDir(destination), "bin");
mkdirSync(home, { recursive: true });
rmSync(hostBin, { recursive: true, force: true });
mkdirSync(hostBin, { recursive: true });
for (const tool of tools) {
  const wrapper = join(hostBin, tool);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, `${tool}.ts`)}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
}
const path = `${hostBin}:${join(fakeDir(), "sysbin")}`;
const profile = join(home, ".bash_profile");
if (!existsSync(profile)) {
  writeFileSync(
    profile,
    `export PATH="${path}"\n[ -f "$HOME/.fleet-test-profile" ] && . "$HOME/.fleet-test-profile"\n`,
  );
}

const cut = scenario("ssh").stdinBytes;
const delivered = typeof cut === "number" ? stdin.subarray(0, cut) : stdin;
const child = Bun.spawn(["/bin/bash", "-c", command || "exit 0"], {
  cwd: home,
  env: {
    HOME: home,
    USER: destination.includes("@") ? destination.split("@")[0] : "user",
    PATH: path,
    SHELL: "/bin/bash",
    FAKE_HOST: destination,
    FLEET_FAKE_DIR: fakeDir(),
    FLEET_FAKE_LOG: process.env.FLEET_FAKE_LOG ?? "",
    LANG: "C.UTF-8",
  },
  stdin: delivered,
  stdout: "inherit",
  stderr: "inherit",
});
// A dropped connection ends the remote program, as with real ssh.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    child.kill("SIGHUP");
    process.exit(255);
  });
}
process.exit(await child.exited);
