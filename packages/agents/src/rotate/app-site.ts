/**
 * `opscrew rotate app…` for a server-less site, on Cloudflare or GitHub Pages (025 plan.md 6.,
 * US4): the site reads each of the app's values from its own GitHub secret (`OPSCREW_ENV_<NAME>`)
 * when its workflow deploys, so the new values replace those secrets and a deploy, started and
 * followed to its end, gives them to the site. One plan approved by its hash (`remote-exec`, as
 * `keys.ts`: never granted by `--yes`), with the app's name typed when users are logged out
 * (`./app-values`); the old and new values
 * stay in the environment's unfinished rotation (`./values-pending`, target `site`) until the
 * deploy passed, so running the command again goes on with the same values and `--undo` puts the
 * old ones back with a deploy. The site's workflow reads the previous values a rotation keeps
 * (`APP_PREVIOUS_KEYS`) from their own secrets too, left out while a secret is empty or unset. No
 * value is shown, logged or audited.
 *
 * A native LinuxGSM game's RCON password takes the same path (feature 091): its deploy gives it to
 * the game's agent from a secret of its own (`GAME_RCON_PASSWORD_SECRET`), and the agent writes it
 * into the game's config; there is no app to switch on the server. It alone rotates outside GitHub
 * too (#637): the secret is stored through the repository's Git host, and its pipeline started, not
 * followed.
 */
import { posix } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  deploySecretName,
  deploySecretNamesFor,
  GAME_RCON_PASSWORD_SECRET,
  nativeRconVariable,
  PIPELINES,
  siteEnvSecret,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  isServerlessTarget,
  linuxGsmOf,
  linuxGsmRconGame,
  linuxGsmRconToken,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { type RunningReads, runningInputs } from "../promote/running";
