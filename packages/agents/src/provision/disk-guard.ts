import { join } from "node:path";
import type { ComputeCatalog } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { appServerVariables, extraServerVariables } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import {
  applied,
  appServerChange,
  deployedExtraServers,
  extraServerChanges,
  noResizeText,
  recordsServer,
  resizesInPlace,
  resizeWaysText,
  type ServerChange,
  type ServerSize,
} from "../design/server-changes";
import { providerProfile } from "../providers";
import { planFile } from "../runners";
import { createdTarget } from "./created";
import { committedTfvars } from "./render";
import { tfvarsFile } from "./root-files";
import type { SavedPlan } from "./types";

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
  /** The infrastructure plan once it is made: it says what it resizes, not the files. */
  planned?: PlannedServers;
}

/** What {@link plannedServerChanges} reads of an infrastructure plan. */
export type PlannedServers = Pick<SavedPlan, "changes" | "planJson">;

/** What an infrastructure plan does to a server that exists. */
export type PlannedServerChange =
  | { kind: "replace" }
  | { kind: "resize"; from: string; to: string };

/** The parts of a plan's JSON that say how it changes a server. */
const ServerPlanJsonSchema = z.object({
  variables: z.record(z.string(), z.object({ value: z.unknown() })).optional(),
  resource_changes: z
    .array(
      z.object({
        address: z.string(),
        change: z.object({
          before: z.record(z.string(), z.unknown()).nullable().optional(),
          after: z.record(z.string(), z.unknown()).nullable().optional(),
        }),
      }),
    )
    .optional(),
});

/**
 * The type a server's update in `saved` starts from and ends at, by the attribute that holds the
 * root's `variable` (the provider's own name for it); `undefined` when the plan updates no server
 * of `module`, or the provider's server takes cores, memory and disk instead of a type.
 */
function updatedType(
  saved: PlannedServers,
  module: string,
  provider: CloudProvider,
  variable: string,
): { from: string; to: string } | undefined {
  const json = ServerPlanJsonSchema.safeParse(saved.planJson).data;
  const to = json?.variables?.[variable]?.value;
  const server = serverChanges(saved, module, provider);
  const updated = json?.resource_changes?.find((resource) =>
    server.some((change) => change.action === "update" && change.address === resource.address),
  );
  if (typeof to !== "string" || updated === undefined) return undefined;
  const { before, after } = updated.change;
  const types = Object.entries(after ?? {}).flatMap(([key, value]) => {
    const from = before?.[key];
    return value === to && typeof from === "string" ? [{ from, to }] : [];
  });
  return types.find(({ from }) => from !== to) ?? types[0];
}

/** What `saved` does to the server resource of the root's `module`. */
function serverChanges(saved: PlannedServers, module: string, provider: CloudProvider) {
  const type = providerProfile(provider).serverResourceType;
  return saved.changes.filter(
    (change) => change.type === type && change.address.startsWith(`module.${module}.`),
  );
}

/**
 * What the infrastructure plan `saved` does to the servers OpsCrew created for `plan`'s app, by
 * name (the app's is `app`): a replace or a delete; or a resize, an update whose server attribute
 * holding the root's `server_type` value (the provider's own name for it) differs from before.
 * It is what OpenTofu found at the provider, whatever `terraform.tfvars.json` held before. A
 * provider whose server takes cores, memory and disk instead of a type shows no resize here.
 */
export function plannedServerChanges(
  saved: PlannedServers,
  plan: DeployPlan,
): Map<string, PlannedServerChange> {
  const found = new Map<string, PlannedServerChange>();
  const look = (name: string, module: string, provider: CloudProvider, variable: string) => {
    const server = serverChanges(saved, module, provider);
    if (server.some((change) => change.action === "delete" || change.action === "replace")) {
      found.set(name, { kind: "replace" });
      return;
    }
    const type = updatedType(saved, module, provider, variable);
    if (type !== undefined && type.from !== type.to) found.set(name, { kind: "resize", ...type });
  };
  const { target } = plan;
  if (isCloudTarget(target)) {
    look(APP_SERVER, "server", target.provider, appServerVariables().serverType);
  }
  for (const { name, target: extra } of plan.servers ?? []) {
    if (extra.provider === "own") continue;
    look(name, `server_${name}`, extra.provider, extraServerVariables(name).serverType);
  }
  return found;
}

