/**
 * The recovery copy (FR-1410–FR-1417): an encrypted copy, made with sops to the user's age keys,
 * of what OpsCrew keeps on this computer for the app. Updating it needs no private key; only a
 * restore does.
 */
import {
  type AgeKeyKind,
  ageKeyKind,
  agePostQuantumAvailable,
  errorText,
  generateAgeIdentity,
  isActionsRun,
  isAgeRecipient,
  listText,
  OpsCrewError,
  PROJECT_ID_MARKER,
  type ProjectPaths,
  plural,
  projectHomeFolderId,
  readTextIfExists,
  sha256Hex,
  shortAgeRecipient,
  sopsEncrypt,
  writeFileAtomic,
} from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isManagedCloudTarget,
  readArtifact,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { z } from "zod";
import type { PhaseDeps } from "../context";
import { COPY_PATH, copyPath, isMetadataCopyPath, readLocalFiles } from "./files";
import { sealingRecipients } from "./recipients";
import {
  CopyMetadataSchema,
  checkedRecipients,
  copyFile,
  folderCopyPath,
  gitattributesFile,
  type KeyHandover,
  keyFilePath,
  keyHandoverNote,
  type RecoveryRecord,
  readCopyRule,
  readFolder,
  readRecord,
  readRepositoryCopy,
  readSopsConfig,
  requireOwnCopy,
  SOPS_CONFIG_PATH,
  sealedTo,
  sopsBinary,
  sopsConfigFile,
  writeKeyFile,
  writeRecord,
} from "./store";

/** What {@link refreshRecoveryCopy} asks its caller, each only when it is needed. */
export interface RefreshRecoveryOptions {
  /**
   * Whether the repository is private, as its Git host says; asked only before the copy's
   * first commit. Without it the repository counts as public.
   */
  repositoryPrivate?: () => Promise<boolean>;
  /**
   * The user's own age key (its recipient, `age1…`) to encrypt the first copy to instead of a new
   * key; asked first, only when the first copy is made. `undefined`: OpsCrew makes the key.
   */
  recipient?: () => Promise<string | undefined>;
  /**
   * The file to write a new key to (a prompt, `--key-out` or MCP `keyOut`); asked only when the
   * first key is made. `undefined`: no file, so no key and no copy yet unless `sealFirstKey` is set.
   */
  keyOut?: () => Promise<string | undefined>;
  /**
   * Feature 041 (GitHub Actions runs): instead of writing the first age identity to a local file,
   * seal it into `report.json`'s `secrets[]` (`OPSCREW_RECOVERY_KEY`) once encryption succeeds.
   */
  sealFirstKey?: (identity: string) => Promise<void>;
  /**
   * Every recipient the user named (`--recipient`): keys `opscrew/.sops.yaml` brought with it are
   * theirs when it names all of them ({@link sealingRecipients}).
   */
  given?: readonly string[];
  /** A backup recipient (`age1…`) offered with the first key; `undefined` for none. */
  backup?: () => Promise<string | undefined>;
  /** The copy this run made before, not in the checkout yet: this one takes its place. */
  earlier?: string;
}

export type RefreshRecoveryResult =
  | { changed: false; warning?: string }
  | {
      changed: true;
      /** The files for the caller's pull request (the copy, `.sops.yaml`, `.gitattributes`). */
      repositoryFiles: RenderedFile[];
      /** The age recipients (`age1…`) the copy is encrypted to, the main key's first. */
      recipients: string[];
      /** The folder copy written, when the user named a folder. */
      folderCopy?: string;
      /** The file the first key was written to. */
      firstKey?: KeyHandover;
      /** The user's own recipient the first copy is encrypted to (no key file is written then). */
      recipient?: string;
      warning?: string;
    };

/** The same files with the same hashes. */
function sameHashes(a: Record<string, string>, b: Record<string, string> | undefined): boolean {
  if (b === undefined) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** The same age recipients, in any order. */
function sameRecipients(a: readonly string[] | undefined, b: readonly string[] | undefined) {
  if (a === undefined || b === undefined) return false;
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((recipient) => set.has(recipient));
}

function hashesOf(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha256Hex(text)]));
}

const PUBLIC_WARNING =
  "Anyone can keep a copy of the encrypted file and try to open it later, and the names of the files it holds are readable, though not their contents.";

/**
 * Whether the copy goes into the repository: always once it is there or the repository is private;
 * for a public repository (or one whose visibility is unknown) only after the user agreed, which
 * an interactive run asks once and records (FR-1415).
 */
