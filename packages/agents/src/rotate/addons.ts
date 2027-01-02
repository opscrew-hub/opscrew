/**
 * `opscrew rotate recovery-key` (025 plan.md 10., US8, FR-2511): what `opscrew secrets rotate`
 * did, moved here. A new age key for the recovery copy, written only to the file the user names;
 * the copy encrypted again to it; the copy, `opscrew/.sops.yaml` and the rotation's record
 * proposed in a pull request.
 */
import { readFile, rm } from "node:fs/promises";
import type { GitClient } from "@opscrew/connector-github";
import { readTextIfExists, toPosixRelative, writeFileAtomic } from "@opscrew/core";
import { k8sOffsiteSecretName } from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { type GitHubSetup, setupGitHub } from "../provision/credentials";
import {
  type GitPlatformSetup,
  platformRepository,
  RECOVERY_KEY_SECRET,
  recoveryKeyStored,
  setupGitPlatform,
  storedKeyPlace,
  usesDirectPlatformSecrets,
} from "../provision/git-platform";
import { requireNoCloudflareMove } from "../provision/guard";
import { chooseDeployBranch, commitAndPropose, type PullRequestGitHub } from "../provision/publish";
import type { ProvisionServices } from "../provision/types";
import { oldCommitsNote, rotateRecoveryKey } from "../secrets/copy";
import { copyPath } from "../secrets/files";
import { type KeyHandover, SOPS_CONFIG_PATH } from "../secrets/store";
import { generatedValuesFile } from "../shared/app-secrets";
import { credentialsRecordFile, recordRotation } from "./record";

/** What {@link publishRotatedKey} did: the key file, the branch, and the pull request if opened. */
export interface RotatedKeyResult {
  handover: KeyHandover;
  /** What to tell the user (the key file, the copy, the old-commit sentence of FR-1414). */
  message: string;
  branch: string;
  pushed: boolean;
  prUrl?: string;
  /** What the repository's host calls a change request, for the line with its address. */
  noun: string;
}

/** The repository the new copy is proposed in: on GitHub, or on another platform. */
export type RotatedKeyRepository = GitHubSetup | GitPlatformSetup;

/** `plan`'s repository on the platform it deploys from, with the user's token for it. */
export async function rotatedKeyRepository(
  deps: PhaseDeps,
  git: GitClient,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "github" | "gitPlatform"> = {},
): Promise<RotatedKeyRepository> {
  if (!usesDirectPlatformSecrets(plan.cicd.provider)) return setupGitHub(deps, git, services);
  return setupGitPlatform(deps, plan, {
    ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
  });
}

/**
 * What to do about the snapshots of the databases in the app's cluster: it encrypts them to the key
 * provision gave it, and goes on with that one.
 */
async function clusterCopiesNote(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  noun: string,
): Promise<string | undefined> {
  if (kubernetesDatabases(plan).length === 0 || k8sOffsiteSecretName(plan) === undefined) {
    return undefined;
  }
  const { root, environment, app } = deps.paths;
  const provision = `opscrew provision${await commandFlags(root, environment, app)}`;
  return `The snapshots of the app's database in your cluster still go to the old key. Once the ${noun} is merged and pulled here, run \`${provision}\`, which gives the cluster the new one. Keep the old key: every snapshot made until then opens only with it.`;
}

/**
 * What to do about the platform's own {@link RECOVERY_KEY_SECRET}, which a run stored or the user
 * did, when it is there (or can't be read). OpsCrew never replaces it here: until the change is
 * merged, the copy on the main branch opens only with the old key.
 */
async function storedKeyNote(
  repository: RotatedKeyRepository,
  keyFile: string,
): Promise<string | undefined> {
  const { host, noun, place, stored } =
    "platform" in repository
      ? {
          host: repository.platform.displayName,
          noun: repository.platform.texts.changeRequestNoun,
          place: storedKeyPlace(repository),
          stored: recoveryKeyStored(repository),
        }
      : {
          host: "GitHub",
          noun: "pull request",
          place: "Settings > Secrets and variables > Actions",
          stored: repository.api.actionsSecretExists(
            repository.owner,
            repository.repo,
            RECOVERY_KEY_SECRET,
          ),
        };
  if (!(await stored.catch(() => true))) return undefined;
  return `If ${RECOVERY_KEY_SECRET} on ${host} holds the old key, leave it until the ${noun} is merged, since it opens the copy until then. Right after the merge, replace it with the key in ${keyFile} (${place}), or runs can't open the new copy.`;
}

const TITLE = "Rotate the recovery copy's key";

/**
 * The pull request's body: what changed in which file (`copy` is the copy's path, `record` the
 * rotation record's), and the old-commit sentence.
 */
