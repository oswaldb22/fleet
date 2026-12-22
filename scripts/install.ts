/**
 * Build fleet for this machine and install it at ~/.local/bin/fleet.
 * Upgrading is the same step. Uninstalling is deleting that file and ~/.config/fleet.
 */
import { chmodSync, copyFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const build = Bun.spawnSync([process.execPath, "run", "scripts/build.ts"], {
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const binDir = process.env.FLEET_INSTALL_DIR ?? join(homedir(), ".local", "bin");
mkdirSync(binDir, { recursive: true });
const target = join(binDir, "fleet");
const temp = `${target}.tmp-${process.pid}`;
copyFileSync("dist/fleet", temp);
chmodSync(temp, 0o755);
renameSync(temp, target);
console.error(`installed ${target}`);
