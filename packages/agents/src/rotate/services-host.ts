/**
 * The Git host of a rotation on servers (`./server`): where its deploy secrets are, and what keeps
 * every deploy away while the services and the app have different values: the app's hold on each
 * server the rotation changes (ADR 0042, "one hold"), saying `rotation <hash>`: the one `rotate.sh`
 * takes, goes on under and ends there. Taken before the first secret changes, it stops every deploy
 * before that writes anything there (`./pipeline-hold`). A deploy reads its secrets when it starts,
 * so OpsCrew waits for those that run before it changes a secret, and again after: none that read
 * the old ones outlives the hold.
 *
 * On GitHub the repository variable `OPSCREW_DEPLOY_PAUSED` makes the workflow skip its deploy
 * besides; only the deploy of an image someone names by hand doesn't look at it.
 *
 * Where the user releases the app (`environment.runner: none`, feature 123), no Git host has a part:
 * the secrets are in the server's own store, and the hold stops `opscrew release`.
 */
import {
  durationText,
  errorMessage,
  HOLD_FILE,
  listText,
  type NamedRotation,
  namedHoldId,
  OpsCrewError,
  realSleep,
} from "@opscrew/core";
import {
  appDir,
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  deploySecretName,
  ROTATE_DROPPING,
  ROTATE_FINISHED,
  ROTATE_STATE,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  onOneServer,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { ServerBusyError } from "../benchmark/refusal";
import type { PhaseDeps } from "../context";
import { requireNoOtherPause, resumeDeploys, withDeploysPausedUntilDone } from "../move/deploys";
import { type MoveShell, moveShell } from "../move/shells";
import type { GitHubSetup } from "../provision/credentials";
import type { GitPlatformSetup } from "../provision/git-platform";
import { appSetUp, requireKnownValues, requireNewestValues } from "../provision/known-values";
import { deploySecretPlace, setSecretAt } from "../provision/secrets";
import type { ProvisionServices } from "../provision/types";
import {
  HeldByOtherError,
  type Holder,
  heldByNamed,
  releaseHold,
  takeHold,
} from "../shared/app-hold";
import { deployPauseOf, namedPauseHash, waitForDeploys } from "../shared/deploy-pause";
import { deployWaitMs } from "../shared/deploy-run";
import { continued, reasonOf } from "../shared/errors";
import { hostDeploy } from "../shared/host-deploy";
import { waitForRelease } from "../shared/release-lock";
import { serverWords } from "../shared/server-address";
import { pollUntil } from "../shared/wait";
import { requirePipelineStopsAtHold } from "./pipeline-hold";
import { platformHost, platformSecretsText } from "./platform-host";

/** The time between two looks at the host's deploys. */
const LOOK_MS = 10_000;

/** One run of a rotation, or of its undo, whose changes need the deploys kept away. */
export interface HeldRun {
  hash: string;
  /** `opscrew rotate <names> [flags]`. */
  again: string;
  flags: string;
  undo: boolean;
  /** An earlier run of it changed something. */
  began: boolean;
  /** The app's server finished: it runs on the new values, and the rotation only goes forward. */
  switched: boolean;
  /** The servers it changes, the app's own first. */
  servers: readonly MoveShell[];
  /** OpsCrew can't see the host's deploys: its approval said so. */
  unseen: boolean;
  /**
   * Called once no deploy can change the servers any more, before the first change: throws when one
   * changed what the rotation's plan was made from since it was read.
   */
  requireCurrent(): Promise<void>;
  /** Called when it stopped before any change and every hold this run took is gone again. */
  onUnchanged(): Promise<void>;
  /** It has no `--undo`. */
  forwardOnly?: true;
}

/** The Git host in a rotation's approval. */
export interface HostWords {
  /** `GitHub`, `GitLab`. */
  name: string;
  /** The step that keeps the deploys away, for the approval. */
  holds: string;
  /** The secrets `names` at the host, for the approval. */
  secretsText(names: readonly string[], environment: string | undefined): string;
  /** How a new value gets there. */
  upload: string;
  /** What storing them changes besides, for the approval. */
  notes: readonly string[];
}

/** What a rotation on servers needs of the repository's Git host. */
export interface ServicesHost extends HostWords {
  /** The deploys after a stop: "the app's deploys stay paused (…)". */
  stays: string;
  /** Refuses while something else keeps the deploys away; `own` is the hash of a rotation that began. */
  requireFree(own: string | undefined, again: string, flags: string): Promise<void>;
  /** Refuses when the host may have newer values of the app than this computer. */
  requireNewest(again: string, names: readonly string[]): Promise<void>;
  /** Called once before the first {@link store}. */
  limit(): Promise<void>;
  /** Stores a deploy secret by its unprefixed name, audited by name. */
  store(name: string, value: string): Promise<void>;
  /** After the secrets changed: returns once no deploy runs that may have read the old ones. */
  settled(run: HeldRun): Promise<void>;
  /** Runs `window` with the deploys kept away until the rotation or its undo is run to its end. */
  whileHeld(run: HeldRun, window: () => Promise<void>): Promise<void>;
}

/** A rotation's repository: GitHub's, or another Git host's. */
export interface RotationRepository {
  github?: Pick<GitHubSetup, "api" | "owner" | "repo">;
  platform?: GitPlatformSetup;
}

type Waits = Pick<ProvisionServices, "sleep" | "now">;

/** What the hold does, in the approval. */
const HELD_WORDS = `The app is held on each server this changes (${HOLD_FILE} in its folder), so a deploy that starts meanwhile stops there and says why. Each server's hold ends with its last step.`;

/** GitHub, in the approval. */
export const GITHUB_WORDS: HostWords = {
  name: "GitHub",
  holds: `Deploys are paused in GitHub (the repository variable ${DEPLOY_PAUSED_VARIABLE}) until the end, once no deploy runs. ${HELD_WORDS}`,
  secretsText: (names, environment) =>
    `GitHub's secret${names.length === 1 ? "" : "s"} ${listText(names)}${environment === undefined ? "" : ` (in the GitHub environment ${environment})`}`,
  upload: "encrypted on this computer before upload",
  notes: [],
};

/** The Git host of `plan`'s rotation. */
export async function servicesHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  { github, platform }: RotationRepository,
  waits: Waits,
): Promise<ServicesHost> {
  if (releasedByUser(plan)) return releasedHost(deps, plan, waits);
  if (platform !== undefined) return heldHost(deps, plan, platform, waits);
  if (github === undefined) throw new Error("A rotation on servers needs the repository's host.");
  const idle = (run: HeldRun, outcome: string) =>
    waitForGitHub(deps, plan, github, waits, run, outcome);
  return {
    ...GITHUB_WORDS,
    stays: `the app's deploys stay paused (${DEPLOY_PAUSED_VARIABLE})`,
    requireFree: (own, again, flags) =>
      requireNoOtherPause(deps, github, plan, { own, again, flags }),
    requireNewest: async (again) => {
      await requireNewestValues(deps, plan, github, { again });
    },
    limit: async () => {},
    store: (name, value) =>
      setSecretAt(deps, github, deploySecretPlace(plan, name), value, undefined, {
        fromServer: true,
      }),
    settled: (run) =>
      idle(run, "this run changed no server: it may have read the secrets from before."),
    whileHeld: async (run, window) => {
      let unchanged = false;
      const ready = () =>
        holdServers(
          deps,
          plan,
          {
            ...run,
            onUnchanged: async () => {
              unchanged = true;
            },
          },
          async () => {
            // One with a named image may have started before the hold, whatever the pause says.
            await idle(run, "nothing was changed on the servers.");
            await run.requireCurrent();
          },
        );
      try {
        await withDeploysPausedUntilDone(
          deps,
          github,
          plan,
          waits,
          { command: commandOf(run), hash: run.hash, ready },
          window,
        );
      } catch (error) {
        // Its own pause is gone again, so it may be planned anew; one that stayed is its alone.
        const paused = () => deployPauseOf(github, plan).catch(() => "unknown");
        if (unchanged && (await paused()) === undefined) await run.onUnchanged();
        throw error;
      }
    },
  };
}