import { type GitPlatformSetup, warnIfUnmaskedSecret } from "../provision/git-platform";
import { moveInProgress, requireNoCloudflareMove } from "../provision/guard";
import { requireNewestValues } from "../provision/known-values";
import { platformEnvironmentName, platformSecretsScope } from "../provision/platform-environment";
import {
  deploySecretPlace,
  forgetSecretAt,
  type SecretPlace,
  setSecretAt,
} from "../provision/secrets";
import {
  type ApprovedStoreWrite,
  approveServerSecrets,
  requireMovedBack,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import type { ProvisionServices } from "../provision/types";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { registerAppSecrets } from "../shared/app-secrets";
import { requestApproval } from "../shared/approvals";
import { type DispatchRepository, followDeploy } from "../shared/deploy-run";
import { continued } from "../shared/errors";
import type { DatedRepository } from "../shared/secret-dates";
import { startPipeline } from "../shared/start-run";
import {
  type AppValues,
  appConsequence,
  appFingerprints,
  appSecretLines,
  appSecretNames,
  isAppName,
  newAppValues,
} from "./app-values";
import { type DeployReads, requireDeploysGo } from "./deploys";
import { undoHash } from "./plan";
import { assertValuesCurrent } from "./record";
import { completePendingRotation } from "./values";
import {
  beganElsewhere,
  dropPendingRotation,
  forgetPlannedRotation,
  keepPendingRotation,
  nothingToUndo,
  type PendingRotation,
  type RotationValues,
  readPendingRotation,
  rotateCommand,
  sameNames,
  unfinishedRotation,
} from "./values-pending";

/** What a site's rotation reaches: the repository's secrets and its deploy workflow. */
export interface SiteRotationOptions {
  github: DispatchRepository & {
    api: Pick<
      GitHubClient,
      | "setActionsSecret"
      | "setEnvironmentSecret"
      | "deleteActionsSecret"
      | "dispatchWorkflow"
      | "waitForWorkflowRun"
    > &
      DatedRepository["api"] &
      DeployReads &
      RunningReads;
  };
  /** Cloudflare's API, which says what a promoted site runs (default: `CLOUDFLARE_API_TOKEN`'s). */
  services?: Pick<ProvisionServices, "sharedCloudflare">;
  /** `--undo`: puts the old values of the unfinished rotation back instead. */
  undo?: boolean;
  /** What reaches the app's server, for a plan that keeps its deploy secrets there (122). */
  store?: ServerSecretsServices;
}

/** Outside GitHub, where only a native game's RCON password rotates (#637). */
export interface PlatformRconOptions {
  /** The repository's Git host, as `setupGitPlatform` found it. */
  platform: GitPlatformSetup;
  /** `--undo`, as in {@link SiteRotationOptions}. */
  undo?: boolean;
  /** As in {@link SiteRotationOptions}. */
  store?: ServerSecretsServices;
}

/** A finished rotation, or its undo. */
export interface SiteRotation {
  /** The hash its plan (or its undo) was approved by. */
  hash: string;
  /** The recovery copy, refreshed: its files for the caller's pull request. */
  copy: RefreshRecoveryResult;
}

/** A variable of the app and the GitHub secret the deploy workflow reads it from. */
interface SiteSecret extends SecretPlace {
  variable: string;
}

/** What a new RCON password needs, as a native game reads its config only at its start. */
const RCON_RESTART =
  " Restart the game to use it: until then its RCON controls answer restart-needed.";

/** The same with `console: rcon` (#600) or a LinuxGSM RCON dialect (#634), where some games write their config themselves. */
function rconRestart(plan: DeployPlan): string {
  const agent = gameServerAgentOf(plan);
  if (agent?.console !== "rcon" && agent?.rcon?.dialect === undefined) return RCON_RESTART;
  const isControls = agent?.console !== "rcon";
  return linuxGsmRconGame(linuxGsmOf(plan)?.serverScript)?.whenStopped === true
    ? ` The agent writes it only while the game is stopped: stop the game, wait half a minute and start it again. Until then ${isControls ? "its RCON controls" : "console commands"} answer restart-needed.`
    : ` Restart the game to use it: until then ${isControls ? "its RCON controls" : "console commands"} answer restart-needed.`;
}

/**
 * True when `names` ask for a native game's RCON password alone, which
 * {@link rotateSiteAppSecrets} rotates: by its own name, or as `app` when it is the only secret
 * OpsCrew generated for the game.
 */
export function rotatesNativeRcon(plan: DeployPlan, names: readonly string[]): boolean {
  const variable = nativeRconVariable(plan);
  if (variable === undefined || linuxGsmRconToken(plan) || names.length === 0) return false;
  const alone = plan.app.env.every((v) => v.source !== "generated" || v.name === variable);
  return names.every((name) => name === `app:${variable}` || (name === "app" && alone));
}

/** What the rotation's messages say of what gets the values: a site, or a game's agent. */
interface Words {
  /** What the values are for, as "the site's GitHub secrets". */
  owner: string;
  /** What the deploy does with them, after "which". */
  deploys: string;
  /** What is not true yet while the deploy waits for a reviewer, or a pause skipped it. */
  waits: string;
  /** What a finished deploy means, new values and old. */
  after: string;
  undone: string;
}

const SITE_WORDS: Words = {
  owner: "the site",
  deploys: "deploys the site with them",
  waits: "the site does not run on the values yet",
  after: "the site runs on the new values",
  undone: "the site runs on them again",
};

const RCON_WORDS: Words = {
  owner: "the game's agent",
  deploys: "gives the game's agent the password",
  waits: "the game's agent does not have the password yet",
  after: "the game's agent writes the new password into the game's config",
  undone: "the game's agent has them again",
};

/**
 * The repository secret of each variable of `values` (`OPSCREW_ENV_<NAME>`, with the environment's
 * prefix).
 * @throws OpsCrewError `PHASE_PRECONDITION` when the site's workflow does not read them: a
 * promoted environment deploys the build of another, which holds its values.
 */
function siteSecrets(plan: DeployPlan, values: AppValues, environment: string): SiteSecret[] {
  const read = new Set(deploySecretNamesFor(plan));
  const variables = Object.keys(values);
  if (!isServerlessTarget(plan.target)) {
    return variables.map((variable) => ({
      variable,
      ...deploySecretPlace(plan, GAME_RCON_PASSWORD_SECRET),
    }));
  }
  if (variables.every((variable) => read.has(siteEnvSecret(variable)))) {
    return variables.map((variable) => ({
      variable,
      name: deploySecretName(plan, siteEnvSecret(variable)),
    }));
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${environment} environment deploys the site built for the environment it is promoted from, which holds the app's values, so its own secrets change nothing. Nothing was changed.`,
    { hint: "Rotate the app's secrets in the environment the site is built in." },
  );
}

/** The SHA-256 the rotation's approval is bound to: where, which secrets, the values' fingerprints. */
function siteHash(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  values: AppValues,
  secrets: readonly string[],
): string {
  return sha256Hex(
    canonicalJson({
      rotation: "app",
      target: isServerlessTarget(plan.target) ? "site" : "game",
      environment: deps.paths.environment,
      app: plan.app.name,
      secrets,
      workflow: plan.cicd.workflowPath,
      branch: plan.cicd.branch,
      values: appFingerprints(values),
    }),
  );
}

/**
 * Each of `secrets` set to `values`' `side`, as a repository secret, or deleted where that side is
 * empty (a previous value not kept, or dropped); audited by name only.
 */
async function setSecrets(
  deps: PhaseDeps,
  github: SiteRotationOptions["github"],
  values: AppValues,
  secrets: readonly SiteSecret[],
  side: "old" | "new",
): Promise<void> {
  const { api, owner, repo } = github;
  for (const { variable, ...place } of secrets) {
    const { name } = place;
    const value = values[variable]?.[side];
    if (value === undefined) throw new Error(`The rotation has no value of ${variable}.`);
    if (value !== "") {
      await setSecretAt(deps, github, place, value);
      continue;
    }
    await api.deleteActionsSecret(owner, repo, name);
    await forgetSecretAt(deps, place);
    await deps.audit.append({
      kind: "secret-set",
      actor: "opscrew",
      action: `delete secret ${name}`,
      target: `${owner}/${repo}`,
      decision: "approved",
    });
  }
}

/** The deploy workflow, started on its branch and followed to a deploy. */
async function deploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: SiteRotationOptions["github"],
  input: { again: string; hash: string; words: Words; inputs: Record<string, string> },
): Promise<void> {
  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const branch = workflowBranch(plan, github.defaultBranch);
  deps.reporter.step(`Starting ${workflowFile} on ${branch}, which ${input.words.deploys}`);
  const run = await followDeploy(deps, plan, github, {
    workflowFile,
    ref: branch,
    inputs: input.inputs,
    target: deps.paths.environment,
    command: input.again,
    detail: `${workflowFile} on ${branch}: the deploy of the app's rotated secrets (rotation ${input.hash})`,
    waits: input.words.waits,
  });
  if (run.status === "deployed") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${deps.paths.environment}'s deploy run waits in GitHub for a required reviewer (${run.runUrl}), so ${input.words.waits}.`,
    { hint: "Approve the run in GitHub and let it finish." },
  );
}

