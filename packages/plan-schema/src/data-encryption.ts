/**
 * Encryption at rest for an app's data on a server target (feature 081, ADR 0044):
 * `dataEncryption` in `opscrew/plan.yaml` and its cross-field rules (FR-8101–FR-8104).
 */
import { CLOUD_PROVIDER_DECLARATIONS, type CloudProviderDeclaration } from "@opscrew/contracts";
import { orText } from "@opscrew/core";
import { z } from "zod";
import { APP_SERVER, type PlanService } from "./components";
import { isCloudProvider } from "./enums";
import type { Move, ReplicaRecord } from "./placement";
import type { StorageServer } from "./storage-server";

/**
 * Reserved environment/secret name OpsCrew uses for an environment's LUKS2 encryption key
 * (kept in the user's SOPS/age copy and GitHub environment secrets; never an app variable).
 * Read by `AppVariableSchema`, provision, unlock, rotate, and SecOps.
 */
export const DATA_KEY_ENV_VAR = "OPSCREW_DATA_KEY" as const;

/** Allowed size range in GB for file-backed LUKS2 containers (`dataEncryption.backing: "file"`). */
export const DATA_ENCRYPTION_FILE_SIZE_GB_RANGE = { min: 1, max: 1024 } as const;

/**
 * Backing storage kind for an encrypted data container (`dataEncryption.backing`).
 * Read by design, provision, `iac-templates`, `connector-ssh-host`, and status.
 */
export const DataEncryptionBackingSchema = z.enum(["volume", "file"]);
export type DataEncryptionBacking = z.output<typeof DataEncryptionBackingSchema>;

/**
 * `plan.dataEncryption`: opt-in LUKS2 encryption at rest for an environment's databases,
 * persistent volumes, snapshots and drill copies on a server target (FR-8103).
 * Absent by default; read by design, provision, `iac-templates`, `connector-ssh-host`,
 * unlock, status, drift, rotate, and SecOps.
 */
export const DataEncryptionSchema = z.strictObject({
  /**
   * Where the LUKS2 container lives: a provider block volume (`volume`, created cloud servers
   * whose provider declares `volume`) or a pre-allocated file under `/srv/opscrew-crypt/` (`file`).
   * Read by design, provision, `iac-templates`, `connector-ssh-host`, and status.
   */
  backing: DataEncryptionBackingSchema,
  /**
   * Encrypted container size in whole GB (`volume.minGb..maxGb` for `volume`, `1..1024` for `file`).
   * Read by design, provision, `iac-templates` (volume module), `connector-ssh-host`, and drift.
   */
  sizeGb: z
    .int({ error: "must be a whole number of GB" })
    .min(1, { error: "must be at least 1 GB" }),
  /**
   * Own servers only: records that the user explicitly accepted keeping unencrypted host swap
   * active (provision also requires typed `<app>-swap` confirmation). Read by design, provision,
   * and `connector-ssh-host`.
   */
  unencryptedSwap: z.literal("accepted").optional(),
});
export type DataEncryption = z.output<typeof DataEncryptionSchema>;

/** What {@link checkDataEncryption} reads of a plan (a parsed plan or one inside its refinement). */
export interface DataEncryptionFields {
  dataEncryption?: DataEncryption | undefined;
  target: {
    provider: string;
    mode?: string | undefined;
    swarm?: boolean | undefined;
  };
  environment?: { previews?: unknown } | undefined;
  servers?:
    | readonly {
        name: string;
        storage?: StorageServer | undefined;
      }[]
    | undefined;
  services: readonly PlanService[];
  move?: Move | undefined;
  deployment?:
    | {
        placement?: Readonly<Record<string, string>> | undefined;
        replicas?: Readonly<Record<string, ReplicaRecord>> | undefined;
      }
    | undefined;
}

type Issue = (path: (string | number)[], message: string) => void;

