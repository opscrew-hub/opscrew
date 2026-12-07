import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandResult, CommandRunner } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UiPrompts } from "../ui/prompts";
import { codexSkillsRoot, codexSkillsStep, SKILLS_MARKER_FILE } from "./codex-skills";
import { runMcpClients } from "./run";

const REPO_SKILLS = fileURLToPath(new URL("../../../../plugin/skills", import.meta.url));
const VERSION = "0.2.14";

const NO_CLAUDE: CommandRunner = {
  async run(command): Promise<CommandResult> {
    throw new OpsCrewError("COMMAND_FAILED", `Could not run ${command}: not installed.`);
  },
};

const UNUSED_PROMPTS: UiPrompts = {
  select: () => Promise.reject(new Error("unexpected")),
  multiselect: () => Promise.reject(new Error("unexpected")),
  text: () => Promise.reject(new Error("unexpected")),
  password: () => Promise.reject(new Error("unexpected")),
  confirm: () => Promise.reject(new Error("unexpected")),
  isCancel: (_value): _value is symbol => false,
};

let dir: string;
let home: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-desktop-clients-"));
  home = path.join(dir, "home");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("desktop and editor client guards (feature 065)", () => {
  it("skips global Antigravity mcp_config.json during auto-discovery when the Antigravity plugin is installed, and warns on explicit --client antigravity", async () => {
    const pluginDir = path.join(home, ".gemini", "config", "plugins", "opscrew");
    await mkdir(path.join(pluginDir, ".antigravity-plugin"), { recursive: true });
    await writeFile(
      path.join(pluginDir, ".antigravity-plugin", "plugin.json"),
      '{"name":"opscrew"}\n',
    );
    await writeFile(path.join(pluginDir, "mcp_config.json"), '{"mcpServers":{"opscrew":{}}}\n');

    const globalMcpFile = path.join(home, ".gemini", "config", "mcp_config.json");
    let autoOut = "";
    const autoCode = await runMcpClients({
      action: "install",
      clients: undefined,
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        autoOut += text;
      },
    });
    expect(autoCode).toBe(0);
    expect(autoOut).toContain("Antigravity plugin is already installed");
    expect(autoOut).toContain("avoid duplicate MCP servers");
    expect(existsSync(globalMcpFile)).toBe(false);

    let explicitOut = "";
    const explicitCode = await runMcpClients({
      action: "install",
      clients: ["antigravity"],
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        explicitOut += text;
      },
    });
    expect(explicitCode).toBe(0);
    expect(explicitOut).toContain("Warning — OpsCrew's Antigravity plugin is already installed");
    expect(explicitOut).toContain("registers two opscrew MCP servers");
    expect(existsSync(globalMcpFile)).toBe(true);
  });

  it("installs and uninstalls Codex standalone Agent Skills in ~/.agents/skills/ without touching unmanaged or non-OpsCrew skills", async () => {
    const codexDir = path.join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const skillsRoot = codexSkillsRoot({ home });
    const userCustomSkill = path.join(skillsRoot, "my-custom-skill");
    await mkdir(userCustomSkill, { recursive: true });
    await writeFile(path.join(userCustomSkill, "SKILL.md"), "# User custom skill\n", "utf8");

    // 1. Install Codex config + standalone skills
    let installOut = "";
    const installCode = await runMcpClients({
      action: "install",
      clients: ["codex"],
      skills: true,
      skillsSourceDir: REPO_SKILLS,
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        installOut += text;
      },
    });
    expect(installCode, installOut).toBe(0);
    expect(installOut).toContain("Codex skills: installed");
    expect(existsSync(path.join(skillsRoot, "opscrew-deploy", "SKILL.md"))).toBe(true);
    expect(
      existsSync(path.join(skillsRoot, "opscrew-deploy", "references", "bug-reporting.md")),
    ).toBe(true);
    const marker = JSON.parse(
      await readFile(path.join(skillsRoot, "opscrew-deploy", SKILLS_MARKER_FILE), "utf8"),
    );
    expect(marker).toEqual({ managedBy: "opscrew", version: VERSION });
    expect(existsSync(path.join(userCustomSkill, "SKILL.md"))).toBe(true);

    // 2. Uninstall removes only OpsCrew-managed skill folders, keeping user's custom skill
    let uninstallOut = "";
    const uninstallCode = await runMcpClients({
      action: "uninstall",
      clients: ["codex"],
      skills: true,
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        uninstallOut += text;
      },
    });
    expect(uninstallCode, uninstallOut).toBe(0);
    expect(existsSync(path.join(skillsRoot, "opscrew-deploy"))).toBe(false);
    expect(existsSync(path.join(userCustomSkill, "SKILL.md"))).toBe(true);

    // 3. Negative: refuses to overwrite an unmanaged opscrew-scan folder lacking .opscrew-managed
    const unmanagedOpscrew = path.join(skillsRoot, "opscrew-scan");
    await mkdir(unmanagedOpscrew, { recursive: true });
    await writeFile(path.join(unmanagedOpscrew, "SKILL.md"), "# Hand-edited skill\n", "utf8");

    let conflictOut = "";
    const conflictCode = await runMcpClients({
      action: "install",
      clients: ["codex"],
      skills: true,
      skillsSourceDir: REPO_SKILLS,
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        conflictOut += text;
      },
    });
    expect(conflictCode).toBe(1);
    expect(conflictOut).toContain("refusing to overwrite unmanaged path");
    expect(conflictOut).toContain("opscrew-scan");
    expect(await readFile(path.join(unmanagedOpscrew, "SKILL.md"), "utf8")).toBe(
      "# Hand-edited skill\n",
    );

    // 4. Negative: refuses to overwrite a regular file (not just a directory) at a skill path
    await rm(unmanagedOpscrew, { recursive: true, force: true });
    await writeFile(path.join(skillsRoot, "opscrew-adapt"), "personal notes\n", "utf8");
    let fileConflictOut = "";
    const fileConflictCode = await runMcpClients({
      action: "install",
      clients: ["codex"],
      skills: true,
      skillsSourceDir: REPO_SKILLS,
      yes: true,
      interactive: false,
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      prompts: UNUSED_PROMPTS,
      out: (text) => {
        fileConflictOut += text;
      },
    });
    expect(fileConflictCode).toBe(1);
    expect(fileConflictOut).toContain("refusing to overwrite unmanaged path");
    expect(fileConflictOut).toContain("opscrew-adapt");
    expect(await readFile(path.join(skillsRoot, "opscrew-adapt"), "utf8")).toBe("personal notes\n");

    // 5. Negative (TOCTOU): path created between preview and apply() is skipped and left untouched
    await rm(path.join(skillsRoot, "opscrew-adapt"), { force: true });
    const step = await codexSkillsStep({
      action: "install",
      version: VERSION,
      system: { home, env: {}, platform: "linux", runner: NO_CLAUDE },
      skillsSourceDir: REPO_SKILLS,
    });
    expect(step.refused).toBeUndefined();
    expect(step.apply).toBeDefined();
    // Simulate another tool creating an unmanaged opscrew-rotate folder after preview.
    const lateDir = path.join(skillsRoot, "opscrew-rotate");
    await mkdir(lateDir, { recursive: true });
    await writeFile(path.join(lateDir, "SKILL.md"), "# Created after preview\n", "utf8");
    const lateRes = await step.apply?.();
    expect(lateRes?.ok).toBe(false);
    expect(lateRes?.text).toContain("skipped unmanaged path(s) created after preview");
    expect(lateRes?.text).toContain("opscrew-rotate");
    expect(await readFile(path.join(lateDir, "SKILL.md"), "utf8")).toBe(
      "# Created after preview\n",
    );
  });
});
