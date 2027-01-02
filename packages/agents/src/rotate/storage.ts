/**
 * Zero-downtime rotation for a storage server of kind `sftp-links` (feature 076, plan design 11):
 * - **`storage-links` (`opscrew rotate storage-links`):** stages the next key id and 32-byte hex
 *   secret beside `generated_values.json` (0600, so `--approve <hash>` and stopped-run resumes
 *   compute the exact same plan hash), writes `<new>` then `<old>` to `links.keys`, updates the
 *   app's values and redeploys, and once healthy writes `<new>` and `<old> <until>` with
 *   `until = healthTime + 930` seconds. A later write drops expired lines (`until <= now`).
 * - **`storage-sftp` (`opscrew rotate storage-sftp`):** stages a new Ed25519 SFTP key pair,
 *   applies the `storage` host plan with both public keys, updates the app's values and redeploys,
 *   then applies the `storage` host plan with the new public key only.
 *
 * Neither secret nor private key is ever printed, included in a plan hash, or audited.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { inspectStorageServer, type StorageFacts } from "@opscrew/connector-ssh-host";
import type { Clock, PhaseName } from "@opscrew/contracts";
import {
  canonicalJson,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { deploySecretName } from "@opscrew/iac-templates";
import { type DeployPlan, hasRemoteAppCopies } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { type RunningReads, runningInputs } from "../promote/running";
import type { GitPlatformSetup } from "../provision/git-platform";
import { appSetUp, requireKnownValues } from "../provision/known-values";
import type { ExtraOwnServerRun, OwnServerRun } from "../provision/own";
import { copyEnvSecrets, deploySecretPlace, setSecretAt } from "../provision/secrets";
import { requireMovedBack } from "../provision/server-secrets";
import { serverForNetwork } from "../provision/servers";
import { providerBucket, requireStorageKey } from "../provision/storage";
import type { ProvisionServices } from "../provision/types";
import { keptServiceSecrets } from "../replica/env-switches";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import {
  approveAndApplyHostPlan,
  type HostPlanOutcome,
  requireNoLeftPool,
  serverWords,
} from "../shared";
import { appEnvText, storageLoginValue, stripEncryptedEnvText } from "../shared/app-env";
import {
  changeGenerated,
  generatedValuesFile,
  registerStorageValues,
  StorageValuesSchema,
} from "../shared/app-secrets";
import { requestApproval } from "../shared/approvals";
import { type DispatchRepository, followDeploy } from "../shared/deploy-run";
import { readValidJson } from "../shared/files";
import { generateEd25519KeyPair } from "../shared/ssh-keys";
import { type LinkKey, writeLinkKeys } from "../storage-server/keys-file";
import { buildStorageHostPlan } from "../storage-server/provision";
import { linksServer, type StorageValues } from "../storage-server/values";
import { bucketKeyVariable, readAppValues, recordAppEnvText } from "../values/record";
import { type DeployReads, requireDeploysGo } from "./deploys";
import { platformHost } from "./platform-host";
import { recordRotation } from "./record";

/** Grace window (15.5 minutes = 930 seconds) kept on the old signing key after deploy health. */
export const STORAGE_LINKS_GRACE_SECONDS = 930;

const HEX_64 = /^[0-9a-f]{64}$/;

/** Staged `storage-links` rotation file beside `generated_values.json` (mode 0600). */
export function nextStorageLinksFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.storage-links.next`;
}

/** Expiring previous `storage-links` keys persisted across back-to-back rotations (mode 0600). */
export function storageLinksExpiringFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.storage-links.expiring`;
}

