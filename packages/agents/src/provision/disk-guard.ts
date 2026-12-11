import type { ComputeCatalog } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { appServerVariables } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import {
  applied,
  appServerChange,
  deployedExtraServers,
  extraServerChanges,
  type ServerChange,
  type ServerSize,
} from "../design/server-changes";
import { providerProfile } from "../providers";
import { planFile } from "../runners";
import { createdTarget } from "./created";
import { committedTfvars } from "./render";

/** What {@link requireNoSmallerDisk} needs. */
interface DiskGuardInput {
  root: string;
  plan: DeployPlan;
  /**
   * The provider's catalogue, live or static (design's `resolveCatalog`), for `location`; without
   * one, the provider's own (a creator's sizes, which no location narrows).
   */
  catalogFor: (provider: CloudProvider, location?: string) => Promise<ComputeCatalog>;
  /** The command the hint names, for example `opscrew provision`. */
  command: string;
}

/** A deployed server the plan gives another type in the same location. */
interface Resize {
  name: string;
  provider: CloudProvider;
  change: ServerChange;
}

/**
 * The servers OpsCrew created for `plan`'s app (the app's, by `app`, and the extra ones) as
 * provision last rendered them: each one's location and type in the committed
 * `terraform.tfvars.json`. A server the file doesn't hold is absent; the extra servers only once
 * the plan was applied or planned.
 */
export async function renderedServers(
  root: string,
  plan: DeployPlan,
): Promise<Map<string, ServerSize>> {
  const servers = plan.servers ?? [];
  const rendered = await deployedExtraServers(
    root,
    plan,
    plan,
    servers.map((s) => s.name),
  );
  if (isCloudProvider(plan.target.provider)) {
    const tfvars = await committedTfvars(root, plan);
    const names = appServerVariables();
    const location = tfvars?.[names.location];
    const serverType = tfvars?.[names.serverType];
    if (typeof location === "string" && typeof serverType === "string") {
      rendered.set(APP_SERVER, { location, serverType });
    }
  }
  return rendered;
}

/**
 * The deployed servers (the app's and the extra ones) the plan resizes. Each deployed server is as
 * provision last rendered it ({@link renderedServers}), which stands in for the plan before the
 * edit.
 */
async function resizes(root: string, plan: DeployPlan): Promise<Resize[]> {
  const found: Resize[] = [];
  const rendered = await renderedServers(root, plan);
  const { target } = plan;
  const last = rendered.get(APP_SERVER);
  if (last !== undefined && isCloudTarget(target)) {
    const app = appServerChange({ ...plan, target: { ...target, ...last } }, plan);
    if (app?.kind === "resize") {
      found.push({ name: APP_SERVER, provider: target.provider, change: app });
    }
  }
  const servers = plan.servers ?? [];
  const changes = extraServerChanges(rendered, servers);
  for (const { name, target } of servers) {
    const change = changes.get(name);
    // Only cloud servers have changes; the check narrows the provider's type.
    if (change?.kind === "resize" && target.provider !== "own") {
      found.push({ name, provider: target.provider, change });
    }
  }
  return found;
}

/**
 * The disk check of the own server OpsCrew created for `plan` (`target.created`) against the size
 * the own root last rendered (the committed `server_type`), by the creator's catalogue: a refusal
 * when the planned size has a smaller disk, a warning when the catalogue doesn't list either size
 * (a custom one). Neither without a created server or for the same size.
 */
async function createdDisk(
  root: string,
  plan: DeployPlan,
  catalogFor: DiskGuardInput["catalogFor"],
): Promise<{ refusal?: string; warning?: string }> {
  const created = createdTarget(plan);
  if (created === undefined) return {};
  const before = (await committedTfvars(root, plan))?.[appServerVariables().serverType];
  if (typeof before !== "string" || before === created.serverType) return {};
  const offers = await (await catalogFor(created.provider)).listOffers();
  const diskOf = (type: string) => offers.find((o) => o.id === type)?.diskGb;
  const from = diskOf(before);
  const to = diskOf(created.serverType);
  const { displayName, serverNoun } = providerProfile(created.provider);
  const shrinks = `${displayName} can't make a ${serverNoun}'s disk smaller`;
  if (from === undefined || to === undefined) {
    const missing = [before, created.serverType].filter((type) => diskOf(type) === undefined);
    return {
      warning: `${displayName}'s catalogue doesn't list ${missing.join(" or ")}, so OpsCrew couldn't check that the ${serverNoun} OpsCrew created keeps at least the disk of ${before}. ${shrinks}: check the size before you approve.`,
    };
  }
  if (to >= from) return {};
  return {
    refusal: `The ${serverNoun} OpsCrew created can't move from ${before} (${from} GB disk) to ${created.serverType} (${to} GB): ${shrinks}. Set target.created.serverType back to ${before}, or pick a size with at least ${from} GB of disk.`,
  };
}

