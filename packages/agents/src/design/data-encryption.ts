/**
 * Design's part of encryption at rest (feature 081, T8113; Plan design 1, FR-8102–FR-8106):
 * - resolves whether encryption is on for an environment (CLI flag → existing plan → requirements);
 * - refuses unsupported targets, previews, non-GitHub CI platforms, multi-server data, shrinking,
 *   and own servers with active unencrypted swap (unless `unencryptedSwap: accepted`), each message
 *   naming the way round;
 * - chooses backing (`volume` where the cloud provider declares a volume, else `file`) and size
 *   (080's data disk share × 2 for snapshots, floored at `volume.minGb` or 5 GB);
 * - computes the server disk surcharge for file backing (`sizeGb + 2` GiB), the volume's cost line,
 *   and design's summary lines including the shared locked-after-reboot sentence.
 */
import type { SwapDeviceFact } from "@opscrew/connector-ssh-host";
import { CLOUD_PROVIDER_DECLARATIONS, type Money, type ProviderExtras } from "@opscrew/contracts";
import { formatMoney, listText, MANAGED_CLOUD_NAMES, OpsCrewError } from "@opscrew/core";
import { githubEnvironment } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CostEstimate,
  CostEstimateSchema,
  DATA_ENCRYPTION_FILE_SIZE_GB_RANGE,
  DATABASE_KINDS,
  type DataEncryption,
  DEFAULT_CICD_PROVIDER,
  type DeployPlan,
  isCloudProvider,
  isManagedCloudProvider,
  type Move,
  onGitHub,
  type PlanService,
  type Requirements,
  type SelfHostedServiceKind,
  type UserScale,
} from "@opscrew/plan-schema";
import { setsUpByHostPlan } from "@opscrew/providers";
import type { CheckSettings } from "../check/settings";
import { lockedSentenceForPlan, rebuiltDatabaseSentence } from "../crypt/sentence";
import { roundCents } from "./cost";
import { type VolumeOffer, volumeOfferOf } from "./storage-server";

/** Extra free GiB required on `/srv` beyond a file-backed LUKS2 container's size (Plan design 1, 3). */
export const DATA_ENCRYPTION_FILE_SLACK_GIB = 2;

/** Minimum size in GB for a file-backed LUKS2 container chosen by design (Plan design 1). */
export const DATA_ENCRYPTION_FILE_MIN_GB = 5;

/** Kept-data disk share when app storage (`sqlite`, `files`, `volumes`) is present, in GB. */
const KEPT_DATA_SHARE_GB = 5;

/** Services whose data counts toward the encrypted container's data share (same set as 080's `sizing.ts`). */
const DATA_DISK_KINDS: ReadonlySet<SelfHostedServiceKind> = new Set([
  ...DATABASE_KINDS,
  "clickhouse",
  "neo4j",
  "garage",
  "opensearch",
  "elasticsearch",
  "meilisearch",
  "typesense",
  "kafka",
  "redpanda",
]);

/** 080's data disk share by user scale: 10 GB under 1,000 users, 20 GB above. */
const DATA_SHARE_GB: Record<UserScale, number> = {
  "<1k": 10,
  "1k-10k": 20,
  "10k-100k": 20,
  ">100k": 20,
};

/**
 * Resolves whether encryption at rest is enabled for this design run (FR-8102, Plan design 1):
 * 1. explicit `--encrypt-data` (`true`) or `--no-encrypt-data` (`false`) overrides everything;
 * 2. a later design of an existing plan keeps that plan's own `dataEncryption` presence;
 * 3. a new environment inherits `requirements.encryptData === true`.
 */
export function resolveEncryptDataChoice(input: {
  flag?: boolean | undefined;
  previousPlan?: Pick<DeployPlan, "dataEncryption"> | undefined;
  requirements: Pick<Requirements, "encryptData">;
}): boolean {
  if (input.flag !== undefined) return input.flag;
  if (input.previousPlan !== undefined) return input.previousPlan.dataEncryption !== undefined;
  return input.requirements.encryptData === true;
}

function targetLabel(provider: string, swarm?: boolean): string {
  if (provider === "portainer") {
    return swarm === true
      ? "a Docker Swarm on Portainer (each service's data lives on its node)"
      : "a Portainer target";
  }
  if (provider === "own" && swarm === true) {
    return "a Docker Swarm (each service's data lives on its node)";
  }
  switch (provider) {
    case "localhost":
      return "the localhost target";
    case "hosting":
      return "a hosting account";
    case "cloudflare-workers":
      return "Cloudflare hosting";
    case "github-pages":
      return "GitHub Pages";
    default:
      return isManagedCloudProvider(provider)
        ? `${MANAGED_CLOUD_NAMES[provider].withArticle} managed-cloud target`
        : provider;
  }
}