/** Staged `storage-sftp` rotation file beside `generated_values.json` (mode 0600). */
export function nextStorageSftpFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.storage-sftp.next`;
}

/** Drops any `LinkKey` line whose `until` timestamp has expired (`until <= nowSeconds`). */
export function dropExpiredLinkKeys(lines: readonly LinkKey[], nowSeconds: number): LinkKey[] {
  return lines.filter((line) => line.until === undefined || line.until > nowSeconds);
}

const ExpiringLinkKeySchema = z.strictObject({
  id: z.string().min(1),
  secret: z.string().regex(HEX_64),
  until: z.number().int().positive(),
});

const StagedStorageLinksSchema = z.strictObject({
  key: z.number().int().positive(),
  secret: z.string().regex(HEX_64),
  previousKey: z.number().int().positive(),
  previousSecret: z.string().regex(HEX_64),
  expiring: z.array(ExpiringLinkKeySchema).default([]),
  step: z.enum(["staged", "dual-written", "deployed"]),
  until: z.number().int().positive().optional(),
});

/**
 * Returns `"storage-links"` or `"storage-sftp"` when a storage-server rotation is actively in
 * progress past `staged` (`dual-written`, `both-applied`, `deployed`) on this computer (F6, R4).
 * A `staged`-only `.next` file (from `--plan-only` or a refused approval) has changed nothing on
 * the server or in GitHub, so it does not block `opscrew provision`.
 */
export async function readPendingStorageRotation(
  deps: Pick<PhaseDeps, "paths">,
): Promise<"storage-links" | "storage-sftp" | undefined> {
  const linksText = await readTextIfExists(nextStorageLinksFile(deps));
  if (linksText !== undefined) {
    try {
      const parsed = StagedStorageLinksSchema.safeParse(JSON.parse(linksText));
      if (!parsed.success || parsed.data.step !== "staged") return "storage-links";
    } catch {
      return "storage-links";
    }
  }
  const sftpText = await readTextIfExists(nextStorageSftpFile(deps));
  if (sftpText !== undefined) {
    try {
      const parsed = StagedStorageSftpSchema.safeParse(JSON.parse(sftpText));
      if (!parsed.success || parsed.data.step !== "staged") return "storage-sftp";
    } catch {
      return "storage-sftp";
    }
  }
  return undefined;
}

/** How {@link pushStorageEnvAndRedeploy} and {@link pushStorageEnvToPlatform} push a new key. */
export interface StoragePushOptions {
  /** The rotation's command, to run again. */
  command: string;
  services?: Pick<ProvisionServices, "askStorageKey" | "objectStorage" | "remote">;
}

/** The secrets with `updates` in them, and the app's values as this computer records them. */
async function storageSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  updates: Readonly<Record<string, string>>,
  options: StoragePushOptions,
  host: string,
): Promise<{ secrets: Record<string, string>; recordedText: string }> {
  const recorded = await readAppValues(deps);
  if (recorded === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer has no record of the app's values for ${deps.paths.environment}, so OpsCrew cannot update OPSCREW_APP_ENV with the rotated storage key. Nothing in ${host} was changed.`,
      {
        hint: "Run `opscrew provision` first, or rotate from the computer that provisioned this environment.",
      },
    );
  }
  const nextRecordedApp: Record<string, string> = { ...recorded.app, ...updates };
  const merged: Record<string, string> = { ...nextRecordedApp };
  // Merge the provider bucket's key back into the pushed env without writing it to app_values (F1).
  const bucket = providerBucket(plan);
  if (bucket !== undefined) {
    const login = await requireStorageKey(deps, plan, options.services ?? {}, {
      command: options.command,
      asks: false,
    });
    for (const { name } of plan.app.env) {
      if (!bucketKeyVariable(plan, name)) continue;
      const value = storageLoginValue(name, bucket, login);
      if (value !== undefined) merged[name] = value;
    }
  }
  const rawText = appEnvText(merged);
  const text = await stripEncryptedEnvText(
    deps,
    plan,
    rawText,
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
  );
  const recordedText = await stripEncryptedEnvText(
    deps,
    plan,
    appEnvText(nextRecordedApp),
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
  );

  // Render every copy server's env before touching any secret at the Git host so a missing secret fails
  // atomically before OPSCREW_APP_ENV changes (F2, R3).
  // The created copies' are among them (100): the deploy's last step brings those servers to it.
  const copySecrets = hasRemoteAppCopies(plan)
    ? copyEnvSecrets(plan, {
        values: {
          app: merged,
          build: recorded.build,
          services: await keptServiceSecrets(deps, plan),
        },
      })
    : {};
  const sanitizedCopySecrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(copySecrets)) {
    sanitizedCopySecrets[name] = await stripEncryptedEnvText(
      deps,
      plan,
      value,
      "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
    );
  }
  return { secrets: { OPSCREW_APP_ENV: text, ...sanitizedCopySecrets }, recordedText };
}

