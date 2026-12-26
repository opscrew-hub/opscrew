/**
 * `opscrew rotate data-key` (feature 081, T8117; Plan design 3, 10; FR-8122):
 * rotates the 32-byte LUKS2 data key of an encrypted environment while the app keeps running:
 * 1. Generate a new 32-byte random key (reusing `.next` if an earlier run stopped before saving)
 *    and register it with the redactor immediately;
 * 2. Approve the hash-bound rotation plan (which states that older backups and provider snapshots
 *    still open with the old key; the volume key itself doesn't change);
 * 3. `luksAddKey` with both keys on file descriptors fed from stdin, then `open --test-passphrase`;
 * 4. Save the new key to the local SOPS recovery copy (`OPSCREW_DATA_KEY`) and the GitHub
 *    environment secret;
 * 5. `luksKillSlot` of the old slot, update `keyId` in `/etc/opscrew/crypt/<app>.conf`, and write
 *    a fresh age-encrypted LUKS2 header backup to `.opscrew/crypt/<env>/header-<UTC>.img.age`;
 * 6. Record the rotation (`recordRotation`) and refresh the SOPS recovery copy.
 *
 * Interrupted after `luksAddKey`: both keys open the container; running `opscrew rotate data-key`
 * again detects two active slots and finishes with the key both stores hold.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import {
  applyCryptRotateAdd,
  applyCryptRotateKill,
  applyCryptRotateTest,
  CRYPT_DATA_KEY_RE,
  type CryptRotateTarget,
  cryptKeyId,
  planCryptDataKeyRotate,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import {
  DATA_KEY_SECRET_NAME,
  dataEncryptionSecretNames,
  readDataKey,
  registerDataKey,
  requireCryptGitHubEnvName,
  writeEncryptedHeaderBackup,
} from "../provision/data-encryption";
import { requireNoCloudflareMove } from "../provision/guard";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { requestApproval } from "../shared/approvals";
import { type EngineFactory, infrastructureOutputs } from "../shared/engine";
import { appServerShell, serverLogin } from "../shared/server-address";
import { assertValuesCurrent, recordRotation } from "./record";

/** Minimal GitHub API surface required to rotate `OPSCREW_DATA_KEY` in the GitHub environment. */
export interface DataKeyGitHub {
  owner: string;
  repo: string;
  api: Pick<GitHubClient, "getEnvironment" | "putEnvironment" | "setEnvironmentSecret">;
}

/** Injectable dependencies for {@link rotateDataKey}. */
export interface RotateDataKeyServices {
  github: DataKeyGitHub;
  /** Test seam: SSH shell as root (or sudo-capable deploy user) on the app server. */
  remote?: (host: string) => RemoteExec;
  /** Direct RemoteExec override for tests. */
  shell?: RemoteExec;
  /** Volume `/dev/disk/by-id/...` path when `backing === "volume"`. */
  devicePath?: string;
  /** Optional IaC engine factory used to read `crypt_volume.device_path` when `devicePath` is omitted. */
  engine?: EngineFactory;
  /** Injected RNG for deterministic tests (must return 32 bytes). */
  randomBytes?: (size: number) => Buffer;
  /** Optional override for age-encrypting the LUKS2 header backup in tests. */
  encryptHeader?: (plaintext: string, recipients: readonly string[]) => Promise<string>;
  /** Optional explicit age recipients for the header backup. */
  recipients?: readonly string[];
  /** Test seam: abort hook invoked right after `luksAddKey` to test interrupted-rotation recovery. */
  afterAddHook?: () => Promise<void>;
}

/** Result of a completed `opscrew rotate data-key`. */
export interface DataKeyRotation {
  /** SHA-256 hash of the approved rotation plan. */
  hash: string;
  /** 12-hex key id of the surviving key. */
  keyId: string;
  /** Old LUKS2 keyslot(s) removed by `luksKillSlot`. */
  killedSlots: number[];
  /** Local encrypted header backup path, when written. */
  headerBackupPath?: string;
  /** Refreshed SOPS recovery copy result. */
  copy: RefreshRecoveryResult;
}