/** The commands that end `run`'s hold: the rotation's, and its undo where it has one. */
const endsWith = ({ again, forwardOnly }: HeldRun): string =>
  forwardOnly === true ? `\`${again}\`` : `\`${again}\` or \`${again} --undo\``;

const commandOf = (run: HeldRun): string => `${run.again}${run.undo ? " --undo" : ""}`;

/** Waits until no deploy of `plan` runs on GitHub; `outcome` says what is true when one still does. */
function waitForGitHub(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: NonNullable<RotationRepository["github"]>,
  waits: Waits,
  run: HeldRun,
  outcome: string,
): Promise<void> {
  return waitForDeploys(deps, github, plan, waits, {
    outcome,
    hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions), then run \`${commandOf(run)}\` again.`,
  });
}

/**
 * Waits until no deploy of `plan` is queued or runs at its Git host, which isn't GitHub; `stopped`
 * says what is true when one still does.
 */
async function waitForHostDeploys(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  waits: Waits,
  run: HeldRun,
  stopped: string,
): Promise<void> {
  const name = setup.platform.displayName;
  const sleep = waits.sleep ?? realSleep;
  let last: string | undefined;
  const done = await pollUntil(
    async () => {
      const { running, unseen } = await hostDeploy(deps, plan, setup);
      if (running === undefined && (unseen === undefined || run.unseen)) return true;
      if (last === undefined) {
        deps.reporter.step(`Waiting for the running deploy of ${plan.app.name} to end`);
      }
      last = running ?? unseen ?? "";
      return undefined;
    },
    {
      timeoutMs: deployWaitMs(plan),
      intervalMs: LOOK_MS,
      sleep,
      ...(waits.now === undefined ? {} : { now: waits.now }),
    },
  );
  if (done) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew waited ${durationText(deployWaitMs(plan))} for the deploys of ${plan.app.name} on ${name} to end, and one may still run (${last}). ${stopped}`,
    { hint: `Let it end, or cancel it there, then run \`${commandOf(run)}\` again.` },
  );
}