/**
 * Refuses, before any change, a plan that moves a deployed Hetzner Cloud server or DigitalOcean
 * Droplet (the app's or an extra one) to a type with a smaller disk: neither provider can make a
 * disk smaller, and Hetzner Cloud refuses only after it has switched the server off, leaving it
 * off. A type the provider's catalogue says it can't place in the location now is refused the
 * same way, since the type change switches the server off before it fails. Disks come from the
 * provider's catalogue (a type's disk, wherever it is sold); a type it
 * doesn't list is a warning, returned. A new server, a replaced one (another location) and a
 * larger or equal disk pass. An own server OpsCrew created is refused the same way when its
 * `target.created.serverType` has a smaller disk than the size last rendered; a custom size passes
 * with a warning.
 * Known gaps: a first apply that failed after creating a server leaves
 * no `lastApplyAt`, so its servers aren't checked, and neither is a type a `--plan-only` run from
 * before this check already wrote into `terraform.tfvars.json`.
 *
 * @throws OpsCrewError `INVALID_INPUT` naming each server, its two types and their disks.
 */
export async function requireNoSmallerDisk(input: DiskGuardInput): Promise<string[]> {
  const { root, plan, catalogFor, command } = input;
  if (!applied(plan)) return [];
  const refusals: string[] = [];
  const warnings: string[] = [];
  for (const { name, provider, change } of await resizes(root, plan)) {
    const { before, after } = change;
    const profile = providerProfile(provider);
    const noun = profile.serverNoun;
    // Measured at Hetzner (research R5, S1): it switches the server off before it refuses.
    const switchedOff = cloudProvider(provider).offering.offAfterRefusedResize
      ? `, and the attempt would leave the ${noun} switched off`
      : "";
    const shrinks = `${profile.displayName} can't make a ${noun}'s disk smaller${switchedOff}`;
    // A type's disk is the type's own: look it up wherever the type is still sold.
    const offers = await (await catalogFor(provider, before.location)).listOffers();
    // A type the provider can't place there now: the type change switches the server off before
    // it fails (Hetzner, live 2026-11-20), so it is refused before anything changes.
    const placed = offers.find((o) => o.id === after.serverType && o.location === after.location);
    if (placed !== undefined && !placed.available) {
      refusals.push(
        `Server ${name} can't move to ${after.serverType} now: ${profile.displayName} has none free in ${after.location} right now${switchedOff}. Set its serverType back to ${before.serverType} or pick a type ${profile.displayName} has there, or run \`${command}\` again later.`,
      );
      continue;
    }
    const diskOf = (type: string) => offers.find((o) => o.id === type)?.diskGb;
    const from = diskOf(before.serverType);
    const to = diskOf(after.serverType);
    if (from === undefined || to === undefined) {
      const missing = [before.serverType, after.serverType].filter(
        (type) => diskOf(type) === undefined,
      );
      warnings.push(
        `${profile.displayName}'s catalogue doesn't list ${missing.join(" or ")}, so OpsCrew couldn't check that ${noun} ${name}'s new type has at least the disk of ${before.serverType}. ${shrinks}: check the type before you approve.`,
      );
      continue;
    }
    if (to < from) {
      refusals.push(
        `Server ${name} can't move from ${before.serverType} (${from} GB disk) to ${after.serverType} (${to} GB): ${shrinks}. Set its serverType back to ${before.serverType}, or pick a type with at least ${from} GB of disk.`,
      );
    }
  }
  const created = await createdDisk(root, plan, catalogFor);
  if (created.refusal !== undefined) refusals.push(created.refusal);
  if (created.warning !== undefined) warnings.push(created.warning);
  if (refusals.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", `${refusals.join(" ")} Nothing was changed.`, {
      hint: `Edit ${planFile(plan)}, then run \`${command}\` again.`,
    });
  }
  return warnings;
}

/** 1 GiB safety margin required above the folder size on a storage volume before taking a snapshot (T7617). */
export const STORAGE_SNAPSHOT_HEADROOM_BYTES = 1024 * 1024 * 1024;

/** Minimum free bytes needed on a storage volume to snapshot a folder of `folderBytes`. */
export function storageVolumeSpaceRequired(folderBytes: number): number {
  return Math.max(0, folderBytes) + STORAGE_SNAPSHOT_HEADROOM_BYTES;
}

/**
 * Checks whether a storage volume has at least `folderBytes + 1 GiB` free before taking a
 * snapshot (T7617). Returns a plain-English message naming how much space is needed when short.
 */
export function checkStorageVolumeSpace(
  folderBytes: number,
  freeBytes: number,
): { ok: true; neededBytes: number } | { ok: false; neededBytes: number; message: string } {
  const neededBytes = storageVolumeSpaceRequired(folderBytes);
  if (freeBytes >= neededBytes) return { ok: true, neededBytes };
  const needGb = (neededBytes / (1024 * 1024 * 1024)).toFixed(2);
  const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(2);
  return {
    ok: false,
    neededBytes,
    message: `Not enough free space on the storage volume for a snapshot: need at least ${needGb} GB (${neededBytes} bytes), have ${freeGb} GB (${freeBytes} bytes).`,
  };
}