/** Human-readable name for a target that does not support `dataEncryption`. */
function refusedTargetLabel(target: DataEncryptionFields["target"]): string {
  if (target.provider === "portainer") {
    return target.swarm === true ? "Docker Swarm on Portainer" : "a Portainer target";
  }
  switch (target.provider) {
    case "localhost":
      return "the localhost target";
    case "hosting":
      return "a hosting account";
    case "cloudflare-workers":
      return "Cloudflare hosting";
    case "github-pages":
      return "GitHub Pages";
    case "aws":
      return "an AWS managed-cloud target (not vps-compose)";
    case "azure":
      return "an Azure managed-cloud target (not vps-compose)";
    case "gcp":
      return "a GCP managed-cloud target (not vps-compose)";
    default:
      return `target "${target.provider}" (mode "${target.mode ?? "none"}", not vps-compose)`;
  }
}

/**
 * Cross-field rules for `plan.dataEncryption` (FR-8103, FR-8104):
 * - Allowed only on a `vps-compose` server target (created cloud server or own server).
 * - Refused in preview environments.
 * - Refused when any data service, kept data (`servers[].storage`), replica, or service placement/move
 *   lives on a server other than the app's own server (`app`).
 * - `backing: "volume"` only on a created cloud server whose provider declares `volume`, with
 *   `sizeGb` inside `volume.minGb..maxGb`.
 * - `backing: "file"` with `sizeGb` inside `1..1024`.
 * - `unencryptedSwap` only on an own server (`target.provider: "own"`).
 *
 * `declarations` defaults to `CLOUD_PROVIDER_DECLARATIONS`; tests may inject custom declarations.
 */
export function checkDataEncryption(
  plan: DataEncryptionFields,
  ctx: z.RefinementCtx,
  declarations: readonly CloudProviderDeclaration<RegExp>[] = CLOUD_PROVIDER_DECLARATIONS,
): void {
  const encryption = plan.dataEncryption;
  if (encryption === undefined) return;
  const issue: Issue = (path, message) => ctx.addIssue({ code: "custom", path, message });

  const { target } = plan;
  const isVpsComposeServer =
    (isCloudProvider(target.provider) || target.provider === "own") &&
    target.mode === "vps-compose";

  if (!isVpsComposeServer) {
    issue(
      ["dataEncryption"],
      `is refused on ${refusedTargetLabel(target)}: dataEncryption requires a cloud VPS or your own server with mode "vps-compose"; remove dataEncryption, or deploy to a vps-compose server target`,
    );
    return;
  }

  if (plan.environment?.previews !== undefined) {
    issue(
      ["dataEncryption"],
      "is refused in a preview environment: previews share a preview server and are short-lived; remove dataEncryption from this preview plan",
    );
  }

  checkDataPlacement(plan, issue);
  checkBackingAndSize(target.provider, encryption, issue, declarations);

  if (encryption.unencryptedSwap !== undefined && target.provider !== "own") {
    issue(
      ["dataEncryption", "unencryptedSwap"],
      `is only for a server you own (target.provider "own"): on a server OpsCrew creates on "${target.provider}", OpsCrew turns unencrypted swap off automatically; remove dataEncryption.unencryptedSwap`,
    );
  }
}