/** A host without a pause of its own: only the app's hold on its servers keeps the deploys away. */
async function heldHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  waits: Waits,
): Promise<ServicesHost> {
  const sleep = waits.sleep ?? realSleep;
  const host = await platformHost(deps, plan, setup, sleep);
  const { name } = host;
  const idle = (run: HeldRun, stopped: string) =>
    waitForHostDeploys(deps, plan, setup, waits, run, stopped);

  return {
    name,
    holds: `OpsCrew waits until no deploy runs. ${HELD_WORDS}`,
    stays: `deploys stop at the app's hold on its servers (${HOLD_FILE})`,
    secretsText: (names) => platformSecretsText(host, names),
    upload: "sent over HTTPS",
    notes: secretsOnServer(plan) ? [] : host.notes,
    requireFree: async (own, again, flags) => {
      if (own === undefined)
        await requirePipelineStopsAtHold(deps, plan, { host: name, again, flags });
    },
    requireNewest: async (again, names) => {
      if (secretsOnServer(plan)) return;
      await requireKnownValues(deps, plan, {
        again,
        host: name,
        writes: names.map((one) => deploySecretName(plan, one)),
        there: () => appSetUp(plan, { gitPlatform: setup }),
      });
    },
    limit: () => host.limit(),
    store: async (secret, value) => {
      if (deploySecretPlace(plan, secret).on === "server") {
        throw new Error(`The app's server keeps ${secret}: it never goes to the Git host.`);
      }
      await host.store(deploySecretName(plan, secret), value);
    },
    settled: async (run) => {
      // One that read the old secrets may not be listed yet.
      await sleep(LOOK_MS);
      await idle(run, "It may have read the secrets from before, so this run changed no server.");
    },
    whileHeld: async (run, window) => {
      const unchanged = "Nothing was changed.";
      await idle(run, unchanged).catch(async (error: unknown) => {
        await run.onUnchanged();
        throw error;
      });
      await holdServers(deps, plan, run, async () => {
        // One that started just before the hold may not be listed yet.
        await sleep(LOOK_MS);
        await idle(run, unchanged);
        await run.requireCurrent();
      });
      await window();
    },
  };
}

/** What the hold does where the user releases the app, in the approval. */
const RELEASE_HELD = `OpsCrew waits until no release runs, then holds the app on its server (${HOLD_FILE} in its folder) until the end: a release that starts meanwhile stops there, changes nothing and says why.`;

/** What is so when a release that began before the hold doesn't end. */
const MAY_HAVE_READ =
  "It may have read the secrets from before, so this run changed no service and no app.";

