/**
 * Design's part of the app's storage server (feature 076, plan design 8 and 14): its edge's memory
 * and the 2 GB its size starts from, its hostname, the refusals before any change, its volume's
 * cost line and what design says of the volume.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type Currency,
  type Money,
  type ProviderExtras,
  type ProviderVolumeDeclaration,
  type ProviderVolumePricing,
} from "@opscrew/contracts";
import {
  formatMoney,
  listText,
  OpsCrewError,
  orText,
  type ProjectPaths,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import {
  STORAGE_CADDY_MEMORY_MB,
  STORAGE_NAMES,
  scheduleHours,
  VERIFIER_MEMORY_MB,
} from "@opscrew/iac-templates";
import {
  type CostEstimate,
  CostEstimateSchema,
  type DeployPlan,
  type ExtraServer,
  type PlanService,
  type StorageServer,
  StorageServerSchema,
  snapshotOffsiteOf,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { MemoryLimit } from "../shared/memory";
import type { ServerAddress } from "../shared/server-record";
import { priceLabel, roundCents } from "./cost";
import type { PlacementEdits } from "./placement-edits";
import type { DesignedServer } from "./servers";
import { storagePrice } from "./storage";

/** `servers[].storage` as the user writes it: design fills `hostname` when it is absent. */
export const EditedStorageServerSchema = StorageServerSchema.partial({ hostname: true });
/** `servers[].storage` as the user wrote it ({@link EditedStorageServerSchema}). */
export type EditedStorageServer = z.output<typeof EditedStorageServerSchema>;

/** The least memory of a storage server design picks (FR-7608): a type the user names is kept. */
export const STORAGE_SERVER_MIN_MB = 2048;

/**
 * The DNS providers whose records path takes the storage hostname as a second name (plan, "The
 * lead's answers", Q1): Cloudflare's records module, and `none`, where the user adds the records.
 * Design refuses a storage server with Bunny.net, Gcore or OpsCrew Managed DNS (the lead's
 * decision for 0.2.15).
 */
export const STORAGE_DNS_PROVIDERS: readonly DeployPlan["dns"]["provider"][] = [
  "cloudflare",
  "none",
];

/** The name of the Garage service design adds (the catalog's default name for its kind). */
const GARAGE_SERVICE = "garage";

/**
 * The storage edge's containers on a storage server (plan design 5): its Caddy, and for
 * `sftp-links` the link verifier; `s3`'s Garage is a service placed on the server. None for
 * another server.
 */
export function storageEdgeLimits(storage: Pick<StorageServer, "kind"> | undefined): MemoryLimit[] {
  if (storage === undefined) return [];
  return [
    { name: "the storage edge's Caddy", memoryMb: STORAGE_CADDY_MEMORY_MB },
    ...(storage.kind === "sftp-links"
      ? [{ name: "the link verifier", memoryMb: VERIFIER_MEMORY_MB }]
      : []),
  ];
}

/**
 * The name of the storage server of kind `s3` among `servers`, whose Garage holds the app's
 * bucket; undefined without one.
 */
export function s3StorageServer(
  servers: readonly { name: string; storage?: Pick<StorageServer, "kind"> | undefined }[],
): string | undefined {
  return servers.find((server) => server.storage?.kind === "s3")?.name;
}

/**
 * `edits` with the Garage service placed on the storage server of kind `s3` (plan design 8), unless
 * plan.yaml places it itself (the plan's rules then check where).
 */
export function withStoragePlacement(edits: PlacementEdits): PlacementEdits {
  const server = s3StorageServer(edits.servers);
  if (server === undefined || edits.placed[GARAGE_SERVICE] !== undefined) return edits;
  return { ...edits, placed: { ...edits.placed, [GARAGE_SERVICE]: server } };
}

/** Maximum length of a cloud storage volume name (`<app>-<server>-volume`), matching Linode's limit. */
const VOLUME_NAME_MAX_LENGTH = 32;

