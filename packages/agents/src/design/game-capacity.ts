/**
 * Whether a native game fits its server beside the other apps there (feature 094, plan.md D6):
 * its memory with theirs, the edge's and the system's, and its disk.
 */
import type { ComputeOffer } from "@opscrew/contracts";
import { formatMoney, listText } from "@opscrew/core";
import { KAMAL_PROXY_MEMORY_MB } from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  type GameServerSettings,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { OwnServerFacts } from "../providers";
import { appMemoryMb, SYSTEM_RESERVE_MB, serverEdgeMemoryMb } from "../shared/memory";
import { cheapestServerOffer } from "./servers";
import { ownServerFreeDiskGb } from "./sizing";
import { designWording } from "./wording";

/** Another app on the game's server: the first app's, from its plan, or a record's. */
export interface FitApp {
  name: string;
  /** Its memory limits added up (`appMemoryMb` of its plan, or its record's `memoryMb`). */
  memoryMb: number;
  /** It serves the web: it needs OpsCrew's edge and runs a proxy of its own there. */
  web: boolean;
}

/** A server OpsCrew created for the first app: where a size that fits is looked up. */
export interface CreatedServer {
  /** The first app's name: the server is its, so its folder changes the size. */
  first: string;
  provider: CloudProvider;
  location: string;
  /** The server's type now. */
  serverType: string;
  /** The provider's offers at `location`. */
  offers: readonly ComputeOffer[];
}

/** {@link gameServerFit}'s input. */
export interface GameServerFitInput {
  /** The game's plan. */
  plan: DeployPlan;
  /** The server's memory and free disk, as inspection read them. */
  server: Pick<OwnServerFacts, "memoryGb" | "diskFreeGb">;
  /** Every other active app on the server. */
  others: readonly FitApp[];
  /**
   * The game is installed on the server already: its files take their disk, so only the memory is
   * checked (spec FR-9432).
   */
  installed?: boolean;
  /** Absent on the user's own server. */
  created?: CreatedServer;
}

/**
 * Why the server can't hold the native game of `plan` (spec FR-9431 to FR-9433), or `undefined`
 * when it can: its memory must hold every app's memory, the system's reserve and the edge (counted
 * only when an app there serves the web), and until the game is installed there, its free disk the
 * game's `diskGb` plus 10 GB. On a
 * server OpsCrew created, the hint names the cheapest size of its provider at its location that
 * holds every app, with its memory, disk and monthly price, to set from the first app's folder; on
 * the user's own server, the memory and free disk needed.
 */
export function gameServerFit(
  input: GameServerFitInput,
): { message: string; hint: string } | undefined {
  const { plan, server, others, created } = input;
  const appMb = appMemoryMb(plan);
  const edgeMb = serverEdgeMemoryMb(
    plan,
    others.length > 0,
    others.some((app) => app.web),
  );
  const otherMb = (app: FitApp) =>
    app.memoryMb + (edgeMb > 0 && app.web ? KAMAL_PROXY_MEMORY_MB : 0);
  const othersMb = others.reduce((sum, app) => sum + otherMb(app), 0);
  const needMb = SYSTEM_RESERVE_MB + edgeMb + appMb + othersMb;
  const serverMb = Math.round(server.memoryGb * 1024);
  const diskGb = linuxGsmOf(plan)?.diskGb ?? 0;
  const needDiskGb = ownServerFreeDiskGb(plan, diskGb);
  // A memory inspection couldn't read is 0: design warns about it already.
  const memoryShort = server.memoryGb > 0 && serverMb < needMb;
  const diskShort = input.installed !== true && server.diskFreeGb < needDiskGb;
  if (!memoryShort && !diskShort) return undefined;

  const theirs =
    others.length === 0
      ? ""
      : `, ${othersMb} MB for the other apps on it (${listText(others.map((app) => `"${app.name}" ${otherMb(app)} MB`))})`;
  const edge = edgeMb > 0 ? `, ${edgeMb} MB for OpsCrew's edge` : "";
  const why = [
    ...(memoryShort
      ? [
          `It has ${serverMb} MB of memory, and needs ${needMb} MB: ${appMb} MB for this game${theirs}${edge} and ${SYSTEM_RESERVE_MB} MB for the system.`,
        ]
      : []),
    ...(diskShort
      ? [
          `It has ${server.diskFreeGb} GB of free disk, and this game needs ${needDiskGb} GB: its diskGb, ${diskGb} GB, and ${needDiskGb - diskGb} GB for its updates and logs.`,
        ]
      : []),
  ];
  const noun = created === undefined ? "Your server" : `The server of "${created.first}"`;
  const message = `${noun} is too small for this game. ${why.join(" ")}`;
  if (created === undefined) {
    return {
      message,
      hint: `Give your server at least ${needMb} MB of memory${input.installed === true ? "" : ` and ${needDiskGb} GB of free disk`}, or move an app off it, then run this command again.`,
    };
  }
  // A larger size keeps the disk the server has, plus what the game is short of.
  const moreDiskGb = diskShort ? needDiskGb - server.diskFreeGb : 0;
  return { message, hint: sizeHint(created, needMb, moreDiskGb) };
}

/**
 * The cheapest other size of the first app's provider at its location with `needMb` of memory and
 * the disk the server has plus `moreDiskGb`: a resize never makes a disk smaller.
 */
function sizeHint(created: CreatedServer, needMb: number, moreDiskGb: number): string {
  const { first, provider, location, serverType, offers } = created;
  const wording = designWording(provider);
  const placeName = wording.profile.locationNames[location];
  const place = placeName === undefined ? location : `${placeName} (${location})`;
  const current = offers.find((offer) => offer.id === serverType);
  const offer = cheapestServerOffer(
    offers.filter((candidate) => candidate.id !== serverType),
    location,
    { memoryMb: needMb, vcpus: current?.vcpus ?? 1 },
    (current?.diskGb ?? 0) + moreDiskGb,
  );
  if (offer === undefined) {
    return `No ${wording.name} size in ${place} holds every app on the server of "${first}". Give this game a server of its own, or move an app off that one.`;
  }
  return `The cheapest ${wording.name} size in ${place} that holds every app is ${offer.id}, with ${offer.memoryGb} GB of memory and ${offer.diskGb} GB of disk, at ${formatMoney(offer.monthly)}/month. The server is "${first}"'s, so its folder changes the size: set target.serverType to ${offer.id} in that app's opscrew/plan.yaml and run \`opscrew provision\` there, then run this command here again.`;
}

/**
 * The extra disk `sizeFor` asks for a server of the game's own (spec FR-9434): `extraDiskGb`, plus
 * the game's `linuxgsm.diskGb`.
 */
export function gameExtraDiskGb(
  game: { readonly gameServer?: GameServerSettings | undefined },
  extraDiskGb = 0,
): number {
  return extraDiskGb + (linuxGsmOf(game)?.diskGb ?? 0);
}
