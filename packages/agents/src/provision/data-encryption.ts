/**
 * Provisioning and removing encryption at rest on a server target (feature 081, T8114;
 * Plan design 2, 3, 5, 12; FR-8107, FR-8108, FR-8113, FR-8124, FR-8126, FR-8127; ADR 0044):
 * - generates/reuses the 32-byte LUKS2 data key (`OPSCREW_DATA_KEY`) and Ed25519 unlock SSH key
 *   (`OPSCREW_UNLOCK_SSH_KEY`), immediately registering both (raw base64 + decoded hex for the
 *   data key) with the redactor;
 * - stores both in the environment's local home folder (included in the SOPS/age recovery copy)
 *   and in the environment's GitHub environment secrets;
 * - runs the `data-crypt` host plan (supplying the key ONLY at apply time, never in the plan,
 *   requiring `<app>-swap` on own servers with accepted unencrypted swap) with ADR 0044 D3/D4/D5/D6
 *   bounds and disclosure, and age-encrypts the LUKS2 header backup to
 *   `.opscrew/crypt/<env>/header-<UTC>.img.age`;
 * - runs the `unlock-key` host plan approved by its hash;
 * - handles move-in (`<app>-encrypt`) when enabling encryption on a deployed environment and
 *   move-out (`allowDestroy` + `<app>-encryption`, removing `unlock-key` and GitHub secrets while
 *   keeping `OPSCREW_DATA_KEY` in the SOPS copy) when turning it off.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import {
  applyCryptMoveIn,
  applyCryptMoveOut,
  CRYPT_DATA_KEY_RE,
  type CryptFacts,
  type CryptMoveInventory,
  type CryptMoveItem,
  type CryptMovePlan,
  cryptFilePath,
  cryptKeyId,
  dataCryptStepScripts,
  type HostFacts,
  type HostPlan,
  inspectCryptMoveInventory,
  inspectDataCrypt,
  planAddon,
  planCryptMoveIn,
  planCryptMoveOut,
  planDataCrypt,
  renderHeaderScript,
  renderUnlockScript,
  settleHostPlan,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import {
  errorText,
  OpsCrewError,
  type ProjectPaths,
  type Redactor,
  readTextIfExists,
  sha256Hex,
  sopsEncrypt,
  writeFileAtomic,
} from "@opscrew/core";
import { deploySecretName, githubEnvironment, IMAGES } from "@opscrew/iac-templates";
import { DATA_KEY_ENV_VAR, type DeployPlan } from "@opscrew/plan-schema";
import {
  blockingPolicyFailures,
  type DataEncryptionPolicyInput,
  evaluateDataEncryptionPolicies,
} from "@opscrew/secops";
import type { CheckSettings } from "../check/settings";
import type { PhaseDeps } from "../context";
import { requireOneCopy, wayBack } from "../crypt/copies";
import { lockedSentenceForPlan } from "../crypt/sentence";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { type SealingDeps, sealingRecipients } from "../secrets/recipients";
import { sopsBinary } from "../secrets/store";
import { PlanRefusedError, refusalReason } from "../shared/approvals";
import {
  approveAndApplyHostPlan,
  type HostAdapterApi,
  type HostPlanOutcome,
} from "../shared/host-plan";
import { restrictPrivateKeyPermissions } from "../shared/key-permissions";
import { ensureSecretFile, readSecretFile, type SecretFile } from "../shared/secret-files";
import { generateEd25519KeyPair } from "../shared/ssh-keys";
import { follows } from "./plan-steps";
import type { LaterPlan } from "./types";

/** Secret name of the 32-byte base64 LUKS2 key in the SOPS copy and GitHub environment. */
export const DATA_KEY_SECRET_NAME = DATA_KEY_ENV_VAR;

/** Secret name of the Ed25519 unlock SSH private key in the SOPS copy and GitHub environment. */
export const UNLOCK_SSH_KEY_SECRET_NAME = "OPSCREW_UNLOCK_SSH_KEY";

/** Explained in move-out and destroy plans whenever `OPSCREW_DATA_KEY` stays in the SOPS copy. */
export const DATA_ENCRYPTION_SOPS_KEPT_NOTE =
  "The encryption key (OPSCREW_DATA_KEY) stays in your SOPS recovery copy so older off-site snapshots and provider backups can still be decrypted.";

/**
 * Standing approval bounds (ADR 0044 D3, D4) and Constitution I disclosure of who can exceed them
 * (ADR 0044 D6), included in every `data-crypt` and `unlock-key` host plan approval.
 */
export function cryptBoundsDisclosure(app: string): string[] {
  return [
    `Standing approval bounds (ADR 0044 D3–D4): the unlock key in authorized_keys is forced to run only \`sudo -n /usr/local/sbin/opscrew-unlock ${app} check\`; the sudoers rule permits only exact-argument calls to \`/usr/local/sbin/opscrew-unlock ${app} <check|deploy|user>\` and \`/usr/local/sbin/opscrew-crypt-header ${app}\`; the script reads its root-owned config at \`/etc/opscrew/crypt/${app}.conf\`, pipes stdin straight to \`cryptsetup open --key-file=-\` (never writing the key to disk, argv, environment, plans or logs), verifies \`.opscrew-crypt\`, mounts \`nodev,nosuid\`, starts \`opscrew-crypt-${app}.service\` unless \`.stopped\` exists, and appends \`<UTC> <source> <outcome>\` to \`/srv/apps/${app}/.crypt/unlock.log\`. Formatting, key rotation, growth, move-in, move-out (\`allowDestroy\` + \`${app}-encryption\`) and changing any bound are outside this approval and require a hash-approved host plan.`,
    "Who can exceed these bounds (ADR 0044 D6): root on the running unlocked server and anything that can become root there (the deploy user via the docker group, a self-hosted runner on the server, or a container escape); anyone who controls the repository's workflows or the GitHub environment's secrets; and anyone holding an age identity of the recovery copy together with a copy of the disk. The unlock key alone can do nothing except unlock this app's data with a key the caller already holds.",
  ];
}

