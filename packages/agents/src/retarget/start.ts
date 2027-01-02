import { rm } from "node:fs/promises";
import { join } from "node:path";
import { linuxGsmHomeDir, otherActiveApps } from "@opscrew/connector-ssh-host";
import type { ComputeCatalog } from "@opscrew/contracts";
import {
  exists,
  formatMoney,
  listText,
  normalizeHostName,
  OpsCrewError,
  upperFirst,
} from "@opscrew/core";
import { canClose, edgeProxy, usesTunnel, webPortsOpenTo } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type AppBuild,
  type CloudDeployTarget,
  type DeployPlan,
  DeployPlanSchema,
  type DeployTarget,
  type DesignOption,
  isCloudProvider,
  isCloudTarget,
  isManagedCloudProvider,
  isServerlessProvider,
  linuxGsmOf,
  monitoringOf,
  monitoringServerName,
  PHP_RUNTIME_MATRIX,
  type ProjectFacts,
  type Retarget,
  readArtifact,
  secretsOnServer,
  servicesOn,
  targetArch,
  tuningPlace,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { buildDesignOptions } from "../design";
import { appBuildOf, chooseBuilder } from "../design/builder";
import { jsSettingsOf } from "../design/js-runtime";
import { buildOwnServerOption, sharedAccessWarning } from "../design/own";
import { phpSettingsOf } from "../design/php-runtime";
import { pythonSettingsOf } from "../design/python-runtime";
import { rubySettingsOf } from "../design/ruby-runtime";
import { withLoadBalancerCost } from "../design/scaling";
import { withoutServerCost } from "../design/servers";
import { ownServerFreeDiskGb } from "../design/sizing";
import {
  deployStrategyFor,
  keptHealthTimeout,
  keptReleaseTimeout,
  ROLLING_NOTE,
  releaseTimeoutNote,
  scheduleStopsNote,
  snapshotSettings,
  snapshotStopNote,
  withScheduleStops,
} from "../design/strategy";
import { forgetHostKeys } from "../destroy/deletion";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { recordOwnServerAnswers } from "../interview/own-server";
import { recordPortainerAnswers } from "../interview/portainer";
import type { NetworkHostFacts } from "../network";
import { refusedBeforeChange } from "../previews/host";
import { providerProfile, VPS_PROVIDERS, vpsConnector } from "../providers";
import { forgetDeploySecretsServer, readRequirements, requireStorageKey } from "../provision";
import { requireNoCloudflareMove } from "../provision/guard";
import { requireKnownValues, requireNewestValues } from "../provision/known-values";
import type { LargerApproval } from "../provision/pool-from-here";
import { requireKeyOpensFile } from "../runners";
import {
  boundHostAdapter,
  carryRecords,
  designOptionLine,
  hasState,
  hostingNotAvailable,
  infrastructureOutputs,
  projectEngine,
  readPortainerConnection,
  readServerAddresses,
  restoreOldConnection,
  type ServerAddress,
  type SharesReference,
  serverAddress,
  serverOfProvider,
  setAsideOldConnection,
} from "../shared";
import { closedRefusal, readClosed } from "../shared/closed";
import { requireNoOtherPause } from "../shared/deploy-pause";
import { connectAndInspectOwnServer, ownServerFacts } from "../shared/own-server";
import { serverWords } from "../shared/server-address";
import type { OwnServerConnection } from "../shared/server-record";
import { extraServers, hasExtraServers } from "../shared/servers";
import { moveProvider } from "../shared/vps-target";
import { knownHostsName, type ScannedHostKey, writeKnownHost } from "../shared/wait";
import { type OwnFirstApp, ownFirstApp, recordOwnFirstApp } from "../shares/own-first-app";
import { letsIn } from "../shares/web-ports";
import { serverShell } from "../status/servers";
import { tuningAfterMove } from "../tuning";
import { requireNoAddonsLeft } from "./addons";
import { besideFirstApp } from "./beside";
import {
  bucketChoice,
  bucketKeys,
  bucketStep,
  bucketSummaryLines,
  type MovingBucket,
  measureBucket,
  syncMinutes,
} from "./bucket";
import { dnssrvMove } from "./dnssrv";
import { requireProvisionedDomain } from "./domain";
import { edgeMove, refuseEdgeMove, requireEdgeSecrets } from "./edge";
import {
  approveLost,
  type LostProof,
  lostSinceApproval,
  requireLost,
  requireLostValues,
} from "./lost";
import { balancerStage, boundLocation } from "./lost-balancer";
import { recordedKeys } from "./lost-check";
import { lostLeftovers } from "./lost-leftovers";
import { type LostPool, planLostPool, withoutPoolKeys } from "./lost-pool";
import { lostParts, startCommand } from "./lost-refusals";
import {
  forgetRestoreRecord,
  type LostData,
  lostData,
  newRestoreRecord,
  writeRestoreRecord,
} from "./lost-source";
import type { StateEngine } from "./lost-state";
import { recordMoveKey, startNetwork } from "./network";
import { requireNoOldCompanion } from "./old-companions";
import {
  type OldPrimary,
  oldPrimariesOn,
  oldPrimaryNotMoved,
  oldPrimaryWarning,
} from "./old-primary";
import { promotionToEnd } from "./promotion";
import { requireOldRunner } from "./runner";
import { endMoveServers, sharesHost, startMoveServers } from "./servers";
import { auditStep, type MoveSession, openSession, reinit, saveMove, userRecords } from "./session";
import { cloudProviders, moveSide, placeWords, sideWords } from "./sides";
import type { SideVolume } from "./sides/types";
import { firstDeployInputs, offsiteLogin } from "./steps";
import { refuseNoServerThere, requireLostStore, requireOldStore } from "./store";
import {
  ABORT_COMMAND,
  downtimeUntilDnsChange,
  edgeName,
  emptyLoses,
  FINISH_COMMAND,
  managedDns,
  manualSwitchDowntime,
  moveMinutes,
  noSideCost,
  preCopyWords,
  RUN_COMMAND,
  rootSwitches,
  sizeText,
  untilSwitched,
} from "./texts";
import type { MoveData, MoveTargetId, RetargetOptions, RetargetSummary } from "./types";
import { requireWholeData } from "./whole-data";
import { copiedWhole, mountWords } from "./window";

/**
 * A native LinuxGSM game with services on other servers stays where it is (093, D7): a move of
 * that layout is untested, and the game's folder is never copied. Names what to back up first.
 */
export function nativeServersNoMove(plan: DeployPlan): OpsCrewError {
  const services = plan.services
    .filter((service) => service.enabled)
    .map((service) => `${service.name} on ${serverWords(service.server ?? APP_SERVER)}`);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't move ${plan.app.name} yet: it runs a LinuxGSM game whose services run on other servers. Nothing was changed.`,
    {
      hint: `To move it by hand, back up the game's folder ${linuxGsmHomeDir(plan.app.name)} on the app's server and ${listText(services)} (\`opscrew snapshot\`) first. Moving a LinuxGSM game with services on other servers comes in a later version.`,
    },
  );
}

/** What `--to` takes for a move to a server, in hints: the cloud providers, then `own`. */
const SERVER_TARGETS: readonly string[] = [...VPS_PROVIDERS, "own"];

export function nothingLive(plan: DeployPlan): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} has no live deployment on this computer, so there is nothing to move. Nothing was changed.`,
    {
      hint: plan.deployment.destroyedAt
        ? "The deployment was torn down. Run `opscrew design` for the target you want, then `opscrew provision`."
        : "Run `opscrew provision` to deploy the app first (or run OpsCrew on the computer that provisioned it).",
    },
  );
}

/**
 * An app on several servers, or with self-hosted monitoring, stays on servers: Portainer runs the
 * app's stacks only (placement and monitoring need a server). Said before any change.
 */
function portainerNoNetwork(plan: DeployPlan): OpsCrewError {
  const network = hasExtraServers(plan)
    ? `runs services on other servers (${listText(extraServers(plan))})`
    : "has a private network for your devices";
  const what = [
    ...(plan.network !== undefined ? [network] : []),
    ...(monitoringOf(plan) !== undefined ? ["has self-hosted monitoring"] : []),
  ];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} ${listText(what)}, which need a server, so it does not move to your Portainer. Nothing was changed.`,
    {
      hint: `Move it to a server instead (\`${RUN_COMMAND} --to <${SERVER_TARGETS.join("|")}>\`).`,
    },
  );
}

/**
 * Stops when the plan's rules refuse the move's plan (`moving`): the app has what its new side
 * can't take. The plan is fine where the app runs now, so the text names the new side, each part
 * the rules name and what they say to do about it. Said before the move asks, approves or deletes.
 */
export function requireTakenPlan(
  moving: DeployPlan,
  { lost, flags }: { lost: boolean; flags: string },
): void {
  const parsed = DeployPlanSchema.safeParse(moving);
  if (parsed.success) return;
  const refusals = parsed.error.issues.map(
    ({ path, message }) => `  - ${path.map(String).join(".") || "the plan"} ${message}`,
  );
  // A lost server runs no provision any more.
  const applied = lost ? "" : `, run \`opscrew provision${flags}\``;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    [
      `${moving.app.name} can't move to ${placeWords(moving.target)} with all that opscrew/plan.yaml has. There:`,
      ...new Set(refusals),
      "Nothing was changed.",
    ].join("\n"),
    {
      hint: `Take what is named above out of opscrew/plan.yaml${applied}, then run the same command again. Or move the app to another place (\`--to\`).`,
    },
  );
}