async function mayCommit(
  deps: PhaseDeps,
  record: RecoveryRecord,
  options: Pick<RefreshRecoveryOptions, "repositoryPrivate">,
  hasCopy: boolean,
  /** Whom it is encrypted to; absent for the key a rotation makes now, with the `backup` it keeps. */
  recipients: readonly string[] | undefined,
  backup?: string,
): Promise<{ commit: boolean; record: RecoveryRecord }> {
  if (hasCopy || record.publicConfirmed === true) return { commit: true, record };
  if ((await options.repositoryPrivate?.()) === true) return { commit: true, record };
  if (record.publicConfirmed === false || !deps.interactive) return { commit: false, record };
  const who =
    recipients === undefined
      ? `Only the new age key OpsCrew makes now${backup === undefined ? " opens" : ` and your backup key (${shortAgeRecipient(backup)}) open`} it.`
      : `Only the age ${recipients.length === 1 ? "key" : "keys"} of ${listText(recipients.map(shortAgeRecipient))} ${recipients.length === 1 ? "opens" : "open"} it.`;
  const decision = await deps.approvals.request({
    kind: "repo-write",
    title: `Commit the encrypted recovery copy of this app's secrets (${copyPath(deps.paths)}) to this public repository`,
    details: `${PUBLIC_WARNING} ${who}`,
  });
  const answered = { ...record, publicConfirmed: decision.approved };
  await writeRecord(deps.paths, answered);
  return { commit: decision.approved, record: answered };
}

/**
 * Why the copy (at `path` in the repository) is not committed, where it was written instead, and
 * how to commit it. `command` is what to run in a terminal to be asked when no folder is set;
 * `inRun`, on a runner, neither a folder nor another computer helps.
 */
function notCommittedWarning(
  path: string,
  record: RecoveryRecord,
  folderCopy: string | undefined,
  command: string,
  inRun = false,
): string {
  const declined = record.publicConfirmed === false;
  const why = declined
    ? "The repository is public and you chose not to commit the encrypted recovery copy of this app's secrets, so OpsCrew does not ask again."
    : `The repository is public, so OpsCrew does not commit the encrypted recovery copy of this app's secrets without asking. ${PUBLIC_WARNING}`;
  if (folderCopy === undefined && inRun) {
    return `${why} So only this runner has what OpsCrew needs to manage the app: the infrastructure state and its passphrase, the generated passwords and the server's deploy key. If the runner isn't kept, save its \`~/.opscrew\` and the project's \`.opscrew/\` before it goes. Once the repository is private, a run with both commits the copy.`;
  }
  if (folderCopy === undefined) {
    return `${why} No folder is set for the copy either, so OpsCrew made none. Set one with \`opscrew secrets folder <path>\`${declined ? "." : `, or run \`${command}\` in a terminal to be asked.`}`;
  }
  const commit = declined
    ? `To commit it after all, copy that file to ${path} and commit it.`
    : `To commit it, run \`opscrew provision\` in a terminal, which asks first, or copy that file to ${path} and commit it.`;
  return `${why} It wrote the copy only to ${folderCopy}. ${commit}`;
}

const NO_KEY_FILE =
  "OpsCrew has made no encrypted recovery copy of this app's secrets yet: it needs a file to write your new age key to, outside the repository, or your own age key (age1…). Run `opscrew provision` in a terminal, which asks for them; in a script, give your own age key with `--recipient <age1…>` or name the file with `--key-out <path>`.";

/**
 * FR-1414: older commits of the copy at `path` stay readable with the old key, and when to change
 * the secrets too.
 */
export function oldCommitsNote(path: string): string {
  return `Older commits of ${path} can still be opened with the old key. If the old key may have leaked, change the secrets themselves too (the generated passwords, the deploy key and the state passphrase), because anyone with the old key and an old commit can read them.`;
}

/** `--app` for a further app's copy and `--env` for another environment's than prod. */
function copyFlags(paths: Pick<ProjectPaths, "app" | "environment">): string {
  return `${paths.app === undefined ? "" : ` --app ${paths.app}`}${paths.environment === "prod" ? "" : ` --env ${paths.environment}`}`;
}

/**
 * 078 FR-7808: the warning for a copy sealed to a legacy age key, with the command that moves it to
 * a post-quantum one (`--app`/`--env` when `paths` need them), or on a Node.js that cannot make one,
 * the update first; it ends with {@link oldCommitsNote}.
 */
export function legacyKeyWarning(
  paths: Pick<ProjectPaths, "root" | "artefactsDir" | "app" | "environment">,
): string {
  const rotate = `\`opscrew rotate recovery-key${copyFlags(paths)} --key-out <path>\``;
  const fix = agePostQuantumAvailable()
    ? `Run ${rotate} to move it to a post-quantum key.`
    : `Update Node.js to 24.15 or later, which makes post-quantum keys, then run ${rotate}.`;
  return `The recovery copy is sealed to a legacy age key, which age 1.4 warns about: a copy recorded today could be opened once quantum computers can break X25519. ${fix} ${oldCommitsNote(copyPath(paths))}`;
}