/** Waits for a release on the app's server, which is the first of `run`'s. */
async function waitForOwnRelease(
  deps: PhaseDeps,
  plan: DeployPlan,
  waits: Waits,
  run: HeldRun,
  outcome: string,
): Promise<void> {
  const [app] = run.servers;
  if (app === undefined) return;
  await waitForRelease(deps, plan, app.remote, waits, { outcome, again: commandOf(run) });
}

/** No host: the secrets are in the store on the app's server, whose one approval covers them too. */
function releasedHost(deps: PhaseDeps, plan: DeployPlan, waits: Waits): ServicesHost {
  const idle = (run: HeldRun, outcome: string) =>
    waitForOwnRelease(deps, plan, waits, run, outcome);
  return {
    name: "its deploy secrets",
    holds: RELEASE_HELD,
    stays: `releases stop at the app's hold on its server (${HOLD_FILE})`,
    secretsText: () => {
      throw new Error("No Git host keeps this app's deploy secrets.");
    },
    upload: "",
    notes: [],
    requireFree: async () => {},
    requireNewest: async () => {},
    limit: async () => {},
    store: async (name) => {
      throw new Error(`The app's server keeps ${name}: no Git host does.`);
    },
    settled: (run) => idle(run, MAY_HAVE_READ),
    whileHeld: async (run, window) => {
      const unchanged = "Nothing was changed.";
      await idle(run, unchanged).catch(async (error: unknown) => {
        await run.onUnchanged();
        throw error;
      });
      await holdServers(deps, plan, run, async () => {
        // One that looked at the hold just before it was taken.
        await idle(run, unchanged);
        await run.requireCurrent();
      });
      await window();
    },
  };
}

/**
 * Before the approval of a rotation under {@link withDeploysHeld}: refuses while something else
 * pauses the deploys (GitHub), or a pipeline that doesn't stop at the hold (any other host), and
 * answers why OpsCrew can't see the host's deploys, for the approval.
 */
export async function lookAtDeploys(
  deps: PhaseDeps,
  plan: DeployPlan,
  { github, platform }: RotationRepository,
  { name, again, flags }: Pick<NamedRun, "name" | "again" | "flags">,
): Promise<string | undefined> {
  if (releasedByUser(plan)) return undefined;
  if (platform !== undefined) {
    const host = platform.platform.displayName;
    await requirePipelineStopsAtHold(deps, plan, { host, again, flags });
    return (await hostDeploy(deps, plan, platform)).unseen;
  }
  if (github !== undefined) {
    const own = namedPauseHash(name, deps.paths.environment, plan.app.name);
    await requireNoOtherPause(deps, github, plan, { own, again, flags });
  }
  return undefined;
}

/**
 * What {@link withDeploysHeld} does with the deploys, for the approval; `app`: it holds the app on
 * its server (a Portainer, whose deploy is a webhook, has none).
 */
export function heldDeploysText(
  plan: DeployPlan,
  { platform }: RotationRepository,
  app = true,
): string {
  if (releasedByUser(plan)) return RELEASE_HELD;
  if (platform !== undefined) {
    return `OpsCrew waits until no deploy runs, then holds the app on its server (${HOLD_FILE} in its folder) until the end: a deploy that starts meanwhile stops there, changes nothing and says why.`;
  }
  const paused = `Deploys are paused in GitHub (the repository variable ${DEPLOY_PAUSED_VARIABLE}) until the end, and nothing changes before no deploy runs.`;
  return app
    ? `${paused} The app is also held on its server (${HOLD_FILE} in its folder), so a deploy started by hand with an image stops there and says why.`
    : paused;
}

/** What an earlier run of a rotation with a name left behind: the app's hold, GitHub's pause or both. */
export interface LeftHold {
  /** The run that left each of them; `undefined` for one that doesn't say. */
  runs: (string | undefined)[];
  /** How to end them by hand, in the middle of a sentence. */
  byHand: string;
  end(): Promise<void>;
}