/** This computer is no side of a move (spec: `env remove`, then `env add`). */
export function thisComputerNoMove(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "This computer runs a copy of the app for trying changes, not a deployment to move, so OpsCrew does not move an app to or from it. Nothing was changed.",
    {
      hint: "Remove that environment with `opscrew env remove <name>` and add one for the target you want with `opscrew env add <name>`.",
    },
  );
}

/** A server at home is no side of a move yet (plan.md "14."). */
export function homeNoMove(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "retarget can't move an app to or from a server at home yet: destroy it there and provision the other target, or add an environment. Nothing was changed.",
  );
}

/**
 * A Docker Swarm in Portainer is no side of a move yet: a move deploys the standalone stack, with
 * no node its data stays on (FR-7514). Said before any change.
 */
export function swarmNoMove(plan: Pick<DeployPlan, "app">, side: "old" | "new"): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${side === "old" ? `${plan.app.name} runs on a Docker Swarm in your Portainer` : "The Portainer environment you picked is a Docker Swarm"}, and OpsCrew doesn't move an app to or from a Swarm yet. Nothing was changed.`,
    {
      hint:
        side === "old"
          ? "Back the app's data up, remove the app with `opscrew destroy`, then set it up on the new target with `opscrew interview`, `opscrew design` and `opscrew provision`, and restore the data there."
          : `Pick a single Docker host in your Portainer for the move, or move the app to a server (\`${RUN_COMMAND} --to <${SERVER_TARGETS.join("|")}>\`). To run it on the Swarm, remove it with \`opscrew destroy\` and set it up there with \`opscrew interview\`, \`opscrew design\` and \`opscrew provision\`.`,
    },
  );
}

/** Whether the new own server's answers say it is at the user's home (`server.home`). */
function answersAtHome(answers: RetargetOptions["ownServer"]): boolean {
  return answers?.home !== undefined;
}

/** A site and a server are different designs: no move between them. */
export function siteServerNoMove(plan: Pick<DeployPlan, "app">): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `Moving ${plan.app.name} between a site host and a server changes the app's whole design, so OpsCrew does not do it as a move. Nothing was changed.`,
    {
      hint: "Run `opscrew destroy`, then `opscrew interview`, `opscrew design` and `opscrew provision` for the new target.",
    },
  );
}

/** A bug: `runRetarget` gives a move with a managed cloud on one side steps of its own (104). */
const cloudHere = () => new Error("A move with a managed cloud on one side doesn't start here.");

/**
 * An app whose web process must never run twice (`app.single`, #623) doesn't move while the old
 * side runs: both sides run for some minutes during a move. A move off a lost server is allowed.
 */
export function singleWebNoMove(plan: Pick<DeployPlan, "app">): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} has app.single set, so its web process must never run twice, and during a move both sides run for some minutes while the new side is checked and before traffic switches. Nothing was changed.`,
    {
      hint: "If you can accept both sides running briefly for the move, take app.single out of opscrew/plan.yaml (and opscrew/declared.yaml if set there), run the move, and set app.single again after it finishes.",
    },
  );
}

/**
 * The plain stop for a side that would need a Cloudflare Tunnel, or Portainer behind the user's
 * own proxy with Cloudflare DNS: a move switches between address records only (FR-2301, plan.md
 * "4.").
 */
export function addressOnly(side: string, why: string, hint: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${side} ${why}, and a move switches the app's DNS between address records only: switching to or from that needs two changes with an outage between them, which OpsCrew does not do yet. Nothing was changed.`,
    { hint },
  );
}

/** Stops before any change when the old side serves the app other than at a public address. */
export function requireAddressedOldSide(plan: DeployPlan): void {
  const from = plan.target;
  const words = `Your app on ${placeWords(from)}`;
  if (from.provider === "own" && from.access === "tunnel") {
    throw addressOnly(
      words,
      "is served through a Cloudflare Tunnel",
      "To move it now, serve it on the server's public address first (answer that the internet reaches your server in `opscrew interview`, then run `opscrew design` and `opscrew provision`), then run `opscrew retarget` again.",
    );
  }
  if (from.provider === "portainer") {
    if (from.web.mode === "tunnel" || from.redeploy === "cloudflare") {
      throw addressOnly(
        words,
        "is reached through a Cloudflare Tunnel",
        "To move it now, serve it with the stack's Caddy and the updater first (`opscrew interview`, `opscrew design` and `opscrew provision`), then run `opscrew retarget` again.",
      );
    }
    if (from.web.mode === "proxy" && managedDns(plan)) {
      throw addressOnly(
        words,
        "is served behind your own proxy with its DNS on Cloudflare",
        "To move it now, serve it with the stack's Caddy first (`opscrew interview`, `opscrew design` and `opscrew provision`), then run `opscrew retarget` again.",
      );
    }
  }
  if (usesTunnel(plan)) {
    throw addressOnly(
      words,
      "has Portainer or Beszel's hub on a subdomain, through a Cloudflare Tunnel",
      "Turn them off first (`opscrew portainer disable`, `opscrew addon disable beszel`) or reach them over the private network, move the app, then turn them on again.",
    );
  }
}

/**
 * Stops when the firewall of the old cloud server still has other apps' public ports
 * (`target.sharedPorts`), or opens the web ports to others than the plan asks
 * (`deployment.webPortsOpenTo`, as a limit that other apps' websites needed before this app had
 * one): the move renders that server from its plan, without those ports, so its first plan would
 * change the firewall, which a move never does. No other app runs there any more,
 * or the move had stopped on it (`requireNoOtherApps`).
 */
export function requireNoSharedFirewall(plan: DeployPlan, command: string, flags: string): void {
  const { app, target, deployment } = plan;
  if (!isCloudTarget(target)) return;
  const provision = `\`opscrew provision${flags}\`, which changes the firewall. Then run \`${command}${flags}\` again.`;
  if ((target.sharedPorts ?? []).length > 0) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The firewall of ${app.name}'s server still has what other apps there needed (target.sharedPorts in opscrew/plan.yaml), and a move doesn't change the old server's firewall.`,
      `Run \`opscrew design${flags}\`, which takes out what no app there needs any more, then ${provision}`,
    );
  }
  const { webPortsOpenTo: applied } = deployment;
  if (applied === undefined || applied === webPortsOpenTo(plan)) return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The last provision of ${app.name} opened ports 80 and 443 of its server to ${letsIn(applied)}, opscrew/plan.yaml now asks for ${letsIn(webPortsOpenTo(plan))}, and a move doesn't change the old server's firewall.`,
    `Run ${provision}`,
  );
}

/** The option the user chose: `--option`, the picker, else the recommended one. */
async function pickOption(
  options: DesignOption[],
  input: Pick<RetargetOptions, "option" | "choose">,
): Promise<DesignOption> {
  let id = input.option;
  if (id === undefined && input.choose !== undefined) id = await input.choose(options);
  if (id === undefined) {
    const recommended = options.find((option) => option.recommended) ?? options[0];
    if (recommended === undefined) {
      throw new OpsCrewError("INVALID_INPUT", "There is no server option to move to.", {
        hint: "Check the region and budget with `opscrew interview`, then run `opscrew retarget` again.",
      });
    }
    return recommended;
  }
  const chosen = options.find((option) => option.id === id);
  if (chosen === undefined) {
    throw new OpsCrewError("INVALID_INPUT", `There is no option "${id}" to move to.`, {
      hint: `Choose one of: ${options.map((option) => option.id).join(", ")}.`,
    });
  }
  return chosen;
}

/** The new cloud target from the chosen option, with the provider's default image and the old proxy. */
export function targetOf(option: DesignOption, edge: CloudDeployTarget["edge"]): CloudDeployTarget {
  const { provider } = option.target;
  if (!isCloudProvider(provider)) {
    throw new OpsCrewError("INTERNAL", `A cloud provider's options include ${provider}.`, {
      hint: "This is a bug in OpsCrew; please report it.",
    });
  }
  return {
    provider,
    mode: "vps-compose",
    location: option.target.location,
    serverType: option.target.serverType,
    image: providerProfile(provider).defaultImage,
    backups: option.backups,
    edge,
  };
}

/** How the traffic reaches the new side at the switch, in one sentence. */
function switchSentence(plan: DeployPlan, fresh: string): string {
  const domain = plan.dns.domain;
  if (managedDns(plan) && domain !== undefined) {
    return `Switch the Cloudflare DNS records of ${domain} to ${fresh} and check the app through its domain.`;
  }
  if (edgeMove(plan)) {
    const edge = edgeName(plan);
    return `Check that ${fresh} answers as ${edge} asks it, switch ${edge}'s origin server to it and check that ${edge} serves the app from there; the records of ${domain} stay as they are.`;
  }
  if (rootSwitches(plan)) {
    return `Switch the DNS records of ${domain} at ${edgeName(plan)} to ${fresh} and check the app through its domain.`;
  }
  if (dnssrvMove(plan) && domain !== undefined) {
    return `Lower the TTL of ${domain}'s records in OpsCrew Managed DNS to 60 seconds, switch them to ${fresh} and check the app through its domain; \`--finish\` puts the 300-second TTL back.`;
  }
  if (domain !== undefined) {
    return `You change the DNS records of ${domain} to ${fresh} (OpsCrew shows them), then OpsCrew checks the app through its domain.`;
  }
  return `Your app moves to ${fresh}'s address (OpsCrew shows it), then OpsCrew checks it there.`;
}