/** The kind of the age keys this run makes: `deps.agePostQuantum`, else whether this Node.js can make post-quantum ones. */
function newKeyKind(deps: PhaseDeps): AgeKeyKind {
  return (deps.agePostQuantum ?? agePostQuantumAvailable()) ? "post-quantum" : "legacy";
}

/** A new age key of {@link newKeyKind}, registered with the redactor at once. */
function newKey(deps: PhaseDeps): { identity: string; recipient: string } {
  const key = generateAgeIdentity(undefined, {
    postQuantum: newKeyKind(deps) === "post-quantum",
  });
  deps.redactor.addLiteral(key.identity, "age-identity");
  return key;
}

/** How each kind of age key is named in messages, and how its recipient starts. */
export const AGE_KEY_KINDS: Record<AgeKeyKind, { name: string; form: string }> = {
  "post-quantum": { name: "a post-quantum", form: "age1pq1…" },
  legacy: { name: "a legacy", form: "age1…" },
};

/** What a run that makes a legacy key adds when it refuses a backup of the other kind. */
export const UPDATE_NODE = "Or update Node.js to 24.15 or later, which makes post-quantum keys.";

/**
 * Stops, before anything is encrypted or written, when the backup recipient is not of `kind`, the
 * main key's (`main` names it): a copy sealed to both kinds is only as strong as the legacy key
 * (078 FR-7807). The message shows recipients shortened; `instead` says what to give.
 */