/** Input validated by {@link requireDataEncryptionSupported}. */
export interface DataEncryptionCheckInput {
  provider: string;
  swarm?: boolean | undefined;
  isPreview?: boolean | undefined;
  cicdProvider?: string | undefined;
  /** Environment settings (used to check that a GitHub environment is configured for secrets). */
  environment?:
    | { name?: string | undefined; secrets?: "environment" | "prefixed" | "server" | undefined }
    | undefined;
  /** Optional multi-app key (used with `environment` when resolving the GitHub environment). */
  appKey?: string | undefined;
  servers?:
    | readonly {
        name: string;
        storage?: { kind: string; hostname?: string | undefined } | undefined;
      }[]
    | undefined;
  services: readonly Pick<PlanService, "name" | "enabled" | "server" | "replica">[];
  placement?: Readonly<Record<string, string>> | undefined;
  move?: Move | undefined;
  swap?: readonly SwapDeviceFact[] | undefined;
  unencryptedSwap?: "accepted" | undefined;
  /** Databases rebuilt into a folder of their own (`deployment.postgresDataGenerations`). */
  postgresDataGenerations?: Readonly<Record<string, string>> | undefined;
}

/**
 * Refuses unsupported encryption-at-rest configurations before `plan.yaml` changes (FR-8104,
 * Plan design 1 & C2–C4): target, preview environment, non-GitHub CI platform, data off `app`, a
 * database rebuilt into a folder of its own,
 * and own server with active unencrypted swap (unless `unencryptedSwap: accepted`).
 * @throws OpsCrewError `INVALID_INPUT` naming the exact reason and the way round.
 */
