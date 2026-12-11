import {
  allocateNetwork,
  type DestroyOptions,
  type DestroyPreview,
  type DestroyResult,
  type PhaseDeps,
} from "@opscrew/agents";
import { testKeyMaker, testPlan } from "@opscrew/agents/testing";
import type { ApprovalDecision } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { CliExit } from "../exit";
import { writeProjectPlan } from "../ui/__fixtures__/deploy";
import {
  projectContext,
  ScriptedPrompts,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";
import { type DestroyFlags, runDestroyCommand } from "./destroy";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

function storageSplitPlan() {
  const base = testPlan({ domain: "shop.example.com", deployed: true, userSecret: false });
  const split = {
    ...base,
    servers: [
      {
        name: "files",
        target: {
          provider: "own" as const,
          mode: "vps-compose" as const,
          arch: "amd64" as const,
        },
        storage: {
          kind: "sftp-links" as const,
          hostname: "storage.shop.example.com",
          dir: "/mnt/files",
        },
      },
    ],
  };
  return DeployPlanSchema.parse({
    ...split,
    network: allocateNetwork(
      split,
      { files: { udpPortsInUse: [], wireguardInterfaces: [] } },
      testKeyMaker(),
    ).network,
  });
}

interface Teardown {
  confirmed: { name: string; answer: boolean }[];
  decision?: ApprovalDecision;
}

function fakeStorageDestroy(teardown: Teardown, deletesVolume = true) {
  return async (deps: PhaseDeps, options: DestroyOptions): Promise<DestroyResult> => {
    const preview: DestroyPreview = {
      name: "shop",
      provider: "hetzner",
      deleteProtection: true,
      resources: [],
      snapshot: false,
    };
    const prompts = [
      preview,
      ...(deletesVolume ? [{ ...preview, name: "shop-files-volume", server: "files-volume" }] : []),
    ];
    for (const asked of prompts) {
      const answer = (await options.confirm?.(asked)) ?? false;
      teardown.confirmed.push({ name: asked.name, answer });
      if (!answer) {
        throw new OpsCrewError(
          "APPROVAL_REFUSED",
          `The name ${asked.name} was not confirmed, so nothing was deleted.`,
          { hint: `Run \`opscrew destroy\` again and type ${asked.name} when asked.` },
        );
      }
    }
    teardown.decision = await deps.approvals.request({
      kind: "iac-apply",
      title: "Delete shop, shop-files, and shop-files-volume on Hetzner Cloud",
      details: "- module.volume_files.hcloud_volume.this",
      planHash: "cd".repeat(32),
      allowDestroy: true,
      confirmPhrase: "shop",
    });
    return { destroyed: [], secretsRemoved: [], remaining: [] };
  };
}

async function destroy(
  flags: DestroyFlags,
  options: { typed?: string[]; deletesVolume?: boolean } = {},
) {
  project = await tempProject();
  await writeProjectPlan(project, storageSplitPlan());
  const prompts = new ScriptedPrompts(options.typed ?? []);
  const ctx = projectContext(project, { interactive: options.typed !== undefined });
  withServices(ctx, { prompts });
  const teardown: Teardown = { confirmed: [] };
  const code = await runDestroyCommand(
    ctx,
    flags,
    fakeStorageDestroy(teardown, options.deletesVolume !== false),
  ).then(
    () => 0,
    (error: unknown) => (error instanceof CliExit ? error.exitCode : -1),
  );
  return { ctx, prompts, teardown, code };
}

describe("opscrew destroy with a storage server volume (T7614)", () => {
  it("requires <app>-<server>-volume beside the app name with --confirm in a script", async () => {
    const missing = await destroy({ confirm: ["shop"] });
    expect(missing.code).toBe(1);
    expect(missing.ctx.errors).toContain("shop-files-volume");

    const ok = await destroy({ confirm: ["shop", "shop-files-volume"] });
    expect(ok.code, ok.ctx.errors).toBe(0);
    expect(ok.teardown.confirmed).toEqual([
      { name: "shop", answer: true },
      { name: "shop-files-volume", answer: true },
    ]);
  });

  it("asks for <app>-<server>-volume interactively beside the app name", async () => {
    const r = await destroy({}, { typed: ["shop", "shop-files-volume"] });
    expect(r.code, r.ctx.errors).toBe(0);
    expect(r.teardown.confirmed).toEqual([
      { name: "shop", answer: true },
      { name: "shop-files-volume", answer: true },
    ]);
  });

  it("does not ask for the volume name when only an attachment changes", async () => {
    const r = await destroy({ confirm: ["shop"] }, { deletesVolume: false });
    expect(r.code, r.ctx.errors).toBe(0);
    expect(r.teardown.confirmed).toEqual([{ name: "shop", answer: true }]);
  });
});