function requireBackupKind(kind: AgeKeyKind, main: string, backup: string, instead: string) {
  // checkRecipient has checked it is a recipient, of one kind or the other.
  const other = ageKeyKind(backup) as AgeKeyKind;
  if (other === kind) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${main} is ${AGE_KEY_KINDS[kind].name} age key and the backup key (${shortAgeRecipient(backup)}) is ${AGE_KEY_KINDS[other].name} one. A copy sealed to both is only as strong as the legacy key, so OpsCrew changed nothing.`,
    { hint: instead },
  );
}

/** An age recipient the user gave (`what` names it), refused when it is not one. */
function checkRecipient(text: string, what: "backup key" | "age key"): string {
  const recipient = text.trim();
  if (!isAgeRecipient(recipient)) {
    throw new OpsCrewError("INVALID_INPUT", `The ${what} is not an age recipient.`, {
      hint: "An age recipient is one line that starts with age1: the public half of an age key, which `age-keygen -y <key file>` prints.",
    });
  }
  return recipient;
}

/** A new copy to write: its files, recipients and destinations. */
interface CopyPlan {
  files: Record<string, string>;
  recipients: string[];
  record: RecoveryRecord;
  /** Whether the copy goes into the repository; otherwise only the folder copy is written. */
  commit: boolean;
  folderCopy: string | undefined;
  /** What to run in a terminal to be asked about a public repository. */
  command: string;
}

/** Encrypts the plan's files through pipes to its recipients, and returns sops's JSON. */
function encryptCopy(deps: PhaseDeps, bin: string, plan: CopyPlan): Promise<string> {
  return sopsEncrypt(
    bin,
    {
      plaintext: JSON.stringify({ files: plan.files }),
      recipients: plan.recipients,
      filename: copyPath(deps.paths),
    },
    { exec: deps.runner, redactor: deps.redactor, env: deps.env },
  );
}

/**
 * Writes the folder copy (a failure is a warning), records what was written (the copy's SHA-256,
 * and its files' hashes for the repository and for the folder) and returns the repository's files:
 * the copy when committed, the creation rule for new recipients, and `.gitattributes` when its
 * lines are missing.
 */
async function placeCopy(
  deps: PhaseDeps,
  plan: CopyPlan,
  copy: string,
  newRule: boolean,
): Promise<{ repositoryFiles: RenderedFile[]; folderCopy?: string; warnings: string[] }> {
  const warnings: string[] = [];
  let folderCopy: string | undefined;
  if (plan.folderCopy !== undefined) {
    try {
      await writeFileAtomic(plan.folderCopy, copy, { mode: 0o600 });
      folderCopy = plan.folderCopy;
    } catch (error) {
      warnings.push(
        `OpsCrew could not write the folder copy to ${plan.folderCopy} (${errorText(error)}).`,
      );
    }
  }
  if (!plan.commit) {
    warnings.push(
      folderCopy !== undefined
        ? notCommittedWarning(copyPath(deps.paths), plan.record, folderCopy, plan.command)
        : "The repository is public and the copy is not committed there either, so this computer's secrets have no copy yet.",
    );
  }
  if (plan.commit || folderCopy !== undefined) {
    const now = deps.clock.now().toISOString();
    const hashes = hashesOf(plan.files);
    await writeRecord(deps.paths, {
      ...plan.record,
      ...(plan.commit ? { hashes, repositoryCopyAt: now } : {}),
      ...(folderCopy !== undefined ? { folderHashes: hashes } : {}),
      copySha256: sha256Hex(copy),
      copiedAt: now,
      recipients: plan.recipients,
      namesKeys: true,
    });
  }
  const gitattributes = await gitattributesFile(deps.paths);
  return {
    repositoryFiles: [
      ...(plan.commit ? [copyFile(deps.paths, copy)] : []),
      ...(newRule ? [await appSopsConfig(deps, plan.recipients)] : []),
      ...(gitattributes !== undefined ? [gitattributes] : []),
    ],
    ...(folderCopy !== undefined ? { folderCopy } : {}),
    warnings,
  };
}

/** `opscrew/.sops.yaml` with this app's rule set to `recipients`, the other apps' as they are. */
async function appSopsConfig(deps: PhaseDeps, recipients: readonly string[]) {
  return sopsConfigFile(recipients, deps.paths.app, await readSopsConfig(deps.paths));
}

/** The folder copy's path for the app, when the user named a folder. */
async function folderCopyFor(deps: PhaseDeps, app: () => Promise<string>) {
  const folder = await readFolder(deps.paths);
  return folder === undefined ? undefined : folderCopyPath(folder, await app());
}

/** The app's name from `opscrew/plan.yaml`. */
async function planApp(deps: PhaseDeps): Promise<string> {
  return (await readArtifact("plan", deps.paths.files.plan)).app.name;
}

/**
 * True when updating this computer's local files (such as `app_values.json`) will refresh the
 * encrypted recovery copy in the repository (`copyPath(paths)`), so a command that otherwise
 * changes no git-tracked file still needs a deploy branch and pull request.
 */
export async function willWriteRecoveryCopy(paths: ProjectPaths): Promise<boolean> {
  if ((await readRepositoryCopy(paths)) !== undefined) return true;
  const record = await readRecord(paths);
  if (record.publicConfirmed === false) return false;
  if (record.recipients !== undefined) return true;
  try {
    return (await readCopyRule(paths)) !== undefined;
  } catch {
    return true;
  }
}

/**
 * Refreshes a folder-only recovery copy on disk without touching git or asking about a public
 * repository. No-op when no folder copy is configured.
 */
export async function refreshFolderRecoveryCopy(
  deps: PhaseDeps,
  plan: { app: Pick<DeployPlan["app"], "name"> },
): Promise<void> {
  if ((await folderCopyFor(deps, async () => plan.app.name)) === undefined) return;
  const result = await refreshRecoveryCopy(deps, plan, {
    repositoryPrivate: async () => false,
  });
  if (result.changed && result.folderCopy !== undefined) {
    deps.reporter.info(`Wrote the encrypted recovery copy to ${result.folderCopy}.`);
  }
  if (result.warning !== undefined) deps.reporter.warn(deps.redactor.redact(result.warning));
}

/**
 * Brings the recovery copy up to date with this computer's files, comparing their SHA-256 hashes
 * with `.opscrew/recovery.json`. On a change, or when the copy is sealed to other keys than the
 * app's rule (another environment's rotation, 078 FR-7811), it encrypts them with sops to the app's recipients
 * (`readCopyRule`: its rule in `opscrew/.sops.yaml`, else the keys its copy is sealed to; no
 * private key needed, and a missing rule of its own is added), or, while neither is here, to
 * those the record kept (D16: a first provision that stopped before its pull request), writes the
 * folder copy at once and returns the files for the caller's pull request, `.sops.yaml` too when
 * the checkout has none. The first time it encrypts to the user's own recipient
 * (`options.recipient`), or makes a key: written once to the file `options.keyOut` names (0600,
 * outside the repository and OpsCrew's folder, never over a file), never printed, and returned
 * only as that path; either way with an optional backup recipient. A public repository gets the
 * copy only after the user agreed; otherwise only the folder copy is written, and only when its
 * files changed. Stops with `SECRETS_COPY_CHANGED_ELSEWHERE` when the repository's copy is not the
 * one this computer last wrote. When sops cannot be fetched it returns `{ changed: false, warning }`
 * and the local secrets stay as they are (FR-1416).
 */
export async function refreshRecoveryCopy(
  deps: PhaseDeps,
  plan: { app: Pick<DeployPlan["app"], "name"> },
  options: RefreshRecoveryOptions = {},
): Promise<RefreshRecoveryResult> {
  const repositoryCopy = options.earlier ?? (await readRepositoryCopy(deps.paths));
  const record = await readRecord(deps.paths);
  requireOwnCopy(deps.paths, repositoryCopy, record);
  const files = await readLocalFiles(deps.paths, deps.redactor);
  if (Object.keys(files).every(isMetadataCopyPath)) return { changed: false };
  const hashes = hashesOf(files);
  const inCheckout = await readCopyRule(deps.paths);
  // The repository's copy is up to date when it is in this checkout, holds these files and is
  // sealed to the app's rule: another environment's rotation changes the rule (078 FR-7811).
  if (
    repositoryCopy !== undefined &&
    sameHashes(hashes, record.hashes) &&
    sameRecipients(sealedTo(repositoryCopy), inCheckout?.recipients)
  ) {
    return { changed: false };
  }

  // A first provision that stopped before its pull request kept them in the record (D16), checked
  // as a rule is: one or two age keys of one kind (078 FR-7807).
  let recipients =
    inCheckout?.recipients ??
    (record.recipients === undefined
      ? undefined
      : checkedRecipients(
          record.recipients,
          "The keys this computer kept for the recovery copy (recovery.json in OpsCrew's folder)",
          deps.paths.app,
        ));
  if (recipients === undefined && record.copySha256 !== undefined) {
    return {
      changed: false,
      warning: `OpsCrew made the recovery copy of this app's secrets before, but ${SOPS_CONFIG_PATH}, which names the keys that open it, is not in this checkout or has no rule for this app's copy, so the copy was not updated. Merge the pull request that adds it (or switch to its branch), then run the command again.`,
    };
  }
  // Keys that came with the repository, on a computer that has no copy of its own yet.
  if (inCheckout !== undefined) await sealingRecipients(deps, options.given);
  // The first copy's key first, so a run without one asks nothing else.
  // A further app that still follows the first app's rule gets its own now.
  const newRule = inCheckout?.own !== true;
  let own: string | undefined;
  let key: { file?: string; identity: string; recipient: string; sealed?: true } | undefined;
  if (recipients === undefined) {
    const given = await options.recipient?.();
    let main: string;
    if (given !== undefined) {
      own = checkRecipient(given, "age key");
      main = own;
    } else {
      const keyOut = await options.keyOut?.();
      if (keyOut !== undefined) {
        key = { file: await keyFilePath(deps.paths, keyOut), ...newKey(deps) };
        main = key.recipient;
      } else if (options.sealFirstKey !== undefined) {
        key = { sealed: true, ...newKey(deps) };
        main = key.recipient;
      } else {
        return { changed: false, warning: NO_KEY_FILE };
      }
    }
    const offered = await options.backup?.();
    const backup = offered === undefined ? undefined : checkRecipient(offered, "backup key");
    if (backup !== undefined) {
      const kind = ageKeyKind(main) as AgeKeyKind;
      requireBackupKind(
        kind,
        own === undefined
          ? "The new key OpsCrew makes"
          : `Your age key (${shortAgeRecipient(own)})`,
        backup,
        `Give ${AGE_KEY_KINDS[kind].name} backup key (${AGE_KEY_KINDS[kind].form}), or none.${own === undefined && kind === "legacy" ? ` ${UPDATE_NODE}` : ""}`,
      );
    }
    recipients = [main, ...(backup !== undefined ? [backup] : [])];
  }

  const folderCopy = await folderCopyFor(deps, async () => plan.app.name);
  const decided = await mayCommit(deps, record, options, repositoryCopy !== undefined, recipients);
  const command = "opscrew provision";
  if (!decided.commit && folderCopy === undefined) {
    return {
      changed: false,
      warning: notCommittedWarning(
        copyPath(deps.paths),
        decided.record,
        undefined,
        command,
        isActionsRun(deps.env),
      ),
    };
  }
  // Only the folder copy is written, and it already holds these files.
  if (!decided.commit && sameHashes(hashes, record.folderHashes)) return { changed: false };

  let bin: string;
  try {
    bin = await sopsBinary(deps);
  } catch (error) {
    return {
      changed: false,
      warning: `OpsCrew could not get sops, which encrypts the recovery copy of this app's secrets, so the copy was not updated; the secrets on this computer stay as they are. ${errorText(error)}`,
    };
  }
  const copyPlan: CopyPlan = {
    files,
    recipients,
    record: decided.record,
    commit: decided.commit,
    folderCopy,
    command,
  };
  const copy = await encryptCopy(deps, bin, copyPlan);
  const firstKey =
    key === undefined || key.file === undefined
      ? undefined
      : await writeKeyFile(deps, key.file, { identity: key.identity, recipient: key.recipient });
  if (key?.sealed === true && options.sealFirstKey !== undefined) {
    await options.sealFirstKey(key.identity);
  }
  const placed = await placeCopy(deps, copyPlan, copy, newRule);
  const warnings = recipients.every((r) => ageKeyKind(r) === "post-quantum")
    ? placed.warnings
    : [...placed.warnings, legacyKeyWarning(deps.paths)];
  return {
    changed: true,
    repositoryFiles: placed.repositoryFiles,
    recipients,
    ...(placed.folderCopy !== undefined ? { folderCopy: placed.folderCopy } : {}),
    ...(firstKey !== undefined ? { firstKey } : {}),
    ...(own !== undefined ? { recipient: own } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };
}

