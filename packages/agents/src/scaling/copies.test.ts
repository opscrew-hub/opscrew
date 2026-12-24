import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stagingPlan } from "../snapshot/__fixtures__/world";
import { autoscalerCommand } from "./copies";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("autoscalerCommand", () => {
  it.each([
    [undefined, ""],
    [".stopped", "held"],
    // Closed for maintenance (107): the controller starts and stops nothing either.
    [".maintenance", "held"],
  ])("says whether the copies wait, with %s in the app's folder", async (marker, said) => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-copies-"));
    folders.push(folder);
    if (marker !== undefined) await writeFile(join(folder, marker), "{}\n");
    const [, question = ""] = autoscalerCommand(stagingPlan([])).split(
      "==opscrew-controllers:held'; ",
    );
    expect(question).toContain("if ");
    const { stdout, status } = spawnSync("sh", ["-c", question], { cwd: folder, encoding: "utf8" });
    expect([status, stdout.trim()]).toEqual([0, said]);
  });
});
