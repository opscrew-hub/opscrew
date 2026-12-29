import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { canonicalJson } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  applySwarmPreviewsPlan,
  inspectSwarmPreviewsHost,
  planSwarmPreviewsInstall,
  planSwarmPreviewsRemove,
  SWARM_PREVIEW_HELPER_PATH,
  swarmPreviewCommand,
  swarmPreviewKeyLine,
  swarmPreviewsPlanHash,
} from "./swarm-previews";

const CLUSTER = "cluster1234567890";
const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const APP = "shop-preview";
const REPO = "acme/shop";
const TEST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestsOnlyDoNotUseInProd123456";

const RECIPE_FILES = {
  "settings.env": `APP=${APP}\nSTACK_PREFIX=opscrew-${APP}-pr-\nCAP=3\nLIFETIME_DAYS=7\n`,
  "template/swarm-stack.yaml": 'version: "3.8"\nservices:\n  app:\n    image: "@IMAGE@"\n',
  "template/site.caddy": "pr-@N@-@R@.preview.example.com {\n}\n",
};
const MANIFEST = `${"a".repeat(64)}  settings.env\n`;
const HELPER = "#!/bin/sh\necho opscrew-swarm-preview\n";
const GC_SVC = "[Unit]\nDescription=GC\n";
const GC_TMR = "[Timer]\nOnCalendar=hourly\n";