/** Where the rotation's secrets are and its deploy runs: GitHub, or another Git host. */
interface RotationHost {
  name: string;
  /** The place of the secrets in messages, as in "the game's GitHub secrets". */
  place: string;
  /** Refuses what must not go on; answers the inputs of the deploy. */
  ready(input: { again: string; command: string; began: boolean }): Promise<Record<string, string>>;
  /** The branch the deploy runs on. */
  branch: string;
  /** The secrets, as the approval names them. */
  secretsText: string;
  /** What storing them changes besides, for the approval. */
  notes: readonly string[];
  /** What happens to the deploy, after its name: with "so" or ":" after it. */
  deploys: string;
  /** Asks for what storing them needs approved besides the rotation, before anything changes. */
  approve?(side: "old" | "new", command: string): Promise<void>;
  set(side: "old" | "new"): Promise<void>;
  deploy(input: Parameters<typeof deploy>[3]): Promise<void>;
}

function githubHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: SiteRotationOptions,
  values: AppValues,
  secrets: readonly SiteSecret[],
): RotationHost {
  const { github } = options;
  const inEnvironment = secrets[0]?.environment;
  return {
    name: "GitHub",
    place: "GitHub secrets",
    ready: async ({ again, command, began }) => {
      await requireDeploysGo(deps, plan, github, command);
      // One that began wrote some of them itself, and goes on with the values it kept.
      if (!began) await requireNewestValues(deps, plan, github, { again, writes: secrets });
      // What the deploy puts live, before anything is kept, asked or changed.
      return runningInputs(deps, plan, github, options.services ?? {}, {
        unchanged: "Nothing was changed.",
        again: command,
      });
    },
    branch: workflowBranch(plan, github.defaultBranch),
    secretsText: `${github.owner}/${github.repo}'s ${inEnvironment === undefined ? "repository secret" : "secret"}${secrets.length === 1 ? "" : "s"} ${listText(secrets.map((secret) => secret.name))}${inEnvironment === undefined ? "" : ` in the GitHub environment ${inEnvironment}`}`,
    notes: [],
    deploys: "is started and followed to its end",
    set: (side) => setSecrets(deps, github, values, secrets, side),
    deploy: (input) => deploy(deps, plan, github, input),
  };
}