const VOLUME_NAME_PATTERN = /^[a-zA-Z]((?!--|__)[a-zA-Z0-9-_])+$/;

/**
 * Checks that a cloud storage server's volume name (`<app>-<server>-volume`) satisfies every
 * provider's strictest naming rule (at most 32 characters, starts with a letter, no `--` or `__`).
 * No truncation: destroy asks for the typed volume name.
 */
export function requireValidVolumeName(app: string, server: string): void {
  const volumeName = `${app}-${server}-volume`;
  if (volumeName.length > VOLUME_NAME_MAX_LENGTH) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${server} is the app's storage server, and its volume name "${volumeName}" is ${volumeName.length} characters (at most ${VOLUME_NAME_MAX_LENGTH} are allowed across cloud providers). plan.yaml was not changed.`,
      {
        hint: `Pick a shorter server name for ${server} in opscrew/plan.yaml (or shorten app.name) so "<app>-<server>-volume" is at most ${VOLUME_NAME_MAX_LENGTH} characters, then run \`opscrew design\` again.`,
      },
    );
  }
  if (!VOLUME_NAME_PATTERN.test(volumeName)) {
    const appStartsBad = !/^[a-zA-Z]/.test(app);
    const appHasDouble = /--|__/.test(app);
    const reason = appStartsBad ? "must start with a letter" : 'cannot contain "--" or "__"';
    const appIsCause = appStartsBad || appHasDouble || app.endsWith("-");
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${server} is the app's storage server, and its volume name "${volumeName}" ${reason}. plan.yaml was not changed.`,
      {
        hint: appIsCause
          ? `Change app.name in opscrew/plan.yaml so it starts with a letter and has no "--" or "__" (every storage volume name begins with app.name), then run \`opscrew design\` again.`
          : `Pick a server name for ${server} in opscrew/plan.yaml so "<app>-<server>-volume" starts with a letter, has no "--" or "__", and is at most ${VOLUME_NAME_MAX_LENGTH} characters, then run \`opscrew design\` again.`,
      },
    );
  }
}

/**
 * The storage server `name`'s `storage` as design writes it (FR-7605): as written, with
 * `hostname` filled as `storage.<dns.domain>` when it is absent. `placed` are the services placed
 * on it.
 * @throws OpsCrewError `INVALID_INPUT`, before plan.yaml changes, for a plan without a domain to
 * name it in, with a DNS provider whose records can't take its name (not one of
 * {@link STORAGE_DNS_PROVIDERS}), with more than one Garage placed there, or with a cloud volume
 * name (`<app>-<server>-volume`) that violates {@link requireValidVolumeName}.
 */
export function designedStorage(
  name: string,
  storage: EditedStorageServer,
  dns: Pick<DeployPlan["dns"], "provider" | "domain">,
  placed: readonly Pick<PlanService, "name" | "kind">[],
  volumeContext: { app: string; provider?: string | undefined },
): StorageServer {
  if (volumeContext.provider !== "own") {
    requireValidVolumeName(volumeContext.app, name);
  }
  const garages = placed.filter((service) => service.kind === "garage").map((s) => s.name);
  if (garages.length > 1) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} is the app's storage server, which runs one Garage, and plan.yaml places ${garages.length} there: ${listText(garages)}. plan.yaml was not changed.`,
      {
        hint: "Keep one Garage on a storage server: place the others on another server (services[].server) or remove them in opscrew/plan.yaml, then run `opscrew design` again.",
      },
    );
  }
  if (dns.domain === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} is the app's storage server, which visitors reach at a name in the app's domain, and the plan has no domain (dns.domain). plan.yaml was not changed.`,
      {
        hint: "Give the app a domain with `opscrew dns --domain <hostname>`, or remove storage from the server in opscrew/plan.yaml, then run `opscrew design` again.",
      },
    );
  }
  if (!STORAGE_DNS_PROVIDERS.includes(dns.provider)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} is the app's storage server, whose name needs DNS records of its own, and OpsCrew can't add a second name at ${dns.provider} (dns.provider) yet. plan.yaml was not changed.`,
      {
        hint: `Use dns.provider ${orText(STORAGE_DNS_PROVIDERS.map((provider) => `"${provider}"`))} (with "none" you add its records yourself), or remove storage from server ${name} in opscrew/plan.yaml, then run \`opscrew design\` again.`,
      },
    );
  }
  return { ...storage, hostname: storage.hostname ?? `storage.${dns.domain}` };
}