/**
 * A new age key for the recovery copy (FR-1414): written once to `keyOut` like the first key, with
 * the backup recipient kept (`undefined`, read from `opscrew/.sops.yaml`), replaced (`age1…`) or
 * dropped (`null`); the last two work when the app's rule names no age keys. A `.sops.yaml` that
 * does not parse stops it before anything changes. This computer's files are
 * encrypted again to the new recipients, the folder copy is rewritten, and the copy and
 * `opscrew/.sops.yaml` are returned for a pull request. A public repository follows the first
 * copy's rule (`repositoryPrivate`): until the user agreed, only the folder copy is written and the
 * message says why. The message says that older commits stay readable with the old key; for a
 * legacy new key it ends with {@link legacyKeyWarning} instead, after saying that the copy moves
 * from a post-quantum key to a legacy one when the app's rule was post-quantum (078 FR-7808).
 */
export async function rotateRecoveryKey(
  deps: PhaseDeps,
  input: Pick<RefreshRecoveryOptions, "repositoryPrivate"> & {
    keyOut: string;
    backup?: string | null;
    /** What the host calls a change request; `pull request` when absent. */
    noun?: string;
  },
): Promise<{ handover: KeyHandover; files: RenderedFile[]; message: string }> {
  const noun = input.noun ?? "pull request";
  const file = await keyFilePath(deps.paths, input.keyOut);
  const repositoryCopy = await readRepositoryCopy(deps.paths);
  const record = await readRecord(deps.paths);
  requireOwnCopy(deps.paths, repositoryCopy, record);
  // It holds every app's rule: one that does not parse stops the rotation here.
  await readSopsConfig(deps.paths);
  const files = await readLocalFiles(deps.paths, deps.redactor);
  if (Object.keys(files).every(isMetadataCopyPath)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew keeps nothing for this app on this computer yet, so there is nothing to encrypt to a new key.",
      {
        hint: "Run `opscrew secrets restore` with your current key first, or `opscrew provision`.",
      },
    );
  }
  const backup =
    input.backup === null
      ? undefined
      : input.backup !== undefined
        ? checkRecipient(input.backup, "backup key")
        : (await sealingRecipients(deps))?.[1];
  const kind = newKeyKind(deps);
  if (backup !== undefined) {
    requireBackupKind(
      kind,
      "The new key OpsCrew makes",
      backup,
      `Give ${AGE_KEY_KINDS[kind].name} backup key with \`--backup ${AGE_KEY_KINDS[kind].form}\`, or drop it with \`--no-backup\`.${kind === "legacy" ? ` ${UPDATE_NODE}` : ""}`,
    );
  }
  const wasPostQuantum = kind === "legacy" && (await rulePostQuantum(deps));
  const folderCopy = await folderCopyFor(deps, () => planApp(deps));
  const inRepository = repositoryCopy !== undefined;
  const decided = await mayCommit(deps, record, input, inRepository, undefined, backup);
  const command = "opscrew rotate recovery-key";
  if (!decided.commit && folderCopy === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      notCommittedWarning(copyPath(deps.paths), decided.record, undefined, command),
    );
  }

  const key = { file, ...newKey(deps) };
  const copyPlan: CopyPlan = {
    files,
    recipients: [key.recipient, ...(backup !== undefined ? [backup] : [])],
    record: decided.record,
    commit: decided.commit,
    folderCopy,
    command,
  };
  const copy = await encryptCopy(deps, await sopsBinary(deps), copyPlan);
  const handover = await writeKeyFile(deps, key.file, key);
  const placed = await placeCopy(deps, copyPlan, copy, true);
  // A legacy key is warned about, not refused: a rotation after a leak must not be blocked.
  const legacy =
    kind === "post-quantum"
      ? [oldCommitsNote(copyPath(deps.paths))]
      : [
          ...(wasPostQuantum
            ? [
                "The copy moves from a post-quantum key to a legacy one, because this Node.js can't make post-quantum keys.",
              ]
            : []),
          legacyKeyWarning(deps.paths),
        ];
  return {
    handover,
    files: placed.repositoryFiles,
    message: [
      keyHandoverNote(handover),
      `The copy is encrypted again to the new key${backup !== undefined ? " and the backup key" : ""}.`,
      decided.commit
        ? `Merge the ${noun} with ${copyPath(deps.paths)} and ${SOPS_CONFIG_PATH} to put it in the repository.`
        : `Merge the ${noun} with ${SOPS_CONFIG_PATH}, which names the new key.`,
      ...placed.warnings,
      ...legacy,
    ].join(" "),
  };
}