export function requireDataEncryptionSupported(input: DataEncryptionCheckInput): void {
  const disableHint =
    "Run `opscrew design --no-encrypt-data` (or set `encryptData: false` in requirements) to design without encryption at rest.";

  if (
    (!isCloudProvider(input.provider) && input.provider !== "own") ||
    (input.provider === "own" && input.swarm === true)
  ) {
    const swarmReason =
      input.swarm === true
        ? "Encryption at rest (dataEncryption) is not supported on a Docker Swarm (each service's data lives in a volume on its node)."
        : `Encryption at rest (dataEncryption) runs only on a cloud server OpsCrew creates or your own server, not on ${targetLabel(input.provider, input.swarm)}.`;
    throw new OpsCrewError("INVALID_INPUT", swarmReason, {
      hint: `Switch to a cloud server or your own standalone server in \`opscrew interview\`, or turn encryption off: ${disableHint}`,
    });
  }

  if (input.isPreview === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Encryption at rest (dataEncryption) is not supported in preview environments.",
      { hint: disableHint },
    );
  }

  const ci = input.cicdProvider ?? DEFAULT_CICD_PROVIDER;
  if (!onGitHub({ provider: ci })) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Encryption at rest (dataEncryption) requires GitHub Actions (the deploy and scheduled unlock use GitHub environment secrets), not ${ci}.`,
      {
        hint: `Turn encryption off, or keep the repository on GitHub: ${disableHint}`,
      },
    );
  }

  const ghEnv = githubEnvironment({
    app: { key: input.appKey },
    cicd: { provider: ci as DeployPlan["cicd"]["provider"] },
    environment: input.environment,
  } as DeployPlan);
  if (ghEnv === undefined) {
    const envName = input.environment?.name;
    const setCmd =
      envName === undefined
        ? "opscrew env set --secrets environment"
        : `opscrew env set ${envName} --secrets environment`;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Encryption at rest (dataEncryption) requires a GitHub environment for its deploy and unlock secrets, but this environment is not configured to use GitHub environment secrets.`,
      {
        hint: `Run \`${setCmd}\` so the deploy and scheduled unlock share a GitHub environment for \`OPSCREW_DATA_KEY\`, or turn encryption off: ${disableHint}`,
      },
    );
  }

  const rebuilt = rebuiltDatabaseSentence(input.postgresDataGenerations);
  if (rebuilt !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", rebuilt, { hint: disableHint });
  }

  const storageServer = input.servers?.find((s) => s.storage !== undefined);
  if (storageServer !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Encryption at rest (dataEncryption) encrypts only the app's own server (${APP_SERVER}), not storage server "${storageServer.name}".`,
      {
        hint: `Remove the storage server so all data stays on \`${APP_SERVER}\`, or turn encryption off: ${disableHint}`,
      },
    );
  }

  const offAppService = input.services.find(
    (s) => s.enabled && s.server !== undefined && s.server !== APP_SERVER,
  );
  if (offAppService !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Encryption at rest (dataEncryption) encrypts only the app's own server (${APP_SERVER}), so service "${offAppService.name}" cannot run on server "${offAppService.server}".`,
      {
        hint: `Keep "${offAppService.name}" on \`${APP_SERVER}\`, or turn encryption off: ${disableHint}`,
      },
    );
  }

  const replicated = input.services.find((s) => s.enabled && s.replica !== undefined);
  if (replicated !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Encryption at rest (dataEncryption) encrypts only the app's own server (${APP_SERVER}), so "${replicated.name}" cannot have a replica on another server.`,
      {
        hint: `Remove the replica of "${replicated.name}" so all data stays on \`${APP_SERVER}\`, or turn encryption off: ${disableHint}`,
      },
    );
  }

  if (input.placement !== undefined) {
    for (const [svc, server] of Object.entries(input.placement)) {
      if (server !== APP_SERVER) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `Encryption at rest (dataEncryption) encrypts only the app's own server (${APP_SERVER}), so "${svc}" cannot be placed on "${server}".`,
          {
            hint: `Keep "${svc}" on \`${APP_SERVER}\`, or turn encryption off: ${disableHint}`,
          },
        );
      }
    }
  }

  if (input.move !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Encryption at rest (dataEncryption) does not support moving data services onto another server.",
      {
        hint: `Cancel or remove the data move so all data stays on \`${APP_SERVER}\`, or turn encryption off: ${disableHint}`,
      },
    );
  }

  if (
    input.provider === "own" &&
    input.swap !== undefined &&
    input.unencryptedSwap !== "accepted"
  ) {
    const unsafe = input.swap.filter((device) => !device.safe).map((device) => device.name);
    if (unsafe.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Your server has unencrypted swap active (${listText(unsafe)}), which can write decrypted data to disk.`,
        {
          hint: "Turn swap off (`sudo swapoff -a` and comment its lines in `/etc/fstab`) or switch to zram/encrypted swap, then run `opscrew design` again; or set `dataEncryption.unencryptedSwap: accepted` in `opscrew/plan.yaml` if you explicitly accept keeping unencrypted swap.",
        },
      );
    }
  }
}

/** Result of {@link designDataEncryption}. */
export interface DesignedDataEncryption {
  dataEncryption: DataEncryption;
  /** Extra GB needed on the app server's root disk (`sizeGb + 2` for file backing, `0` for volume). */
  extraServerDiskGb: number;
}

/**
 * Computes `plan.dataEncryption` (backing and size) and any extra root-disk requirement for
 * file backing (Plan design 1, FR-8103):
 * - **Backing:** `"volume"` when the target is a created cloud server whose provider declares a
 *   volume (and publishes its price), else `"file"`. Keeps `previous.backing` when still valid.
 * - **Size:** 080's data disk share (`10 GB` for `<1k`, `20 GB` above for data services; `+ 5 GB`
 *   for SQLite / kept files / storage volumes), multiplied by 2 for snapshots, floored at
 *   `volume.minGb` (volume) or `5 GB` (file), and never smaller than `previous.sizeGb`.
 * @throws OpsCrewError `INVALID_INPUT` when an explicit `requestedSizeGb` shrinks below `previous.sizeGb`.
 */
export function designDataEncryption(input: {
  provider: string;
  userScale: UserScale;
  services: readonly Pick<PlanService, "kind" | "enabled">[];
  hasKeptStorage?: boolean | undefined;
  previous?: DataEncryption | undefined;
  /** Optional volume declaration lookup override (for tests with stub volume providers). */
  declaredVolume?: { minGb: number; maxGb: number } | undefined;
  /** Optional volume offer lookup override (for tests with stub volume providers). */
  volumeOffer?: VolumeOffer | undefined;
}): DesignedDataEncryption {
  const isCreatedCloud = isCloudProvider(input.provider) && !setsUpByHostPlan(input.provider);
  const declaredVol =
    input.declaredVolume ??
    CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === input.provider)?.volume;
  const offer = input.volumeOffer ?? (isCreatedCloud ? volumeOfferOf(input.provider) : undefined);
  const canVolume = isCreatedCloud && declaredVol !== undefined && offer !== undefined;

  const backing: DataEncryption["backing"] =
    input.previous?.backing === "volume" && canVolume
      ? "volume"
      : input.previous?.backing === "file"
        ? "file"
        : canVolume
          ? "volume"
          : "file";

  const hasDataService = input.services.some(
    (service) => service.enabled && DATA_DISK_KINDS.has(service.kind),
  );
  const dataShare =
    (hasDataService ? DATA_SHARE_GB[input.userScale] : 0) +
    (input.hasKeptStorage === true ? KEPT_DATA_SHARE_GB : 0);
  const rawSize = dataShare * 2;

  const minGb =
    backing === "volume" && declaredVol !== undefined
      ? declaredVol.minGb
      : DATA_ENCRYPTION_FILE_MIN_GB;
  const maxGb =
    backing === "volume" && declaredVol !== undefined
      ? declaredVol.maxGb
      : DATA_ENCRYPTION_FILE_SIZE_GB_RANGE.max;

  const computed = Math.min(maxGb, Math.max(minGb, rawSize));
  const sizeGb =
    input.previous?.sizeGb !== undefined ? Math.max(computed, input.previous.sizeGb) : computed;

  const dataEncryption: DataEncryption = {
    backing,
    sizeGb,
    ...(input.provider === "own" && input.previous?.unencryptedSwap === "accepted"
      ? { unencryptedSwap: "accepted" as const }
      : {}),
  };

  return {
    dataEncryption,
    extraServerDiskGb: backing === "file" ? sizeGb + DATA_ENCRYPTION_FILE_SLACK_GIB : 0,
  };
}

/**
 * Refuses shrinking an already provisioned or recorded encrypted container's `sizeGb` (Plan design 1).
 */
export function requireDataEncryptionNoShrink(
  provisionedSizeGb: number | undefined,
  nextSizeGb: number,
): void {
  if (provisionedSizeGb !== undefined && nextSizeGb < provisionedSizeGb) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The encrypted data container is ${provisionedSizeGb} GB and cannot shrink to ${nextSizeGb} GB (LUKS2 and ext4 containers only grow online).`,
      {
        hint: `Keep \`dataEncryption.sizeGb\` at ${provisionedSizeGb} GB or larger in \`opscrew/plan.yaml\`.`,
      },
    );
  }
}