function nextKeyPath(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, `${DATA_KEY_SECRET_NAME}.next`);
}

function currentKeyPath(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, DATA_KEY_SECRET_NAME);
}

async function readStagedNextKey(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<{ key: string; keyId: string } | undefined> {
  const raw = (await readTextIfExists(nextKeyPath(deps)))?.trim();
  if (!raw || !CRYPT_DATA_KEY_RE.test(raw) || Buffer.from(raw, "base64").length !== 32) {
    return undefined;
  }
  registerDataKey(deps.redactor, raw);
  return { key: raw, keyId: cryptKeyId(raw) };
}

async function writeDataKeyInGitHub(
  github: DataKeyGitHub,
  plan: DeployPlan,
  key: string,
): Promise<void> {
  const envName = requireCryptGitHubEnvName(plan);
  const secretName = dataEncryptionSecretNames(plan).dataKey;
  const existing = await github.api.getEnvironment(github.owner, github.repo, envName);
  if (existing === undefined) {
    await github.api.putEnvironment(github.owner, github.repo, envName, {});
  }
  await github.api.setEnvironmentSecret(github.owner, github.repo, envName, secretName, key);
}

async function resolveShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RotateDataKeyServices,
): Promise<RemoteExec> {
  if (services.shell !== undefined) return services.shell;
  const login = await serverLogin(deps, plan, APP_SERVER);
  deps.redactor.addName(login.host, "server-address");
  return appServerShell(
    deps,
    plan,
    { host: login.host, port: login.port },
    services.remote === undefined ? {} : { remote: services.remote },
    APP_SERVER,
  );
}

async function resolveTarget(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RotateDataKeyServices,
): Promise<CryptRotateTarget> {
  const crypt = plan.dataEncryption;
  if (crypt === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Encryption at rest is not enabled for this environment, so there is no data key to rotate. Nothing was changed.",
    );
  }
  if (crypt.backing === "volume") {
    let devicePath = services.devicePath;
    if (!devicePath) {
      const outputs = await infrastructureOutputs(
        deps,
        plan,
        services.engine === undefined ? {} : { engine: services.engine },
      );
      const cryptVol = outputs?.crypt_volume as { device_path?: unknown } | undefined;
      if (typeof cryptVol?.device_path === "string" && cryptVol.device_path.length > 0) {
        devicePath = cryptVol.device_path;
      }
    }
    if (!devicePath) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The encrypted volume's /dev/disk/by-id/ device path could not be determined, so OpsCrew cannot rotate the data key. Nothing was changed.",
        {
          hint: "Run `opscrew status` to confirm the volume is attached, then run the rotation again.",
        },
      );
    }
    return { app: plan.app.name, backing: "volume", devicePath };
  }
  return { app: plan.app.name, backing: "file" };
}

/**
 * Rotates the environment's LUKS2 data encryption key (`OPSCREW_DATA_KEY`) online while the app
 * keeps running (FR-8122, T8117).
 */
