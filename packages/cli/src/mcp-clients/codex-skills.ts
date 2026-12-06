import { cp, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpClientsAction, McpSystem, Step } from "./types";

/** Marker file written inside each OpsCrew-managed standalone skill directory (`~/.agents/skills/`). */
export const SKILLS_MARKER_FILE = ".opscrew-managed";

const MarkerSchema = z.strictObject({
  managedBy: z.literal("opscrew"),
  version: z.string().min(1),
});

/** Default Codex standalone Agent Skills directory (`~/.agents/skills`, per OpenAI Codex docs). */
export function codexSkillsRoot(system: Pick<McpSystem, "home">): string {
  return path.join(system.home, ".agents", "skills");
}

/** Resolves the repository's `plugin/skills` directory when available beside this CLI checkout. */
export async function defaultSkillsSourceDir(): Promise<string | undefined> {
  const candidates = [
    // Monorepo source checkout: packages/cli/src/mcp-clients -> repo root
    fileURLToPath(new URL("../../../../plugin/skills", import.meta.url)),
    // Bundled CLI dist inside monorepo: packages/cli/dist -> repo root
    fileURLToPath(new URL("../../../plugin/skills", import.meta.url)),
  ];
  for (const dir of candidates) {
    if (await isDirectory(dir)) return dir;
  }
  return undefined;
}

async function isDirectory(target: string): Promise<boolean> {
  return stat(target).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

/** True when any filesystem entry (file, directory, or symlink) exists at `target`. */
async function pathExists(target: string): Promise<boolean> {
  return lstat(target).then(
    () => true,
    () => false,
  );
}

/** True only when `target` is a real non-symlink directory carrying OpsCrew's valid marker file. */
async function isManagedByOpscrew(skillDir: string): Promise<boolean> {
  try {
    const info = await lstat(skillDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const raw = await readFile(path.join(skillDir, SKILLS_MARKER_FILE), "utf8");
    return MarkerSchema.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
}

async function listOpscrewSkillNames(sourceDir: string): Promise<string[]> {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && /^opscrew-[a-z0-9-]+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Plans installing or removing OpsCrew's standalone Agent Skills under `~/.agents/skills/` for
 * Codex's IDE extension (which does not yet load `.codex-plugin` packages, feature 065 FR-6505).
 *
 * Non-destructive invariants:
 * - Never overwrites an existing skill directory lacking `.opscrew-managed`.
 * - On uninstall, removes only `opscrew-*` folders marked with `.opscrew-managed`.
 */
export async function codexSkillsStep(options: {
  action: McpClientsAction;
  version: string;
  system: McpSystem;
  skillsSourceDir?: string | undefined;
}): Promise<Step> {
  const targetRoot = codexSkillsRoot(options.system);

  if (options.action === "uninstall") {
    const existing = await readdir(targetRoot, { withFileTypes: true }).catch(() => []);
    const candidates = existing
      .filter((entry) => entry.isDirectory() && /^opscrew-[a-z0-9-]+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const managed: string[] = [];
    const skippedUnmanaged: string[] = [];
    for (const name of candidates) {
      if (await isManagedByOpscrew(path.join(targetRoot, name))) managed.push(name);
      else skippedUnmanaged.push(name);
    }
    if (managed.length === 0) {
      const note =
        skippedUnmanaged.length > 0
          ? ` (left unmanaged folder(s) untouched: ${skippedUnmanaged.join(", ")})`
          : "";
      return {
        app: "Codex",
        show: `Codex skills: no OpsCrew-managed skills found in ${targetRoot}${note}.`,
      };
    }
    const skipNote =
      skippedUnmanaged.length > 0
        ? `\n  (leaving unmanaged folder(s) untouched: ${skippedUnmanaged.join(", ")})`
        : "";
    return {
      app: "Codex",
      show: `Codex skills: removes ${managed.length} OpsCrew-managed skill(s) from ${targetRoot}: ${managed.join(", ")}.${skipNote}`,
      apply: async () => {
        for (const name of managed) {
          await rm(path.join(targetRoot, name), { recursive: true, force: true });
        }
        return {
          ok: true,
          text: `Codex skills: removed ${managed.join(", ")} from ${targetRoot}.`,
        };
      },
    };
  }

  const sourceDir = options.skillsSourceDir ?? (await defaultSkillsSourceDir());
  if (sourceDir === undefined || !(await isDirectory(sourceDir))) {
    return {
      app: "Codex",
      refused: true,
      show: `Codex skills: bundled OpsCrew skills folder was not found beside this CLI. Clone https://github.com/opscrew-hub/opscrew and copy plugin/skills/opscrew-* into ${targetRoot} (or pass --skills-dir <path>).`,
    };
  }

  const skills = await listOpscrewSkillNames(sourceDir);
  if (skills.length === 0) {
    return {
      app: "Codex",
      refused: true,
      show: `Codex skills: no opscrew-* skill folders found in ${sourceDir}.`,
    };
  }

  const conflicts: string[] = [];
  for (const name of skills) {
    const dest = path.join(targetRoot, name);
    if ((await pathExists(dest)) && !(await isManagedByOpscrew(dest))) {
      conflicts.push(name);
    }
  }
  if (conflicts.length > 0) {
    return {
      app: "Codex",
      refused: true,
      show: `Codex skills: refusing to overwrite unmanaged path(s) in ${targetRoot}: ${conflicts.join(", ")}. Move or remove them first, then run again.`,
    };
  }

  return {
    app: "Codex",
    show: `Codex skills: installs ${skills.length} OpsCrew skill(s) into ${targetRoot}: ${skills.join(", ")}.`,
    apply: async () => {
      await mkdir(targetRoot, { recursive: true });
      const marker = `${JSON.stringify({ managedBy: "opscrew", version: options.version }, null, 2)}\n`;
      const installed: string[] = [];
      const skipped: string[] = [];
      for (const name of skills) {
        const dest = path.join(targetRoot, name);
        // Re-check immediately before removal to prevent TOCTOU overwrites between preview and apply.
        if ((await pathExists(dest)) && !(await isManagedByOpscrew(dest))) {
          skipped.push(name);
          continue;
        }
        await rm(dest, { recursive: true, force: true });
        await cp(path.join(sourceDir, name), dest, { recursive: true });
        await writeFile(path.join(dest, SKILLS_MARKER_FILE), marker, "utf8");
        installed.push(name);
      }
      if (skipped.length > 0) {
        const installedPart = installed.length > 0 ? `installed ${installed.join(", ")}; ` : "";
        return {
          ok: false,
          text: `Codex skills: ${installedPart}skipped unmanaged path(s) created after preview in ${targetRoot}: ${skipped.join(", ")}.`,
        };
      }
      return {
        ok: true,
        text: `Codex skills: installed ${installed.join(", ")} into ${targetRoot}.`,
      };
    },
  };
}