/** Full intro lines shown before a `data-crypt` host plan approval (ADR 0044 D3–D6). */
export function cryptHostPlanIntro(
  plan: Pick<DeployPlan, "app" | "observability" | "environment">,
  o: {
    checkSettings?: CheckSettings | undefined;
    isPublic?: boolean;
    hasReviewers?: boolean;
  } = {},
): string[] {
  return [lockedSentenceForPlan(plan, o), ...cryptBoundsDisclosure(plan.app.name)];
}

/** Registers both the raw base64 LUKS2 data key and its 64-hex form with the redactor. */
export function registerDataKey(redactor: Pick<Redactor, "addLiteral">, base64Key: string): void {
  const trimmed = base64Key.trim();
  if (trimmed === "") return;
  redactor.addLiteral(trimmed, "crypt-data-key");
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length === 32) {
    redactor.addLiteral(decoded.toString("hex"), "crypt-data-key");
  }
}

function dataKeyFile(paths: Pick<ProjectPaths, "projectHomeDir">): SecretFile {
  const file = join(paths.projectHomeDir, DATA_KEY_SECRET_NAME);
  return {
    file,
    valid: (value) => CRYPT_DATA_KEY_RE.test(value) && Buffer.from(value, "base64").length === 32,
    damaged: {
      message: `The environment's data encryption key (${file}) is damaged, so OpsCrew stopped instead of making a new one: your encrypted container is formatted with the key it should hold. Nothing was changed.`,
      hint: "Restore the file from your SOPS recovery copy (`opscrew secrets restore`) or from the computer that ran `opscrew provision`, then run the command again.",
    },
  };
}

/** The environment's LUKS2 data key on this computer, with its 12-hex id. */
export interface DataEncryptionKey {
  /** Base64 of 32 random bytes (44 ASCII characters, one line). */
  key: string;
  /** First 12 hex characters of SHA-256(raw bytes). */
  keyId: string;
  /** True when this run generated the key; false when reused from disk/recovery copy. */
  created: boolean;
}