/** What is recorded of a storage server OpsCrew provisioned; each field only when it is known. */
export interface ProvisionedStorage {
  kind?: StorageServer["kind"];
  /** `own` or a cloud provider's id. */
  provider?: string;
  /** A created server's location, as provision last rendered it. */
  location?: string;
  /** A created server's volume size, as provision last rendered it. */
  volumeGb?: number;
}

/**
 * `.opscrew/storage-servers.json`: each storage server's kind, provider, and (for created servers)
 * location and volume size, by name, as `opscrew provision` applied it. None of these are trusted
 * from rendered `terraform.tfvars.json` (which a declined or `--plan-only` run may overwrite).
 */
const StorageServerEntrySchema = z.strictObject({
  kind: StorageServerSchema.shape.kind,
  provider: z.string().min(1),
  location: z.string().min(1).optional(),
  volumeGb: z.number().int().positive().optional(),
});
export type StorageServerEntry = z.output<typeof StorageServerEntrySchema>;

const StorageServersRecordSchema = z.strictObject({
  version: z.literal(1),
  servers: z.record(z.string(), StorageServerEntrySchema),
});
export type StorageServersRecord = z.output<typeof StorageServersRecordSchema>;

/** `.opscrew/storage-servers.json`. */
export function storageServersFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "storage-servers.json");
}

/**
 * Records an applied storage server in `.opscrew/storage-servers.json` (merging with any existing
 * entries) so later `opscrew design` runs refuse shrinking, moving, or changing its kind/provider.
 */