/** What keeps the deploys of `plan` away since an earlier run of the rotation `name` (read-only). */
export async function leftHold(
  deps: PhaseDeps,
  plan: DeployPlan,
  { github }: RotationRepository,
  { name, again }: Pick<NamedRun, "name" | "again">,
  app: MoveShell | undefined,
): Promise<LeftHold | undefined> {
  const hold = app === undefined ? undefined : await heldByNamed(app, plan, name, again);
  const pause = github === undefined ? undefined : await deployPauseOf(github, plan);
  const paused =
    pause?.reason === "rotation" &&
    pause.hash === namedPauseHash(name, deps.paths.environment, plan.app.name)
      ? pause
      : undefined;
  if (hold === undefined && paused === undefined) return undefined;
  const key = checkEnvironmentKey(plan);
  return {
    runs: [...(hold === undefined ? [] : [hold.run]), ...(paused ? [paused.run] : [])],
    byHand: listText([
      ...(hold !== undefined ? [`delete ${HOLD_FILE} in the app's folder on its server`] : []),
      ...(paused ? [`remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE}`] : []),
    ]),
    end: async () => {
      if (app !== undefined && hold !== undefined) {
        const what = namedHoldId(name, hold.run);
        await releaseHold(deps, app, plan, { by: "rotation", what, again });
      }
      if (paused && github !== undefined) await resumeDeploys(deps, github, plan, "rotation");
    },
  };
}

/**
 * Ends what an earlier run of the rotation `name` left, for an environment that has no such
 * credential any more: nothing else would end it. Answers that it did, as a sentence.
 */
export async function endLeftHold(
  deps: PhaseDeps,
  plan: DeployPlan,
  at: RotationRepository,
  run: Pick<NamedRun, "name" | "again">,
  services: Pick<ProvisionServices, "remote">,
): Promise<string | undefined> {
  if (at.github === undefined && at.platform === undefined && !releasedByUser(plan)) {
    return undefined;
  }
  // Without a server this computer knows, only GitHub's pause can be left.
  const app = onOneServer(plan.target.provider)
    ? await moveShell(deps, plan, services, APP_SERVER).catch(() => undefined)
    : undefined;
  const left = await leftHold(deps, plan, at, run, app);
  if (left === undefined) return undefined;
  await left.end();
  return "An earlier run of this rotation still kept the app's deploys away. OpsCrew ended that, and changed nothing else.";
}

/**
 * {@link endLeftHold} for the refusal of a credential the environment hasn't: what OpsCrew did or
 * didn't change. A server that doesn't answer never hides why the credential can't be rotated.
 */
export async function leftHoldEnded(...args: Parameters<typeof endLeftHold>): Promise<string> {
  try {
    return (await endLeftHold(...args)) ?? "Nothing was changed.";
  } catch (error) {
    const reason = errorMessage(error).replace(/\.$/, "");
    return `Nothing was changed. If an earlier run of this rotation stopped, run this command again later to end its hold on the app's deploys; OpsCrew could not look for one now: ${reason}.`;
  }
}

/** A rotation of what the deploys read at the Git host, and no server's values. */
export interface NamedRun {
  /** The credential, which its hold says ({@link NAMED_ROTATIONS}). */
  name: NamedRotation;
  /** This run's id, where only the computer that began may go on: its hold and its pause say it. */
  id?: string;
  /** `opscrew rotate <name> [flags]`. */
  again: string;
  flags: string;
  /** The app's server, whose hold a deploy looks at first; on GitHub none for a Portainer. */
  app: MoveShell | undefined;
  /** OpsCrew can't see the host's deploys: its approval said so. */
  unseen: boolean;
  /** Called right before the first pause or hold; what it throws stops the run there. */
  begins?(): Promise<void>;
  /** Called when it stopped before `window`, and everything this run took is gone again. */
  onUnchanged?(): Promise<void>;
}

/**
 * Runs `window` with the deploys of `plan` kept away by the app's hold on its server, and on GitHub
 * by the repository's variable besides. None runs when it begins, and none that read the old
 * secrets is left when it ends. When `window` fails both stay, and the same command goes on.
 */