/** The Git host of `setup`, whose pipeline is started and not followed. */
async function platformHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  values: AppValues,
  secrets: readonly SiteSecret[],
): Promise<RotationHost> {
  const { client, remote } = setup;
  const { displayName } = setup.platform;
  const { environmentInput } = PIPELINES[plan.cicd.provider];
  const branch = workflowBranch(plan, setup.defaultBranch);
  // As `provision` stores them, so the pipeline reads the new value where it read the old.
  const { available, branchProtected } = await client.environmentCapability(remote, { branch });
  const scope = available ? { environment: platformSecretsScope(plan) } : {};
  const where = "environment" in scope ? ` (${scope.environment})` : "";
  return {
    name: displayName,
    place: `${displayName} secrets`,
    ready: async () =>
      // One file deploys every environment of the branch there.
      environmentInput === undefined ? {} : { [environmentInput]: platformEnvironmentName(plan) },
    branch,
    secretsText: `${remote.fullPath}'s ${displayName} secret${secrets.length === 1 ? "" : "s"} ${listText(secrets.map((secret) => secret.name))}${where}`,
    notes:
      client.restrictPipelineVariables === undefined
        ? []
        : [
            `Pipeline variables stay turned off in the project holding ${remote.fullPath}, or are turned off, so no run can replace the secret.`,
          ],
    deploys: "is started; OpsCrew doesn't wait for its end",
    set: async (side) => {
      await client.restrictPipelineVariables?.(remote);
      for (const { variable, name } of secrets) {
        const value = values[variable]?.[side];
        if (!value) throw new Error(`The rotation has no value of ${variable}.`);
        const stored = await client.setSecret(remote, name, value, {
          ...scope,
          ...(branchProtected === undefined ? {} : { protected: branchProtected }),
        });
        warnIfUnmaskedSecret(deps.reporter, displayName, name, stored);
        await deps.audit.append({
          kind: "secret-set",
          actor: "opscrew",
          action: "set",
          target: remote.fullPath,
          decision: "approved",
          detail: `${name}${where}`,
        });
      }
    },
    deploy: async ({ words, hash, inputs }) => {
      const { workflowPath } = plan.cicd;
      deps.reporter.step(`Starting ${workflowPath} on ${branch}, which ${words.deploys}`);
      const run = await startPipeline(deps, plan, client, remote, {
        ref: branch,
        workflowFile: workflowPath,
        ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
      });
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: "trigger pipeline",
        target: remote.fullPath,
        detail: `${workflowPath} on ${branch}: the deploy of the app's rotated secrets (rotation ${hash})`,
      });
      deps.reporter.info(
        `Started the deploy${run === undefined ? "" : `: ${run.url}`}. Check on ${displayName} that it passes; when it fails, run it again there. Until it passed, ${words.waits}.`,
      );
    },
  };
}

/**
 * `host` for a plan that keeps its deploy secrets on the app's own server (`environment.secrets:
 * server`): they change there, by a host plan of their own, and the deploy still starts at the Git host.
 */
function onAppServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  host: RotationHost,
  values: AppValues,
  secrets: readonly SiteSecret[],
  services: ServerSecretsServices | undefined,
): RotationHost {
  let store: ApprovedStoreWrite | undefined;
  return {
    ...host,
    place: "deploy secrets on its server",
    secretsText: `The app's server's deploy secret${secrets.length === 1 ? "" : "s"} ${listText(secrets.map((secret) => secret.name))}`,
    approve: async (side, command) => {
      const sides = secrets.map(({ variable, name }) => {
        const value = values[variable]?.[side];
        if (!value) throw new Error(`The rotation has no value of ${variable}.`);
        return [name, value];
      });
      const { first } = await approveServerSecrets(deps, plan, {
        values: Object.fromEntries(sides),
        remove: [],
        command,
        phase: "provision",
        services,
      });
      store = first;
    },
    set: async () => {
      if (store === undefined) throw new Error("The write on the app's server isn't approved.");
      await store.write();
    },
  };
}