/**
 * Whether the app's rule ({@link readCopyRule}) names only post-quantum keys. A rule that names no
 * age keys, or both kinds, is not, and the rotation replaces it.
 */
async function rulePostQuantum(deps: PhaseDeps): Promise<boolean> {
  try {
    const rule = await readCopyRule(deps.paths);
    return rule?.recipients.every((r) => ageKeyKind(r) === "post-quantum") === true;
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "ARTIFACT_INVALID") return false;
    throw error;
  }
}

/** What `opscrew status` and `opscrew secrets status` show of the recovery copy. */
export interface RecoveryStatus {
  /** A copy exists: the repository's, or else the folder's. */
  exists: boolean;
  /** When sops last wrote it (`sops.lastmodified`). */
  lastModified?: string;
  /** How many age keys open it (`sops.age`). */
  recipients: number;
  /** The kind of the keys it is sealed to; `legacy` when any of them is. */
  kind?: AgeKeyKind;
  /** {@link legacyKeyWarning}, while the app's rule names a legacy key. */
  warning?: string;
  /** A file on this computer changed since the repository's copy was made. */
  behind: boolean;
  /**
   * Present when this computer has no local files for this environment yet (for example on a new
   * computer), holding the restore command with any `--app` / `--env` flags.
   */
  noLocalFiles?: string;
  /**
   * Why the copy is behind its app's rule, with the command that encrypts it again: it is sealed to
   * other keys than `opscrew/.sops.yaml` names (another environment's rotation, 078 FR-7811).
   */
  otherKeys?: string;
  /** The infrastructure's state on this computer, which the copy doesn't hold; on a cloud only. */
  stateFile?: string;
  /** The folder the copy is also written to. */
  folder?: string;
  /** The environment's copy in the repository (`copyPath`); absent for prod's, {@link COPY_PATH}. */
  path?: string;
}