/**
 * Updates only the given `STORAGE_*` entries in `OPSCREW_APP_ENV` (and in the env secrets of the
 * copies on other servers, preserving any provider bucket key), stores the secrets in GitHub, updates the
 * local app-values record, and dispatches the deploy workflow to health (B1, B2, F1, F2), of the
 * version it runs now for an environment that takes only promotions. Refused, with nothing stored,
 * while the deploys are paused; a run whose deploy job a pause skipped counts as no deploy.
 * Never rotates unrelated app secrets.
 */
export async function pushStorageEnvAndRedeploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DispatchRepository & {
    api: Parameters<typeof setSecretAt>[1]["api"] & RunningReads & DeployReads;
    environment?: string;
  },
  updates: Readonly<Record<string, string>>,
  options: StoragePushOptions & {
    /** What the deploy is for. */
    detail: string;
  },
): Promise<Date> {
  await requireDeploysGo(deps, plan, github, options.command);
  const { secrets, recordedText } = await storageSecrets(deps, plan, updates, options, "GitHub");

  // What the deploy puts live: a promoted environment's needs the version it runs named.
  const inputs = await runningInputs(deps, plan, github, options.services ?? {}, {
    unchanged: "Nothing in GitHub was changed.",
    again: options.command,
  });

  // The other values are the recorded ones: no date says more of them than before.
  for (const [name, value] of Object.entries(secrets)) {
    await setSecretAt(deps, github, deploySecretPlace(plan, name), value, undefined, {
      fromServer: true,
    });
  }

  await recordAppEnvText(deps, plan, recordedText);

  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const branch = workflowBranch(plan, github.defaultBranch);
  deps.reporter.step(`Starting ${workflowFile} on ${branch} with the rotated storage credentials`);
  const run = await followDeploy(deps, plan, github, {
    workflowFile,
    ref: branch,
    inputs,
    target: deps.paths.environment,
    command: options.command,
    detail: options.detail,
    waits: "the app does not run on the new storage key yet, and the old one still works",
    next: `Then run \`${options.command}\` again.`,
  });
  if (run.status !== "deployed") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${deps.paths.environment}'s deploy run waits in GitHub for a required reviewer (${run.runUrl}), so the app does not run on the rotated storage key yet.`,
      { hint: "Approve the run in GitHub and let it finish, then re-run the rotation command." },
    );
  }
  return deps.clock.now();
}

/**
 * Before a storage key's rotation at a Git host that isn't GitHub, and again by a run that goes on
 * until its deploy is done: its deploys must be able to prove the new key, none may run, and this
 * computer must know the app's other values, which are stored with the new one.
 */
export async function requireStorageProof(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  again: string,
): Promise<void> {
  const host = await platformHost(deps, plan, setup);
  await host.requireProof(again);
  await host.requireNoDeploy(again, "Nothing was changed.");
  await requireKnownValues(deps, plan, {
    again,
    host: host.name,
    there: () => appSetUp(plan, { gitPlatform: setup }),
  });
  for (const note of host.notes) deps.reporter.info(note);
}

/**
 * {@link pushStorageEnvAndRedeploy} at a Git host that isn't GitHub (#775). The app isn't held: its
 * hold would stop the very deploy that gives it the new key. So none may run before the secrets
 * change, nor once the new key works: one that read the old secrets would bring the old key back
 * just when the storage server stops taking it.
 */