function fakeRemote(handler?: (cmd: string, input?: string) => CommandResult): {
  remote: RemoteExec;
  calls: { cmd: string; input?: string }[];
} {
  const calls: { cmd: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.50",
    async run(cmd, options) {
      calls.push({ cmd, ...(options?.input === undefined ? {} : { input: options.input }) });
      return handler?.(cmd, options?.input) ?? { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { remote, calls };
}

function makeInstallPlan() {
  return planSwarmPreviewsInstall({
    app: APP,
    clusterId: CLUSTER,
    dataNodeId: NODE,
    repository: REPO,
    cap: 3,
    lifetimeDays: 7,
    memoryCapMb: 512,
    domain: "preview.example.com",
    publicKey: TEST_KEY,
    helperScript: HELPER,
    manifest: MANIFEST,
    recipeFiles: RECIPE_FILES,
    valueNames: ["STRIPE_KEY", "MODE"],
    gcServiceName: `opscrew-swarm-preview-gc-${APP}.service`,
    gcServiceUnit: GC_SVC,
    gcTimerName: `opscrew-swarm-preview-gc-${APP}.timer`,
    gcTimerUnit: GC_TMR,
  });
}

describe("Own Swarm previews host plan (Feature 113, T11312, ADR 0026 & ADR 0045)", () => {
  it("formats the forced-command path and restricted authorized_keys line", () => {
    expect(swarmPreviewCommand(APP)).toBe(`${SWARM_PREVIEW_HELPER_PATH} ${APP}`);
    expect(swarmPreviewKeyLine(`${TEST_KEY} laptop`, REPO, APP)).toBe(
      `restrict,command="${SWARM_PREVIEW_HELPER_PATH} ${APP}" ${TEST_KEY} opscrew-swarm-preview:${REPO}:${APP}`,
    );
  });

  it("produces deterministic plan hashes and keeps secret values out of the plan", () => {
    const planA = makeInstallPlan();
    const planB = makeInstallPlan();
    expect(swarmPreviewsPlanHash(planA)).toBe(swarmPreviewsPlanHash(planB));
    expect(planA.action).toBe("install");
    if (planA.action === "install") {
      expect(planA.stackPrefix).toBe(`opscrew-${APP}-pr-`);
      expect(planA.valueNames).toEqual(["MODE", "STRIPE_KEY"]);
      expect(planA.deleteData).toBe(true);
    }
  });

  it("refuses unsafe recipe paths, duplicate value names, and out-of-prefix removal stacks", () => {
    expect(() =>
      planSwarmPreviewsInstall({
        app: APP,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        repository: REPO,
        cap: 3,
        lifetimeDays: 7,
        memoryCapMb: 512,
        domain: "preview.example.com",
        publicKey: TEST_KEY,
        helperScript: HELPER,
        manifest: MANIFEST,
        recipeFiles: { ...RECIPE_FILES, "../evil": "x" },
        valueNames: [],
        gcServiceName: `opscrew-swarm-preview-gc-${APP}.service`,
        gcServiceUnit: GC_SVC,
        gcTimerName: `opscrew-swarm-preview-gc-${APP}.timer`,
        gcTimerUnit: GC_TMR,
      }),
    ).toThrow(/file name/);

    expect(() =>
      planSwarmPreviewsRemove({
        app: APP,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        activePreviewStacks: ["opscrew-shop"],
      }),
    ).toThrow(/out-of-prefix/);
  });

  it("enforces approvedHash, allowDestroy, confirmApp, file digests, and value key match before touching remote", async () => {
    const plan = makeInstallPlan();
    const hash = swarmPreviewsPlanHash(plan);
    const { remote, calls } = fakeRemote();
    const files = {
      helperScript: HELPER,
      manifest: MANIFEST,
      recipeFiles: RECIPE_FILES,
      gcServiceUnit: GC_SVC,
      gcTimerUnit: GC_TMR,
    };
    const secret = fakeSecret("stripe-live-key", "swarm-plan-test");
    const valuesEnv = `MODE=preview\nSTRIPE_KEY=${secret}\n`;

    // Wrong hash
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: "0".repeat(64),
        allowDestroy: true,
        confirmApp: APP,
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // Missing allowDestroy / wrong confirmApp
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: false,
        confirmApp: APP,
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: "wrong-app",
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });

    // Tampered recipe file
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: APP,
        files: { ...files, recipeFiles: { ...RECIPE_FILES, "settings.env": "TAMPERED=1\n" } },
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // Mismatched value keys
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: APP,
        files,
        valuesEnv: `MODE=preview\n`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Nothing touched remote for any refusal.
    expect(calls).toEqual([]);

    // Valid approved apply succeeds and streams values strictly on stdin (never in script or plan).
    await applySwarmPreviewsPlan(remote, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmApp: APP,
      files,
      valuesEnv,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toContain(`active true ${CLUSTER} ${NODE}`);
    expect(calls[0]?.cmd).toContain(SWARM_PREVIEW_HELPER_PATH);
    expect(calls[0]?.cmd).not.toContain(secret);
    expect(canonicalJson(plan)).not.toContain(secret);
    expect(calls[0]?.input?.split("\n")[0]).toBe(Buffer.from(valuesEnv, "utf8").toString("base64"));
  });

  it("removes forced-command key first, GC timer, and ONLY opscrew-<app>-pr-<N> stacks on remove", async () => {
    const plan = planSwarmPreviewsRemove({
      app: APP,
      clusterId: CLUSTER,
      dataNodeId: NODE,
      activePreviewStacks: [`opscrew-${APP}-pr-42`, `opscrew-${APP}-pr-7`],
    });
    const hash = swarmPreviewsPlanHash(plan);
    const { remote, calls } = fakeRemote();
    await applySwarmPreviewsPlan(remote, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmApp: APP,
    });
    expect(calls).toHaveLength(1);
    const cmd = calls[0]?.cmd ?? "";
    expect(cmd).toContain(`active true ${CLUSTER} ${NODE}`);
    // Key removal appears before stack removal.
    expect(cmd.indexOf("authorized_keys")).toBeLessThan(cmd.indexOf("docker stack rm"));
    expect(cmd).toContain(`opscrew-${APP}-pr-`);
    expect(cmd).toContain(`opscrew-swarm-preview-gc-${APP}.timer`);
  });

  it("inspectSwarmPreviewsHost separates preview stacks from non-preview stacks read-only", async () => {
    const { remote } = fakeRemote(() => ({
      exitCode: 0,
      stdout: [
        "---SWARM---",
        `active true ${CLUSTER} ${NODE}`,
        "---STACKS---",
        "opscrew-shop",
        `opscrew-${APP}-pr-12`,
        `opscrew-${APP}-pr-3`,
        "opscrew-other-pr-1",
        "---FILES---",
        "HELPER=1",
        "MANIFEST=1",
        "GC_TIMER=0",
      ].join("\n"),
      stderr: "",
    }));
    const facts = await inspectSwarmPreviewsHost(remote, APP);
    expect(facts).toEqual({
      active: true,
      controlAvailable: true,
      clusterId: CLUSTER,
      nodeId: NODE,
      previewStacks: [`opscrew-${APP}-pr-12`, `opscrew-${APP}-pr-3`],
      otherStacks: ["opscrew-other-pr-1", "opscrew-shop"],
      hasHelper: true,
      hasManifest: true,
      hasGcTimer: false,
    });
  });
});