/** The kind of `recipients` together: `legacy` when any of them is. */
function kindOf(recipients: readonly string[]): AgeKeyKind | undefined {
  const kinds = new Set(recipients.map(ageKeyKind));
  return kinds.has("legacy") ? "legacy" : kinds.has("post-quantum") ? "post-quantum" : undefined;
}

/**
 * The state of the app's infrastructure on AWS, Azure or Google Cloud (repository path), which
 * stays beside its files and out of the copy; `undefined` elsewhere.
 */
export async function cloudStateFile(deps: Pick<PhaseDeps, "paths">): Promise<string | undefined> {
  const plan = await readOptionalArtifact("plan", deps.paths.files.plan);
  if (plan === undefined || !isManagedCloudTarget(plan.target)) return undefined;
  return `${plan.infra.dir}/terraform.tfstate`;
}

/** What to do about a state ({@link cloudStateFile}) the copy doesn't hold. */
export function stateFileNote(file: string): string {
  return `The infrastructure's state (${file}) is not in the recovery copy: keep a copy of that file yourself, since only with it can OpsCrew change or remove what it made there.`;
}

/**
 * The copy's last update, recipient count and their kind (from its sops metadata: the repository's
 * copy, or else the folder's), whether this computer's files changed since the repository's copy
 * was made, whether it is sealed to other keys than its app's rule ({@link readCopyRule}) names,
 * {@link legacyKeyWarning} while that rule (else the copy) names a legacy key, the folder, and for
 * an environment other than prod its copy's path.
 */
