import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyWorkflowActionPins,
  diffWorkflowActionPins,
  parseWorkflowActionPins,
} from "../scripts/workflow-pins";
import { ACTIONS } from "./pins";

const WORKFLOW_URL = new URL(
  "../../../.github/workflows/opscrew-template-pins.yml",
  import.meta.url,
);
const PINS_URL = new URL("./pins.ts", import.meta.url);
const SCRIPT_PATH = fileURLToPath(new URL("../scripts/update-pins.mjs", import.meta.url));

describe("dormant template pins workflow (061 T6104)", () => {
  it("matches ACTIONS in pins.ts entry for entry (commit and tag)", async () => {
    const workflow = await readFile(WORKFLOW_URL, "utf8");
    const diffs = diffWorkflowActionPins(workflow, ACTIONS);
    expect(diffs, diffs.join("\n")).toEqual([]);
  });

  it("reports a plain message naming each differing, missing, or extra action", async () => {
    const workflow = await readFile(WORKFLOW_URL, "utf8");
    const bumpedSha = "a".repeat(40);
    const bumped = workflow.replace(ACTIONS.checkout, `actions/checkout@${bumpedSha} # v7.1.0`);
    const diffs = diffWorkflowActionPins(bumped, ACTIONS);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toContain("actions/checkout");
    expect(diffs[0]).toContain("v7.1.0");
    expect(diffs[0]).toContain("--from-workflow");

    const withoutLogin = workflow
      .split(/\r?\n/)
      .filter((line) => !line.includes("docker/login-action"))
      .join("\n");
    const missingDiffs = diffWorkflowActionPins(withoutLogin, ACTIONS);
    expect(missingDiffs).toHaveLength(1);
    expect(missingDiffs[0]).toContain("docker/login-action");
    expect(missingDiffs[0]).toContain("missing from");

    const withExtra = `${workflow.trimEnd()}\n      - uses: actions/cache@${"b".repeat(40)} # v4.2.0\n`;
    const extraDiffs = diffWorkflowActionPins(withExtra, ACTIONS);
    expect(extraDiffs).toHaveLength(1);
    expect(extraDiffs[0]).toContain("actions/cache");
    expect(extraDiffs[0]).toContain("missing from ACTIONS");
  });

  it("rejects duplicate or malformed pins in the workflow", () => {
    const duplicate = [
      `      - uses: ${ACTIONS.checkout}`,
      `      - uses: ${ACTIONS.checkout}`,
    ].join("\n");
    expect(() => parseWorkflowActionPins(duplicate)).toThrow(/Duplicate action actions\/checkout/);
    expect(() => parseWorkflowActionPins("      - uses: actions/checkout@v7\n")).toThrow(
      /owner\/name@<40-hex> # <tag>/,
    );
  });

  it("rewrites only the changed ACTIONS entries in pins.ts with tags, leaving everything else untouched", async () => {
    const pinsSource = await readFile(PINS_URL, "utf8");
    const workflow = await readFile(WORKFLOW_URL, "utf8");
    const nextCheckout = `actions/checkout@${"1".repeat(40)} # v7.2.0`;
    const nextUploadPages = `actions/upload-pages-artifact@${"2".repeat(40)} # v5.1.0`;
    const updatedWorkflow = workflow
      .replace(ACTIONS.checkout, nextCheckout)
      .replace(ACTIONS.uploadPagesArtifact, nextUploadPages);

    const { source, changes } = applyWorkflowActionPins(pinsSource, updatedWorkflow);
    expect(changes).toEqual([
      `ACTIONS.checkout: ${ACTIONS.checkout} → ${nextCheckout}`,
      `ACTIONS.uploadPagesArtifact: ${ACTIONS.uploadPagesArtifact} → ${nextUploadPages}`,
    ]);
    const beforeLines = pinsSource.split("\n");
    const afterLines = source.split("\n");
    expect(afterLines).toHaveLength(beforeLines.length);
    const changedLines = afterLines.filter((line, index) => line !== beforeLines[index]);
    expect(changedLines).toEqual([`  checkout: "${nextCheckout}",`, `    "${nextUploadPages}",`]);

    // Idempotent when already in sync.
    const second = applyWorkflowActionPins(source, updatedWorkflow);
    expect(second.changes).toEqual([]);
    expect(second.source).toBe(source);
  });

  it("runs `node scripts/update-pins.mjs --from-workflow` end-to-end without network", async () => {
    const dir = await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-pins-wf-"));
    try {
      const tmpPins = join(dir, "pins.ts");
      const tmpWorkflow = join(dir, "opscrew-template-pins.yml");
      const pinsSource = await readFile(PINS_URL, "utf8");
      const workflow = await readFile(WORKFLOW_URL, "utf8");
      const nextCheckout = `actions/checkout@${"9".repeat(40)} # v7.9.0`;
      const nextLogin = `docker/login-action@${"8".repeat(40)} # v4.9.1`;
      await writeFile(tmpPins, pinsSource, "utf8");
      await writeFile(
        tmpWorkflow,
        workflow.replace(ACTIONS.checkout, nextCheckout).replace(ACTIONS.login, nextLogin),
        "utf8",
      );

      const first = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--from-workflow", "--workflow", tmpWorkflow, "--pins", tmpPins],
        { encoding: "utf8" },
      );
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("ACTIONS.checkout");
      expect(first.stdout).toContain("ACTIONS.login");

      const rewritten = await readFile(tmpPins, "utf8");
      expect(rewritten).toContain(`checkout: "${nextCheckout}"`);
      expect(rewritten).toContain(`login: "${nextLogin}"`);
      // Unchanged entries stay identical.
      expect(rewritten).toContain(`deployPages: "${ACTIONS.deployPages}"`);

      // Second run reports everything is current and changes nothing.
      const second = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--from-workflow", "--workflow", tmpWorkflow, "--pins", tmpPins],
        { encoding: "utf8" },
      );
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("Every pin in pins.ts is current.");
      expect(await readFile(tmpPins, "utf8")).toBe(rewritten);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
