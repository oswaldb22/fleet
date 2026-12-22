/**
 * Fake tailscale CLI. tailscale.json: { "state": "Running" | "Stopped" | "NeedsLogin" } (default Running).
 */
import { applyRules, record, scenario } from "./common";

const argv = process.argv.slice(2);
record("tailscale", argv);
await applyRules("tailscale", argv);

if (argv[0] === "status" && argv.includes("--json")) {
  const state = (scenario("tailscale").state as string | undefined) ?? "Running";
  console.log(
    JSON.stringify({ Version: "1.90.0-fake", BackendState: state, Self: { HostName: "mac" } }),
  );
  process.exit(0);
}
if (argv[0] === "version") {
  console.log("1.90.0-fake");
  process.exit(0);
}
process.stderr.write(`fake tailscale: unsupported ${argv.join(" ")}\n`);
process.exit(1);
