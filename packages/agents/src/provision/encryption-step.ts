/**
 * Encryption at rest in `opscrew provision` (feature 081, ADR 0044): what the server holds now, and
 * the host plans that turn encryption on or off there. A run that applies and a `--plan-only` run
 * take the same path, so the second one shows the plans the first one asks for.
 */
import {
  appDirs,
  applyHostPlan,
  type CryptMovePlan,
  cryptConfigPath,
  cryptMountPoint,
  inspectCryptMoveInventory,
  inspectDataCrypt,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { githubEnvironment, IMAGES, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import { repositoryCheckSettings } from "../check/settings";
import type { PhaseDeps } from "../context";
import type { HostAdapterApi, HostPlanOutcome } from "../shared/host-plan";
import { deployShell } from "../status/certificates";
import type { GitHubSetup } from "./credentials";
import { provisionDataEncryption, removeDataEncryption } from "./data-encryption";
import type { OwnServerRun } from "./own";
import { follows } from "./plan-steps";
import type { ProvisionServices } from "./types";

const ROOT_IMAGE = { rootImage: IMAGES.caddy.ref };

/** What {@link dataEncryptionStep} needs of the run. */
export interface DataEncryptionStepInput {
  plan: DeployPlan;
  services: ProvisionServices;
  /** The app's server when the user owns it; else the one OpsCrew created. */
  ownRun?: Pick<OwnServerRun, "session" | "host" | "facts"> | undefined;
  /** The environment has been deployed, so it may have encryption to turn off. */
  hadDeployment: boolean;
  /** The files the run renders: the app's `compose.yaml` among them. */
  files: readonly { path: string; content: string }[];
  /** The infrastructure's outputs (the encrypted volume's device). */
  outputs: () => Promise<Record<string, unknown>>;
  /** `<owner>/<repo>`. */
  repository: string;
  github?: GitHubSetup | undefined;
  command: string;
  phase: PhaseName;
  /** Show and save the plans only: the server is read, never changed. */
  planOnly?: boolean;
  /** With `planOnly`: why a plan can't be shown yet is kept here for the run's result. */
  later?: string[] | undefined;
}

/** What {@link dataEncryptionStep} showed or applied. */
export interface DataEncryptionStepResult {
  /** The host plans of the container and of the key that unlocks it. */
  hostPlans: HostPlanOutcome[];
  /** The plan that moves the app's data into the container or out of it, by its own hash. */
  move?: { plan: CryptMovePlan; planHash: string; applied: boolean };
  approvals: ApprovalRecord[];
  applied: boolean;
}

const NOTHING: DataEncryptionStepResult = { hostPlans: [], approvals: [], applied: false };

/**
 * The server's encrypted data as the plan wants it: the container, the key of its scheduled unlock
 * and the move of existing data into it with `dataEncryption` set; the move out and the key's
 * removal on a server that still has a container without it. Nothing where neither is there. The
 * move is offered in every run until no unencrypted data is left, and a run that applies stops
 * when it isn't approved: it never reaches the pull request that starts the app in the volume.
 */
export async function dataEncryptionStep(
  deps: PhaseDeps,
  input: DataEncryptionStepInput,
): Promise<DataEncryptionStepResult> {
  const { plan, ownRun, files } = input;
  const compose = files.find((file) => file.path === `${runtimeDir(plan)}/compose.yaml`)?.content;
  const enabled = plan.dataEncryption !== undefined;
  if (!enabled && !(input.hadDeployment && compose !== undefined)) return NOTHING;
  if (ownRun === undefined && !isCloudTarget(plan.target)) return NOTHING;
  const remote = ownRun?.session.remote ?? (await deployShell(deps, plan, input.services));
  if (remote === undefined) {
    if (!enabled) return NOTHING;
    if (input.planOnly === true) {
      follows(
        deps,
        input.later,
        "The host plans for encryption at rest follow once the server exists: the run that creates it shows each and asks for its approval separately.",
      );
      return NOTHING;
    }
    // Going on would open a pull request that starts the app in a volume nobody set up.
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the server over SSH to set up encryption at rest. Nothing was changed on the server.",
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }
  const app = plan.app.name;
  // On a server OpsCrew created the deploy user becomes root through Docker, in this image.
  const apply: HostAdapterApi["apply"] =
    ownRun?.host.apply ??
    ((shell, hostPlan, options) => applyHostPlan(shell, hostPlan, { ...options, ...ROOT_IMAGE }));
  const { github } = input;
  const common = {
    plan,
    remote,
    apply,
    repository: input.repository,
    serverKind: ownRun !== undefined ? ("own" as const) : ("created" as const),
    ...(ownRun === undefined ? {} : { hostFacts: ownRun.facts }),
    ...(github === undefined
      ? {}
      : { github: { owner: github.owner, repo: github.repo, api: github.api } }),
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
  };

  if (!enabled) {
    const probe = await remote.run(
      `if [ -d '${appDirs(app).app}/.crypt' ] || [ -d '${cryptMountPoint(app)}' ] || [ -e '${cryptConfigPath(app)}' ]; then printf 'present\\n'; else printf 'absent\\n'; fi`,
    );
    if (probe.exitCode !== 0 || probe.stdout.trim() !== "present") return NOTHING;
    const { backing } = await inspectDataCrypt(remote, app, ROOT_IMAGE);
    if (backing === null || backing === undefined) return NOTHING;
    const inventory = await inspectCryptMoveInventory(remote, app, "out", ROOT_IMAGE);
    const removed = await removeDataEncryption(deps, {
      ...common,
      previousBacking: backing,
      items: inventory.items,
      snapshotsBytes: inventory.snapshotsBytes,
      composeYaml: compose as string,
    });
    const key = removed.unlockKeyRemoved;
    return {
      hostPlans: key === undefined ? [] : [key],
      move: removed.moveOut,
      approvals: key?.approval === undefined ? [] : [key.approval],
      applied: removed.moveOut.applied || key?.applied === true,
    };
  }

  const volume = (await input.outputs()).crypt_volume as { device_path?: unknown } | undefined;
  const checkSettings = await repositoryCheckSettings(deps.paths, plan);
  const isPublic = await github?.api
    .getRepo(github.owner, github.repo)
    .then((repo) => !repo.private)
    .catch(() => undefined);
  const environment = githubEnvironment(plan);
  const hasReviewers =
    environment === undefined
      ? undefined
      : await github?.api
          .getEnvironment(github.owner, github.repo, environment)
          .then((found) => (found?.reviewers.length ?? 0) > 0)
          .catch(() => undefined);
  let moveIn: Parameters<typeof provisionDataEncryption>[1]["moveIn"];
  if (compose !== undefined) {
    // Whatever earlier runs did or the plan records: what is on the server's disk decides.
    const plain = await inspectCryptMoveInventory(remote, app, "in", ROOT_IMAGE);
    if (plain.filled.length > 0) moveIn = { ...plain, composeYaml: compose };
  }
  const result = await provisionDataEncryption(deps, {
    ...common,
    ...(typeof volume?.device_path === "string" ? { devicePath: volume.device_path } : {}),
    renderedFiles: Object.fromEntries(files.map((file) => [file.path, file.content])),
    ...(checkSettings === undefined ? {} : { checkSettings }),
    ...(isPublic === undefined ? {} : { isPublic }),
    ...(hasReviewers === undefined ? {} : { hasReviewers }),
    ...(moveIn === undefined ? {} : { moveIn }),
    ...(input.later === undefined ? {} : { later: input.later }),
  });
  const hostPlans = [
    result.dataCrypt,
    ...(result.unlockKey === undefined ? [] : [result.unlockKey]),
  ];
  return {
    hostPlans,
    ...(result.moveIn === undefined ? {} : { move: result.moveIn }),
    approvals: hostPlans.flatMap(({ approval }) => (approval === undefined ? [] : [approval])),
    applied: hostPlans.some(({ applied }) => applied) || result.moveIn?.applied === true,
  };
}