export async function recoveryStatus(deps: PhaseDeps): Promise<RecoveryStatus> {
  const folder = await readFolder(deps.paths);
  const record = await readRecord(deps.paths);
  const files = await readLocalFiles(deps.paths, deps.redactor);
  const withoutMeta = (record: Readonly<Record<string, string>>): Record<string, string> =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !isMetadataCopyPath(key)));
  const contentFiles = withoutMeta(files);
  const noLocalFiles = Object.keys(contentFiles).length === 0;
  const projectHomeId = projectHomeFolderId(deps.paths);
  const localMarker = files[`home/${PROJECT_ID_MARKER}`]?.trim();
  // Ignore the marker in `behind` only when it equals `projectHomeId` (unmigrated home). A migrated
  // home whose marker differs counts as behind so `secrets status` asks for a refresh until the
  // copy carries it (#274 NL2).
  const ignoreMarkerInBehind =
    localMarker !== undefined && projectHomeId !== undefined && localMarker === projectHomeId;
  const behindFiles = ignoreMarkerInBehind ? contentFiles : files;
  const behindRecordHashes =
    record.hashes === undefined
      ? undefined
      : ignoreMarkerInBehind
        ? withoutMeta(record.hashes)
        : record.hashes;
  const behind = !noLocalFiles && !sameHashes(hashesOf(behindFiles), behindRecordHashes);
  const repositoryCopy = await readRepositoryCopy(deps.paths);
  let copy = repositoryCopy;
  if (copy === undefined && folder !== undefined) {
    copy = await readTextIfExists(folderCopyPath(folder, await planApp(deps)));
  }
  const path = copyPath(deps.paths);
  const stateFile = await cloudStateFile(deps);
  const status = {
    behind,
    ...(noLocalFiles
      ? {
          noLocalFiles: `This computer has no local record of this environment's files; run \`opscrew secrets restore${copyFlags(deps.paths)}\` to bring them here.`,
        }
      : {}),
    ...(stateFile === undefined ? {} : { stateFile }),
    ...(folder !== undefined ? { folder } : {}),
    ...(path === COPY_PATH ? {} : { path }),
  };
  if (copy === undefined) return { exists: false, recipients: 0, ...status };
  let metadata: z.infer<typeof CopyMetadataSchema>["sops"] | undefined;
  try {
    metadata = CopyMetadataSchema.safeParse(JSON.parse(copy)).data?.sops;
  } catch {
    metadata = undefined;
  }
  if (metadata === undefined) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The recovery copy is not a sops file OpsCrew can read (${path}, or the folder copy).`,
      { hint: `Put back the copy OpsCrew wrote (git restore ${path}).` },
    );
  }
  const sealed = sealedTo(copy) ?? [];
  const kind = kindOf(sealed);
  const rule = (await readCopyRule(deps.paths))?.recipients;
  // Only the repository copy: provision never encrypts the folder copy again for a changed rule.
  const otherKeys =
    repositoryCopy !== undefined && rule !== undefined && !sameRecipients(sealed, rule);
  return {
    exists: true,
    ...(metadata.lastmodified !== undefined ? { lastModified: metadata.lastmodified } : {}),
    recipients: metadata.age?.length ?? 0,
    ...(kind !== undefined ? { kind } : {}),
    // Rotating again helps only while the rule itself names a legacy key.
    ...(kindOf(rule ?? sealed) === "legacy" ? { warning: legacyKeyWarning(deps.paths) } : {}),
    ...status,
    ...(otherKeys
      ? {
          otherKeys: `sealed to other keys than ${SOPS_CONFIG_PATH} names; the next \`opscrew provision${copyFlags(deps.paths)}\` encrypts it again.`,
        }
      : {}),
  };
}

/**
 * What `opscrew secrets status` and `opscrew_secrets_status` show of the environment's recovery
 * copy: its path, its last update and how many keys of which kind open it, whether it is behind
 * (its files, or the keys it is sealed to), the legacy-key warning, and the folder copy.
 */
export function recoveryStatusLines(copy: RecoveryStatus): string[] {
  const folder =
    copy.folder === undefined
      ? "Folder copy: none. Set a folder with `opscrew secrets folder <path>`."
      : `Folder copy: written to ${copy.folder} as well.`;
  const state = copy.stateFile === undefined ? [] : [stateFileNote(copy.stateFile)];
  if (!copy.exists) {
    return [
      "There is no recovery copy of this app's secrets yet: the first `opscrew provision` makes it.",
      ...state,
      folder,
    ];
  }
  const updated =
    copy.lastModified === undefined ? "" : `, last updated ${formatUtc(copy.lastModified)}`;
  return [
    `Recovery copy (${copy.path ?? COPY_PATH})${updated}: ${plural(copy.recipients, "key")} can open it${copy.kind === undefined ? "" : ` (${copy.kind})`}.`,
    ...(copy.behind
      ? [
          "Behind: files on this computer changed since the copy in the repository was made; the next `opscrew provision` updates it.",
        ]
      : []),
    ...(copy.otherKeys !== undefined ? [`Behind: ${copy.otherKeys}`] : []),
    ...(copy.noLocalFiles !== undefined
      ? [copy.noLocalFiles]
      : !copy.behind && copy.otherKeys === undefined
        ? ["Up to date with the files on this computer."]
        : []),
    ...(copy.warning !== undefined ? [`Warning: ${copy.warning}`] : []),
    ...state,
    folder,
  ];
}