/** What a move sets on the new side: its target and cost, the builder and deploy strategy. */
export interface NewSide {
  target: DeployTarget;
  cost: DeployPlan["cost"];
  build: AppBuild;
  deploy: DeployPlan["deploy"];
  /** The new side's address when the move knows it from the start (a Portainer host's). */
  address?: ServerAddress;
  /** What inspection found of the user's own new server, for its private network port. */
  network?: NetworkHostFacts;
  /** Said in the summary after its cost (beside another app: the memory left, the warning). */
  notes?: string[];
  /** The free disk (GB) of a server the move inspected (the user's own, another app's). */
  diskFreeGb?: number;
  /** The design option chosen at a cloud provider. */
  option?: string;
  /** Pins the new server's host key in place of the lost one's at the same address. */
  pinAnew?: () => Promise<void>;
}

/** Stops when the Dockerfile the plan's image builds from isn't in the repository. */
async function requireDockerfile(deps: PhaseDeps, plan: DeployPlan): Promise<void> {
  if (!(await exists(join(deps.paths.root, plan.app.dockerfile)))) throw dockerfileMissing();
}

const dockerfileMissing = () =>
  new OpsCrewError(
    "PHASE_PRECONDITION",
    "The new side's builder needs a Dockerfile this repository lacks: run `opscrew design` and `opscrew adapt` first. Nothing was changed.",
  );

/**
 * The image builder for the new side's architecture (`chooseBuilder`), as design picks it. Stops
 * with `INVALID_INPUT` when the plan's builder cannot build there, and with `PHASE_PRECONDITION`
 * when the builder, or the plan's PHP or Ruby runtime, needs a Dockerfile (`app.dockerfile`) the repository
 * lacks.
 */
export async function builderFor(
  deps: PhaseDeps,
  facts: ProjectFacts,
  plan: DeployPlan,
  arch: "amd64" | "arm64",
): Promise<AppBuild> {
  const recorded = plan.app.build;
  if (recorded?.builder === "generated-dockerfile") {
    // The Dockerfile in the repository is the one OpsCrew wrote for this build, so a move keeps the
    // build as it is. Chosen again, an app whose language OpsCrew also builds with Buildpacks or
    // Railpack (Ruby, Go, Java, …) would change builder and lose its settings.
    const from = targetArch(plan.target);
    // PHP's is rendered for one architecture (it downloads tini's binary for it).
    if (recorded.runtime.language === "php" && from !== arch) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew's Dockerfile for the app's PHP runtime is rendered for ${from}, and the new side runs ${arch}. Nothing was changed.`,
        {
          hint: `Move the app to an ${from} server, or, before the move, remove app.build.phpRuntime and its php* settings from opscrew/plan.yaml, then run opscrew design and opscrew adapt.`,
        },
      );
    }
    await requireDockerfile(deps, plan);
    return recorded;
  }
  const choice = chooseBuilder(facts, plan, arch);
  if ("refused" in choice) {
    throw new OpsCrewError("INVALID_INPUT", `${choice.refused} Nothing was changed.`, {
      hint: `Change app.build.builder in opscrew/plan.yaml, then run \`${RUN_COMMAND}\` again.`,
    });
  }
  if (choice.builder === "generated-dockerfile" || choice.builder === "own-dockerfile") {
    await requireDockerfile(deps, plan);
  } else if (
    recorded?.rubyRuntime !== undefined ||
    (recorded?.phpRuntime !== undefined &&
      !PHP_RUNTIME_MATRIX[recorded.phpRuntime].builders.some((b) => b === choice.builder))
  ) {
    // The app's own Dockerfile was deleted since design, and the builder chosen instead can't run
    // the plan's runtime: Railpack runs only standard FrankenPHP, and no Ruby runtime.
    throw dockerfileMissing();
  }
  for (const warning of choice.warnings) deps.reporter.warn(deps.redactor.redact(warning));
  // As design records it: a plain PHP app's web root, the PHP extensions design found, the own
  // image's working directory and a PHP, Python, Ruby or JavaScript app's runtime and tuning (083,
  // 084, 085, 086) stay.
  const phpExtensions = plan.app.build?.phpExtensions;
  return appBuildOf(
    {
      ...choice,
      ...(phpExtensions === undefined ? {} : { phpExtensions }),
      php: phpSettingsOf(plan.app.build),
      python: pythonSettingsOf(plan.app.build),
      ruby: rubySettingsOf(plan.app.build),
      js: jsSettingsOf(plan.app.build),
    },
    facts,
  );
}

/**
 * `retarget.from.running`: the old app server's running cost items (those with `since`; the extra
 * servers' lines stay out, as those servers do not move), which `--finish` ends (031 US4).
 */
export function runningOf(plan: DeployPlan): Pick<Retarget["from"], "running"> {
  const app = (plan.servers ?? []).reduce(
    (cost, server) => withoutServerCost(cost, server.name),
    plan.cost,
  );
  const running = app.breakdown.filter((line) => line.since !== undefined);
  return running.length === 0 ? {} : { running };
}

/** The builder and strategy lines of the summary that differ from the plan's, with reasons. */
function buildChanges(plan: DeployPlan, next: NewSide): string[] {
  const changes: string[] = [];
  const before = plan.app.build?.builder;
  if (before !== next.build.builder) {
    const was = before === undefined ? "" : ` (was ${before})`;
    changes.push(`Image builder: ${next.build.builder}${was}. ${next.build.reason}`);
  }
  const { deploy } = next;
  if (plan.deploy.strategy !== deploy.strategy) {
    // Design gives every recreate its reason.
    const why = deploy.strategy === "rolling" ? ROLLING_NOTE : (deploy.reason ?? "");
    changes.push(`Deploys: ${deploy.strategy} (was ${plan.deploy.strategy}). ${why}`.trimEnd());
  }
  const release = releaseTimeoutNote(plan.deploy, { target: next.target, cicd: plan.cicd });
  if (release !== undefined) changes.push(release);
  const there = { target: next.target, services: plan.services };
  for (const stops of [
    snapshotStopNote(there, plan.deploy),
    scheduleStopsNote(there, plan.snapshots?.schedule),
  ]) {
    if (stops !== undefined) changes.push(stops);
  }
  const { dropped } = tuningAfterMove(plan, next.target);
  if (dropped.length > 0) {
    changes.push(
      `Tuning: ${listText(dropped.map(tuningPlace))} ${dropped.length === 1 ? "doesn't" : "don't"} move, because the old server's own figures asked for ${dropped.length === 1 ? "it" : "them"}. After the move, \`opscrew advise\` proposes what the new server needs.`,
    );
  }
  return changes;
}

/**
 * A cloud provider's options in the plan's region and budget, priced as `opscrew design` prices
 * them (without its provider-switch guard), and the choice.
 */
async function cloudSide(
  deps: PhaseDeps,
  input: { plan: DeployPlan; facts: ProjectFacts; to: CloudDeployTarget["provider"] },
  options: RetargetOptions,
): Promise<NewSide> {
  const { plan, facts, to } = input;
  const requirements = await requireRequirements(deps);
  const services = options.services ?? {};
  deps.reporter.step(`Pricing ${providerProfile(to).displayName} options for ${plan.app.name}`);
  const catalog =
    services.catalogs?.[to] ?? vpsConnector(to, deps, { now: () => deps.clock.now() }).catalog();
  const edge = edgeProxy(plan);
  const bound = options.serverLost === undefined ? undefined : boundLocation(plan);
  const designOptions = await buildDesignOptions({
    facts,
    requirements: { ...requirements, provider: to },
    catalog: bound === undefined ? catalog : onlyIn(catalog, bound.location),
    now: deps.clock.now(),
    // The new server runs the same proxy, whose memory the sizing counts.
    edge,
    // The provider's backups as the user had them on the old server (found live: a move turned
    // them on again at the new provider after the user had turned them off).
    ...(isCloudTarget(plan.target) ? { backups: plan.target.backups } : {}),
  });
  for (const option of designOptions) deps.reporter.info(designOptionLine(option));
  const chosen = await pickOption(designOptions, options);
  return {
    target: targetOf(chosen, edge),
    option: chosen.id,
    cost: chosen.cost,
    build: await builderFor(
      deps,
      facts,
      plan,
      chosen.target.architecture === "arm" ? "arm64" : "amd64",
    ),
    deploy: {
      ...deployStrategyFor(
        chosen,
        plan.storage?.sqlite !== undefined,
        plan.app.single !== undefined,
      ),
      drainSeconds: plan.deploy.drainSeconds,
      ...snapshotSettings({ target: chosen.target, services: plan.services }, plan.deploy),
      ...keptHealthTimeout(chosen.target, plan.deploy),
      ...keptReleaseTimeout({ target: chosen.target, cicd: plan.cicd }, plan.deploy),
    },
  };
}

/** `catalog` with the offers of one location alone. */
function onlyIn(catalog: ComputeCatalog, location: string): ComputeCatalog {
  return {
    provider: catalog.provider,
    listOffers: async (asked) =>
      asked === undefined || asked === location ? catalog.listOffers(location) : [],
    extras: (asked) => catalog.extras(asked),
  };
}

/**
 * The new server has to be where the lost one was when the provider's load balancer, or its private
 * network, has the app's other servers there (126).
 */
function refuseOtherPlace(
  plan: DeployPlan,
  to: MoveTargetId,
  options: Pick<RetargetOptions, "serverLost">,
  flags: string,
): void {
  const bound = boundLocation(plan);
  if (bound === undefined || options.serverLost === undefined || to === bound.provider) return;
  const name = providerProfile(moveProvider(plan.target)).displayName;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} has other servers in its private network at ${name}, behind its load balancer there, and a server somewhere else can't join them. Nothing was changed.`,
    {
      hint: `Make the new server at ${name} again: \`${RUN_COMMAND} --to ${bound.provider} --server-lost ${options.serverLost}${flags}\`.`,
    },
  );
}