export async function pushStorageEnvToPlatform(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  updates: Readonly<Record<string, string>>,
  options: StoragePushOptions & { sleep?: ProvisionServices["sleep"] },
): Promise<Date> {
  const host = await platformHost(deps, plan, setup, options.sleep);
  const { command: again } = options;
  const { secrets, recordedText } = await storageSecrets(deps, plan, updates, options, host.name);
  const works = "The old storage key still works.";
  await host.requireNoDeploy(again, `Nothing in ${host.name} was changed. ${works}`);
  await host.limit();
  for (const [name, value] of Object.entries(secrets)) {
    await host.store(deploySecretName(plan, name), value);
  }
  await recordAppEnvText(deps, plan, recordedText);
  await host.prove({
    again,
    proves: "the app with the new storage key",
    waits: "the app may not run on the new storage key yet, and the old one still works",
  });
  const healthy = deps.clock.now();
  await host.requireNoDeploy(again, `The new storage key works. ${works}`);
  return healthy;
}

const StagedStorageSftpSchema = z.strictObject({
  sftpPrivateKey: z.string().min(1),
  sftpPublicKey: z.string().min(1),
  previousPublicKey: z.string().min(1),
  step: z.enum(["staged", "both-applied", "deployed"]),
});

async function readCurrentStorageValues(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<StorageValues> {
  const raw = await readValidJson(generatedValuesFile(deps), z.looseObject({}));
  const parsed = StorageValuesSchema.safeParse(raw?.storage);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This computer does not keep the storage server's current credentials yet. Nothing was changed.",
      {
        hint: "Run `opscrew provision` first, or rotate from the computer that provisioned this environment.",
      },
    );
  }
  registerStorageValues(deps.redactor, parsed.data);
  return parsed.data;
}