export async function recordStorageServer(
  paths: Pick<ProjectPaths, "stateDir">,
  name: string,
  entry: StorageServerEntry,
): Promise<void> {
  const existing = (await readStorageServers(paths)) ?? { version: 1 as const, servers: {} };
  const next: StorageServersRecord = {
    version: 1,
    servers: { ...existing.servers, [name]: StorageServerEntrySchema.parse(entry) },
  };
  await mkdir(paths.stateDir, { recursive: true });
  await writeFileAtomic(storageServersFile(paths), `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * Removes `name` from `.opscrew/storage-servers.json` once the storage server has been deleted
 * (T7614). No-op when the file or entry does not exist.
 */
export async function removeStorageServerRecord(
  paths: Pick<ProjectPaths, "stateDir">,
  name: string,
): Promise<void> {
  const existing = await readStorageServers(paths);
  if (existing === undefined || !(name in existing.servers)) return;
  const { [name]: _removed, ...rest } = existing.servers;
  const next: StorageServersRecord = { version: 1, servers: rest };
  await writeFileAtomic(storageServersFile(paths), `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * The record of the storage servers provision applied ({@link StorageServersRecordSchema});
 * undefined without the file.
 * @throws OpsCrewError `ARTIFACT_INVALID` when the file is damaged: design never guesses past it.
 */
export async function readStorageServers(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<StorageServersRecord | undefined> {
  const text = await readTextIfExists(storageServersFile(paths));
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const parsed = StorageServersRecordSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new OpsCrewError(
    "ARTIFACT_INVALID",
    "OpsCrew's record of the storage servers it provisioned (.opscrew/storage-servers.json) is damaged, so it can't tell what the storage server holds. plan.yaml was not changed.",
    {
      hint: "Fix the JSON in .opscrew/storage-servers.json, or restore it from the computer that provisioned the storage server, then run `opscrew design` again.",
    },
  );
}

/**
 * What is recorded of the provisioned storage server `name`: its kind, provider, location, and
 * volume size from {@link readStorageServers} (written only once provision applies the server,
 * never from rendered `terraform.tfvars.json`).
 */
export async function provisionedStorage(
  paths: Pick<ProjectPaths, "stateDir">,
  name: string,
): Promise<ProvisionedStorage> {
  const recorded = (await readStorageServers(paths))?.servers[name];
  if (recorded === undefined) return {};
  return {
    kind: recorded.kind,
    provider: recorded.provider,
    ...(recorded.location === undefined ? {} : { location: recorded.location }),
    ...(recorded.volumeGb === undefined ? {} : { volumeGb: recorded.volumeGb }),
  };
}

/** `Hetzner Cloud`, or `your own server`. */
function placeName(provider: string): string {
  return provider === "own" ? "your own server" : cloudProvider(provider).displayName;
}

/**
 * Refuses, before plan.yaml changes, what a provisioned storage server can't do (FR-7606): another
 * kind, provider or location (its files and volume can't follow it), or a smaller volume
 * (providers only grow one), each against what is recorded of it (`provisioned`).
 * @throws OpsCrewError `INVALID_INPUT` with what to do instead.
 */
export function requireStorageKept(
  name: string,
  provisioned: ProvisionedStorage,
  next: { storage: StorageServer; target: ExtraServer["target"] },
): void {
  const unchanged = "plan.yaml was not changed.";
  const again = "then run `opscrew design` again";
  const instead = (what: string) =>
    `To ${what}, copy the files off it first, remove server ${name} from opscrew/plan.yaml and run \`opscrew provision\` (it deletes the server and its volume), then add the new storage server.`;
  const { kind, provider, location, volumeGb } = provisioned;
  if (kind !== undefined && kind !== next.storage.kind) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} keeps the app's files as "${kind}", and opscrew/plan.yaml makes it "${next.storage.kind}" (servers[].storage.kind), but a storage server can't change its kind with the files on it. ${unchanged}`,
      {
        hint: `Set servers[].storage.kind back to "${kind}" for server ${name}, ${again}. ${instead(`use "${next.storage.kind}"`)}`,
      },
    );
  }
  if (provider !== undefined && provider !== next.target.provider) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} keeps the app's files on ${placeName(provider)}, and opscrew/plan.yaml moves it to ${placeName(next.target.provider)} (servers[].target.provider), but its files can't follow it there. ${unchanged}`,
      {
        hint: `Set servers[].target.provider back to ${provider} for server ${name}, ${again}. ${instead("move it")}`,
      },
    );
  }
  const nextLocation = "location" in next.target ? next.target.location : undefined;
  if (location !== undefined && nextLocation !== undefined && location !== nextLocation) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name} keeps the app's files on a volume in ${location}, and opscrew/plan.yaml moves it to ${nextLocation} (servers[].target.location), but a volume can't move to another location. ${unchanged}`,
      {
        hint: `Set servers[].target.location back to ${location} for server ${name}, ${again}. ${instead("move it")}`,
      },
    );
  }
  const size = next.storage.volumeGb;
  if (volumeGb !== undefined && size !== undefined && size < volumeGb) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Server ${name}'s volume is ${volumeGb} GB, and opscrew/plan.yaml makes it ${size} GB (servers[].storage.volumeGb), but providers only grow a volume. ${unchanged}`,
      {
        hint: `Set servers[].storage.volumeGb to ${volumeGb} or more for server ${name}, ${again}.`,
      },
    );
  }
}

/** What design reads of a provider's attached volume (ADR 0029, D16). */
export interface VolumeOffer {
  /** How a volume grows (the declaration's `volume.resize`). */
  resize: ProviderVolumeDeclaration["resize"];
  /** Its published price (the definition's `offering.volume`), in `currency`. */
  pricing: ProviderVolumePricing;
  /** The provider's offering's currency. */
  currency: Currency;
}