/** `opscrew/requirements.yaml`, which a cloud provider's options are priced for. */
export async function requireRequirements(deps: PhaseDeps) {
  const requirements = await readRequirements(deps);
  if (requirements === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "opscrew/requirements.yaml is missing, so OpsCrew does not know the region and budget to move into. Nothing was changed.",
      {
        hint: "Run `opscrew interview` to answer the questions again, then run `opscrew retarget`.",
      },
    );
  }
  return requirements;
}

/** The stop when the new side's answers are missing. */
function answersMissing(what: string, questions: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew needs the answers about ${what} to move the app there. Nothing was changed.`,
    {
      hint: `Run \`${RUN_COMMAND} --to ${questions}\` in a terminal to answer them, or give them with --answers.`,
    },
  );
}

/** Where OpsCrew reached the server that is lost: its recorded login, and its public address. */
interface LostHost {
  own: OwnServerConnection | undefined;
  address: ServerAddress | undefined;
}

/**
 * The user's own server at the address of the lost one: a machine set up anew there. It is only
 * told from the lost server by its host key, so it is reached with a known_hosts file of its own
 * (`deps`), and `check` stops when its key is one the lost server had, or when none of that one is
 * known here and the user didn't say that it is another machine (`confirmedOff`). The lost server's
 * keys stay in OpsCrew's known_hosts until `pin`, once the move is recorded.
 */
async function newMachineThere(
  deps: PhaseDeps,
  lost: LostHost,
  confirmedOff: boolean,
): Promise<{
  deps: PhaseDeps;
  check(hostKey: ScannedHostKey): void;
  pin(at: { host: string; port: number }, hostKey: ScannedHostKey): Promise<void>;
  end(): Promise<void>;
}> {
  const { own, address } = lost;
  const hosts = [own?.host, own?.publicIpv4, address?.ipv4, address?.ipv6].filter(
    (host) => host !== undefined,
  );
  const known = await recordedKeys(deps, own, hosts, own?.port ?? 22);
  const file = `${deps.paths.files.knownHosts}.new`;
  await rm(file, { force: true });
  const paths = { ...deps.paths, files: { ...deps.paths.files, knownHosts: file } };
  return {
    deps: { ...deps, paths },
    check({ fingerprint }) {
      if (known.fingerprints.size === 0) {
        if (confirmedOff) return;
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "The new server has the address of the lost one, and OpsCrew has no host key of the lost server on this computer, so it can't tell them apart. Nothing was changed.",
          {
            hint: `If you set that machine up anew yourself, run the same command again with \`--confirm-off ${APP_SERVER}\`. Otherwise run it on the computer that set up the lost server.`,
          },
        );
      }
      if (!known.fingerprints.has(fingerprint)) return;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "That server isn't lost: it has the host key OpsCrew recorded for the server you gave up. Nothing was changed.",
        {
          hint: `When it runs again with its data, no move is needed. When it was set up anew from a copy of its old disk, give it new host keys first (on the server: \`sudo rm /etc/ssh/ssh_host_*_key*\`, then \`sudo ssh-keygen -A\`, then restart SSH), and run the same command again.`,
        },
      );
    },
    async pin(at, hostKey) {
      await forgetHostKeys(deps, hosts);
      await writeKnownHost(deps.paths.files.knownHosts, knownHostsName(at.host, at.port), [
        hostKey,
      ]);
    },
    end: () => rm(file, { force: true }),
  };
}

/**
 * The user's own server as the new side: its answers (public, served directly), recorded in the
 * usual slot, then connected (its host key confirmed, or `--host-key`) and inspected read-only for
 * its architecture. Stops before any change on a tunnel and on the same server as the old side.
 * Named through another app on it (`ownFirst`, spec US7 scenario 4), the answers are that app's
 * login, recorded with its pinned host key. The summary warns when other OpsCrew apps run there.
 */
export async function ownServerSide(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    facts: ProjectFacts;
    fromOwn?: OwnServerConnection;
    ownFirst?: OwnFirstApp;
    /** The lost server's, in place of the check that the new one is another (feature 105). */
    lost?: LostHost;
  },
  options: RetargetOptions,
): Promise<NewSide> {
  const { plan, facts, fromOwn, ownFirst, lost } = input;
  const answers = ownFirst?.answers ?? options.ownServer;
  if (answers === undefined) throw answersMissing("your new server", "own");
  if (!answers.reachable || answers.serve === "tunnel") {
    throw addressOnly(
      "Your new server",
      "would serve the app through a Cloudflare Tunnel",
      "Answer that the internet reaches the server, and serve the app directly (server.serve dns-only or proxy), then run the move again.",
    );
  }
  if (
    lost === undefined &&
    fromOwn !== undefined &&
    normalizeHostName(fromOwn.host) === normalizeHostName(answers.host) &&
    fromOwn.port === answers.port
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} already runs on that server, so there is nothing to move. Nothing was changed.`,
      { hint: `Run \`${RUN_COMMAND} --to own\` with another server's answers.` },
    );
  }
  if (ownFirst !== undefined) await recordOwnFirstApp(deps.paths, ownFirst);
  else await recordOwnServerAnswers(deps.paths, answers);
  const own = options.services?.own ?? {};
  // A Portainer's machine had no host key OpsCrew knew: what is there now answered the first check.
  const anew =
    lost !== undefined &&
    plan.target.provider !== "portainer" &&
    sharesHost(answers, [lost.own, lost.address])
      ? await newMachineThere(deps, lost, options.confirmOff !== undefined)
      : undefined;
  let connected: Awaited<ReturnType<typeof connectAndInspectOwnServer>>;
  try {
    connected = await connectAndInspectOwnServer(anew?.deps ?? deps, {
      hostKey: options.hostKey,
      services: { ...own, host: boundHostAdapter(own.host) },
      phase: "retarget",
      detail: "the new side of a move",
    });
  } finally {
    await anew?.end();
  }
  const { facts: host, session } = connected;
  anew?.check(session.hostKey);
  if (host.arch !== "amd64" && host.arch !== "arm64") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your new server's processor (${host.arch}) is not one OpsCrew builds images for (amd64 or arm64). Nothing was changed.`,
      { hint: `Choose another server, then run \`${RUN_COMMAND} --to own\` again.` },
    );
  }
  // Its memory and free disk, as design checks a server of the user's for the app.
  const server = ownServerFacts(host);
  const { warnings } = await buildOwnServerOption({
    facts,
    requirements: await requireRequirements(deps),
    catalog: vpsConnector("own", deps, { ownServer: server }).catalog(),
    access: "public",
    edge: edgeProxy(plan),
  });
  if (warnings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your new server is too small for ${plan.app.name}: ${warnings.join(" ")} Nothing was changed.`,
      {
        hint: `Choose a bigger server, or free memory or disk on it, then run \`${RUN_COMMAND} --to own\` again.`,
      },
    );
  }
  const now = deps.clock.now().toISOString();
  // Their deploys and this app's reach each other's data (FR-3025), as design warns.
  const [other, ...others] = otherActiveApps(host.apps, plan.app.name).map((app) => app.app);
  return {
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: host.arch,
      access: "public",
      edge: edgeProxy(plan),
    },
    cost: noSideCost({ provider: "own" }, plan.cost.monthly.currency, now),
    build: await builderFor(deps, facts, plan, host.arch),
    deploy: plan.deploy,
    network: host,
    diskFreeGb: server.diskFreeGb,
    notes: [
      ...(other === undefined ? [] : [sharedAccessWarning(other, ...others)]),
      ...(anew === undefined
        ? []
        : [
            "That server has the lost one's address and another host key, so OpsCrew takes it for a machine that was set up anew. From now on OpsCrew trusts only its new key.",
          ]),
    ],
    ...(anew === undefined ? {} : { pinAnew: () => anew.pin(session.connection, session.hostKey) }),
  };
}

/**
 * Beside another app on the server OpsCrew created for it (`ref`, the answers' `server.shares*`,
 * feature 030): the app becomes a second app there, checked before any change as design checks one
 * ({@link besideFirstApp}), with no server cost and the image built for that server.
 */
async function besideSide(
  deps: PhaseDeps,
  input: { plan: DeployPlan; facts: ProjectFacts; from: ServerAddress | undefined },
  ref: SharesReference,
  options: RetargetOptions,
): Promise<NewSide> {
  const { plan, facts, from } = input;
  const side = await besideFirstApp(deps, { plan, ref, from }, options.services ?? {});
  return {
    target: side.target,
    cost: side.cost,
    build: await builderFor(deps, facts, plan, side.target.arch),
    deploy: plan.deploy,
    address: side.address,
    diskFreeGb: side.diskFreeGb,
    notes: side.notes,
  };
}

/**
 * The user's Portainer as the new side: its answers (web mode `caddy` with the updater; with the
 * app's DNS on Cloudflare OpsCrew manages its records there, `records: true`) recorded in the
 * usual slot, and the public address its Caddy serves the app on. Stops before any change on a
 * tunnel or the user's own proxy with Cloudflare DNS.
 */