export async function withDeploysHeld(
  deps: PhaseDeps,
  plan: DeployPlan,
  at: RotationRepository,
  waits: Waits,
  input: NamedRun,
  window: () => Promise<void>,
): Promise<void> {
  const { name, id, again, flags, app, unseen } = input;
  const what = namedHoldId(name, id);
  const { github, platform } = at;
  const begins = async () => input.begins?.();
  const onUnchanged = async () => input.onUnchanged?.();
  const run: HeldRun = {
    hash: what,
    again,
    flags,
    undo: false,
    forwardOnly: true,
    began: false,
    // Nothing on the server tells how far it got: the same command always goes on.
    switched: true,
    servers: app === undefined ? [] : [app],
    unseen,
    requireCurrent: async () => {},
    onUnchanged,
  };
  const release = async () => {
    if (app !== undefined) await releaseHold(deps, app, plan, { by: "rotation", what, again });
  };
  /** `window`, then `settled`, a wait for the deploys that may have read the old secrets. */
  const held = async (kept: string, settled: () => Promise<void>) => {
    try {
      await window();
    } catch (error) {
      throw continued(error, { said: kept, fallback: "", next: `Then run \`${again}\` again.` });
    }
    await settled();
    await release();
  };

  if (releasedByUser(plan)) {
    const idle = (outcome: string) => waitForOwnRelease(deps, plan, waits, run, outcome);
    await idle("Nothing was changed.");
    await begins();
    // One that looked at the hold just before it was taken.
    await holdServers(deps, plan, run, () => idle("Nothing was changed."));
    const kept = `The app stays held (${HOLD_FILE} in its folder), so releases stop there until \`${again}\` finishes.`;
    return held(kept, () => idle(`It may have read the old secrets. ${kept}`));
  }

  if (platform !== undefined) {
    const sleep = waits.sleep ?? realSleep;
    const idle = (stopped: string) => waitForHostDeploys(deps, plan, platform, waits, run, stopped);
    // One that started just before may not be listed yet.
    const idleAfterLook = async (stopped: string) => {
      await sleep(LOOK_MS);
      await idle(stopped);
    };
    await idle("Nothing was changed.");
    await begins();
    await holdServers(deps, plan, run, () => idleAfterLook("Nothing was changed."));
    const kept = `The app stays held (${HOLD_FILE} in its folder), so deploys stop there until \`${again}\` finishes.`;
    return held(kept, () => idleAfterLook(`It may have read the old secrets. ${kept}`));
  }

  if (github === undefined) throw new Error("This rotation needs the repository's host.");
  const idle = (outcome: string) => waitForGitHub(deps, plan, github, waits, run, outcome);
  const kept = `The app's deploys stay paused (${DEPLOY_PAUSED_VARIABLE}) until \`${again}\` finishes.${app === undefined ? "" : ` So does the app's hold on its server (${HOLD_FILE} in its folder).`}`;
  // Whether this run's hold may be there, or its window has begun.
  let took = false;
  const ready = async () => {
    took = true;
    const gone = async () => {
      took = false;
    };
    // One with a named image may have started before the hold, whatever the pause says.
    await holdServers(deps, plan, { ...run, onUnchanged: gone }, () =>
      idle("nothing was changed."),
    );
  };
  await begins();
  try {
    await withDeploysPausedUntilDone(
      deps,
      github,
      plan,
      waits,
      {
        command: again,
        hash: namedPauseHash(name, deps.paths.environment, plan.app.name),
        ...(id === undefined ? {} : { run: id }),
        ...(app === undefined ? {} : { ready }),
      },
      () => {
        took = true;
        return held(kept, () => idle(`it may have read the old secrets. ${kept}`));
      },
    );
  } catch (error) {
    const paused = () => deployPauseOf(github, plan).catch(() => "unknown");
    if (!took && (await paused()) === undefined) await onUnchanged();
    throw error;
  }
}

/**
 * Takes the rotation's hold on each of its servers, then runs `ready`. When either fails, the holds
 * this run took go again, so that nothing is left changed; one an earlier run left stays, and so
 * does one on a server that doesn't answer, both with the command that ends it.
 */