/** The attached volume of the cloud provider `provider`; undefined where it has none. */
export function volumeOfferOf(provider: string): VolumeOffer | undefined {
  const declared = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === provider)?.volume;
  if (declared === undefined) return undefined;
  const { offering } = cloudProvider(provider);
  if (offering.volume === undefined) return undefined;
  return { resize: declared.resize, pricing: offering.volume, currency: offering.currency };
}

/** A storage server's volume's monthly cost, and the price of one GB a month it is made of. */
export interface StorageVolumeCost {
  cost: CostEstimate;
  perGbMonth: Money;
}

/**
 * The monthly cost of storage server `name`'s volume of `volumeGb` (FR-7637, SC-7609): its own
 * line, `Server <name> (storage volume, <n> GB)`, at `volumeGb` times the price of one GB a month,
 * the live one (`extras.volumePerGbMonth`) where the provider's API has it, else the offer's dated
 * published one. A volume billed by the hour gets no `billing`: no hourly price is published (as a
 * line of an hourly offer without its hourly price).
 */
export function storageVolumeCost(input: {
  name: string;
  provider: string;
  volumeGb: number;
  extras: ProviderExtras;
  offer: VolumeOffer;
}): StorageVolumeCost {
  const { name, provider, volumeGb, extras, offer } = input;
  const live = extras.volumePerGbMonth;
  const perGbMonth = live ?? { amount: offer.pricing.perGbMonth, currency: offer.currency };
  const monthly = {
    amount: roundCents(perGbMonth.amount * volumeGb),
    currency: perGbMonth.currency,
  };
  const cost = CostEstimateSchema.parse({
    monthly,
    breakdown: [
      {
        item: `Server ${name} (storage volume, ${volumeGb} GB)`,
        provider,
        monthly,
        ...(offer.pricing.billing === "monthly" ? { billing: "monthly" } : {}),
      },
    ],
    // The published price is net.
    pricesIncludeVat: live === undefined ? false : extras.pricesIncludeVat,
    source: live === undefined ? "static" : extras.source,
    asOf: live === undefined ? offer.pricing.pricesAsOf : extras.asOf,
  });
  return { cost, perGbMonth };
}

/** `€0.044`: a price of one GB, unrounded. */
function rateText(rate: Money): string {
  return `${rate.currency === "EUR" ? "€" : "$"}${rate.amount}`;
}

/** The off-site copies of the volume's files, priced where OpsCrew prices their bucket (FR-7633). */
function offsiteLine(
  plan: Pick<DeployPlan, "snapshots">,
  name: string,
  volumeGb: number,
): string[] {
  const offsite = snapshotOffsiteOf(plan);
  if (offsite === undefined) return [];
  const schedule = snapshotScheduleOf(plan);
  const copies =
    schedule === undefined ? 1 : Math.ceil((offsite.days * 24) / scheduleHours(schedule.every));
  const sizeGb = volumeGb * copies;
  const what =
    schedule === undefined
      ? `up to ${volumeGb} GB for each snapshot, each kept ${offsite.days} days`
      : `up to ${sizeGb} GB (${volumeGb} GB for each of about ${copies} copies, each kept ${offsite.days} days)`;
  let priced: string;
  if (offsite.provider === "s3") {
    priced = "which your own bucket's provider bills";
  } else if (offsite.provider === "sftp") {
    priced = "on your own machine, which OpsCrew prices nothing for";
  } else {
    const price = storagePrice(offsite.provider, { storageGb: sizeGb, egressGbPerMonth: 0 });
    const each = schedule === undefined ? " for each" : "";
    priced = `about ${formatMoney(price)}/month at ${STORAGE_NAMES[offsite.provider]}${each}`;
  }
  return [`Off-site copies of server ${name}'s files: ${what}, ${priced}.`];
}