async function portainerSide(
  deps: PhaseDeps,
  input: { plan: DeployPlan; facts: ProjectFacts },
  options: RetargetOptions,
): Promise<NewSide> {
  const { plan, facts } = input;
  const answers = options.portainer;
  if (answers === undefined) throw answersMissing("your Portainer", "portainer");
  const words = "Your Portainer";
  if (answers.web.mode === "tunnel" || answers.redeploy === "cloudflare") {
    throw addressOnly(
      words,
      "would reach the app through a Cloudflare Tunnel",
      "Answer web mode caddy and the updater for Portainer (portainer.web caddy, portainer.redeploy updater), then run the move again.",
    );
  }
  if (answers.web.mode === "proxy" && managedDns(plan)) {
    throw addressOnly(
      words,
      "would serve the app behind your own proxy with its DNS on Cloudflare",
      "Answer web mode caddy for Portainer (portainer.web caddy), then run the move again.",
    );
  }
  const address = options.portainerAddress;
  if (address === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew needs the public address of your Portainer host, where its Caddy serves the app and the app's DNS records point. Nothing was changed.",
      {
        hint: `Run \`${RUN_COMMAND} --to portainer\` in a terminal to give it, or with --portainer-address <ipv4[,ipv6]>.`,
      },
    );
  }
  // Portainer runs the image the old side runs, built for that side's processor.
  const arch = targetArch(plan.target);
  if (answers.arch !== arch) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your Portainer environment runs on ${answers.arch}, but the app's image is built for ${arch}, and a move to Portainer deploys the image the app runs now. Nothing was changed.`,
      {
        hint: `Move the app to a server of ${answers.arch} first (\`${RUN_COMMAND} --to <${SERVER_TARGETS.join("|")}>\`), or run \`opscrew design\` and \`opscrew provision\` to build it for ${answers.arch}, then move it to your Portainer.`,
      },
    );
  }
  await recordPortainerAnswers(deps.paths, answers);
  const web =
    answers.web.mode === "caddy" && managedDns(plan)
      ? { ...answers.web, records: true }
      : answers.web;
  const { releaseTimeoutMinutes: _, snapshotStop: _stop, ...deploy } = plan.deploy;
  const there = { target: { provider: "portainer" as const }, services: plan.services };
  return {
    target: {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: answers.environmentId,
      arch: answers.arch,
      redeploy: answers.redeploy,
      web,
    },
    cost: noSideCost(
      { provider: "portainer" },
      plan.cost.monthly.currency,
      deps.clock.now().toISOString(),
    ),
    build: await builderFor(deps, facts, plan, answers.arch),
    deploy: {
      ...deploy,
      ...snapshotSettings(there, plan.deploy),
      ...keptReleaseTimeout({ target: { provider: "portainer" }, cicd: plan.cicd }, plan.deploy),
    },
    address,
  };
}

/** The new side's target in words with its details, for the summary's first line. */
function targetLine(target: DeployTarget, which: "old" | "new"): string {
  if (isCloudTarget(target)) {
    return `${providerProfile(target.provider).displayName} (${target.serverType} in ${target.location})`;
  }
  if (target.provider === "own" && target.shares !== undefined) {
    const { app, provider } = target.shares;
    return `the ${providerProfile(provider).displayName} server of "${app}" (beside it)`;
  }
  return sideWords(target, which);
}

/**
 * The summary shown before the first change; `bucket` when the move takes the bucket along, with
 * its object count, which the window's last copy compares.
 */
export function moveSummary(
  plan: DeployPlan,
  next: Pick<NewSide, "target" | "cost">,
  data: MoveData[],
  changes: string[],
  portainer: boolean,
  bucket?: { moves: MovingBucket; count: number },
  left: readonly OldPrimary[] = [],
): RetargetSummary {
  const from = plan.target;
  const to = next.target;
  const old = sideWords(from, "old");
  const fresh = sideWords(to, "new");
  // The bucket's last copy needs the old app stopped too.
  const copied = data.filter((mount) => mount.copy);
  const copies = copied.length > 0 || bucket !== undefined;
  const bytes = copied.reduce((sum, mount) => sum + mount.bytes, 0);
  const whole = new Set(copiedWhole(plan));
  const wholeBytes = copied
    .filter((mount) => whole.has(mount.owner))
    .reduce((sum, mount) => sum + mount.bytes, 0);
  // On a server the app starts with a deploy of its image once data is there (FR-3027).
  const server = to.provider !== "portainer";
  const release = plan.app.releaseCommand !== undefined;
  const estimate = copies
    ? moveMinutes({ files: bytes - wholeBytes, whole: wholeBytes }, { portainer, server })
    : undefined;
  const minutes =
    estimate === undefined ? undefined : estimate.window + syncMinutes(bucket?.count ?? 0);
  // The first copy while the app serves, and on a server the app started there on it.
  const first = [
    ...(copied.length > 0 ? [`copy its data (${sizeText(bytes)}) to ${fresh}`] : []),
    ...(server
      ? [
          `start the app there${copied.length > 0 ? " on that copy" : ""} with the deploy workflow${release ? " (which runs the release command)" : ""} and check it`,
        ]
      : []),
  ];
  const preCopy = estimate !== undefined && first.length > 0 ? estimate.preCopy : undefined;
  const services =
    copies && server ? " (only the app's image and services until its data is copied)" : "";
  // Without managed DNS the old app stays stopped until the user's own switch has taken effect.
  const offline = downtimeUntilDnsChange(plan, copies)
    ? `; the app stays offline from then ${untilSwitched(plan)}`
    : "";
  const cloudOld = isCloudProvider(from.provider);
  const warnings = [
    gameWorldWarning(plan, from, { old, fresh }),
    oldPrimaryWarning(left, old),
  ].filter((warning) => warning !== undefined);
  const prepare = isCloudTarget(to)
    ? `Create ${fresh} (${to.serverType} in ${to.location}) next to ${old}.`
    : to.provider === "own" && to.shares !== undefined
      ? `Set up the app beside "${to.shares.app}" on its server with a host plan you approve by its hash: only the app's own deploy key line, folders and record change there, logged in with the deploy login of "${to.shares.app}".`
      : to.provider === "own"
        ? `Set up ${fresh} for the app with a host plan you approve by its hash, beside any other apps there.`
        : "Check your Portainer environment for the app's stacks.";
  const run = followsBranch(plan)
    ? `run the deploy workflow on ${plan.cicd.branch}`
    : `run the deploy workflow with the version ${old} runs`;
  const deploy =
    to.provider === "portainer"
      ? `Point the GitHub deploy secrets at ${fresh}, set up the app's stacks there with the version ${old} runs (a stack plan you approve by its hash) and check the app; the stack's Caddy stays stopped until the switch.`
      : to.provider === "own" && to.shares !== undefined
        ? `Point the GitHub deploy secrets at the server of "${to.shares.app}", ${run} and check the app there${services}; the proxy there keeps serving "${to.shares.app}", and is reloaded for the app once DNS switches.`
        : `Point the GitHub deploy secrets at ${fresh}, ${run} and check the app there${services}; its web server stays stopped until the switch.`;
  return {
    from,
    to,
    steps: [
      cloudOld
        ? `Rename ${old} in OpsCrew's infrastructure state (nothing changes in your cloud).`
        : `Keep ${old} as it is: nothing in OpsCrew's infrastructure state is renamed.`,
      prepare,
      ...(bucket !== undefined ? [bucketStep(bucket.moves)] : []),
      deploy,
      ...(preCopy !== undefined
        ? [`While your app serves (about ${preCopy} minutes): ${first.join(", then ")}.`]
        : []),
      copies
        ? `Maintenance window (about ${minutes} minutes): stop the app on ${old}, copy what changed in its data since to ${fresh}${release ? ", run the release command on the final data" : ""} and start the app there again${offline}.`
        : "No maintenance window: there is no data to copy.",
      switchSentence(plan, fresh),
      `Keep ${old} (with its app stopped) until you run \`${FINISH_COMMAND}\`; until the switch, \`${ABORT_COMMAND}\` undoes the move.`,
    ],
    extraMonthly: next.cost.monthly,
    data,
    ...(minutes !== undefined ? { expectedDowntimeMinutes: minutes } : {}),
    ...(preCopy !== undefined ? { preCopyMinutes: preCopy } : {}),
    changes,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * A bare-metal LinuxGSM game server's files, its world and saves, are no data the move copies:
 * the game starts afresh on the new side, and the old side keeps them only on a server the user
 * owns (`--finish` deletes a cloud server with them).
 */
function gameWorldWarning(
  plan: DeployPlan,
  from: DeployTarget,
  words: { old: string; fresh: string },
): string | undefined {
  if (linuxGsmOf(plan) === undefined) return undefined;
  const home = linuxGsmHomeDir(plan.app.name);
  const after = isCloudProvider(from.provider)
    ? `, and \`${FINISH_COMMAND}\` deletes ${words.old} with them`
    : `; they stay on ${words.old}`;
  return `Game world: the LinuxGSM game server's files in ${home} (its world and saves) are not copied, so the game starts with a fresh world on ${words.fresh}${after}. To keep them, back up ${home} on ${words.old} before you start the move.`;
}

/** A data mount in words, for the summary. */
function dataLine(plan: DeployPlan, mount: MoveData): string {
  const what = `${upperFirst(mountWords(mount))}: ${sizeText(mount.bytes)}`;
  return mount.copy ? `${what}, copied` : `${what}, starts empty. ${emptyLoses(plan, mount.owner)}`;
}

/** The move's summary as said before it starts (exported for tests). */
export function summaryText(
  summary: RetargetSummary,
  plan: DeployPlan,
  bucketLines: string[],
  notes: readonly string[],
): string {
  const old = sideWords(summary.from, "old");
  const fresh = sideWords(summary.to, "new");
  const free = summary.extraMonthly.amount === 0;
  // A cloud old server is billed until the move is finished; the user's own server or Portainer is theirs.
  const billed = isCloudProvider(summary.from.provider)
    ? `; ${old} is billed until the move is finished`
    : "";
  const before = preCopyWords(summary);
  return [
    `Moving ${plan.app.name} from ${targetLine(summary.from, "old")} to ${targetLine(summary.to, "new")}:`,
    ...summary.steps.map((step, i) => `  ${i + 1}. ${step}`),
    free
      ? `Extra cost: none for ${fresh}${billed}.`
      : `Extra cost while both run: ${formatMoney(summary.extraMonthly)} per month for ${fresh}${billed}.`,
    ...notes,
    ...(summary.warnings ?? []),
    ...(summary.data.length === 0
      ? summary.expectedDowntimeMinutes === undefined
        ? [`Data: none on ${old}, so the app stays online until the switch.`]
        : [
            `Expected maintenance window: about ${summary.expectedDowntimeMinutes} minutes, for the bucket's last copy${before}.`,
          ]
      : [
          `Data on ${old} (OpsCrew read these sizes with a small read-only container there):`,
          ...summary.data.map((mount) => `  - ${dataLine(plan, mount)}`),
          ...(summary.expectedDowntimeMinutes !== undefined
            ? downtimeUntilDnsChange(plan, true)
              ? [
                  `Expected downtime: about ${summary.expectedDowntimeMinutes} minutes for the last copy${before}, plus the time ${plan.dns.domain !== undefined ? "your DNS change takes to reach your users" : "your users take to switch to the new address"}.`,
                  ...manualSwitchDowntime(plan, { old, fresh }, true),
                ]
              : [
                  `Expected maintenance window: about ${summary.expectedDowntimeMinutes} minutes${before}.`,
                ]
            : []),
        ]),
    ...bucketLines,
    ...(summary.changes.length === 0
      ? []
      : [
          `On ${sideWords(summary.to, "new")} (opscrew/plan.yaml records it, and the final files use it):`,
          ...summary.changes.map((change) => `  - ${change}`),
        ]),
    `While the move runs, ${plan.infra.dir} holds a transitional version of the infrastructure files; \`${FINISH_COMMAND}\` publishes the final ones in a pull request.`,
  ].join("\n");
}

/**
 * The owners of data that start empty: `--empty`, each checked, and for each other owner of data
 * the answer to `chooseEmpty` in a terminal (copy is the default). Stops before any change on a
 * name that is no service of the app's server, `app` or `monitoring` there.
 */
async function emptyChoices(
  deps: PhaseDeps,
  plan: DeployPlan,
  volumes: readonly SideVolume[],
  options: Pick<RetargetOptions, "empty" | "chooseEmpty">,
  left: readonly OldPrimary[],
): Promise<string[]> {
  const names = servicesOn(plan, APP_SERVER).map((service) => service.name);
  const allowed = new Set([
    ...names,
    "app",
    ...(monitoringServerName(plan) === APP_SERVER ? ["monitoring"] : []),
  ]);
  const given = [...new Set(options.empty ?? [])];
  const unknown = given.filter((name) => !allowed.has(name));
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--empty ${listText(unknown)}: no service of the app's server is named so. Nothing was changed.`,
      {
        hint: `Name a service on the app's server${names.length > 0 ? ` (${listText(names)})` : ""}, or app for the app's own files.${oldPrimaryNotMoved(left, unknown)}`,
      },
    );
  }
  const empty = new Set(given);
  if (deps.interactive && options.chooseEmpty !== undefined) {
    const owners = [...new Set(volumes.map((volume) => volume.owner))].filter(
      (owner) => !empty.has(owner),
    );
    for (const owner of owners) {
      const bytes = volumes
        .filter((volume) => volume.owner === owner)
        .reduce((sum, volume) => sum + volume.bytes, 0);
      const copy = await options.chooseEmpty({ owner, bytes, loses: emptyLoses(plan, owner) });
      if (!copy) empty.add(owner);
    }
  }
  return [...empty];
}