async function writeStagedFile(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify(data)}\n`, { mode: 0o600 });
}

async function readStagedFile<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Options for {@link rotateStorageLinks}. */
export interface RotateStorageLinksOptions {
  /** Remote shell override for tests. */
  remote?: ProvisionServices["remote"];
  /**
   * Updates the app's `STORAGE_SIGNING_KEY_ID` and `STORAGE_SIGNING_SECRET`, triggers a redeploy,
   * and waits for the new deploy's health. Returns the health timestamp (defaults to `clock.now()`).
   */
  deploy: (next: { keyId: string; secret: string }) => Promise<Date | undefined>;
  /**
   * Refuses while the app's deploys are paused ({@link requireDeploysGo}), asked before the new key
   * is made, and again by a run that goes on until its deploy is done.
   */
  checkDeploys?: () => Promise<void>;
  /** Plan-only mode: stages the next key and prints the plan hash without mutating anything. */
  planOnly?: boolean;
  /** Injected clock for deterministic `until` calculation (defaults to `deps.clock`). */
  clock?: Clock;
  /** Deterministic randomness override for tests. */
  randomBytes?: (n: number) => Buffer;
  /** Command shown in refusal hints (default `opscrew rotate storage-links`). */
  command?: string;
  /** Phase name for audit entries (default `"rotate"`). */
  phase?: PhaseName;
}

/** Result of {@link rotateStorageLinks}. */
export interface RotateStorageLinksResult {
  rotated: boolean;
  planHash: string;
  keyId: string;
  previousKeyId: string;
  until?: number;
  copy?: RefreshRecoveryResult;
}

/**
 * Rotates the signed-link signing key on a storage server of kind `sftp-links`:
 * stage -> approve -> write `[<new>, <old>]` -> update app values & redeploy -> wait for health ->
 * write `[<new>, <old> <until>]` (`until = healthTime + 930`) -> commit `generated_values.json`.
 */
export async function rotateStorageLinks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RotateStorageLinksOptions,
): Promise<RotateStorageLinksResult> {
  const server = linksServer(plan);
  if (server === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This environment has no storage server of kind sftp-links, so there is no storage-links key to rotate. Nothing was changed.",
    );
  }
  await requireMovedBack(deps, plan);
  const current = await readCurrentStorageValues(deps);
  const clock = options.clock ?? deps.clock;
  const nowSeconds = () => Math.floor(clock.now().getTime() / 1000);
  const stagedFile = nextStorageLinksFile(deps);
  const expiringFile = storageLinksExpiringFile(deps);
  let staged = await readStagedFile(stagedFile, StagedStorageLinksSchema);
  if (staged?.step !== "deployed") await options.checkDeploys?.();
  if (staged === undefined) {
    await requireNoLeftPool(deps, plan, {
      why: "it does not rotate the storage-links key: copies there would keep the old one",
      again: options.command ?? "opscrew rotate storage-links",
    });
    const rand = options.randomBytes ?? nodeRandomBytes;
    const priorExpiring =
      (await readStagedFile(expiringFile, z.array(ExpiringLinkKeySchema))) ?? [];
    const activeExpiring = dropExpiredLinkKeys(priorExpiring, nowSeconds()).filter(
      (line): line is { id: string; secret: string; until: number } => line.until !== undefined,
    );
    staged = {
      key: current.key + 1,
      secret: rand(32).toString("hex"),
      previousKey: current.key,
      previousSecret: current.secret,
      expiring: activeExpiring,
      step: "staged",
    };
    await writeStagedFile(stagedFile, staged);
  }
  deps.redactor.addLiteral(staged.secret, "storage-signing-secret");
  deps.redactor.addLiteral(staged.previousSecret, "storage-signing-secret");
  for (const line of staged.expiring) {
    deps.redactor.addLiteral(line.secret, "storage-signing-secret");
  }

  const nextKeyId = `k${staged.key}`;
  const previousKeyId = `k${staged.previousKey}`;
  const planHash = sha256Hex(
    canonicalJson({
      kind: "storage-links",
      app: plan.app.name,
      server: server.name,
      nextKeyId,
      previousKeyId,
    }),
  );
  const command = options.command ?? "opscrew rotate storage-links";

  if (options.planOnly === true) {
    deps.reporter.info(
      `Storage links rotation plan (${previousKeyId} -> ${nextKeyId} on server ${server.name}, hash ${planHash}); nothing was changed.`,
    );
    return { rotated: false, planHash, keyId: nextKeyId, previousKeyId };
  }

  await requestApproval(deps, {
    kind: "iac-apply",
    title: `Rotate storage-links signing key (${previousKeyId} -> ${nextKeyId}) on server ${server.name}`,
    details: [
      staged.step === "staged"
        ? `Zero-downtime rotation: write ${nextKeyId} and ${previousKeyId} to links.keys -> update app values and redeploy -> expire ${previousKeyId} ${STORAGE_LINKS_GRACE_SECONDS}s after health.`
        : `Resuming storage-links rotation (${previousKeyId} -> ${nextKeyId}) from step "${staged.step}".`,
      `Plan hash: ${planHash}`,
    ].join("\n"),
    hash: planHash,
    refused: {
      plan: "the storage-links rotation plan",
      unchanged: "Nothing was changed.",
      again: `Run \`${command} --approve ${planHash}\` when you are ready.`,
    },
  });

  const services = options.remote === undefined ? {} : { remote: options.remote };
  const expiringLines = staged.expiring;
  const extras = (now: number) =>
    dropExpiredLinkKeys(
      expiringLines.filter((line) => line.id !== nextKeyId && line.id !== previousKeyId),
      now,
    );

  // Step 1: write <new>, <old> (plus any unexpired earlier keys) whenever step !== "deployed" (L2).
  if (staged.step !== "deployed") {
    const lines: LinkKey[] = [
      { id: nextKeyId, secret: staged.secret },
      { id: previousKeyId, secret: staged.previousSecret },
      ...extras(nowSeconds()),
    ];
    await writeLinkKeys(deps, plan, lines, services);
    if (staged.step === "staged") {
      staged = { ...staged, step: "dual-written" };
      await writeStagedFile(stagedFile, staged);
    }
  }

  // Step 2: update app values and redeploy, wait for health, record `until = healthTime + 930`.
  if (staged.step === "dual-written") {
    const healthyAt =
      (await options.deploy({ keyId: nextKeyId, secret: staged.secret })) ?? clock.now();
    const until = Math.floor(healthyAt.getTime() / 1000) + STORAGE_LINKS_GRACE_SECONDS;
    staged = { ...staged, step: "deployed", until };
    await writeStagedFile(stagedFile, staged);
  }

  // Step 3: write <new>, <old> <until>, persist expiring keys for back-to-back rotations (L1),
  // commit generated_values.json, clear staged file.
  const until = staged.until ?? nowSeconds() + STORAGE_LINKS_GRACE_SECONDS;
  const nextExpiring = [
    { id: previousKeyId, secret: staged.previousSecret, until },
    ...extras(nowSeconds()).filter(
      (line): line is { id: string; secret: string; until: number } => line.until !== undefined,
    ),
  ];
  const finalLines: LinkKey[] = [{ id: nextKeyId, secret: staged.secret }, ...nextExpiring];
  await writeLinkKeys(deps, plan, finalLines, services);
  await writeStagedFile(expiringFile, nextExpiring);

  await changeGenerated(deps, (file) => ({
    ...file,
    storage: { ...current, key: staged.key, secret: staged.secret },
  }));
  await recordRotation(deps, ["storage-links"]);
  await rm(stagedFile, { force: true });
  const copy = await refreshRecoveryCopy(deps, plan);

  return {
    rotated: true,
    planHash,
    keyId: nextKeyId,
    previousKeyId,
    until,
    ...(copy !== undefined ? { copy } : {}),
  };
}