/** Monthly cost line for a volume-backed encrypted container (none for file backing). */
export function dataEncryptionVolumeCost(input: {
  provider: string;
  dataEncryption: DataEncryption;
  extras?: ProviderExtras | undefined;
  offer?: VolumeOffer | undefined;
}): { cost: CostEstimate; perGbMonth: Money } | undefined {
  if (input.dataEncryption.backing !== "volume") return undefined;
  const offer = input.offer ?? volumeOfferOf(input.provider);
  if (offer === undefined) return undefined;
  const live = input.extras?.volumePerGbMonth;
  const perGbMonth = live ?? { amount: offer.pricing.perGbMonth, currency: offer.currency };
  const monthly = {
    amount: roundCents(perGbMonth.amount * input.dataEncryption.sizeGb),
    currency: perGbMonth.currency,
  };
  const rawAsOf =
    live === undefined
      ? offer.pricing.pricesAsOf
      : (input.extras?.asOf ?? offer.pricing.pricesAsOf);
  const asOf = rawAsOf.includes("T") ? rawAsOf : `${rawAsOf}T00:00:00.000Z`;
  const cost = CostEstimateSchema.parse({
    monthly,
    breakdown: [
      {
        item: `Encrypted data volume (${input.dataEncryption.sizeGb} GB)`,
        provider: input.provider,
        monthly,
        ...(offer.pricing.billing === "monthly" ? { billing: "monthly" } : {}),
      },
    ],
    pricesIncludeVat: live === undefined ? false : (input.extras?.pricesIncludeVat ?? false),
    source: live === undefined ? "static" : (input.extras?.source ?? "static"),
    asOf,
  });
  return { cost, perGbMonth };
}

/**
 * Plain-English summary lines shown by `opscrew design` when `plan.dataEncryption` is enabled:
 * container backing, size (plus volume cost when volume-backed), and the shared locked-after-reboot
 * sentence (FR-8106). Empty when `plan.dataEncryption` is absent.
 */
export function dataEncryptionSummaryLines(
  plan: Pick<DeployPlan, "dataEncryption" | "observability" | "environment">,
  o: {
    checkSettings?: CheckSettings | undefined;
    isPublic?: boolean;
    hasReviewers?: boolean;
    volumeMonthly?: Money | undefined;
  } = {},
): string[] {
  const crypt = plan.dataEncryption;
  if (crypt === undefined) return [];
  const detail =
    crypt.backing === "volume"
      ? o.volumeMonthly !== undefined
        ? `volume, ${crypt.sizeGb} GB, about ${formatMoney(o.volumeMonthly)}/month`
        : `volume, ${crypt.sizeGb} GB`
      : `file, ${crypt.sizeGb} GB on the server's disk`;
  return [
    `Data encryption: LUKS2 (${detail}).`,
    lockedSentenceForPlan(plan, {
      checkSettings: o.checkSettings,
      isPublic: o.isPublic,
      hasReviewers: o.hasReviewers,
    }),
  ];
}