const GIB = 1024 ** 3;

/**
 * Stops before any change when the new side's free disk (`next.diskFreeGb`, known for a server
 * the move inspected: the user's own, or another app's) can't hold what the maintenance window
 * puts there: each copied mount, a Postgres database twice (its dump beside its restored copy, the
 * dump sized by its data as the summary counts it), and the room the app keeps for its images and
 * updates (`ownServerFreeDiskGb`).
 */
export function requireRoomForCopy(
  plan: DeployPlan,
  next: Pick<NewSide, "target" | "diskFreeGb">,
  data: readonly MoveData[],
): void {
  const free = next.diskFreeGb;
  if (free === undefined) return;
  const postgres = new Set(
    servicesOn(plan, APP_SERVER)
      .filter((service) => service.kind === "postgres")
      .map((service) => service.name),
  );
  const bytes = data
    .filter((mount) => mount.copy)
    .reduce((sum, mount) => sum + mount.bytes * (postgres.has(mount.owner) ? 2 : 1), 0);
  const roomGb = ownServerFreeDiskGb(plan);
  if (bytes + roomGb * GIB <= free * GIB) return;
  const { target } = next;
  const where =
    target.provider === "own" && target.shares !== undefined
      ? `The server of "${target.shares.app}"`
      : upperFirst(sideWords(target, "new"));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${where} has ${free} GB of free disk, and the move puts ${sizeText(bytes)} of the app's data there (its database twice while its dump is restored), beside the ${roomGb} GB OpsCrew keeps free for the app's images and updates. Nothing was changed.`,
    {
      hint: `Free up space there, or start the data the app can do without empty (\`--empty <service>\`), then run \`${RUN_COMMAND}\` again.`,
    },
  );
}

/**
 * The old side's address and whether it runs the app: a server's from OpsCrew's local state (else
 * the infrastructure state's outputs), the user's Portainer's stacks from its record. Stops with
 * {@link nothingLive}.
 */
export async function liveOldSide(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<ServerAddress | undefined> {
  if (plan.deployment.destroyedAt !== undefined) throw nothingLive(plan);
  if (plan.target.provider === "portainer") {
    const connection = await readPortainerConnection(deps.paths);
    if (connection === undefined || connection.created.stacks.length === 0) throw nothingLive(plan);
    return (await readServerAddresses(deps.paths)).deployment;
  }
  // A server OpsCrew created lives in the infrastructure state; the user's own server is live
  // where OpsCrew recorded its address.
  const cloud = plan.target.provider !== "own";
  if (cloud && !(await hasState(deps.paths))) throw nothingLive(plan);
  const address = cloud
    ? await serverAddress(deps, plan, {
        engine: options.services?.engine,
        ...(options.engine !== undefined ? { preference: options.engine } : {}),
      })
    : (await readServerAddresses(deps.paths)).deployment;
  if (address === undefined) throw nothingLive(plan);
  return address;
}

/**
 * Refuses a move of an app closed for maintenance (feature 107): the new side would let visitors in. A
 * server that doesn't answer here stops the move where it first needs that server.
 */
export async function requireOpenApp(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<void> {
  if (!canClose(plan)) return;
  const shell = await serverShell(deps, plan, APP_SERVER, options.services).catch(() => undefined);
  if (shell === undefined || (await readClosed(shell.remote, plan.app.name)) === undefined) return;
  const { root, environment, app } = deps.paths;
  throw closedRefusal("move it to another server", await commandFlags(root, environment, app));
}

/** The new target the move goes to: `--to`, else the requirements' provider; never a site host. */
async function newTargetId(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<MoveTargetId> {
  if (options.to !== undefined) {
    if (isServerlessProvider(options.to)) throw siteServerNoMove(plan);
    if (isManagedCloudProvider(options.to)) throw cloudHere();
    return options.to;
  }
  const { provider } = await requireRequirements(deps);
  if (provider === "localhost") throw thisComputerNoMove();
  if (provider === "hosting") throw hostingNotAvailable("`opscrew retarget`");
  if (provider === "kubernetes") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Moving an app to or from a Kubernetes target is not supported; destroy it and provision again.",
      {
        hint: "Run `opscrew destroy`, then `opscrew interview`, `opscrew design` and `opscrew provision` for the new target.",
      },
    );
  }
  if (isManagedCloudProvider(provider)) throw cloudHere();
  if (isServerlessProvider(provider)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "opscrew/requirements.yaml asks for a site host, and an app with a server does not move to one. Nothing was changed.",
      {
        hint: `Run \`${RUN_COMMAND} --to <${[...SERVER_TARGETS, "portainer"].join("|")}>\`, or \`opscrew destroy\`, then \`opscrew interview\`, \`opscrew design\` and \`opscrew provision\` for the site host.`,
      },
    );
  }
  return provider;
}

/**
 * Step 1 of a move (plan.md "2." started): every refusal of plan.md "4." and the spec's edge cases
 * before any change (this computer, a server at home, a Docker Swarm in Portainer, a site and a
 * server, previews, a tunnel or Portainer behind the
 * user's own proxy with Cloudflare DNS on either side, two Portainers, the same place, public SSH
 * closed, an app that cannot be built for the new side, Portainer for an
 * app with a private network or self-hosted monitoring, a firewall that still has what other apps
 * on the old server needed); the new side
 * (a cloud provider's options and the choice, the user's own server inspected, the server OpsCrew
 * created for another app with design's second-app checks, or the user's Portainer reached); the
 * old side's data mounts and their sizes, copied or started empty
 * (`--empty`, or a question for each); the summary and `confirmStart`; then the move is recorded
 * (`plan.target` and `cost` are the new side's, `retarget.step` is `started`, `retarget.empty`
 * what starts empty; with a private network a new `app` member, the old one in
 * `retarget.from.member`, and the new member's key in the generated values). The old side's
 * connection is set aside at the start (`retarget.fromOwn` or
 * `fromPortainer`) so the new side's takes its slot; any stop before the record puts it back.
 */
