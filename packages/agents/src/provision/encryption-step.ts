/**
 * Encryption at rest in `opscrew provision` (feature 081, ADR 0044): what the server holds now, and
 * the host plans that turn encryption on or off there. A run that applies and a `--plan-only` run
 * take the same path, so the second one shows the plans the first one asks for.
 */
import {
  appDirs,
  applyHostPlan,
  CRYPT_MOVE_FILE,
  type CryptMovePlan,
  cryptConfigPath,
  cryptMountPoint,
  inspectCryptMoveInventory,
  inspectDataCrypt,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { githubEnvironment, IMAGES, runtimeDir, snapshotScript } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import { repositoryCheckSettings } from "../check/settings";
import type { PhaseDeps } from "../context";
import { requireOneCopy } from "../crypt/copies";
import { rebuiltDatabaseSentence } from "../crypt/sentence";
import { commandFlags } from "../environments/choice";
import type { HostAdapterApi, HostPlanOutcome } from "../shared/host-plan";
import { deployShell } from "../status/certificates";
import type { GitHubSetup } from "./credentials";
import {
  keepsUnlockKey,
  provisionDataEncryption,
  removeDataEncryption,
  removeUnlockAccess,
} from "./data-encryption";
import type { OwnServerRun } from "./own";
import { follows } from "./plan-steps";
import { deletedStorageVolumes, storageVolumeName } from "./servers";
import type { LaterPlan, ProvisionServices } from "./types";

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
  /**
   * The infrastructure plan isn't made yet. A server that doesn't answer then stops nothing here:
   * {@link refuseDataVolumeDeletion} keeps its volume, and the step runs again after the apply.
   */
  beforeInfrastructure?: boolean;
  /** Show and save the plans only: the server is read, never changed. */
  planOnly?: boolean;
  /** With `planOnly`: why a plan can't be shown yet is kept here for the run's result. */
  later?: LaterPlan[] | undefined;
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

/**
 * Whether anything of the app's encrypted container, or of an unfinished move of its data, may be
 * on the server. The deploy user can't read the container's config, so the folders that are left
 * while it is locked count too. `unknown` is any answer but the two.
 * @throws when the server can't be reached
 */
async function maybeContainer(
  remote: RemoteExec,
  app: string,
): Promise<"present" | "absent" | "unknown"> {
  const folder = appDirs(app).app;
  const probe = await remote.run(
    `if [ -d '${folder}/.crypt' ] || [ -e '${folder}/${CRYPT_MOVE_FILE}' ] || [ -d '${cryptMountPoint(app)}' ] || [ -e '${cryptConfigPath(app)}' ]; then printf 'present\\n'; else printf 'absent\\n'; fi`,
  );
  // ssh's own failure: the command never ran.
  if (probe.exitCode === 255) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not check on the server whether ${app} still has encrypted data there.`,
      { hint: "Check that the server is reachable over SSH, then try again." },
    );
  }
  const said = probe.exitCode === 0 ? probe.stdout.trim() : "";
  return said === "present" || said === "absent" ? said : "unknown";
}

/** {@link maybeContainer}, settled as root: the container is there, isn't, or can't be told. */
async function hasContainer(remote: RemoteExec, app: string): Promise<boolean | undefined> {
  try {
    if ((await maybeContainer(remote, app)) === "absent") return false;
    const { backing, mounted } = await inspectDataCrypt(remote, app, ROOT_IMAGE);
    return Boolean(backing) || mounted;
  } catch {
    return undefined;
  }
}

/**
 * Stops an infrastructure plan that deletes or replaces the volume of the app's encrypted data
 * while the server still has the container on it, or can't be asked: the data goes with it.
 * @throws OpsCrewError `PHASE_PRECONDITION`
 */
export async function refuseDataVolumeDeletion(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  changes: Parameters<typeof deletedStorageVolumes>[0],
  command: string,
): Promise<void> {
  if (!deletedStorageVolumes(changes).includes(APP_SERVER)) return;
  const remote = await deployShell(deps, plan, services);
  const held = remote === undefined ? undefined : await hasContainer(remote, plan.app.name);
  if (held === false) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This plan deletes ${storageVolumeName(plan, APP_SERVER)}, the volume of the app's encrypted data, and ${held === true ? "the app's encrypted container is still on it" : "OpsCrew could not check on the server that nothing of the app is left on it"}. OpsCrew applied nothing.`,
    {
      hint:
        held === true
          ? `Turn encryption off first (remove \`dataEncryption\` from \`opscrew/plan.yaml\`), then run \`${command}\`: it moves the data to the server's disk before it deletes the volume.`
          : `Run \`${command}\` again once the server is reachable over SSH. If the server is gone for good, delete the volume yourself in your provider's console first.`,
    },
  );
}