/** Refuses any data service, kept data, or replica on a server other than `app` (FR-8104). */
function checkDataPlacement(plan: DataEncryptionFields, issue: Issue): void {
  const remoteServices = new Set<string>();
  for (const service of plan.services) {
    if (!service.enabled) continue;
    if (service.server !== undefined && service.server !== APP_SERVER) {
      remoteServices.add(service.name);
      issue(
        ["dataEncryption"],
        `is refused while data service "${service.name}" runs on extra server "${service.server}": in v1, dataEncryption encrypts data on the app's server only; move "${service.name}" back to the app's server (remove services[].server) or remove dataEncryption`,
      );
    }
    if (service.replica !== undefined) {
      issue(
        ["dataEncryption"],
        `is refused while service "${service.name}" has a database replica on server "${service.replica.server}": in v1, dataEncryption encrypts data on the app's server only; remove services[].replica or remove dataEncryption`,
      );
    }
  }

  for (const server of plan.servers ?? []) {
    if (server.storage !== undefined) {
      issue(
        ["dataEncryption"],
        `is refused while extra server "${server.name}" is a storage server (servers[].storage): in v1, dataEncryption encrypts kept data on the app's server only; remove servers[].storage or remove dataEncryption`,
      );
    }
  }

  for (const [serviceName, server] of Object.entries(plan.deployment?.placement ?? {})) {
    if (server !== APP_SERVER && !remoteServices.has(serviceName)) {
      issue(
        ["dataEncryption"],
        `is refused while service "${serviceName}" is currently placed on server "${server}": in v1, dataEncryption encrypts data on the app's server only; move "${serviceName}" back to the app's server before enabling dataEncryption, or remove dataEncryption`,
      );
    }
  }

  for (const [serviceName, replica] of Object.entries(plan.deployment?.replicas ?? {})) {
    const declaredOnService = plan.services.some(
      (service) => service.enabled && service.name === serviceName && service.replica !== undefined,
    );
    if (!declaredOnService && replica.server !== APP_SERVER) {
      issue(
        ["dataEncryption"],
        `is refused while service "${serviceName}" has an active replica on server "${replica.server}": in v1, dataEncryption encrypts data on the app's server only; remove the replica before enabling dataEncryption, or remove dataEncryption`,
      );
    }
  }

  if (plan.move !== undefined && (plan.move.from !== APP_SERVER || plan.move.to !== APP_SERVER)) {
    issue(
      ["dataEncryption"],
      `is refused while service "${plan.move.service}" is moving between "${plan.move.from}" and "${plan.move.to}": finish moving data back to the app's server before enabling dataEncryption, or remove dataEncryption`,
    );
  }
}

/** Validates `dataEncryption.backing` and `dataEncryption.sizeGb` against the target provider (FR-8103). */
function checkBackingAndSize(
  provider: string,
  encryption: DataEncryption,
  issue: Issue,
  declarations: readonly CloudProviderDeclaration<RegExp>[],
): void {
  if (encryption.backing === "file") {
    const { min, max } = DATA_ENCRYPTION_FILE_SIZE_GB_RANGE;
    if (encryption.sizeGb < min || encryption.sizeGb > max) {
      issue(
        ["dataEncryption", "sizeGb"],
        `is ${encryption.sizeGb}; with backing "file", dataEncryption.sizeGb must be between ${min} and ${max} GB`,
      );
    }
    return;
  }

  if (provider === "own") {
    issue(
      ["dataEncryption", "backing"],
      'cannot be "volume" on your own server (target.provider "own"): OpsCrew can only attach provider block volumes to cloud servers it creates; set dataEncryption.backing to "file"',
    );
    return;
  }

  const volume = declarations.find((declared) => declared.id === provider)?.volume;
  if (volume === undefined) {
    const offering = declarations.filter((declared) => declared.volume !== undefined);
    const others =
      offering.length > 0
        ? `, or use a provider with block volumes (${orText(offering.map((declared) => declared.id))})`
        : "";
    issue(
      ["dataEncryption", "backing"],
      `cannot be "volume" on "${provider}", which declares no block volume OpsCrew can attach; set dataEncryption.backing to "file"${others}`,
    );
    return;
  }

  if (encryption.sizeGb < volume.minGb || encryption.sizeGb > volume.maxGb) {
    issue(
      ["dataEncryption", "sizeGb"],
      `is ${encryption.sizeGb}; with backing "volume" on "${provider}", dataEncryption.sizeGb must be from ${volume.minGb} to ${volume.maxGb} GB`,
    );
  }
}