export async function startMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<MoveSession> {
  // Never while the app's zone moves to another Cloudflare account.
  requireNoCloudflareMove(plan, { lost: options.serverLost !== undefined });
  const from = plan.target;
  if (from.provider === "localhost") throw thisComputerNoMove();
  if (isServerlessProvider(from.provider)) throw siteServerNoMove(plan);
  if (isManagedCloudProvider(from.provider)) throw cloudHere();
  if (from.provider === "own" && from.home !== undefined) throw homeNoMove();
  if (from.provider === "portainer" && from.swarm === true) throw swarmNoMove(plan, "old");
  if (plan.app.single !== undefined && options.serverLost === undefined) {
    throw singleWebNoMove(plan);
  }
  // A side over SSH is reached at its public address before it joins the app's private network.
  if (plan.network?.publicSsh === false) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Public SSH is closed, and a move reaches the servers over public SSH before they join the app's private network. Nothing was changed.",
      {
        hint: "Open public SSH first (`opscrew secure --open-public-ssh`), move the app, then close it again with `opscrew secure --close-public-ssh`.",
      },
    );
  }
  requireAddressedOldSide(plan);
  await requireProvisionedDomain(deps, plan, options);
  refuseEdgeMove(plan, options.to);
  // A start that was cut off left the old side's connection set aside, and maybe the new side's in
  // its place: back as it was, before anyone is asked.
  const { retarget: cutOff } = await readServerAddresses(deps.paths);
  if (cutOff?.fromOwn !== undefined || cutOff?.fromPortainer !== undefined) {
    await restoreOldConnection(deps.paths, { from: from.provider, to: from.provider });
    await endMoveServers(deps, undefined);
  }
  const oldAddress = await liveOldSide(deps, plan, options);
  const to = await newTargetId(deps, plan, options);
  refuseEdgeMove(plan, to);
  const { root, environment, app: appKey } = deps.paths;
  const flags = await commandFlags(root, environment, appKey);
  refuseNoServerThere(plan, to, flags, options.serverLost !== undefined);
  if (options.serverLost !== undefined) refuseOtherPlace(plan, to, options, flags);
  if (to === "own" && answersAtHome(options.ownServer)) throw homeNoMove();
  if (to === "portainer" && options.portainer?.swarm === true) throw swarmNoMove(plan, "new");
  if (to === "portainer" && (plan.network !== undefined || monitoringOf(plan) !== undefined)) {
    throw portainerNoNetwork(plan);
  }
  const isLost = options.serverLost !== undefined;
  const moveAgain = `${RUN_COMMAND} --to ${to}${flags}`;
  if (!isLost) requireNoSharedFirewall(plan, `${RUN_COMMAND} --to ${to}`, flags);
  if (to === from.provider) {
    if (to === "portainer") throw isLost ? lostBetweenPortainers() : betweenPortainers();
    // A lost server may be made again at the same provider.
    if (to !== "own" && !isLost) {
      const name = providerProfile(to).displayName;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${plan.app.name} already runs on ${name}, so there is nothing to move. Moves within one provider (another location or size) are not supported yet. Nothing was changed.`,
        {
          hint: `Run \`${RUN_COMMAND} --to <target>\` with another target, or change the provider with \`opscrew interview\` first.`,
        },
      );
    }
  }
  const services = options.services ?? {};
  // The app's bucket at a provider moves with it to the other cloud provider, else it stays.
  const bucket = bucketChoice(plan, to, {
    // A lost server moves no bucket: it stays, with its files and its key.
    keep: isLost || options.keepBucket === true,
    ...(isCloudProvider(to) ? { requirements: await requireRequirements(deps) } : {}),
  });
  const moves = bucket !== undefined && "moves" in bucket ? bucket.moves : undefined;
  // A bucket that stays: the app on the new side needs its key, known before any change.
  if (bucket !== undefined && moves === undefined) {
    await requireStorageKey(deps, plan, services, { command: RUN_COMMAND });
  }
  const facts = (await readArtifact("architecture", deps.paths.files.architecture)).facts;
  const fromOwn = from.provider === "own" ? (await readServerAddresses(deps.paths)).own : undefined;

  // A lost server (105): what this computer lacks, whether it is really gone, what starts empty.
  let lost: { proof: LostProof; data: LostData; pool?: LostPool | undefined } | undefined;
  if (isLost) {
    await requireLostValues(deps, plan, flags);
    const proof = await requireLost(deps, plan, services, {
      confirmedOff: options.confirmOff !== undefined,
      id: await createdServerId(deps, plan, options),
      state: () => stateEngine(deps, plan, options),
    });
    const { empty: named = [], option } = options;
    const again = ({ empty = named, more = "" }: { empty?: readonly string[]; more?: string }) =>
      `${startCommand(
        { ...options, to },
        {
          empty,
          option,
          // With every part named, nothing is left to bring back.
          restore: lostParts(plan).every((part) => empty.includes(part))
            ? undefined
            : options.restore,
        },
      )}${more}${flags}`;
    const data = await lostData(deps, plan, services, { ...options, to, again }, flags);
    lost = {
      proof,
      data,
      pool: await planLostPool(deps, plan, {
        proof: proof.proof,
        command: again({ empty: data.empty }),
        flags,
        services,
      }),
    };
  }

  const sets = isLost
    ? []
    : await requireKnownValues(deps, plan, {
        again: moveAgain,
        there: () => true,
        // Its stacks are in this computer's record of the Portainer, or the move stopped above.
        ...(from.provider === "portainer" ? { known: true as const } : {}),
      });

  // Last of what this computer knows, so nobody turns an add-on off for a move that can't start.
  if (!isLost) {
    const beside = options.sharedServer !== undefined;
    requireNoAddonsLeft(plan, { to, beside, flags, again: moveAgain });
  }

  // From here the old side's connection is set aside, and the new side's takes its slot: a stop
  // before the move is recorded puts it back, so nothing is changed.
  await setAsideOldConnection(deps.paths, from.provider);
  let started: { session: MoveSession; next: NewSide; empty: string[] };
  try {
    // An app on a server of the user's: this app moves there as to any server of the user's.
    const ownFirst =
      to === "own" && options.sharedServer !== undefined
        ? await ownFirstApp(deps, options.sharedServer)
        : undefined;
    const next =
      to === "own" && options.sharedServer !== undefined && ownFirst === undefined
        ? await besideSide(deps, { plan, facts, from: oldAddress }, options.sharedServer, options)
        : to === "own"
          ? await ownServerSide(
              deps,
              {
                plan,
                facts,
                ...(fromOwn !== undefined ? { fromOwn } : {}),
                ...(ownFirst !== undefined ? { ownFirst } : {}),
                ...(isLost ? { lost: { own: fromOwn, address: oldAddress } } : {}),
              },
              options,
            )
          : to === "portainer"
            ? await portainerSide(deps, { plan, facts }, options)
            : await cloudSide(deps, { plan, facts, to }, options);
    // Only the app server moves: it gets a new member of the private network, and the old one
    // stays a member until `--finish`.
    const network =
      plan.network === undefined ? undefined : startNetwork(plan.network, next.network);
    if (network !== undefined) deps.redactor.addLiteral(network.privateKey, "network-key");
    const retarget: Retarget = {
      from: {
        target: plan.target,
        deploy: plan.deploy,
        ...(plan.app.build === undefined ? {} : { build: plan.app.build }),
        ...(moves !== undefined ? { objectStorage: moves.old } : {}),
        ...(network !== undefined ? { member: network.member } : {}),
        ...runningOf(plan),
        ...(plan.tuning === undefined ? {} : { tuning: plan.tuning }),
        scheduleStop: plan.snapshots?.schedule?.stop ?? [],
      },
      step: "started",
      empty: lost?.data.empty ?? [],
      ...(lost === undefined ? {} : { lost: lostRecord(deps, lost) }),
      startedAt: deps.clock.now().toISOString(),
    };
    // The move's plan, recorded only once the summary is confirmed.
    const { tuning: _tuning, ...untuned } = plan;
    const { kept: tuningKept } = tuningAfterMove(plan, next.target);
    const schedule = plan.snapshots?.schedule;
    const moving: DeployPlan = {
      ...untuned,
      ...(tuningKept === undefined ? {} : { tuning: tuningKept }),
      target: next.target,
      // The new side's cost, with the plan's one-time fees and ended items.
      cost: carryRecords(
        isLost && balancerStage(plan) !== undefined
          ? withLoadBalancerCost({ ...plan, target: next.target }, next.cost)
          : next.cost,
        plan.cost,
      ),
      app: { ...plan.app, build: next.build },
      deploy: next.deploy,
      ...(schedule === undefined
        ? {}
        : {
            snapshots: {
              ...plan.snapshots,
              schedule: withScheduleStops(
                { target: next.target, services: plan.services },
                schedule,
                schedule.stop,
              ),
            },
          }),
      ...(moves !== undefined ? { storage: { ...plan.storage, objectStorage: moves.next } } : {}),
      ...(network !== undefined ? { network: network.network } : {}),
      ...(lost === undefined || plan.scaling === undefined
        ? {}
        : { scaling: withoutPoolKeys(plan.scaling) }),
      retarget,
    };
    requireTakenPlan(moving, { lost: isLost, flags });
    // Both buckets' keys, before any change: the new one's is asked once in a terminal.
    const moved =
      moves === undefined
        ? undefined
        : {
            moves,
            keys: await bucketKeys({ deps, plan: moving, services, command: RUN_COMMAND }, moves),
          };
    // A Portainer old side's address is where the user's records on Cloudflare point.
    const fromAddress = oldAddress ?? (await userRecords(deps, moving, services))?.address;
    const session = await openSession(deps, moving, {
      command: RUN_COMMAND,
      providers: cloudProviders({ plan: moving }),
      services,
      servers: {
        ...(fromAddress !== undefined ? { from: fromAddress } : {}),
        ...(next.address !== undefined ? { next: next.address } : {}),
        ...(lost?.proof.id !== undefined ? { fromId: lost.proof.id } : {}),
      },
      ...(options.engine !== undefined ? { engine: options.engine } : {}),
      ...(options.approvePlanHash !== undefined
        ? { approvePlanHash: options.approvePlanHash }
        : {}),
    });
    // What the new server needs behind the app's edge, before any change.
    await requireEdgeSecrets(session);
    const old = moveSide(session, "old");
    const fresh = moveSide(session, "new");
    // With the deploy secrets on the app's own server its store says how new they are, not GitHub.
    let keepOldStore = async (): Promise<void> => undefined;
    if (isLost) keepOldStore = await requireLostStore(session);
    else if (secretsOnServer(plan)) {
      keepOldStore = await requireOldStore(session, plan, old, { again: moveAgain, sets });
    } else await requireNewestValues(deps, plan, session.github, { again: moveAgain, sets });
    // What the new server's deploys need besides: the login of the copies off the server.
    if (fresh.kind !== "portainer") {
      await offsiteLogin(session, session.plan, "new", "Nothing was changed.");
    }
    await requireOldRunner(session);
    // The new server's runner opens the encrypted files: a shared key it can't ask for is needed now.
    if (plan.environment?.runner === "server") await requireKeyOpensFile(deps, plan, services);
    if (options.confirmOff !== undefined) session.confirmedOff = true;
    if (options.identity !== undefined) session.identity = options.identity;
    const copy = lost?.data.copy;
    if (copy !== undefined) session.copyVersion = { version: copy.version, taken: copy.taken };
    // Data a restore left partly changed is not copied. A lost side is never read.
    if (lost === undefined) {
      await requireWholeData(session, old, "start");
      await requireNoOldCompanion(session, old, "start");
    }
    // The new Portainer's record and token, before any change.
    if (fresh.kind === "portainer") await (await fresh.docker(session)).close();
    // The version the new side starts with, when it is the one that runs now.
    await firstDeployInputs(session, "Nothing was changed.");
    // Deploys paused for a promotion that the branch doesn't hold yet: the move can't deploy.
    await promotionToEnd(session, "Nothing was changed.");
    // Any other pause would stop the first deploy, once the new side is made. OpsCrew sets up a
    // Portainer's stacks itself, and starts no workflow in the rest of that move either. What only
    // a lost server could end, its move ends or refuses.
    const leftovers = lost === undefined ? [] : await lostLeftovers(session, plan);
    if (lost === undefined) {
      await requireNoOtherPause(deps, session.github, plan, {
        branch: workflowBranch(plan, session.github.defaultBranch),
        what: "the move",
        workflow: fresh.kind !== "portainer",
        next: `Then run \`${RUN_COMMAND}\` again.`,
      });
    }
    let empty: string[];
    let approved: LargerApproval | undefined;
    if (lost !== undefined) {
      empty = lost.data.empty;
      // Each file twice: the copy beside what it restores, which is larger than its dump.
      if (copy !== undefined) {
        requireRoomForCopy(plan, next, [
          { owner: "app", key: copy.id, bytes: copy.bytes * 2, copy: true },
        ]);
      }
      approved = await approveLost(session, {
        ...lost,
        flags,
        to,
        option: next.option,
        startFlags: options.startFlags,
        notes: [
          ...leftovers,
          ...(bucket !== undefined && "stays" in bucket ? [bucket.stays] : []),
          ...(next.notes ?? []),
          ...buildChanges(plan, next),
        ],
      });
    } else {
      await requireOpenApp(deps, plan, options);
      deps.reporter.step(`Measuring the app's data on ${sideWords(plan.target, "old")}`);
      const volumes = await old.volumes(session);
      const left = await oldPrimariesOn(session, old);
      empty = await emptyChoices(deps, plan, volumes, options, left);
      const data: MoveData[] = volumes.map((volume) => ({
        owner: volume.owner,
        key: volume.key,
        bytes: volume.bytes,
        copy: !empty.includes(volume.owner),
      }));
      requireRoomForCopy(plan, next, data);
      // The bucket's size and object count, read on the old server with its key on standard input.
      const measured =
        moved === undefined
          ? undefined
          : { moves: moved.moves, size: await measureBucket(session, moved.moves, moved.keys.old) };
      const bucketLines =
        measured === undefined
          ? bucket !== undefined && "stays" in bucket
            ? [bucket.stays]
            : []
          : bucketSummaryLines(measured.moves, measured.size);
      const summary = moveSummary(
        plan,
        next,
        data,
        buildChanges(plan, next),
        old.kind === "portainer" || fresh.kind === "portainer",
        measured && { moves: measured.moves, count: measured.size.count },
        left,
      );
      deps.reporter.info(summaryText(summary, plan, bucketLines, next.notes ?? []));
      if (options.confirmStart !== undefined && !(await options.confirmStart(summary))) {
        throw new OpsCrewError(
          "APPROVAL_REFUSED",
          "The move was not started. Nothing was changed.",
          {
            hint: `Run \`${RUN_COMMAND}\` again when you are ready.`,
          },
        );
      }
    }
    // A new side at the lost server's address needs them stored again, with its own host key.
    if (lost !== undefined) await forgetDeploySecretsServer(deps);
    // The sides' addresses go to the local state, never into opscrew/plan.yaml.
    await startMoveServers(deps, session.servers);
    // The lost server's servers on demand go before anything is created, and before the move is
    // recorded: a run that stops here leaves no move, and the next one asks for what is left.
    if (lost?.pool !== undefined && approved !== undefined) {
      await lost.pool.run(approved, () =>
        lostSinceApproval(session, () => stateEngine(deps, plan, options)),
      );
    }
    if (copy !== undefined) {
      await writeRestoreRecord(deps, newRestoreRecord(retarget.startedAt, copy));
    }
    await keepOldStore();
    await saveMove(session, {
      ...retarget,
      empty,
      ...(lost === undefined ? {} : { lost: lostRecord(deps, lost) }),
    });
    // The new member's key stays on this computer, with the generated values.
    if (network !== undefined) await recordMoveKey(deps, network.privateKey);
    started = { session, next, empty };
  } catch (error) {
    // Nothing of the move stays: the old side's connection back in its slot, no move record.
    await restoreOldConnection(deps.paths, { from: from.provider, to });
    await endMoveServers(deps, undefined);
    if (isLost) await forgetRestoreRecord(deps);
    throw error;
  }
  const { session, next, empty } = started;
  // Its login already holds the new key, which every later run pins again.
  await next.pinAnew?.();
  deps.reporter.success(
    `Started the move of ${plan.app.name} to ${placeWords(next.target)}; opscrew/plan.yaml records each step.`,
  );
  await auditStep(
    session,
    "started",
    `move from ${from.provider} to ${next.target.provider}${empty.length > 0 ? `, starting empty: ${empty.join(", ")}` : ""}${lost === undefined ? "" : ", without the lost server"}`,
  );
  return session;
}

