import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manySessions from "../../skills/fleet/many-sessions.md" with { type: "text" };
import skill from "../../skills/fleet/SKILL.md" with { type: "text" };
import worker from "../../skills/fleet/worker.md" with { type: "text" };
import type { Context } from "../context";

/** The skill as this binary carries it: file name to text. SKILL.md points at the others. */
export const SKILL_FILES: Record<string, string> = {
  "SKILL.md": skill,
  "worker.md": worker,
  "many-sessions.md": manySessions,
};

export const skillDir = (ctx: Context) => join(ctx.home, ".claude", "skills", "fleet");

export function skillState(ctx: Context): "installed" | "differs" | "absent" {
  const dir = skillDir(ctx);
  if (!existsSync(join(dir, "SKILL.md"))) return "absent";
  const current = Object.entries(SKILL_FILES).every(([name, text]) => {
    const file = join(dir, name);
    return existsSync(file) && readFileSync(file, "utf8") === text;
  });
  return current ? "installed" : "differs";
}

export function installSkill(ctx: Context): { dir: string; replaced: boolean } {
  const dir = skillDir(ctx);
  const replaced = existsSync(join(dir, "SKILL.md"));
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(SKILL_FILES)) {
    const temp = join(dir, `.${name}.tmp-${process.pid}`);
    writeFileSync(temp, text);
    renameSync(temp, join(dir, name));
  }
  return { dir, replaced };
}
