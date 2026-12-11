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
import { dirname } from "node:path";
import { inspectStorageServer, planStorage, type StorageFacts } from "@opscrew/connector-ssh-host";
import type { Clock, PhaseName } from "@opscrew/contracts";
import {
  canonicalJson,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { renderStorageEdge } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import type { ExtraOwnServerRun, OwnServerRun } from "../provision/own";
import { serverForNetwork } from "../provision/servers";
import type { ProvisionServices } from "../provision/types";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { approveAndApplyHostPlan, type HostPlanOutcome, serverWords } from "../shared";
import {
  changeGenerated,
  generatedValuesFile,
  registerStorageValues,
  StorageValuesSchema,
} from "../shared/app-secrets";
import { requestApproval } from "../shared/approvals";
import { readValidJson } from "../shared/files";
import { generateEd25519KeyPair } from "../shared/ssh-keys";
import { type LinkKey, writeLinkKeys } from "../storage-server/keys-file";
import { linksServer, type StorageValues } from "../storage-server/values";
import { recordRotation } from "./record";

/** Grace window (15.5 minutes = 930 seconds) kept on the old signing key after deploy health. */
export const STORAGE_LINKS_GRACE_SECONDS = 930;

const CREATED_VOLUME_MOUNT = "/srv/storage";
const HEX_64 = /^[0-9a-f]{64}$/;

/** Staged `storage-links` rotation file beside `generated_values.json` (mode 0600). */
export function nextStorageLinksFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.storage-links.next`;
}

/** Staged `storage-sftp` rotation file beside `generated_values.json` (mode 0600). */
export function nextStorageSftpFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.storage-sftp.next`;
}

/** Drops any `LinkKey` line whose `until` timestamp has expired (`until <= nowSeconds`). */
export function dropExpiredLinkKeys(lines: readonly LinkKey[], nowSeconds: number): LinkKey[] {
  return lines.filter((line) => line.until === undefined || line.until > nowSeconds);
}

const StagedStorageLinksSchema = z.strictObject({
  key: z.number().int().positive(),
  secret: z.string().regex(HEX_64),
  previousKey: z.number().int().positive(),
  previousSecret: z.string().regex(HEX_64),
  step: z.enum(["staged", "dual-written", "deployed"]),
  until: z.number().int().positive().optional(),
});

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
  /** Extra existing key lines to preserve alongside `<new>` and `<old>` (expired lines are dropped). */
  existingLines?: readonly LinkKey[];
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
  const current = await readCurrentStorageValues(deps);
  const stagedFile = nextStorageLinksFile(deps);
  let staged = await readStagedFile(stagedFile, StagedStorageLinksSchema);
  if (staged === undefined) {
    const rand = options.randomBytes ?? nodeRandomBytes;
    staged = {
      key: current.key + 1,
      secret: rand(32).toString("hex"),
      previousKey: current.key,
      previousSecret: current.secret,
      step: "staged",
    };
    await writeStagedFile(stagedFile, staged);
  }
  deps.redactor.addLiteral(staged.secret, "storage-signing-secret");
  deps.redactor.addLiteral(staged.previousSecret, "storage-signing-secret");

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

  const clock = options.clock ?? deps.clock;
  const nowSeconds = () => Math.floor(clock.now().getTime() / 1000);
  const services = options.remote === undefined ? {} : { remote: options.remote };
  const extras = (now: number) =>
    dropExpiredLinkKeys(
      (options.existingLines ?? []).filter(
        (line) => line.id !== nextKeyId && line.id !== previousKeyId,
      ),
      now,
    );

  // Step 1: write <new>, <old> to links.keys.
  if (staged.step === "staged") {
    const lines: LinkKey[] = [
      { id: nextKeyId, secret: staged.secret },
      { id: previousKeyId, secret: staged.previousSecret },
      ...extras(nowSeconds()),
    ];
    await writeLinkKeys(deps, plan, lines, services);
    staged = { ...staged, step: "dual-written" };
    await writeStagedFile(stagedFile, staged);
  }

  // Step 2: update app values and redeploy, wait for health, record `until = healthTime + 930`.
  if (staged.step === "dual-written") {
    const healthyAt =
      (await options.deploy({ keyId: nextKeyId, secret: staged.secret })) ?? clock.now();
    const until = Math.floor(healthyAt.getTime() / 1000) + STORAGE_LINKS_GRACE_SECONDS;
    staged = { ...staged, step: "deployed", until };
    await writeStagedFile(stagedFile, staged);
  }

  // Step 3: write <new>, <old> <until>, commit generated_values.json, clear staged file.
  const until = staged.until ?? nowSeconds() + STORAGE_LINKS_GRACE_SECONDS;
  const finalLines: LinkKey[] = [
    { id: nextKeyId, secret: staged.secret },
    { id: previousKeyId, secret: staged.previousSecret, until },
    ...extras(nowSeconds()),
  ];
  await writeLinkKeys(deps, plan, finalLines, services);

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

function barePublicKey(key: string): string {
  return key.trim().split(/\s+/).slice(0, 2).join(" ");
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
  const current = await readCurrentStorageValues(deps);
  const stagedFile = nextStorageSftpFile(deps);
  let staged = await readStagedFile(stagedFile, StagedStorageSftpSchema);
  if (staged === undefined) {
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
  const rootDir =
    server.target.provider === "own"
      ? (server.storage.dir ?? CREATED_VOLUME_MOUNT)
      : CREATED_VOLUME_MOUNT;
  const networkRange =
    plan.network?.range ?? (plan.network?.mesh !== undefined ? "100.64.0.0/10" : undefined);
  if (networkRange === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${server.name} needs a private network range for SFTP access, and plan.yaml has none.`,
    );
  }

  const inspectStor = options.inspectStorageServer ?? inspectStorageServer;
  const applyStorageKeys = async (
    publicKey: string,
    previousPublicKey: string | undefined,
    title: string,
  ): Promise<HostPlanOutcome> => {
    const facts = await inspectStor(reached.remote);
    if (facts.group === null || facts.deploy === null) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Server ${server.name} is missing its storage group or deploy user.`,
      );
    }
    const edgeFiles = renderStorageEdge({
      kind: "sftp-links",
      app: plan.app.name,
      hostname: server.storage.hostname,
      root: rootDir,
      gid: facts.group.gid,
      deployUid: facts.deploy.uid,
      deployGid: facts.deploy.gid,
    });
    const hostPlan = planStorage(facts, {
      kind: "sftp-links",
      app: plan.app.name,
      server: server.name,
      root: rootDir,
      hostname: server.storage.hostname,
      files: edgeFiles,
      networkRange,
      publicKey: barePublicKey(publicKey),
      ...(previousPublicKey !== undefined
        ? { previousPublicKey: barePublicKey(previousPublicKey) }
        : {}),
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