function body(
  copy: string,
  record: string,
  paths: readonly string[],
  backup: string | null | undefined,
  version: string,
  noun: string,
) {
  const backupLine =
    backup === null
      ? "The backup key is dropped."
      : backup === undefined
        ? "The backup key, if there is one, is kept."
        : "The backup key is replaced.";
  return [
    `This ${noun} moves the encrypted recovery copy of this app's secrets to a new age key.`,
    "",
    ...paths.map((path) =>
      path === copy
        ? `- \`${copy}\`: the copy, encrypted again to the new key.`
        : path === SOPS_CONFIG_PATH
          ? `- \`${SOPS_CONFIG_PATH}\`: the keys that open the copy from now on. ${backupLine}`
          : path === record
            ? `- \`${record}\`: when the key was rotated (no value).`
            : `- \`${path}\`: keeps the copy's line endings as they are.`,
    ),
    "",
    oldCommitsNote(copy),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** `file` with `text` again (mode `mode`), or without it when it did not exist. */
async function putBack(file: string, text: string | undefined, mode: number): Promise<void> {
  if (text === undefined) await rm(file, { force: true });
  else await writeFileAtomic(file, text, { mode });
}

/**
 * `opscrew rotate recovery-key`: chooses the deploy branch first (a branch check stops before any
 * key is made), records the rotation (`recordRotation`, so the copy holds the generation the record
 * names; the record and the generations are put back as they were when no new key is made), makes
 * the new key with `rotateRecoveryKey` (written only to `keyOut`), then commits the
 * copy, `opscrew/.sops.yaml` and the record on that branch, pushes it and opens a pull request
 * titled "Rotate the recovery copy's key", each after its own approval (`commitAndPropose`). A
 * refused push leaves the commit on the local branch and says how to finish. The new key is in its
 * file before the copy is sealed to it anywhere, and the old one opens the repository's copy until
 * the merge, so a push or a request that fails loses nothing; off GitHub it says that too. When the
 * platform holds a key ({@link storedKeyNote}), the message says when to replace it.
 */
export async function publishRotatedKey(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    repository: RotatedKeyRepository;
    plan: DeployPlan;
    keyOut: string;
    backup?: string | null;
  },
): Promise<RotatedKeyResult> {
  const { git, repository, plan } = input;
  requireNoCloudflareMove(plan);
  const setup = "platform" in repository ? repository : undefined;
  const github: PullRequestGitHub =
    "platform" in repository ? platformRepository(repository) : repository;
  const noun = github.words?.noun ?? "pull request";
  const chosen = await chooseDeployBranch(deps, git, github, plan);
  const recordFile = credentialsRecordFile(deps.paths);
  // The copy must hold the generation the record names, so the rotation is recorded first, and
  // both files are put back as they were when no new key was made.
  const before = {
    record: await readTextIfExists(recordFile),
    generated: await readTextIfExists(generatedValuesFile(deps)),
  };
  await recordRotation(deps, ["recovery-key"]);
  let rotated: Awaited<ReturnType<typeof rotateRecoveryKey>>;
  try {
    rotated = await rotateRecoveryKey(deps, {
      keyOut: input.keyOut,
      ...(input.backup !== undefined ? { backup: input.backup } : {}),
      noun,
      repositoryPrivate: async () =>
        "platform" in repository
          ? (await repository.client.getRepo(repository.remote)).private
          : (await repository.api.getRepo(repository.owner, repository.repo)).private,
    });
  } catch (error) {
    await putBack(recordFile, before.record, 0o644);
    await putBack(generatedValuesFile(deps), before.generated, 0o600);
    throw error;
  }
  const record = toPosixRelative(deps.paths.root, recordFile);
  const files = [
    ...rotated.files,
    { path: record, content: await readFile(recordFile, "utf8"), kind: "doc" as const },
  ];
  const paths = files.map((file) => file.path);
  const propose = commitAndPropose(deps, {
    git,
    github,
    plan,
    chosen,
    files,
    paths,
    commitMessage: `chore(opscrew): rotate the recovery copy's key for ${plan.app.name}\n\nGenerated by OpsCrew ${deps.version}.`,
    what: "the recovery copy with its new key",
    title: TITLE,
    body: body(copyPath(deps.paths), record, paths, input.backup, deps.version, noun),
    push: true,
  });
  const published =
    setup === undefined
      ? await propose
      : await propose.catch((error: unknown) => {
          deps.reporter.warn(
            `The new key is in ${rotated.handover.path}, but no ${noun} with the new copy is open on ${setup.platform.displayName}. Keep the old key: it opens the copy there. The new copy is on ${chosen.branch} in this clone: push the branch if it isn't there yet and open the ${noun} yourself, or run the command again with another key file.`,
          );
          throw error;
        });
  const stored = await storedKeyNote(repository, rotated.handover.path);
  const notes = [stored, await clusterCopiesNote(deps, plan, noun)].filter(
    (note) => note !== undefined,
  );
  return {
    handover: rotated.handover,
    message: [rotated.message, ...notes].join(" "),
    noun,
    branch: published.branch,
    pushed: published.pushed,
    ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}),
  };
}