/** Options for {@link rotateStorageSftp}. */
export interface RotateStorageSftpOptions {
  services: ProvisionServices;
  ownRun?: OwnServerRun;
  extraOwn?: readonly ExtraOwnServerRun[];
  /**
   * Updates `STORAGE_SFTP_PRIVATE_KEY` for the app, triggers a redeploy, and waits for health.
   */
  deploy: (next: { sftpPrivateKey: string }) => Promise<void>;
  /**
   * Refuses while the app's deploys are paused ({@link requireDeploysGo}), asked before the new key
   * is made, and again by a run that goes on until its deploy is done.
   */
  checkDeploys?: () => Promise<void>;
  planOnly?: boolean;
  randomBytes?: (n: number) => Buffer;
  command?: string;
  phase?: Extract<PhaseName, "provision" | "dns" | "retarget">;
  inspectStorageServer?: (
    remote: Parameters<typeof inspectStorageServer>[0],
  ) => Promise<StorageFacts>;
}

/** Result of {@link rotateStorageSftp}. */
export interface RotateStorageSftpResult {
  rotated: boolean;
  outcomes: HostPlanOutcome[];
  copy?: RefreshRecoveryResult;
}

/**
 * Rotates the SFTP SSH key pair on a storage server of kind `sftp-links`:
 * stage new Ed25519 key pair -> `storage` host plan with both keys -> update app values & redeploy ->
 * `storage` host plan with the new key only -> commit `generated_values.json`.
 */