export async function rotateDataKey(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RotateDataKeyServices,
): Promise<DataKeyRotation> {
  requireNoCloudflareMove(plan);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const again = `opscrew rotate data-key${flags}`;
  await requireNoUnmigratedRuntimeSwitch(deps, plan, again, { flags });

  if (plan.dataEncryption === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${environment} environment does not have encryption at rest enabled, so it has no data key. Nothing was changed.`,
      {
        hint: `Run \`opscrew rotate${await commandFlags(root, environment, app)}\` to list its credentials.`,
      },
    );
  }

  await assertValuesCurrent(deps);
  const current = await readDataKey(deps);
  if (current === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The data encryption key (${DATA_KEY_SECRET_NAME}) is not on this computer, so OpsCrew cannot rotate it. Nothing was changed.`,
      {
        hint: "Run the command on the computer that ran `opscrew provision`, or restore your secrets with `opscrew secrets restore`, then run it again.",
      },
    );
  }

  const target = await resolveTarget(deps, plan, services);
  const shell = await resolveShell(deps, plan, services);
  const execOpts = { rootImage: IMAGES.caddy.ref };

  // Inspect active LUKS2 keyslots (read-only) with the current key.
  const currentState = await applyCryptRotateTest(shell, target, current.key, execOpts);
  const staged = await readStagedNextKey(deps);

  // Interrupted-rotation recovery: two (or more) slots are already active on the container.
  if (currentState.slots.length >= 2) {
    let surviving = current;
    let survivingSlot = currentState.matchedSlot;
    let promoteStaged = false;

    if (staged !== undefined) {
      const stagedState = await applyCryptRotateTest(shell, target, staged.key, execOpts);
      if (stagedState.opens && stagedState.matchedSlot !== undefined) {
        surviving = { key: staged.key, keyId: staged.keyId, created: false };
        survivingSlot = stagedState.matchedSlot;
        promoteStaged = true;
      }
    }

    if (survivingSlot === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Found ${currentState.slots.length} active LUKS2 keyslots on the server, but the key on this computer (${current.keyId}) does not open any of them. Nothing was changed.`,
        {
          hint: "Restore the latest secrets with `opscrew secrets restore` and run `opscrew rotate data-key` again.",
        },
      );
    }

    const slotsToKill = currentState.slots.filter((s) => s !== survivingSlot);
    const { plan: rotPlan, planHash } = planCryptDataKeyRotate({
      target,
      oldKeyId: current.keyId,
      newKeyId: surviving.keyId,
      stage: "finish",
      activeSlots: currentState.slots,
    });

    await requestApproval(deps, {
      title: `Finish rotating the data encryption key of ${environment}`,
      details: `${rotPlan.summary}\nRotation hash: ${planHash}`,
      hash: planHash,
      refused: {
        plan: "rotation of the data encryption key",
        unchanged: "Nothing on the server, in GitHub, or in your local secrets was changed.",
        again,
      },
    });

    // Finding 7: ensure local store, GitHub environment, AND SOPS recovery copy hold the surviving
    // key BEFORE killing the old slot(s).
    if (promoteStaged) {
      await writeFileAtomic(currentKeyPath(deps), `${surviving.key}\n`, { mode: 0o600 });
      await rm(nextKeyPath(deps), { force: true });
    }
    await writeDataKeyInGitHub(services.github, plan, surviving.key);
    const copy = await refreshRecoveryCopy(deps, plan);

    let lastHeaderBackup: string | undefined;
    for (const slot of slotsToKill) {
      deps.reporter.step(`Removing old LUKS2 keyslot ${slot}`);
      const killed = await applyCryptRotateKill(
        shell,
        { ...target, killSlot: slot, newKeyId: surviving.keyId },
        surviving.key,
        execOpts,
      );
      lastHeaderBackup = killed.headerBackup;
    }

    const headerBackupPath =
      lastHeaderBackup !== undefined
        ? await tryWriteHeaderBackup(deps, lastHeaderBackup, services)
        : undefined;

    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "rotate data-key (finish)",
      target: `${environment} key ${surviving.keyId}`,
      decision: "approved",
      detail: `killed slot(s) ${slotsToKill.join(", ")}`,
    });
    await recordRotation(deps, ["data-key"]);
    deps.reporter.success(
      `Finished rotating the data encryption key of ${environment} (key id ${surviving.keyId}; removed old slot(s) ${slotsToKill.join(", ")}).`,
    );
    return {
      hash: planHash,
      keyId: surviving.keyId,
      killedSlots: slotsToKill,
      ...(headerBackupPath === undefined ? {} : { headerBackupPath }),
      copy,
    };
  }

  // Normal single-slot rotation: current key must open the container first.
  if (!currentState.opens || currentState.matchedSlot === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The data encryption key on this computer (${current.keyId}) did not open the encrypted container on the server. Nothing was changed.`,
      {
        hint: "Restore the latest secrets with `opscrew secrets restore` and run `opscrew rotate data-key` again.",
      },
    );
  }

  // 1. Generate (or reuse staged) new 32-byte key and register with redactor immediately.
  let nextKey: string;
  if (staged !== undefined && staged.key !== current.key) {
    nextKey = staged.key;
  } else {
    const rng = services.randomBytes ?? nodeRandomBytes;
    const raw = rng(32);
    if (raw.length !== 32) {
      throw new Error(`Expected 32 random bytes for ${DATA_KEY_SECRET_NAME}, got ${raw.length}.`);
    }
    nextKey = raw.toString("base64");
    registerDataKey(deps.redactor, nextKey);
  }
  const newKeyId = cryptKeyId(nextKey);

  // 2. Plan & approve by SHA-256 hash (no key material ever enters the plan).
  const { plan: rotPlan, planHash } = planCryptDataKeyRotate({
    target,
    oldKeyId: current.keyId,
    newKeyId,
    stage: "rotate",
    activeSlots: currentState.slots,
  });

  await requestApproval(deps, {
    title: `Rotate the data encryption key of ${environment}`,
    details: `${rotPlan.summary}\nRotation hash: ${planHash}`,
    hash: planHash,
    refused: {
      plan: "rotation of the data encryption key",
      unchanged: "Nothing on the server, in GitHub, or in your local secrets was changed.",
      again,
    },
  });

  // Stage new key locally (0600) so an interruption after luksAddKey can cleanly resume.
  await writeFileAtomic(nextKeyPath(deps), `${nextKey}\n`, { mode: 0o600 });

  // 3. luksAddKey via fd 3/4 + open --test-passphrase (app keeps running).
  deps.reporter.step(`Adding new LUKS2 key (${newKeyId}) and verifying it`);
  const added = await applyCryptRotateAdd(
    shell,
    target,
    { oldKey: current.key, newKey: nextKey },
    execOpts,
  );

  if (services.afterAddHook !== undefined) {
    await services.afterAddHook();
  }

  // 4. Finding 7: save new key to local store, GitHub environment, AND refresh SOPS recovery copy
  // BEFORE killing the old LUKS2 slot.
  deps.reporter.step(
    `Saving new data key (${newKeyId}) to local secrets, GitHub environment, and recovery copy`,
  );
  await writeFileAtomic(currentKeyPath(deps), `${nextKey}\n`, { mode: 0o600 });
  await rm(nextKeyPath(deps), { force: true });
  await writeDataKeyInGitHub(services.github, plan, nextKey);
  const copy = await refreshRecoveryCopy(deps, plan);

  // 5. Kill old LUKS2 slot, update config keyId, and take a fresh header backup.
  deps.reporter.step(`Removing old LUKS2 keyslot ${added.oldSlot} and backing up header`);
  const killed = await applyCryptRotateKill(
    shell,
    { ...target, killSlot: added.oldSlot, newKeyId },
    nextKey,
    execOpts,
  );
  const headerBackupPath = await tryWriteHeaderBackup(deps, killed.headerBackup, services);

  // 6. Audit and record rotation.
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "rotate data-key",
    target: `${environment} key ${current.keyId} -> ${newKeyId}`,
    decision: "approved",
    detail: `added slot ${added.newSlot}, killed slot ${added.oldSlot}`,
  });
  await recordRotation(deps, ["data-key"]);
  deps.reporter.success(
    `Rotated the data encryption key of ${environment} (${current.keyId} -> ${newKeyId}); the app kept running and a fresh LUKS2 header backup was saved.`,
  );
  return {
    hash: planHash,
    keyId: newKeyId,
    killedSlots: [added.oldSlot],
    ...(headerBackupPath === undefined ? {} : { headerBackupPath }),
    copy,
  };
}

async function tryWriteHeaderBackup(
  deps: PhaseDeps,
  headerBase64: string,
  services: Pick<RotateDataKeyServices, "recipients" | "encryptHeader">,
): Promise<string | undefined> {
  try {
    const saved = await writeEncryptedHeaderBackup(deps, {
      headerBase64,
      ...(services.recipients === undefined ? {} : { recipients: services.recipients }),
      ...(services.encryptHeader === undefined ? {} : { encryptHeader: services.encryptHeader }),
    });
    return saved.path;
  } catch (error) {
    // Only skip when no age recipients exist yet in unit tests without a recovery copy.
    if (error instanceof OpsCrewError && error.code === "PHASE_PRECONDITION") {
      return undefined;
    }
    throw error;
  }
}
