import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  GAME_RELEASE_FILE,
  GAME_RELEASE_WAITING_FILE,
  type HostPlan,
  hostPlanHash,
  type LinuxGsmFacts,
  START_SCRIPT_MINUTES,
  startScriptHelperPath,
  startScriptStateDir,
} from "@opscrew/connector-ssh-host";
import { NodeCommandRunner, sha256Hex } from "@opscrew/core";
import { renderNativeGameAgentScript, renderWorkflowFiles } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { linuxGsmDifferences } from "../drift/linuxgsm";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { cloudLinuxGsmPlan } from "./linuxgsm";
import { otherReleaseWaitsNote, readStartScript, startScriptApprovalNote } from "./start-script";

const SCRIPT = "scripts/install-mods.sh";
const LIST = "config/mods.txt";
const BODY = "#!/bin/bash\necho mods\n";

function gamePlan(startScript?: { path: string; files?: string[] }): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "armarserver",
        ...(startScript === undefined ? {} : { startScript }),
      },
      agent: { enabled: true, console: "linuxgsm", allowedActions: ["status", "restart"] },
    },
  });
}
const plan = gamePlan({ path: SCRIPT, files: [LIST] });

/** A checkout with `files` committed; a `link:` value is a symbolic link to the rest of it. */
async function checkout(files: Record<string, string | Buffer>) {
  const { root } = await createProject(plan);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  const commit = (changes: Record<string, string | Buffer>) => {
    for (const [path, content] of Object.entries(changes)) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      if (typeof content === "string" && content.startsWith("link:")) {
        symlinkSync(content.slice(5), file);
      } else writeFileSync(file, content);
      git("add", "-f", path);
    }
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "files");
  };
  commit(files);
  const deps = await createTestPhaseDeps({ root, runner: new NodeCommandRunner() });
  return { root, deps, commit };
}
const readFrom = async (files: Record<string, string | Buffer>, p = plan) =>
  readStartScript((await checkout(files)).deps, p);