/** A deployed server the plan gives another type in the same location. */
interface Resize {
  name: string;
  provider: CloudProvider;
  change: ServerChange;
}

/**
 * The servers OpsCrew created for `plan`'s app (the app's, by `app`, and the extra ones) as
 * they run: at `plan`'s own location and type where it says so (`recordsServer`), else as provision
 * last rendered them, in the committed `terraform.tfvars.json`. A server neither holds is absent;
 * the extra servers only once the plan was applied or planned.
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
  const { target } = plan;
  if (isCloudTarget(target) && recordsServer(plan, target.provider)) {
    rendered.set(APP_SERVER, { location: target.location, serverType: target.serverType });
  } else if (isCloudProvider(target.provider)) {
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
 * edit; once the infrastructure plan is made (`planned`), as that plan found it.
 */
async function resizes(
  root: string,
  plan: DeployPlan,
  planned?: PlannedServers,
): Promise<Resize[]> {
  const found: Resize[] = [];
  if (planned !== undefined) {
    const changes = plannedServerChanges(planned, plan);
    for (const { name, target } of [
      { name: APP_SERVER, target: plan.target },
      ...(plan.servers ?? []),
    ]) {
      const change = changes.get(name);
      if (change?.kind !== "resize" || !isCloudTarget(target)) continue;
      const { location, provider } = target;
      found.push({
        name,
        provider,
        change: {
          kind: "resize",
          before: { location, serverType: change.from },
          after: { location, serverType: change.to },
        },
      });
    }
    return found;
  }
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
    refusal: `The ${serverNoun} OpsCrew created can't move from ${before} (${from} GB disk) to ${created.serverType} (${to} GB): ${shrinks}. Set target.created.serverType back to ${before}${orPick(created.provider, `, or pick a size with at least ${from} GB of disk`)}.`,
  };
}

/** The other size a refusal offers, where the provider changes a server's size in place at all. */
function orPick(provider: Parameters<typeof resizesInPlace>[0], other: string): string {
  return resizesInPlace(provider) ? other : `: ${noResizeText(provider)}`;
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
 * Before the infrastructure plan it goes by the files, which a run that only planned, or whose
 * plan was declined, wrote too, and checks nothing before the first apply; run it again with that
 * plan (`planned`), which says what it resizes itself, except for an own server OpsCrew created.
 *
 * @throws OpsCrewError `INVALID_INPUT` naming each server, its two types and their disks.
 */
export async function requireNoSmallerDisk(input: DiskGuardInput): Promise<string[]> {
  const { root, plan, catalogFor, command, planned } = input;
  if (planned === undefined && !applied(plan)) return [];
  const refusals: string[] = [];
  const warnings: string[] = [];
  for (const { name, provider, change } of await resizes(root, plan, planned)) {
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
        `Server ${name} can't move to ${after.serverType} now: ${profile.displayName} has none free in ${after.location} right now${switchedOff}. Set its serverType back to ${before.serverType}${orPick(provider, ` or pick a type ${profile.displayName} has there, or run \`${command}\` again later`)}.`,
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
        `Server ${name} can't move from ${before.serverType} (${from} GB disk) to ${after.serverType} (${to} GB): ${shrinks}. Set its serverType back to ${before.serverType}${orPick(provider, `, or pick a type with at least ${from} GB of disk`)}.`,
      );
    }
  }
  const created = planned === undefined ? await createdDisk(root, plan, catalogFor) : {};
  if (created.refusal !== undefined) refusals.push(created.refusal);
  if (created.warning !== undefined) warnings.push(created.warning);
  if (refusals.length > 0) {
    const files = planned === undefined ? ` ${onlyPlannedText(plan)}` : "";
    throw new OpsCrewError("INVALID_INPUT", `${refusals.join(" ")} Nothing was changed.`, {
      hint: `Edit ${planFile(plan)}, then run \`${command}\` again.${files}`,
    });
  }
  return warnings;
}

/**
 * What a refusal by the files of the last run adds: they hold a size or location that never ran
 * after a run that only planned it, or whose plan was declined.
 */
export function onlyPlannedText(plan: Pick<DeployPlan, "infra">): string {
  const file = tfvarsFile(plan);
  return `OpsCrew takes the size and location the server has now from ${file}. If they were only planned and never applied, put that file back as the last apply left it, usually your last commit (\`git checkout HEAD -- ${file}\`), before you run it again.`;
}