/** `error` with what stays true and how to go on: the values kept, run again or undo. */
function stopped(error: unknown, again: string, undoing: boolean): unknown {
  return continued(error, {
    said: "The old and the new values stay on this computer until the rotation is done or undone.",
    next: undoing
      ? `Then run \`${again} --undo\` again to finish the undo.`
      : `Then run \`${again}\` again to go on, or \`${again} --undo\` to put the old values back.`,
  });
}

/**
 * Rotates the app's own secrets `names` (`app`, `app:<NAME>`) of `plan`'s server-less site, or
 * with `options.undo` puts the old values of the unfinished rotation back: refused before any
 * change for another name, by the two-computer guard, while another rotation is unfinished (or
 * began elsewhere), and for a promoted environment that reads none of its own values. New values
 * (each in its format) are kept beside the old in the unfinished rotation, with the plan's hash,
 * before the approval (`remote-exec`, by its hash; the app's name typed when users are logged
 * out); then the site's GitHub secrets are replaced and its deploy started and followed to its
 * end; the new values become the app's own, the rotation is recorded and the recovery copy
 * refreshed. A failure keeps the values and says how to go on or undo. A native game's RCON
 * password ({@link rotatesNativeRcon}) goes the same way; its approval asks for no typed name, as
 * nobody is logged out, and the message says to restart the game, which reads it only at its start;
 * outside GitHub ({@link PlatformRconOptions}) it is the only one, and done once its deploy started.
 * @throws OpsCrewError `INVALID_INPUT`, `PHASE_PRECONDITION` for the refusals, `APPROVAL_REFUSED`,
 * and the failed step's error.
 */
