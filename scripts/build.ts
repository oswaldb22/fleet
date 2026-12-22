/**
 * Compile the standalone fleet binary.
 *
 *   bun run build                     # for this machine, into dist/fleet
 *   bun run build -- --target darwin-arm64 --outfile dist/fleet-darwin-arm64
 */
import { parseArgs } from "node:util";
import pkg from "../package.json";

const pinned = pkg.packageManager.replace(/^bun@/, "");
if (Bun.version !== pinned) {
  console.error(
    `Fleet pins Bun ${pinned}; this is Bun ${Bun.version}. Run: bun upgrade (or install ${pinned}).`,
  );
  process.exit(1);
}

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { target: { type: "string" }, outfile: { type: "string" } },
});
const outfile = values.outfile ?? "dist/fleet";
const target = values.target ? `bun-${values.target}` : undefined;

const args = ["build", "src/main.ts", "--compile", "--minify", "--outfile", outfile];
if (target) args.push("--target", target);
const child = Bun.spawnSync([process.execPath, ...args], { stdout: "inherit", stderr: "inherit" });
if (child.exitCode !== 0) process.exit(child.exitCode ?? 1);
console.error(`built ${outfile}${target ? ` for ${target}` : ""}`);