/**
 * Stops a move into the volume of an app that is still behind the server's shared proxy, as OpsCrew
 * 0.2.12 and older deployed it: only a deploy gives it its own proxy, which has to find it after the
 * move. Before the container is set up, so that turning encryption off again has nothing to undo.
 * @throws OpsCrewError `PHASE_PRECONDITION`
 */
function requireOwnProxy(app: string, compose: string, command: string, flags: string): void {
  if (!/^ {2}app-proxy:/m.test(compose)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${app} still runs behind the server's shared proxy, as OpsCrew 0.2.12 and older deployed it, so OpsCrew can't move its data into an encrypted volume yet. Nothing was changed on the server.`,
    {
      hint: `Deploy it once with this version first: run \`opscrew design --no-encrypt-data${flags}\`, then \`${command}\`, and merge the pull request it opens. Once that deploy has finished, turn encryption on again.`,
    },
  );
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
  const script = snapshotScript(plan);
  const scriptText = script.length === 0 ? "" : `${script.join("\n")}\n`;
  const enabled = plan.dataEncryption !== undefined;
  const rebuilt = enabled
    ? rebuiltDatabaseSentence(plan.deployment.postgresDataGenerations)
    : undefined;
  if (rebuilt !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${rebuilt} Nothing was changed on the server.`, {
      hint: `Remove \`dataEncryption\` from \`opscrew/plan.yaml\` (or run \`opscrew design --no-encrypt-data\`), then run \`${input.command}\` again.`,
    });
  }
  if (!enabled && !(input.hadDeployment && compose !== undefined)) return NOTHING;
  if (ownRun === undefined && !isCloudTarget(plan.target)) return NOTHING;
  const remote = ownRun?.session.remote ?? (await deployShell(deps, plan, input.services));
  if (remote === undefined) {
    if (!enabled) return NOTHING;
    if (input.planOnly === true) {
      follows(deps, input.later, {
        plan: "the host plans for encryption at rest",
        why: "The host plans for encryption at rest follow once the server exists: the run that creates it shows each and asks for its approval separately.",
      });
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
    const present = await maybeContainer(remote, app).catch((error: unknown) => {
      // A lost server may be what the infrastructure plan makes again.
      if (input.beforeInfrastructure === true) return "unknown";
      throw error;
    });
    /** Nothing of a container is left: what could still open one may be, after an earlier run. */
    const withoutContainer = async (): Promise<DataEncryptionStepResult> => {
      if (common.github === undefined || !(await keepsUnlockKey(deps))) return NOTHING;
      const { unlockKeyRemoved } = await removeUnlockAccess(deps, common);
      return {
        hostPlans: [unlockKeyRemoved],
        approvals: unlockKeyRemoved.approval === undefined ? [] : [unlockKeyRemoved.approval],
        applied: unlockKeyRemoved.applied,
      };
    };
    if (present === "unknown") return NOTHING;
    if (present === "absent") return withoutContainer();
    const { backing } = await inspectDataCrypt(remote, app, ROOT_IMAGE);
    const inventory = await inspectCryptMoveInventory(remote, app, "out", ROOT_IMAGE);
    // The config goes near the end of a move out, whose record goes last.
    if (!backing && inventory.marker?.direction !== "out") return withoutContainer();
    if (inventory.locked) {
      const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
      const unlock = `opscrew unlock${flags}`;
      if (input.planOnly === true) {
        follows(deps, input.later, {
          plan: "the plan that moves the app's data out of its encrypted volume",
          why: `The plan that moves the data of ${app} out of its encrypted volume follows once the volume is open: it is locked now. Run \`${unlock}\`, then this command again.`,
        });
        return NOTHING;
      }
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The encrypted volume of ${app} is locked, so OpsCrew can't move its data out to turn encryption off. Nothing was changed.`,
        { hint: `Run \`${unlock}\`, then \`${input.command}\` again.` },
      );
    }
    requireOneCopy({
      app,
      command: input.command,
      plain: await inspectCryptMoveInventory(remote, app, "in", ROOT_IMAGE),
      inside: inventory,
      turningOff: true,
    });
    const removed = await removeDataEncryption(deps, {
      ...common,
      previousBacking: backing ?? "file",
      items: inventory.items,
      snapshotsBytes: inventory.snapshotsBytes,
      anonymous: inventory.anonymous,
      interrupted: inventory.marker !== undefined,
      composeYaml: compose as string,
      snapshotScript: scriptText,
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
    if (plain.filled.length > 0 || plain.stale.length > 0 || plain.marker !== undefined) {
      if (plain.sharedProxy === true) {
        const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
        requireOwnProxy(app, compose, input.command, flags);
      }
      moveIn = { ...plain, composeYaml: compose, snapshotScript: scriptText };
    }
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