async function holdServers(
  deps: PhaseDeps,
  plan: DeployPlan,
  run: HeldRun,
  ready: () => Promise<void>,
): Promise<void> {
  const { hash, again, flags, undo } = run;
  const holder: Holder = { by: "rotation", what: hash, again: commandOf(run) };
  const mine: MoveShell[] = [];
  let earlier = false;
  let { switched } = run;
  deps.reporter.step(`Holding ${plan.app.name}, so no deploy changes it meanwhile`);
  try {
    for (const shell of run.servers) {
      // Until it answers: one that fails halfway may hold already.
      mine.push(shell);
      const refuseNew = refusalOf({ ...run, switched }, shell.name);
      const taken = await takeHold(deps, shell, plan, holder, {
        since: "",
        flags,
        ...(refuseNew === undefined ? {} : { refuseNew }),
      }).catch((error: unknown) => {
        // Nothing was taken there.
        if (error instanceof HeldByOtherError || error instanceof ServerBusyError) mine.pop();
        throw error;
      });
      if (taken === "ours") {
        mine.pop();
        earlier = true;
      } else {
        await deps.audit.append({
          kind: "remote-exec",
          actor: "opscrew",
          action: "hold the app for a credential rotation",
          target: `${deps.paths.environment} server ${shell.name}`,
          decision: "approved",
          detail: `rotation ${hash}`,
        });
      }
      // It may have got further there than this computer noted: the other servers then only follow.
      if (shell.name === APP_SERVER && run.began && !undo && !switched && run.servers.length > 1) {
        switched = await onlyForward(shell, plan, run);
      }
    }
    await ready();
  } catch (error) {
    const left: string[] = [];
    for (const shell of mine.reverse()) {
      await releaseHold(deps, shell, plan, holder).catch((failure: unknown) => {
        left.push(`${serverWords(shell.name)} (${reasonOf(failure)})`);
      });
    }
    if (left.length === 0 && !earlier) {
      await run.onUnchanged();
      throw error;
    }
    throw continued(error, {
      said:
        left.length === 0
          ? `The hold an earlier run of this rotation left stays, so deploys stop until ${endsWith(run)} finishes.`
          : `OpsCrew could not end its hold of the app on ${listText(left)}. Nothing else was changed, and if the hold is there, deploys stop until ${endsWith(run)} finishes.`,
      fallback: "",
      next: run.forwardOnly
        ? `Then run \`${again}\` to go on.`
        : `Then run \`${again}\` to go on, or \`${again} --undo\` to end the rotation with the old values.`,
    });
  }
}

/** The sh test, in the app's folder, of whether the rotation `hash` can no longer be undone there. */
const forwardTest = (hash: string): string =>
  `grep -qsx ${hash} ${ROTATE_DROPPING} ${ROTATE_FINISHED}`;

/** Whether the app's server began to drop the old values, or finished: the rotation only goes forward. */
async function onlyForward(shell: MoveShell, plan: DeployPlan, run: HeldRun): Promise<boolean> {
  const read = await shell.remote.run("sh -s", {
    input: `# opscrew: read how far the rotation got\ncd ${appDir(plan)}\nif ${forwardTest(run.hash)}; then echo forward; fi\n`,
    timeoutMs: 60_000,
  });
  if (read.exitCode === 0 && read.timedOut !== true) return read.stdout.trim() === "forward";
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `Could not read on ${serverWords(shell.name)} how far the rotation got`,
    { hint: `Check that the server answers, then run \`${commandOf(run)}\` again.` },
  );
}

/** What stops a hold on `server`: the rotation is past the point where `run` may go on there. */
function refusalOf(
  { hash, again, undo, switched }: HeldRun,
  server: string,
): NonNullable<Parameters<typeof takeHold>[4]["refuseNew"]> | undefined {
  const where = serverWords(server);
  if (undo) {
    if (server !== APP_SERVER) return undefined;
    // Asked before the first secret changes, also when an earlier run's hold is still there.
    return {
      test: forwardTest(hash),
      message: `This rotation dropped old values on ${where} or began to, so it can't be undone. Nothing was changed.`,
      hint: `It only goes forward: run \`${again}\` to finish it.`,
      kept: true,
    };
  }
  // Every deploy since then had the new secrets, and going on is the only way left.
  if (switched) return undefined;
  const began = `grep -qs '^${hash} ' ${ROTATE_STATE}`;
  return {
    test: server === APP_SERVER ? `${began} && ! ${forwardTest(hash)}` : began,
    message: `This rotation's hold on ${where} (${HOLD_FILE} in the app's folder) is gone, so a deploy may have changed the app since the rotation stopped. Nothing more was changed.`,
    hint: `Put the old values back with \`${again} --undo\`, then rotate again.`,
  };
}