export async function rotateSiteAppSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: SiteRotationOptions | PlatformRconOptions,
): Promise<SiteRotation> {
  requireNoCloudflareMove(plan);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew rotate${flags}`, { flags });
  const rcon = rotatesNativeRcon(plan, names);
  if (!rcon && ("platform" in options || !isServerlessTarget(plan.target))) {
    throw new Error(
      `rotateSiteAppSecrets rotates a site's secrets, not on ${plan.target.provider}.`,
    );
  }
  const others = names.filter((name) => !isAppName(name));
  if (others.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(others)} ${others.length === 1 ? "is" : "are"} not among the credentials of the site ${plan.app.name}: it runs no service, and only its own secrets (app, app:<NAME>) rotate here. Nothing was changed.`,
      { hint: `\`opscrew rotate${flags}\` lists what can be rotated.` },
    );
  }
  const move = rcon ? moveInProgress(plan) : undefined;
  if (move !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${move.message} OpsCrew does not rotate credentials while the app moves. Nothing was changed.`,
      { hint: move.hint },
    );
  }
  const words = rcon ? RCON_WORDS : SITE_WORDS;
  await assertValuesCurrent(deps);
  await requireMovedBack(deps, plan);
  await registerAppSecrets(deps, plan);
  const named = await appSecretNames(deps, plan, names);
  const again = rotateCommand(named, flags);
  const existing = await readPendingRotation(deps);
  const reused = existing !== undefined && sameNames(existing.names, named) ? existing : undefined;
  if (existing !== undefined && reused === undefined && existing.step !== "planned") {
    throw unfinishedRotation(existing, environment, flags);
  }
  const began = reused !== undefined && reused.step !== "planned" ? reused : undefined;
  if (began !== undefined && began.target !== "site") throw beganElsewhere(began, "site", again);
  if (options.undo === true && reused === undefined) throw nothingToUndo(named, environment);
  if (options.undo === true && began === undefined && reused !== undefined) {
    await forgetPlannedRotation(deps, named);
    return { hash: reused.hash, copy: { changed: false } };
  }
  const appValues = reused?.app ?? (await newAppValues(deps, plan, named));
  const values: RotationValues = { names: named, services: {}, app: appValues };
  const secrets = siteSecrets(plan, appValues, environment);
  const hash = siteHash(
    deps,
    plan,
    appValues,
    secrets.map((secret) => secret.name),
  );
  const gitHost =
    "platform" in options
      ? await platformHost(deps, plan, options.platform, appValues, secrets)
      : githubHost(deps, plan, options, appValues, secrets);
  const host = secretsOnServer(plan)
    ? onAppServer(deps, plan, gitHost, appValues, secrets, options.store)
    : gitHost;
  if (began !== undefined && began.hash !== hash) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The rotation of ${listText(named)} began under another plan (the plan or its workflow changed since), and ${host.name} may hold its new values. Nothing was changed.`,
      {
        hint: `Put opscrew/ back as it was when the rotation began, then run \`${again}\` again.`,
      },
    );
  }
  const pending: PendingRotation = {
    ...values,
    hash,
    step: began?.step ?? "planned",
    target: "site",
  };
  const command = options.undo === true ? `${again} --undo` : again;
  const inputs = await host.ready({ again, command, began: began !== undefined });
  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const on = `${workflowFile} on ${host.branch}${followsBranch(plan) ? "" : ", with the version it runs now"}`;
  // Kept before the approval, so a run approved by the hash shown reuses the same values.
  await keepPendingRotation(deps, pending);
  const { secretsText } = host;
  const after = host.name === "GitHub" ? "" : "once the deploy passed, ";

  if (options.undo === true) {
    const undo = undoHash(hash);
    await requestApproval(deps, {
      title: `Put the old values of ${listText(named)} back in ${environment}`,
      details: [
        `The rotation ${hash} of ${listText(named)} in ${environment} stopped before it finished; its old values come back, and the new ones are dropped.`,
        `1. ${secretsText} get the old values back.`,
        `2. ${rcon ? "The" : "The site's"} deploy ${host.deploys}${host.name === "GitHub" ? ", so" : ". Once it passed,"} ${words.undone}.`,
        ...host.notes,
        `Undo hash: ${undo}`,
      ].join("\n"),
      hash: undo,
      refused: {
        plan: `undo of the rotation of ${listText(named)}`,
        unchanged: `Nothing in ${host.name} was changed.`,
        again: `${again} --undo`,
      },
    });
    await host.approve?.("old", command);
    try {
      deps.reporter.step(`Putting the old values back in ${words.owner}'s ${host.place}`);
      await host.set("old");
      await host.deploy({
        again: `${again} --undo`,
        hash,
        words,
        inputs,
      });
    } catch (error) {
      throw stopped(error, again, true);
    }
    await dropPendingRotation(deps);
    deps.reporter.success(
      `Put the old values of ${listText(named)} back in ${environment}: ${after}${words.undone}, and the new ones are forgotten.${rcon ? rconRestart(plan) : ""}`,
    );
    return { hash: undo, copy: await refreshRecoveryCopy(deps, plan) };
  }

  const consequence = rcon ? undefined : appConsequence(plan, appValues);
  await requestApproval(deps, {
    title: `Rotate the credentials of ${listText(named)} in ${environment}`,
    details: [
      ...(consequence === undefined ? [] : [consequence.line]),
      `New values made on this computer replace those of ${listText(named)} in ${environment}; neither the old nor the new ones are ever shown.`,
      ...(rcon ? [] : appSecretLines(appValues)),
      `1. ${secretsText} ${secrets.length === 1 ? "is" : "are"} replaced with the new values${host.place === "GitHub secrets" ? ", encrypted on this computer before upload" : ""}.`,
      `2. ${rcon ? "The" : "The site's"} deploy (${on}) ${host.deploys}${host.name === "GitHub" ? ":" : ". Once it passed,"} ${words.after}${rcon ? `.${rconRestart(plan)}` : " from then on."}`,
      "3. The new values become the app's own on this computer, the rotation is recorded, and the recovery copy is refreshed.",
      ...host.notes,
      `The old values stay on this computer until the deploy ${host.name === "GitHub" ? "passed" : "is started"}: if a step fails, \`${again}\` goes on, and \`${again} --undo\` puts the old values back.`,
      `Rotation hash: ${hash}`,
    ].join("\n"),
    hash,
    guard: consequence?.guard,
    refused: {
      plan: `rotation of ${listText(named)}`,
      unchanged: `Nothing in ${host.name} was changed.`,
      again,
    },
  });
  await host.approve?.("new", command);
  await keepPendingRotation(deps, { ...pending, step: "started" });
  try {
    deps.reporter.step(`Replacing ${words.owner}'s ${host.place} with the new values`);
    await host.set("new");
    await host.deploy({ again, hash, words, inputs });
  } catch (error) {
    throw stopped(error, again, false);
  }
  await completePendingRotation(deps, plan, values);
  deps.reporter.success(
    `Rotated ${listText(named)} in ${environment}: ${after}${words.after}${rcon ? `.${rconRestart(plan)}` : ", and the old ones no longer work."}`,
  );
  return { hash, copy: await refreshRecoveryCopy(deps, plan) };
}