describe("a native game's start script in provision (#609)", () => {
  it("reads it as the commit has it, not as the working copy", async () => {
    const { root, deps } = await checkout({ [SCRIPT]: BODY, [LIST]: "one\n" });
    writeFileSync(join(root, SCRIPT), "#!/bin/bash\necho not committed\n");
    const script = await readStartScript(deps, plan);
    expect(script).toMatchObject({ path: SCRIPT, files: [LIST], sha256: sha256Hex(BODY) });
    const tar = (...args: string[]) =>
      spawnSync("tar", [...args, "-f", "-", SCRIPT], { input: script?.release, encoding: "utf8" });
    expect(tar("-xO")).toMatchObject({ status: 0, stdout: BODY, stderr: "" });
    expect(
      spawnSync("tar", ["-tf", "-"], { input: script?.release, encoding: "utf8" }).stdout,
    ).toBe(`${SCRIPT}\n${LIST}\n`);
    expect(await readStartScript(deps, gamePlan())).toBeUndefined();
  });

  it("refuses what the server couldn't run, before any change", async () => {
    await expect(readFrom({ [SCRIPT]: BODY })).rejects.toThrow(`${LIST}, which`);
    await expect(readFrom({ [SCRIPT]: "echo mods\n", [LIST]: "" })).rejects.toThrow(
      "its first line doesn't name the program",
    );
    await expect(readFrom({ [SCRIPT]: BODY.replaceAll("\n", "\r\n"), [LIST]: "" })).rejects.toThrow(
      "Windows line endings",
    );
    await expect(
      readFrom({ [SCRIPT]: BODY, [LIST]: Buffer.from([0xff, 0xfe, 0x00]) }),
    ).rejects.toThrow("could not read");
    await expect(
      readFrom({ [SCRIPT]: `${BODY}${"#".repeat(256 * 1024)}`, [LIST]: "" }),
    ).rejects.toThrow("The game's start script");
    await expect(readFrom({ [SCRIPT]: BODY, [LIST]: "x".repeat(600 * 1024) })).rejects.toThrow(
      "larger than 512 KiB",
    );
  });

  it.skipIf(process.platform === "win32")("refuses a link, and a file behind one", async () => {
    await expect(readFrom({ [SCRIPT]: BODY, [LIST]: "link:/etc/passwd" })).rejects.toThrow(
      "is a link or a folder",
    );
    await expect(
      readFrom({ [SCRIPT]: BODY, "real/mods.txt": "one\n", config: "link:real" }),
    ).rejects.toThrow("is not in the checkout's last commit");
  });

  it("binds the script to the host plan's hash, and the approval says what may run", async () => {
    const { deps, commit } = await checkout({ [SCRIPT]: BODY, [LIST]: "one\n" });
    const hostPlan = async () =>
      cloudLinuxGsmPlan(plan, undefined, {
        startScript: await readStartScript(deps, plan),
      }) as HostPlan;
    const first = await hostPlan();
    expect(first.steps.find((step) => step.id === "linuxgsm")?.params.startScriptSha256).toBe(
      sha256Hex(BODY),
    );
    expect(first.steps.find((step) => step.id !== "linuxgsm")?.params.startScript).toBe(true);
    commit({ [SCRIPT]: `${BODY}echo more\n` });
    expect(hostPlanHash(await hostPlan())).not.toBe(hostPlanHash(first));
    expect(() => cloudLinuxGsmPlan(plan, undefined)).toThrow("was not read");
    const note = startScriptApprovalNote(plan);
    expect(note).toContain(SCRIPT);
    expect(note).toContain(`The files it reads (${LIST}) are not part of the approval`);
    expect(note).toContain("up to 30 minutes");
    expect(note).toContain("no memory limit of its own");
    expect(note).toContain("256 KiB");
    expect(note).toContain("last 20 lines");
    const limited = structuredClone(plan);
    if (limited.gameServer?.linuxgsm) limited.gameServer.linuxgsm.memoryMb = 2048;
    expect(startScriptApprovalNote(limited)).toContain("the game's memory limit of 2048 MB");
    expect(startScriptApprovalNote(gamePlan())).toBeUndefined();
  });

  it("says when the last deploy brought other files than the commit it approves", async () => {
    const { deps } = await checkout({ [SCRIPT]: BODY, [LIST]: "one\n" });
    const script = await readStartScript(deps, plan);
    const digest = sha256Hex(`${sha256Hex(BODY)}  ${SCRIPT}\n${sha256Hex("one\n")}  ${LIST}\n`);
    expect(script?.digest).toBe(digest);
    const note = (startScriptWaiting?: string) =>
      otherReleaseWaitsNote(script, { userPresent: true, startScriptWaiting } as LinuxGsmFacts);
    const names = `${sha256Hex(BODY)} ${SCRIPT} ${LIST}`;
    expect(note()).toBeUndefined();
    expect(note(`${names} ${digest}`)).toBeUndefined();
    expect(note(`${names} ${"0".repeat(64)}`)).toContain("run the deploy workflow for it");
  });

  it("shows a changed script and a missing release as drift", async () => {
    const { deps } = await checkout({ [SCRIPT]: BODY, [LIST]: "one\n" });
    const script = await readStartScript(deps, plan);
    const step = cloudLinuxGsmPlan(plan, undefined, { startScript: script })?.steps[0];
    const facts = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
      serverScriptPresent: true,
      unitActive: true,
      startScriptHelperStat: "0:0:755",
      startScriptStateStat: "0:0:755",
      startScriptHelperSha256: String(step?.params.startScriptHelperSha256),
      startScriptDeployed: `${sha256Hex(BODY)} ${SCRIPT} ${LIST}`,
    };
    const details = (changed: object) =>
      linuxGsmDifferences(plan, { ...facts, ...changed }, script)
        .map((difference) => difference.detail)
        .filter((detail) => detail.includes("start script"));
    expect(details({})).toEqual([]);
    expect(details({ startScriptHelperSha256: "0".repeat(64) })[0]).toContain(
      "is not the one approved for the server",
    );
    expect(details({ startScriptDeployed: undefined })[0]).toContain("files on the server lack");
  });

  it("names the same files on the server in the deploy, the agent and the host plan", () => {
    const app = plan.app.name;
    const ctx = { github: { owner: "acme", repo: "game" } } as Parameters<
      typeof renderWorkflowFiles
    >[1];
    const workflow = renderWorkflowFiles(plan, ctx)
      .map((file) => file.content)
      .join("\n");
    expect(workflow).toContain(startScriptHelperPath(app));
    expect(workflow).toContain(GAME_RELEASE_FILE);
    expect(workflow).toContain(GAME_RELEASE_WAITING_FILE);
    const agent = renderNativeGameAgentScript(plan);
    expect(agent).toContain(
      `"${startScriptStateDir("x").replace(/x$/, "")}" + app + "/last-start"`,
    );
    expect(agent).toContain(`${START_SCRIPT_MINUTES} * 60000`);
  });
});
