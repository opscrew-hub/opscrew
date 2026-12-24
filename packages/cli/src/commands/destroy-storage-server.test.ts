import {
  allocateNetwork,
  type DestroyOptions,
  type DestroyPreview,
  type DestroyResult,
  destroyConfirmNames,
  type PhaseDeps,
} from "@opscrew/agents";
import { testKeyMaker, testPlan } from "@opscrew/agents/testing";
import type { ApprovalDecision } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import * as planSchema from "@opscrew/plan-schema";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  vi.restoreAllMocks();
  await project?.cleanup();
  project = undefined;
});

function storageSplitPlan(own = false) {
  const base = testPlan({ domain: "shop.example.com", deployed: true, userSecret: false });
  const split = {
    ...base,
    servers: [
      own
        ? {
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
          }
        : {
            name: "files",
            target: {
              provider: "hetzner" as const,
              mode: "vps-compose" as const,
              location: "fsn1",
              serverType: "cx23",
              backups: false,
            },
            storage: {
              kind: "sftp-links" as const,
              hostname: "storage.shop.example.com",
              volumeGb: 50,
            },
          },
    ],
  };
  const parsed = DeployPlanSchema.parse({
    ...split,
    servers: [
      {
        name: "files",
        target: { provider: "own" as const, mode: "vps-compose" as const, arch: "amd64" as const },
        storage: {
          kind: "sftp-links" as const,
          hostname: "storage.shop.example.com",
          dir: "/mnt/files",
        },
      },
    ],
    network: allocateNetwork(
      split,
      { files: { udpPortsInUse: [], wireguardInterfaces: [] } },
      testKeyMaker(),
    ).network,
  });
  if (own) return parsed;
  // Cloud provider volumes land in Wave 5; construct the cloud storage server shape on top of
  // the validated plan to exercise the CLI's cloud-volume confirmation path.
  return { ...parsed, servers: split.servers };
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
  options: { typed?: string[]; deletesVolume?: boolean; own?: boolean } = {},
) {
  project = await tempProject();
  const plan = storageSplitPlan(options.own === true);
  if (options.own === true) {
    await writeProjectPlan(project, plan);
  } else {
    // Write a valid plan file so project discovery succeeds, and stub readDeployedPlan to return the
    // cloud-volume plan shape until Wave 5 enables cloud volume declarations in plan-schema.
    await writeProjectPlan(project, storageSplitPlan(true));
    vi.spyOn(planSchema, "readDeployedPlan").mockResolvedValue({ plan } as never);
  }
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
  it("lists <app>-<server>-volume for cloud storage servers and none for own storage servers (L3)", () => {
    expect(destroyConfirmNames(storageSplitPlan(false))).toEqual([
      "shop",
      "shop-files",
      "shop-files-volume",
    ]);
    expect(destroyConfirmNames(storageSplitPlan(true))).toEqual(["shop"]);
  });

  it("requires <app>-<server>-volume beside the app name with --confirm on a cloud storage server (F9)", async () => {
    const missing = await destroy({ confirm: ["shop"] }, { own: false });
    expect(missing.code).toBe(1);
    expect(missing.ctx.errors).toContain("shop-files-volume");

    const ok = await destroy({ confirm: ["shop", "shop-files-volume"] }, { own: false });
    expect(ok.code, ok.ctx.errors).toBe(0);
    expect(ok.teardown.confirmed).toEqual([
      { name: "shop", answer: true },
      { name: "shop-files-volume", answer: true },
    ]);
  });

  it("asks for <app>-<server>-volume interactively beside the app name when a volume is deleted", async () => {
    const r = await destroy({}, { own: true, typed: ["shop", "shop-files-volume"] });
    expect(r.code, r.ctx.errors).toBe(0);
    expect(r.teardown.confirmed).toEqual([
      { name: "shop", answer: true },
      { name: "shop-files-volume", answer: true },
    ]);
  });

  it("does not ask for the volume name when only an attachment changes", async () => {
    const r = await destroy({ confirm: ["shop"] }, { own: true, deletesVolume: false });
    expect(r.code, r.ctx.errors).toBe(0);
    expect(r.teardown.confirmed).toEqual([{ name: "shop", answer: true }]);
  });

  it("does not include a volume name in --confirm for an own storage server (L3)", async () => {
    const rejected = await destroy(
      { confirm: ["shop", "shop-files-volume"] },
      { own: true, deletesVolume: false },
    );
    expect(rejected.code).toBe(1);
    expect(rejected.ctx.errors).toContain("shop-files-volume");
  });
});