export async function rotateStorageSftp(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RotateStorageSftpOptions,
): Promise<RotateStorageSftpResult> {
  const server = linksServer(plan);
  if (server === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This environment has no storage server of kind sftp-links, so there is no storage-sftp key to rotate. Nothing was changed.",
    );
  }
  await requireMovedBack(deps, plan);
  const current = await readCurrentStorageValues(deps);
  const stagedFile = nextStorageSftpFile(deps);
  let staged = await readStagedFile(stagedFile, StagedStorageSftpSchema);
  if (staged?.step !== "deployed") await options.checkDeploys?.();
  if (staged === undefined) {
    await requireNoLeftPool(deps, plan, {
      why: "it does not rotate the storage-sftp key: copies there would keep the old one",
      again: options.command ?? "opscrew rotate storage-sftp",
    });
    const pair = generateEd25519KeyPair(
      `opscrew-sftp@${deps.paths.projectId}`,
      options.randomBytes ?? nodeRandomBytes,
    );
    staged = {
      sftpPrivateKey: pair.privateKeyOpenSsh,
      sftpPublicKey: pair.publicKeyOpenSsh,
      previousPublicKey: current.sftpPublicKey,
      step: "staged",
    };
    await writeStagedFile(stagedFile, staged);
  }
  deps.redactor.addLiteral(staged.sftpPrivateKey, "storage-sftp-private-key");
  deps.redactor.addLiteral(current.sftpPrivateKey, "storage-sftp-private-key");

  const phase = options.phase ?? "provision";
  const command = options.command ?? "opscrew rotate storage-sftp";
  const reached = await serverForNetwork(
    deps,
    {
      plan,
      services: options.services,
      ownRun: options.ownRun,
      extraOwn: options.extraOwn ?? [],
      phase,
    },
    server.name,
  );
  const words = serverWords(server.name);

  const inspectStor = options.inspectStorageServer ?? inspectStorageServer;
  const applyStorageKeys = async (
    publicKey: string,
    previousPublicKey: string | undefined,
    title: string,
  ): Promise<HostPlanOutcome> => {
    const facts = await inspectStor(reached.remote);
    const hostPlan = buildStorageHostPlan(plan, server, facts, {
      command,
      publicKey,
      ...(previousPublicKey !== undefined ? { previousPublicKey } : {}),
    });
    return approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote: reached.remote,
      apply: reached.apply,
      verifyLogin: reached.verifyLogin,
      title,
      server: words,
      planOf: words,
      upToDate: `The storage SFTP keys on ${words} are already as planned; nothing on it changes.`,
      command,
      phase,
      planOnly: options.planOnly === true,
      secrets: async () => ({}),
    });
  };

  const outcomes: HostPlanOutcome[] = [];

  // Phase 1: storage host plan with both new and old public keys.
  if (staged.step === "staged") {
    const both = await applyStorageKeys(
      staged.sftpPublicKey,
      staged.previousPublicKey,
      `Add the new SFTP key beside the current one on ${words}`,
    );
    outcomes.push(both);
    if (options.planOnly === true) return { rotated: false, outcomes };
    staged = { ...staged, step: "both-applied" };
    await writeStagedFile(stagedFile, staged);
  }

  // Phase 2: update app values with the new SFTP private key and redeploy.
  if (staged.step === "both-applied") {
    await options.deploy({ sftpPrivateKey: staged.sftpPrivateKey });
    staged = { ...staged, step: "deployed" };
    await writeStagedFile(stagedFile, staged);
  }

  // Phase 3: storage host plan with the new public key only (removes old key).
  const narrow = await applyStorageKeys(
    staged.sftpPublicKey,
    undefined,
    `Keep only the new SFTP key on ${words}`,
  );
  outcomes.push(narrow);
  if (options.planOnly === true) return { rotated: false, outcomes };

  await changeGenerated(deps, (file) => ({
    ...file,
    storage: {
      ...current,
      sftpPrivateKey: staged.sftpPrivateKey,
      sftpPublicKey: staged.sftpPublicKey,
    },
  }));
  await recordRotation(deps, ["storage-sftp"]);
  await rm(stagedFile, { force: true });
  const copy = await refreshRecoveryCopy(deps, plan);

  return {
    rotated: true,
    outcomes,
    ...(copy !== undefined ? { copy } : {}),
  };
}