/** Reads the environment's LUKS2 data key if present on this computer, registering it with the redactor. */
export async function readDataKey(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<DataEncryptionKey | undefined> {
  const value = await readSecretFile(dataKeyFile(deps.paths));
  if (value === undefined) return undefined;
  registerDataKey(deps.redactor, value);
  return { key: value, keyId: cryptKeyId(value), created: false };
}

/**
 * Ensures the environment's 32-byte LUKS2 data key exists in `projectHomeDir/OPSCREW_DATA_KEY`
 * (mode 0600, included in the SOPS copy). Reuses an existing key (for example after an interrupted
 * provision before formatting) and registers every key with the redactor immediately.
 */
export async function ensureDataKey(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  options: { randomBytes?: (size: number) => Buffer } = {},
): Promise<DataEncryptionKey> {
  const existing = await readDataKey(deps);
  if (existing !== undefined) return existing;
  const random = options.randomBytes ?? nodeRandomBytes;
  const raw = random(32);
  if (raw.length !== 32) {
    throw new Error(`Expected 32 random bytes for ${DATA_KEY_SECRET_NAME}, got ${raw.length}.`);
  }
  const encoded = raw.toString("base64");
  registerDataKey(deps.redactor, encoded);
  const stored = await ensureSecretFile(dataKeyFile(deps.paths), () => encoded);
  registerDataKey(deps.redactor, stored);
  return { key: stored, keyId: cryptKeyId(stored), created: true };
}

/** The environment's dedicated Ed25519 unlock SSH key (one per encrypted environment). */
export interface UnlockKey {
  /** Unencrypted OpenSSH private key with trailing newline. */
  privateKeyOpenSsh: string;
  /** `ssh-ed25519 AAAA...`, without a comment. */
  publicKeyOpenSsh: string;
  /** True when this run generated it. */
  created: boolean;
}

const OPENSSH_ARMOUR =
  /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END OPENSSH PRIVATE KEY-----$/;

function ed25519PublicKeyFromOpenSsh(privateKey: string): string | undefined {
  const body = OPENSSH_ARMOUR.exec(privateKey.replace(/\r\n/g, "\n").trim())?.[1];
  if (body === undefined) return undefined;
  const data = Buffer.from(body.replace(/\n/g, ""), "base64");
  const magic = "openssh-key-v1\0";
  if (data.subarray(0, magic.length).toString("binary") !== magic) return undefined;
  let at = magic.length;
  const next = (): Buffer | undefined => {
    if (at + 4 > data.length) return undefined;
    const length = data.readUInt32BE(at);
    const value = data.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return value.length === length ? value : undefined;
  };
  for (let i = 0; i < 3; i++) next();
  at += 4;
  const blob = next();
  if (blob === undefined || blob.length === 0) return undefined;
  const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString("utf8");
  return type === "ssh-ed25519" ? `${type} ${blob.toString("base64")}` : undefined;
}

function unlockKeyFile(paths: Pick<ProjectPaths, "projectHomeDir">): SecretFile {
  const file = join(paths.projectHomeDir, UNLOCK_SSH_KEY_SECRET_NAME);
  return {
    file,
    valid: (value) => ed25519PublicKeyFromOpenSsh(value) !== undefined,
    damaged: {
      message: `The environment's unlock SSH key (${file}) is damaged, so OpsCrew stopped instead of making a new one. Nothing was changed.`,
      hint: "Restore the file from your SOPS recovery copy (`opscrew secrets restore`) or delete it and rotate with `opscrew rotate unlock-key`.",
    },
  };
}

function unlockKeyOf(
  value: string,
  redactor: Pick<Redactor, "addLiteral">,
  created: boolean,
): UnlockKey {
  const privateKeyOpenSsh = `${value}\n`;
  redactor.addLiteral(privateKeyOpenSsh, "unlock-key");
  redactor.addLiteral(value, "unlock-key");
  return {
    privateKeyOpenSsh,
    publicKeyOpenSsh: ed25519PublicKeyFromOpenSsh(value) as string,
    created,
  };
}

/** Reads the environment's unlock SSH key if present on this computer. */
export async function readUnlockKey(
  deps: Pick<PhaseDeps, "paths"> & { redactor: Pick<Redactor, "addLiteral"> },
): Promise<UnlockKey | undefined> {
  const value = await readSecretFile(unlockKeyFile(deps.paths));
  return value === undefined ? undefined : unlockKeyOf(value, deps.redactor, false);
}

/** Ensures the environment's dedicated Ed25519 unlock SSH key exists (mode 0600, NTFS ACL locked). */
export async function ensureUnlockKey(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<UnlockKey> {
  const secret = unlockKeyFile(deps.paths);
  const existing = await readUnlockKey(deps);
  if (existing !== undefined) {
    await restrictPrivateKeyPermissions(secret.file);
    return existing;
  }
  const value = await ensureSecretFile(secret, () =>
    generateEd25519KeyPair(
      `opscrew-unlock@${deps.paths.projectId}-${deps.paths.environment}`,
    ).privateKeyOpenSsh.trim(),
  );
  await restrictPrivateKeyPermissions(secret.file);
  return unlockKeyOf(value, deps.redactor, true);
}

/** GitHub environment secret names holding the data key and unlock SSH key for `plan`. */
export function dataEncryptionSecretNames(plan: DeployPlan): {
  dataKey: string;
  unlockSshKey: string;
} {
  return {
    dataKey: deploySecretName(plan, DATA_KEY_SECRET_NAME),
    unlockSshKey: deploySecretName(plan, UNLOCK_SSH_KEY_SECRET_NAME),
  };
}

/** Minimal GitHub API surface for managing encryption environment secrets. */
export interface CryptGitHubSecretsApi {
  owner: string;
  repo: string;
  api: Pick<
    GitHubClient,
    "getEnvironment" | "putEnvironment" | "setEnvironmentSecret" | "deleteEnvironmentSecret"
  >;
}

/**
 * Resolves the GitHub environment name for an encrypted plan, refusing when none is configured
 * (Finding 4: named environments without `secrets: "environment"` must not silently fall back).
 */
export function requireCryptGitHubEnvName(plan: DeployPlan): string {
  const envName = githubEnvironment(plan);
  if (envName === undefined) {
    const name = plan.environment?.name;
    const cmd =
      name === undefined
        ? "opscrew env set --secrets environment"
        : `opscrew env set ${name} --secrets environment`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Encryption at rest requires a GitHub environment for its deploy and unlock secrets, so OpsCrew changed nothing.",
      { hint: `Run \`${cmd}\` to configure GitHub environment secrets, then try again.` },
    );
  }
  return envName;
}

/**
 * Checks encryption-at-rest SecOps policies (ADR 0044 D2, T8118) against rendered artefacts,
 * host plans, and scripts with the in-memory data key, throwing `PHASE_PRECONDITION` on any
 * blocking failure (never echoing the key value).
 */
export function requireValidDataEncryptionPolicies(input: DataEncryptionPolicyInput): void {
  const blocking = blockingPolicyFailures(evaluateDataEncryptionPolicies(input));
  if (blocking.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan fails ${blocking.length} data-encryption security ${blocking.length === 1 ? "policy" : "policies"}: ${blocking.map((p) => p.title).join("; ")}. Nothing was changed.`,
    { hint: blocking.map((p) => p.message).join(" ") },
  );
}

/** Stores `OPSCREW_DATA_KEY` and `OPSCREW_UNLOCK_SSH_KEY` as GitHub environment secrets (ADR 0044 D2/D4). */
export async function setDataEncryptionSecrets(
  github: CryptGitHubSecretsApi,
  plan: DeployPlan,
  secrets: { dataKey: string; unlockPrivateKey: string },
): Promise<string[]> {
  const envName = requireCryptGitHubEnvName(plan);
  const names = dataEncryptionSecretNames(plan);
  const existing = await github.api.getEnvironment(github.owner, github.repo, envName);
  if (existing === undefined) {
    await github.api.putEnvironment(github.owner, github.repo, envName, {});
  }
  await github.api.setEnvironmentSecret(
    github.owner,
    github.repo,
    envName,
    names.dataKey,
    secrets.dataKey,
  );
  await github.api.setEnvironmentSecret(
    github.owner,
    github.repo,
    envName,
    names.unlockSshKey,
    secrets.unlockPrivateKey,
  );
  return [names.dataKey, names.unlockSshKey];
}

/** Deletes `OPSCREW_DATA_KEY` and `OPSCREW_UNLOCK_SSH_KEY` from the GitHub environment. */
export async function deleteDataEncryptionSecrets(
  github: CryptGitHubSecretsApi,
  plan: DeployPlan,
): Promise<string[]> {
  const envName = requireCryptGitHubEnvName(plan);
  const names = dataEncryptionSecretNames(plan);
  const deleted: string[] = [];
  for (const secretName of [names.dataKey, names.unlockSshKey]) {
    try {
      await github.api.deleteEnvironmentSecret(github.owner, github.repo, envName, secretName);
      deleted.push(secretName);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/404|not found/i.test(msg)) throw error;
    }
  }
  return deleted;
}

/** Formats a UTC timestamp for header backup filenames (`YYYYMMDDTHHMMSSZ`, Windows-safe). */
export function headerBackupTimestamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** Local path `<stateDir>/crypt/header-<UTC>.img.age` (app- and environment-aware, Finding 25). */
export function headerBackupPath(paths: Pick<ProjectPaths, "stateDir">, now: Date): string {
  return join(paths.stateDir, "crypt", `header-${headerBackupTimestamp(now)}.img.age`);
}

/**
 * Encrypts a base64 LUKS2 header backup to the environment's age recipients and writes it to
 * `<stateDir>/crypt/header-<UTC>.img.age` (mode 0600).
 */
export async function writeEncryptedHeaderBackup(
  deps: SealingDeps & Pick<PhaseDeps, "clock" | "fetch" | "runner" | "redactor">,
  input: {
    headerBase64: string;
    recipients?: readonly string[] | undefined;
    encryptHeader?: (plaintext: string, recipients: readonly string[]) => Promise<string>;
  },
): Promise<{ path: string; sha256: string }> {
  const recipients =
    input.recipients !== undefined && input.recipients.length > 0
      ? [...input.recipients]
      : ((await sealingRecipients(deps)) ?? []);
  if (recipients.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew needs at least one age recipient to encrypt the LUKS2 header backup locally.",
      {
        hint: "Set up the environment's SOPS/age recovery copy first (`opscrew provision`), then try again.",
      },
    );
  }
  const now = deps.clock.now();
  const dest = headerBackupPath(deps.paths, now);
  const plaintext = JSON.stringify({
    format: "luks2-header-backup",
    createdAt: now.toISOString(),
    headerBase64: input.headerBase64,
  });
  const encrypted =
    input.encryptHeader !== undefined
      ? await input.encryptHeader(plaintext, recipients)
      : await sopsEncrypt(
          await sopsBinary(deps),
          { plaintext, recipients, filename: dest },
          { exec: deps.runner, redactor: deps.redactor, env: deps.env },
        );
  await mkdir(dirname(dest), { recursive: true });
  await writeFileAtomic(dest, encrypted, { mode: 0o600 });
  return { path: dest, sha256: sha256Hex(encrypted) };
}

/** Said when a `--plan-only` run shows the move: its hash leaves the sizes out. */
const MOVE_SIZE_NOTE =
  "The sizes are what is there now. The app can go on writing: the plan's hash doesn't depend on them.";

/**
 * Said before and after the move into the volume: core's `encryption` hold stops every deploy until
 * the first one of the encrypted plan ends.
 */
const mergeFirst = (command: string) =>
  `Merge the pull request that turns encryption on (\`${command}\` opens it) before you do anything else with the app. Until its deploy has finished, OpsCrew holds the app: a deploy of the version before it stops and changes nothing, since it would start the app without its data, and so do a restore, a credential rotation and automatic scaling. No snapshots are taken until then, the scheduled ones included. The app keeps running, and \`opscrew stop\`, \`start\` and \`restart\` work.`;

/** Said when the move goes on where an interrupted one stopped. */
const MOVE_GOES_ON_NOTE =
  "An earlier move was interrupted. This one goes on from there: what is moved already stays where it is.";

/** What the server's disk holds that a move into the volume brings in or clears away. */
type PlainData = Pick<CryptMoveInventory, "items"> &
  Partial<Omit<CryptMoveInventory, "items">> & { composeYaml: string; snapshotScript: string };

/** Runs an approved move, with the way back to the older copy when it only finishes one. */
async function runMove(move: Promise<void>, plan: CryptMovePlan, command: string): Promise<void> {
  try {
    await move;
  } catch (error) {
    const hint = wayBack(plan, command);
    if (hint === undefined || !(error instanceof OpsCrewError) || error.hint !== undefined) {
      throw error;
    }
    throw new OpsCrewError(error.code, error.message, { hint });
  }
}

/** Input to {@link provisionDataEncryption}. */
export interface ProvisionDataEncryptionInput {
  plan: DeployPlan;
  remote: RemoteExec;
  apply: HostAdapterApi["apply"];
  /** `<owner>/<repo>` for the `unlock-key` authorized_keys comment. */
  repository: string;
  /** `"created"` for a cloud server OpsCrew created, `"own"` for the user's own server. */
  serverKind: "created" | "own";
  /** Required when `plan.dataEncryption.backing === "volume"` (`/dev/disk/by-id/...`). */
  devicePath?: string | undefined;
  /** How the `unlock-key` add-on runs: `"root"` on own servers, `"login"` on created servers. */
  runAs?: "root" | "login";
  /** GitHub environment secret API; when supplied, stores both environment secrets before formatting. */
  github?: CryptGitHubSecretsApi | undefined;
  /** Host facts passed to `planAddon("unlock-key", ...)` so shared-server checks run (Finding 20). */
  hostFacts?: HostFacts | undefined;
  /** Optional rendered files checked by SecOps policies before applying (Finding 9). */
  renderedFiles?: Readonly<Record<string, string>> | undefined;
  /** Optional test seam overriding `refreshRecoveryCopy` sealed before formatting (Finding 7). */
  refreshRecovery?: (deps: PhaseDeps, plan: DeployPlan) => Promise<RefreshRecoveryResult>;
  /**
   * The app's unencrypted data on the server's disk, when there is any, or what an interrupted
   * move left there: it moves in once the volume is known to hold none. Every item holds data
   * unless `filled` says which do.
   */
  moveIn?: PlainData | undefined;
  command: string;
  phase: PhaseName;
  planOnly?: boolean;
  /** With `planOnly`: why the move's plan can't be shown yet is kept here for the run's result. */
  later?: LaterPlan[] | undefined;
  checkSettings?: CheckSettings | undefined;
  isPublic?: boolean;
  hasReviewers?: boolean;
  randomBytes?: (size: number) => Buffer;
  recipients?: readonly string[] | undefined;
  encryptHeader?: (plaintext: string, recipients: readonly string[]) => Promise<string>;
}

/** Result of {@link provisionDataEncryption}. */
export interface ProvisionDataEncryptionResult {
  keyId: string;
  keyCreated: boolean;
  facts: CryptFacts;
  dataCrypt: HostPlanOutcome;
  unlockKey?: HostPlanOutcome | undefined;
  headerBackupPath?: string | undefined;
  secretsSet: string[];
  moveIn?: { plan: CryptMovePlan; planHash: string; applied: boolean } | undefined;
}

/**
 * Provisions encryption at rest for an environment whose `plan.dataEncryption` is set:
 * 1. Inspects the server read-only with `cryptInspectScript`, and stops when it has the container
 *    while this computer has no key for it: a new one would replace the right one on GitHub.
 * 2. Ensures (or reuses) `OPSCREW_DATA_KEY` and `OPSCREW_UNLOCK_SSH_KEY`, registering both with
 *    the redactor.
 * 3. Plans and applies the `data-crypt` host plan (supplying the key ONLY at apply time; requiring
 *    `<app>-swap` on own servers with accepted unencrypted swap), then age-encrypts the returned
 *    LUKS2 header backup to `.opscrew/crypt/<env>/header-<UTC>.img.age`.
 * 4. Plans and applies the `unlock-key` host plan.
 * 5. Writes both GitHub environment secrets (when `github` is provided).
 * 6. When `moveIn` is provided (unencrypted data is on the server's disk), plans and applies the
 *    hash-approved move-in plan with `<app>-encrypt` typed confirmation. A volume that holds data
 *    too stops the run ({@link requireOneCopy}): before anything changes when it is open, else once
 *    step 3 has opened it.
 */
export async function provisionDataEncryption(
  deps: PhaseDeps,
  input: ProvisionDataEncryptionInput,
): Promise<ProvisionDataEncryptionResult> {
  const crypt = input.plan.dataEncryption;
  if (crypt === undefined) {
    throw new Error("provisionDataEncryption requires plan.dataEncryption to be defined.");
  }
  const app = input.plan.app.name;
  const facts = await inspectDataCrypt(input.remote, app, {
    rootImage: IMAGES.caddy.ref,
    // A run that stopped before it wrote the container's config left its file. A volume without
    // one may be new and empty, so only the config tells that a container is on it.
    ...(crypt.backing === "file"
      ? { expected: { backing: "file" as const, target: cryptFilePath(app) } }
      : {}),
  });
  if ((facts.backingPresent || facts.mounted) && (await readDataKey(deps)) === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The encrypted volume of ${app} is on the server, but its key (${DATA_KEY_SECRET_NAME}) isn't on this computer. A new key can't open it, so OpsCrew made none and changed nothing.`,
      {
        hint: `Bring the key back with \`opscrew secrets restore\`, or copy its file from the computer that ran \`opscrew provision\`, then run \`${input.command}\` again.`,
      },
    );
  }
  let { moveIn } = input;
  const requireEmptyVolume = async () => {
    if (moveIn === undefined) return;
    requireOneCopy({
      app,
      command: input.command,
      plain: {
        items: moveIn.items,
        snapshotsBytes: moveIn.snapshotsBytes ?? 0,
        filled: moveIn.filled ?? moveIn.items.map(({ sourcePath }) => sourcePath),
        stale: moveIn.stale ?? [],
        newest: moveIn.newest ?? {},
      },
      inside: await inspectCryptMoveInventory(input.remote, app, "out", {
        rootImage: IMAGES.caddy.ref,
      }),
    });
  };
  if (facts.mounted) await requireEmptyVolume();
  const dataKey = await ensureDataKey(deps, {
    ...(input.randomBytes === undefined ? {} : { randomBytes: input.randomBytes }),
  });
  const unlock = await ensureUnlockKey(deps);

  const dataCryptInput =
    crypt.backing === "volume"
      ? (() => {
          if (input.devicePath === undefined) {
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              "Volume-backed encryption requires the attached volume's /dev/disk/by-id/ path before formatting.",
              { hint: "Apply the infrastructure volume plan first, then run `opscrew provision`." },
            );
          }
          return {
            app,
            serverKind: "created" as const,
            backing: "volume" as const,
            devicePath: input.devicePath,
            sizeGb: crypt.sizeGb,
            keyId: dataKey.keyId,
          };
        })()
      : {
          app,
          serverKind: input.serverKind,
          backing: "file" as const,
          sizeGb: crypt.sizeGb,
          keyId: dataKey.keyId,
          ...(crypt.unencryptedSwap === "accepted" ? { unencryptedSwap: "accepted" as const } : {}),
        };

  // Its planners don't know what is in place: the steps' own checks do, so nobody approves again
  // what changes nothing.
  const settle = (hostPlan: HostPlan) =>
    settleHostPlan(input.remote, hostPlan, { rootImage: IMAGES.caddy.ref });
  const dataCryptPlan = await settle(planDataCrypt(facts, dataCryptInput));
  const runAs = input.runAs ?? (input.serverKind === "own" ? "root" : "login");
  const unlockPlan = await settle(
    planAddon("unlock-key", {
      app,
      runAs,
      repository: input.repository,
      ...(input.hostFacts === undefined ? {} : { facts: input.hostFacts }),
      enable: { publicKey: unlock.publicKeyOpenSsh },
    }),
  );

  // Finding 9: evaluate SecOps policies with the in-memory data key before any remote mutation.
  const dataCryptScripts = dataCryptPlan.steps[0]
    ? dataCryptStepScripts(dataCryptPlan.steps[0])
    : undefined;
  requireValidDataEncryptionPolicies({
    plan: input.plan,
    dataKey: dataKey.key,
    ...(input.renderedFiles === undefined ? {} : { renderedFiles: input.renderedFiles }),
    hostPlans: {
      "data-crypt": JSON.stringify(dataCryptPlan),
      "unlock-key": JSON.stringify(unlockPlan),
    },
    scripts: {
      "opscrew-unlock": renderUnlockScript(),
      "opscrew-crypt-header": renderHeaderScript(),
      ...(dataCryptScripts === undefined
        ? {}
        : {
            "data-crypt.apply": dataCryptScripts.apply,
            "data-crypt.verify": dataCryptScripts.verify,
          }),
    },
  });

  // Finding 7 & L4: persist GitHub environment secrets and seal the SOPS recovery copy ONLY after
  // the user approves the data-crypt host plan (inside the `secrets` callback), and still BEFORE
  // `applyHostPlan` formats/modifies the LUKS2 container on the server.
  let secretsSet: string[] = [];

  const needsSwapConfirm =
    input.serverKind === "own" &&
    crypt.unencryptedSwap === "accepted" &&
    facts.swap.some((device) => !device.safe);

  const intro = cryptHostPlanIntro(input.plan, {
    checkSettings: input.checkSettings,
    ...(input.isPublic === undefined ? {} : { isPublic: input.isPublic }),
    ...(input.hasReviewers === undefined ? {} : { hasReviewers: input.hasReviewers }),
  });

  const dataCrypt = await approveAndApplyHostPlan(deps, {
    plan: dataCryptPlan,
    remote: input.remote,
    apply: input.apply,
    verifyLogin: async () => true,
    title: `Set up encrypted data container (${crypt.backing}, ${crypt.sizeGb} GB) for ${app}`,
    server: input.serverKind === "own" ? "your server" : "the server",
    planOf: input.serverKind === "own" ? "your server" : "the server",
    upToDate: `The encrypted data container for ${app} is already in place; nothing on the server changes.`,
    command: input.command,
    phase: input.phase,
    intro,
    ...(needsSwapConfirm ? { confirmPhrase: `${app}-swap` } : {}),
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => {
      if (input.github !== undefined) {
        secretsSet = await setDataEncryptionSecrets(input.github, input.plan, {
          dataKey: dataKey.key,
          unlockPrivateKey: unlock.privateKeyOpenSsh,
        });
      }
      await (input.refreshRecovery ?? refreshRecoveryCopy)(deps, input.plan);
      return { cryptDataKey: dataKey.key };
    },
    applying: `Setting up the encrypted data container for ${app}`,
  });

  // If the container was already up-to-date (`applied === false`, `secrets` callback not invoked),
  // ensure GitHub environment secrets and the SOPS recovery copy are still synced on non-plan-only runs.
  if (input.planOnly !== true && !dataCrypt.applied && dataCrypt.approval === undefined) {
    if (input.github !== undefined) {
      secretsSet = await setDataEncryptionSecrets(input.github, input.plan, {
        dataKey: dataKey.key,
        unlockPrivateKey: unlock.privateKeyOpenSsh,
      });
    }
    await (input.refreshRecovery ?? refreshRecoveryCopy)(deps, input.plan);
  }

  let headerPath: string | undefined;
  if (dataCrypt.applied && dataCrypt.cryptHeaderBackup !== undefined) {
    const written = await writeEncryptedHeaderBackup(deps, {
      headerBase64: dataCrypt.cryptHeaderBackup,
      ...(input.recipients === undefined ? {} : { recipients: input.recipients }),
      ...(input.encryptHeader === undefined ? {} : { encryptHeader: input.encryptHeader }),
    });
    headerPath = written.path;
  }

  const unlockKeyOutcome = await approveAndApplyHostPlan(deps, {
    plan: unlockPlan,
    remote: input.remote,
    apply: input.apply,
    verifyLogin: async () => true,
    title: `Install scheduled unlock key for ${app} (${input.repository})`,
    server: input.serverKind === "own" ? "your server" : "the server",
    planOf: input.serverKind === "own" ? "your server" : "the server",
    upToDate: `The unlock key for ${app} is already installed; nothing on the server changes.`,
    command: input.command,
    phase: input.phase,
    intro,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: `Installing the unlock key for ${app}`,
  });

  let moveInResult: ProvisionDataEncryptionResult["moveIn"];
  if (moveIn !== undefined && input.planOnly === true && facts.backingPresent && !facts.mounted) {
    follows(deps, input.later, {
      plan: "the plan that moves the app's data into its encrypted volume",
      why: `The plan that moves the unencrypted data of ${app} into its encrypted volume follows once the volume is open: it is locked now, so OpsCrew can't see whether it holds data already. The run that applies the plans opens it, then asks for that approval separately.`,
      when: "if the volume doesn't hold its data already",
    });
  } else if (moveIn !== undefined) {
    if (!facts.mounted && input.planOnly !== true) {
      // What an interrupted move left can only be told apart with both copies in sight.
      if (moveIn.marker !== undefined || (moveIn.stale ?? []).length > 0) {
        const now = await inspectCryptMoveInventory(input.remote, app, "in", {
          rootImage: IMAGES.caddy.ref,
        });
        const { composeYaml, snapshotScript } = moveIn;
        moveIn = { ...now, composeYaml, snapshotScript };
      }
      await requireEmptyVolume();
    }
    const planned = planCryptMoveIn({
      app,
      backing: crypt.backing,
      items: [...moveIn.items],
      snapshotsBytes: moveIn.snapshotsBytes ?? 0,
      anonymous: [...(moveIn.anonymous ?? [])],
      composeYaml: moveIn.composeYaml,
      snapshotScript: moveIn.snapshotScript,
    });
    const summary = [
      planned.plan.summary,
      mergeFirst(input.command),
      ...(moveIn.marker === undefined ? [] : [MOVE_GOES_ON_NOTE]),
      `Plan hash: ${planned.planHash}`,
    ];
    if (input.planOnly === true) {
      deps.reporter.info([...summary, MOVE_SIZE_NOTE].join("\n"));
      moveInResult = { plan: planned.plan, planHash: planned.planHash, applied: false };
    } else {
      const approval = await deps.approvals.request({
        kind: "host-apply",
        title: `Move existing data of ${app} into the encrypted container`,
        details: summary.join("\n"),
        planHash: planned.planHash,
        confirmPhrase: planned.plan.confirmPhrase,
      });
      if (!approval.approved) {
        throw new PlanRefusedError({
          plan: "encryption move-in plan",
          ...(approval.reason ? { reason: approval.reason } : {}),
          unchanged:
            moveIn.marker === undefined
              ? "What was to move stays unencrypted on the server's disk, and the app runs on as before."
              : "What the interrupted move left stays as it is on the server.",
          hint: `Run \`${input.command} --approve ${planned.planHash} --confirm ${planned.plan.confirmPhrase}\` to move the data, or \`${input.command}\` to be asked again. Until then OpsCrew opens no pull request that starts the app in the encrypted volume.`,
        });
      }
      const move = applyCryptMoveIn(input.remote, planned.plan, {
        approvedHash: planned.planHash,
        confirmPhrase: planned.plan.confirmPhrase,
        composeYaml: moveIn.composeYaml,
        snapshotScript: moveIn.snapshotScript,
        rootImage: IMAGES.caddy.ref,
      });
      await runMove(move, planned.plan, input.command);
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: "crypt move-in applied",
        phase: input.phase,
        target: planned.planHash,
        decision: "approved",
        detail: `${app}: moved ${planned.plan.items.length} data item(s) into /srv/crypt/${app}`,
      });
      deps.reporter.info(
        `The data of ${app} is in its encrypted volume, and the app runs on it. ${mergeFirst(input.command)}`,
      );
      moveInResult = { plan: planned.plan, planHash: planned.planHash, applied: true };
    }
  }

  return {
    keyId: dataKey.keyId,
    keyCreated: dataKey.created,
    facts,
    dataCrypt,
    unlockKey: unlockKeyOutcome,
    ...(headerPath === undefined ? {} : { headerBackupPath: headerPath }),
    secretsSet,
    ...(moveInResult === undefined ? {} : { moveIn: moveInResult }),
  };
}