/** What the plan records of a lost server. */
function lostRecord(
  deps: PhaseDeps,
  { proof, data }: { proof: LostProof; data: LostData },
): NonNullable<Retarget["lost"]> {
  return {
    confirmedAt: deps.clock.now().toISOString(),
    proof: proof.proof,
    ...(data.copy === undefined ? {} : { restore: data.copy.id }),
  };
}

/** The engine on the state as the last provision left it, before a move has a session. */
async function stateEngine(
  deps: PhaseDeps,
  plan: DeployPlan,
  { engine: preference, services }: Pick<RetargetOptions, "services" | "engine">,
): Promise<StateEngine> {
  const { engine, env } = await projectEngine(deps, plan, {
    ...(preference === undefined ? {} : { preference }),
    services: { engine: services?.engine },
    passphrase: { requiredBy: RUN_COMMAND },
  });
  const dir = join(deps.paths.root, plan.infra.dir);
  return { engine, env, dir, prepare: () => reinit({ deps, engine, env, dir }) };
}

/** The id of a lost server OpsCrew created, from the infrastructure state, when it says so. */
async function createdServerId(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<RetargetOptions, "services" | "engine">,
): Promise<string | undefined> {
  const { provider } = plan.target;
  if (!isCloudProvider(provider)) return undefined;
  const outputs = await infrastructureOutputs(deps, plan, {
    engine: options.services?.engine,
    ...(options.engine !== undefined ? { preference: options.engine } : {}),
  });
  return outputs === undefined ? undefined : serverOfProvider(outputs, provider)?.id;
}

/** The same for a Portainer that is lost: what the other stop suggests needs it to answer. */
function lostBetweenPortainers(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Moving an app from a lost Portainer to another one isn't possible yet. Nothing was changed.",
    {
      hint: `Set the app up on a server instead: \`${RUN_COMMAND} --to <${SERVER_TARGETS.join("|")}> --server-lost ${APP_SERVER}\`. From there you can move it into another Portainer.`,
    },
  );
}

/** The plain stop for a move from one Portainer environment to another, before any change. */
function betweenPortainers(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Moving an app between two Portainer environments isn't possible yet: the app has one deploy branch and one Portainer token. Nothing was changed.",
    {
      hint: "Move the app to a server first, then into the other environment; or remove it with `opscrew destroy` and set it up there with `opscrew provision`.",
    },
  );
}