/** The text of the committed `terraform.tfvars.json`, for {@link refuseFixedResize}. */
export function tfvarsText(
  root: string,
  plan: Pick<DeployPlan, "infra">,
): Promise<string | undefined> {
  return readTextIfExists(join(root, tfvarsFile(plan)));
}

/**
 * Refuses, once the infrastructure plan is made (`planned`), another size of a server that stays,
 * at a provider that can't change a server's size in place (`offering.resize`), as design does for
 * a plan edited by hand. The type it had is the one the plan names, else the one `before` holds:
 * the `terraform.tfvars.json` ({@link tfvarsText}) from before this run wrote it, which the caller
 * puts back when this refuses (`lastRootFiles`), so that the next run still knows it. Judged here
 * and not before the plan, because only the plan tells a server that stays from one that is gone
 * and made again, or replaced, which may have any size.
 *
 * @throws OpsCrewError `INVALID_INPUT` naming each server and the ways to another size.
 */
export async function refuseFixedResize(input: {
  plan: DeployPlan;
  command: string;
  planned: PlannedServers;
  before: string | undefined;
}): Promise<void> {
  const { plan, command, planned, before } = input;
  const created = createdTarget(plan);
  const app = isCloudTarget(plan.target)
    ? { field: "target", target: plan.target }
    : created === undefined
      ? undefined
      : { field: "target.created", target: created };
  const servers = [
    ...(app === undefined
      ? []
      : [{ name: APP_SERVER, module: "server", variables: appServerVariables(), ...app }]),
    ...(plan.servers ?? []).flatMap(({ name, target }) =>
      isCloudTarget(target)
        ? [
            {
              name,
              module: `server_${name}`,
              variables: extraServerVariables(name),
              field: "servers[].target",
              target,
            },
          ]
        : [],
    ),
  ];
  const values = before === undefined ? {} : valuesOf(before);
  const refusals: string[] = [];
  const hints: string[] = [];
  for (const { name, module, field, target, variables } of servers) {
    const { provider, location, serverType } = target;
    if (resizesInPlace(provider)) continue;
    const server = serverChanges(planned, module, provider);
    if (!server.some((change) => change.action === "update")) continue;
    const named = updatedType(planned, module, provider, variables.serverType);
    const last = values[variables.serverType];
    const from =
      named?.from ??
      ((values[variables.location] ?? location) === location && typeof last === "string"
        ? last
        : serverType);
    if (from === serverType) continue;
    refusals.push(
      `Server ${name} is a ${from}, and ${planFile(plan)} names ${serverType} for it (${field}.serverType), but ${noResizeText(provider)}.`,
    );
    hints.push(
      `Set ${field}.serverType back to ${from} for server ${name} and run \`${command}\` again. ${resizeWaysText(provider)}.${named === undefined ? ` ${onlyPlannedText(plan)}` : ""}`,
    );
  }
  if (refusals.length === 0) return;
  throw new OpsCrewError("INVALID_INPUT", `${refusals.join(" ")} Nothing was changed.`, {
    hint: hints.join(" "),
  });
}

/** The values a `terraform.tfvars.json` holds; none when it is no JSON object. */
function valuesOf(text: string): Record<string, unknown> {
  try {
    return z.record(z.string(), z.unknown()).catch({}).parse(JSON.parse(text));
  } catch {
    return {};
  }
}

/** How a refusal ends before a run touched anything. */
const NOTHING_CHANGED = "Nothing was changed.";

/**
 * Runs `look`, a check that also stops a run before it changes anything, once the infrastructure
 * plan is made: files, and other plans of the run, may be written by then, so its refusal says
 * only that this plan wasn't applied.
 */
export async function judgedByPlan<T>(look: () => Promise<T>): Promise<T> {
  try {
    return await look();
  } catch (error) {
    if (!(error instanceof OpsCrewError) || !error.message.endsWith(NOTHING_CHANGED)) throw error;
    throw new OpsCrewError(
      error.code,
      `${error.message.slice(0, -NOTHING_CHANGED.length)}OpsCrew applied nothing of this infrastructure plan.`,
      { ...(error.hint !== undefined ? { hint: error.hint } : {}), cause: error },
    );
  }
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