/** Input to {@link removeUnlockAccess}. */
export interface RemoveUnlockAccessInput {
  plan: DeployPlan;
  remote: RemoteExec;
  apply: HostAdapterApi["apply"];
  repository: string;
  serverKind: "created" | "own";
  runAs?: "root" | "login";
  hostFacts?: HostFacts | undefined;
  github?: CryptGitHubSecretsApi | undefined;
  command: string;
  phase: PhaseName;
  planOnly?: boolean;
}

/** Whether this computer still keeps the environment's unlock SSH key, readable or not. */
export async function keepsUnlockKey(deps: Pick<PhaseDeps, "paths">): Promise<boolean> {
  return (await readTextIfExists(unlockKeyFile(deps.paths).file)) !== undefined;
}

/**
 * Takes away what could open the encrypted data that is gone: the unlock key's line on the server,
 * by its host plan, and both GitHub secrets. This computer's own unlock key goes last, once the
 * other two are gone: while it is here, every later run with encryption off tries again.
 */
export async function removeUnlockAccess(
  deps: PhaseDeps,
  input: RemoveUnlockAccessInput,
): Promise<{ unlockKeyRemoved: HostPlanOutcome; secretsDeleted: string[] }> {
  const app = input.plan.app.name;
  const server = input.serverKind === "own" ? "your server" : "the server";
  const unlockPlan = await settleHostPlan(
    input.remote,
    planAddon("unlock-key", {
      app,
      runAs: input.runAs ?? (input.serverKind === "own" ? "root" : "login"),
      repository: input.repository,
      ...(input.hostFacts === undefined ? {} : { facts: input.hostFacts }),
      disable: {},
    }),
    { rootImage: IMAGES.caddy.ref },
  );
  const unlockKeyRemoved = await approveAndApplyHostPlan(deps, {
    plan: unlockPlan,
    remote: input.remote,
    apply: input.apply,
    verifyLogin: async () => true,
    title: `Remove scheduled unlock key for ${app} (${input.repository})`,
    server,
    planOf: server,
    upToDate: `No unlock key for ${app} was installed; nothing on the server changes.`,
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: `Removing the unlock key for ${app}`,
  });
  if (input.planOnly === true || input.github === undefined) {
    return { unlockKeyRemoved, secretsDeleted: [] };
  }
  let secretsDeleted: string[];
  try {
    secretsDeleted = await deleteDataEncryptionSecrets(input.github, input.plan);
  } catch (error) {
    const { dataKey, unlockSshKey } = dataEncryptionSecretNames(input.plan);
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not delete the GitHub secrets ${dataKey} and ${unlockSshKey}, which nothing needs any more: ${errorText(error).replace(/\.$/, "")}. The next \`${input.command}\` tries again.`,
      ),
    );
    return { unlockKeyRemoved, secretsDeleted: [] };
  }
  const { file } = unlockKeyFile(deps.paths);
  await unlink(file).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code !== "ENOENT") throw error;
  });
  return { unlockKeyRemoved, secretsDeleted };
}