/** Manual DNS records line for a storage server when `dns.provider` is `"none"`. */
export function storageManualDnsLine(
  name: string,
  hostname: string,
  address?: ServerAddress,
): string {
  if (address === undefined) {
    return `DNS for ${hostname} (dns.provider: none): add an A record (and AAAA if the server has IPv6) pointing ${hostname} at server ${name}'s public address once provisioned.`;
  }
  const records = [`A ${hostname} -> ${address.ipv4}`];
  if (address.ipv6 !== undefined) records.push(`AAAA ${hostname} -> ${address.ipv6}`);
  return `DNS for ${hostname} (dns.provider: none): add ${records.join(" and ")} at your DNS provider (server ${name}).`;
}

/**
 * What design says of storage server `server`'s volume (plan design 14), for a server OpsCrew
 * creates: its cost line (FR-7637), how much of it the files can use beside the scheduled snapshots
 * kept on it and the last `releases` releases' (#778; none when 0), the off-site copies of its files
 * (FR-7633), and with a provider whose volume doesn't grow online (`resize` `stopped` or `unknown`),
 * that growing it stops the server.
 * When `dns.provider` is `"none"`, also shows the A and AAAA records to add for `storage.hostname`.
 */
export function storageServerLines(
  plan: Pick<DeployPlan, "snapshots"> & { dns?: Pick<DeployPlan["dns"], "provider"> },
  server: DesignedServer,
  offerOf: (provider: string) => VolumeOffer | undefined = volumeOfferOf,
  address?: ServerAddress,
  releases = 0,
): string[] {
  const { name, target, storage } = server.server;
  const lines: string[] = [];
  const volumeGb = storage?.volumeGb;
  const volume = server.volume;
  if (target.provider !== "own" && volumeGb !== undefined && volume !== undefined) {
    const offer = offerOf(target.provider);
    if (offer !== undefined) {
      const { cost, perGbMonth } = volume;
      const billing =
        offer.pricing.billing === "hourly" ? "billed by the hour" : "billed by the month";
      lines.push(
        `Server ${name}: storage volume, ${volumeGb} GB, ${formatMoney(cost.monthly)}/month (${rateText(perGbMonth)} per GB, ${priceLabel(cost)}), ${billing}, and billed while detached.`,
      );
      const schedule = snapshotScheduleOf(plan);
      // Garage must stop for its copy, so only a schedule that names it copies it.
      const copied =
        storage?.kind !== "s3" ||
        server.services.some((service) => schedule?.stop.includes(service.name) === true);
      const scheduled = copied ? (schedule?.keep ?? 0) : 0;
      if (scheduled + releases > 0) {
        // A new copy is written before the oldest one goes, and 10% of the volume must stay free.
        const usable = Math.floor((volumeGb * 9) / (10 * (scheduled + releases + 2)));
        const what =
          releases === 0
            ? "Each scheduled snapshot keeps"
            : scheduled === 0
              ? "Each release keeps"
              : "Each release and each scheduled snapshot keep";
        const kept = [releases, scheduled].filter((count) => count > 0).join(" and ");
        lines.push(
          `${what} a full copy of the files on server ${name}'s volume: with the last ${kept} kept, the files can use about ${usable} GB of its ${volumeGb} GB.`,
        );
      }
      lines.push(...offsiteLine(plan, name, volumeGb));
      if (offer.resize !== "online") {
        const why =
          offer.resize === "stopped"
            ? "the provider grows a volume only while its server is off"
            : "the provider doesn't say it can grow a volume while its server runs";
        lines.push(
          `Growing server ${name}'s volume (a larger servers[].storage.volumeGb) stops the server for the resize: ${why}.`,
        );
      }
    }
  }
  if (storage !== undefined && plan.dns?.provider === "none") {
    lines.push(storageManualDnsLine(name, storage.hostname, address));
  }
  return lines;
}