/** Input to {@link removeDataEncryption} (turning encryption off on a deployed environment). */
export interface RemoveDataEncryptionInput extends RemoveUnlockAccessInput {
  previousBacking: "file" | "volume";
  items: readonly CryptMoveItem[];
  snapshotsBytes?: number;
  anonymous?: CryptMoveInventory["anonymous"];
  composeYaml: string;
  /** The plan's `snapshot.sh`; empty when it has none. */
  snapshotScript: string;
  /** An earlier move was interrupted, and this one goes on from there. */
  interrupted?: boolean;
}

/** Result of {@link removeDataEncryption}. */
export interface RemoveDataEncryptionResult {
  moveOut: { plan: CryptMovePlan; planHash: string; applied: boolean };
  unlockKeyRemoved?: HostPlanOutcome | undefined;
  secretsDeleted: string[];
  sopsKeyKept: true;
}

/**
 * Turns encryption off for a deployed environment (FR-8127, Plan design 12):
 * 1. Plans and applies the destroy-class move-out plan (`allowDestroy: true`, typed
 *    `<app>-encryption`), explaining that `OPSCREW_DATA_KEY` stays in the SOPS copy.
 * 2. Removes the `unlock-key` add-on line from the server.
 * 3. Deletes both GitHub environment secrets (`OPSCREW_DATA_KEY`, `OPSCREW_UNLOCK_SSH_KEY`), then
 *    this computer's unlock key ({@link removeUnlockAccess}, which later runs finish).
 * 4. Keeps `OPSCREW_DATA_KEY` locally / in the SOPS recovery copy so older backups remain readable.
 */
export async function removeDataEncryption(
  deps: PhaseDeps,
  input: RemoveDataEncryptionInput,
): Promise<RemoveDataEncryptionResult> {
  const app = input.plan.app.name;
  const planned = planCryptMoveOut({
    app,
    backing: input.previousBacking,
    items: [...input.items],
    snapshotsBytes: input.snapshotsBytes ?? 0,
    anonymous: [...(input.anonymous ?? [])],
    composeYaml: input.composeYaml,
    snapshotScript: input.snapshotScript,
  });
  const details = [
    planned.plan.summary,
    ...(input.interrupted === true ? [MOVE_GOES_ON_NOTE] : []),
    DATA_ENCRYPTION_SOPS_KEPT_NOTE,
    `Plan hash: ${planned.planHash}`,
  ].join("\n");

  if (input.planOnly === true) {
    deps.reporter.info(`${details}\n${MOVE_SIZE_NOTE}`);
    return {
      moveOut: { plan: planned.plan, planHash: planned.planHash, applied: false },
      ...(await removeUnlockAccess(deps, input)),
      sopsKeyKept: true,
    };
  }

  const approval = await deps.approvals.request({
    kind: "host-apply",
    title: `Remove encryption at rest and move data of ${app} back to plain storage`,
    details,
    planHash: planned.planHash,
    allowDestroy: true,
    confirmPhrase: planned.plan.confirmPhrase,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Encryption removal was not approved${refusalReason(approval)}. Nothing on the server was changed.`,
      {
        hint: `Run \`${input.command} --approve ${planned.planHash} --confirm ${planned.plan.confirmPhrase}\` to remove encryption.`,
      },
    );
  }
  await deps.approvals.assertApprovedHostPlan(planned.planHash, { allowDestroy: true });

  const move = applyCryptMoveOut(input.remote, planned.plan, {
    approvedHash: planned.planHash,
    allowDestroy: true,
    confirmPhrase: planned.plan.confirmPhrase,
    composeYaml: input.composeYaml,
    snapshotScript: input.snapshotScript,
    rootImage: IMAGES.caddy.ref,
  });
  await runMove(move, planned.plan, input.command);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "crypt move-out applied",
    phase: input.phase,
    target: planned.planHash,
    decision: "approved",
    detail: `${app}: moved data out of /srv/crypt/${app} and closed encrypted container`,
  });

  return {
    moveOut: { plan: planned.plan, planHash: planned.planHash, applied: true },
    ...(await removeUnlockAccess(deps, input)),
    sopsKeyKept: true,
  };
}

/**
 * Plain-English destroy summary lines for an encrypted environment (T8114): lists the container
 * (`backing`, `sizeGb`, key id when known) and its key, noting that the GitHub environment secrets
 * are removed while `OPSCREW_DATA_KEY` stays in the SOPS copy for older backups.
 */
export function destroyDataEncryptionLines(plan: DeployPlan, keyId?: string): string[] {
  const crypt = plan.dataEncryption;
  if (crypt === undefined) return [];
  const names = dataEncryptionSecretNames(plan);
  const idPart = keyId === undefined ? "" : `, key id ${keyId}`;
  const ghEnv = githubEnvironment(plan);
  return [
    `Encrypted data container: LUKS2 (${crypt.backing}, ${crypt.sizeGb} GB${idPart}) at /srv/crypt/${plan.app.name}.`,
    `GitHub environment secrets removed${ghEnv === undefined ? "" : ` (${ghEnv})`}: ${names.dataKey}, ${names.unlockSshKey}.`,
    DATA_ENCRYPTION_SOPS_KEPT_NOTE,
  ];
}
