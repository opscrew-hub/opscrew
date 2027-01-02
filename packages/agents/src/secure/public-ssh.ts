/**
 * `opscrew secure --close-public-ssh` and `--open-public-ssh` (feature 018, US4, FR-1815,
 * FR-1816): once the deploys run inside the private network and this computer is a device on it,
 * SSH can answer on the network only. Closing and opening are plans approved by their hashes: the
 * infrastructure plan for the cloud firewalls (with the workflow and the check rendered again and
 * delivered in the deploy-setup pull request, as provision does), and a `public-ssh` host plan per
 * server, under the host adapter's automatic undo of SSH and firewall changes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  parseTailscaleStatus,
  readTailscaleStatus,
  type TailscaleStatus,
} from "@opscrew/connector-ssh-host";
import type { CommandResult } from "@opscrew/contracts";
import {
  listText,
  OpsCrewError,
  readTextIfExists,
  toPosixRelative,
  upperFirst,
  writeFileAtomic,
} from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  APP_SERVER,
  type DeployPlan,
  isMeshOnlyNetwork,
  networkMemberAddress,
  ownMachineField,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireSteamLogin } from "../game-steam/login";
import { publicSshHostPlan, readNetwork } from "../network";
import { refusedBeforeChange, requireNoSharedPreviews } from "../previews/host";
import { requireOfferedRuntime } from "../provision/offered-runtime";
import { runProvision } from "../provision/run";
import type { ProvisionOptions, ProvisionResult } from "../provision/types";
import { pipelinePlace } from "../runners/words";
import {
  closedPlan,
  type HostPlanOutcome,
  outcomeSummary,
  readServerAddresses,
  reopenedPlan,
  serverLogin,
  serverRemote,
  TUNNEL_DOWN_HINT,
  watchPlanWrites,
  withApprovals,
  withPrivateReach,
  writePlanIfChanged,
} from "../shared";
import { approveAndApplyHostPlan } from "../shared/host-plan";
import { beforeStopping, type StoppableProcess } from "../shared/run-end";
import { extraCloudServers } from "../shared/servers";
import { requireNoOtherApps } from "../shares/guard";
import { handshakeText, notReadText } from "../status/network";
import { deviceServers, networkServer, requireServers, type VpnServices } from "../vpn/servers";

/** The phase the host plans are audited under. */
const PHASE = "secure";

/** The services of closing and opening public SSH; each defaults to the real one, fakes in tests. */
export interface PublicSshServices
  extends Pick<
    VpnServices,
    "remote" | "host" | "readWireGuard" | "readTailscaleStatus" | "readLocalTailscale" | "otherApps"
  > {
  /**
   * The infrastructure plan, the workflow and the check rendered again, and the deploy-setup pull
   * request (default `runProvision`).
   */
  provision?: (deps: PhaseDeps, options: ProvisionOptions) => Promise<ProvisionResult>;
  /** What a Ctrl-C goes to (default this process). */
  process?: StoppableProcess;
}

/** The options of {@link closePublicSsh} and {@link openPublicSsh}. */
export interface PublicSshOptions {
  /**
   * `--plan-only`: the plans are shown and saved, none is applied, and `opscrew/plan.yaml` is put
   * back as it was, so the next provision doesn't close or open SSH on its own.
   */
  planOnly?: boolean;
  /** Every hash given with `--approve`: the infrastructure plan's and each host plan's. */
  approveHashes?: readonly string[];
  /**
   * `--skip-other-apps-check`: go on when OpsCrew can't look at the server OpsCrew created for
   * other apps that share it, or when only their kept data is there. It never covers an app that
   * runs there, and approves nothing.
   */
  skipOtherAppsCheck?: boolean;
  services?: PublicSshServices;
}

/** What closing or opening public SSH did. */
export interface PublicSshResult {
  /** Public SSH is open after this run, as `opscrew/plan.yaml` says. */
  open: boolean;
  /** Provision's outcome (the infrastructure plan's hash among it); none when it did not run. */
  provision?: ProvisionResult;
  /** The `public-ssh` host plans' hashes, one per server with a public address, `app` first. */
  hostPlanHashes: string[];
  /** True when this run changed a server's firewall. */
  hostApplied: boolean;
  /** With `planOnly`: the servers' host plans that change something, to approve by their hashes. */
  pendingHostPlans?: { server: string; hash: string }[];
  /**
   * With `planOnly`: `opscrew/plan.yaml` was changed by someone else during the run, so it was not
   * put back.
   */
  planLeft?: true;
}

/** A condition of closing public SSH that is not met, and how to meet it. */
interface Missing {
  condition: string;
  fix: string;
}

/** This computer's device (`thisDevice`) when it is a device on the app's network. */
async function networkDevice(deps: PhaseDeps, plan: DeployPlan): Promise<string | undefined> {
  const device = (await readServerAddresses(deps.paths)).thisDevice;
  return plan.network?.devices.some((d) => d.name === device) === true ? device : undefined;
}

/** Reads this computer's local Tailscale/Headscale daemon status (read-only). */
async function localTailscaleStatus(
  deps: Pick<PhaseDeps, "runner">,
  services: Pick<PublicSshServices, "readLocalTailscale">,
): Promise<TailscaleStatus | undefined> {
  if (services.readLocalTailscale !== undefined) {
    return services.readLocalTailscale();
  }
  const result = await deps.runner
    .run("tailscale", ["status", "--json"], { timeoutMs: 15_000 })
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0) return undefined;
  try {
    return parseTailscaleStatus(result.stdout);
  } catch {
    return undefined;
  }
}

/** True when this computer is connected to a Tailscale/Headscale tailnet (`BackendState: Running`). */
async function localMeshConnected(
  deps: Pick<PhaseDeps, "runner">,
  services: Pick<PublicSshServices, "readLocalTailscale">,
): Promise<boolean> {
  const local = await localTailscaleStatus(deps, services);
  return local?.backendState === "Running";
}

/**
 * The conditions of closing public SSH that are not met (FR-1815 / FR-5605): the environment's
 * deploys run on the server's own runner (or this computer's, when it is a device, as its releases
 * without a runner do), and either:
 * - in mesh mode (`network.mesh` without WireGuard, or when this computer is on the tailnet):
 *   this computer is connected to the tailnet (`tailscale status --json` -> `Running`), every
 *   server with a public address has a recorded tailnet address and is connected to the mesh;
 * - in WireGuard mode: this computer is a device on the app's network with a handshake in the last
 *   three minutes on every server with a public address (`readNetwork`).
 */
async function missingConditions(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: PublicSshServices,
): Promise<Missing[]> {
  const missing: Missing[] = [];
  const environment = deps.paths.environment;
  const runner = plan.environment?.runner ?? "github";
  if (runner === "github" && ownMachineField(plan.cicd.provider) !== undefined) {
    const { displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
    missing.push({
      condition: `the deploys run on ${pipelinePlace(plan.cicd)}, outside the private network, and reach the servers over public SSH`,
      fix: `Keep public SSH open while the repository is on ${displayName}, since OpsCrew installs no runner there, or move the repository to a Git host where it does (GitHub, GitLab, Forgejo or Gitea).`,
    });
  } else if (runner !== "server" && runner !== "local" && runner !== "none") {
    missing.push({
      condition:
        runner === "github"
          ? `the deploys run on ${pipelinePlace(plan.cicd)}, outside the private network, and reach the servers over public SSH`
          : "the deploys run on a runner machine outside the private network, and reach the servers over public SSH",
      fix: `Run them on the server's own runner: \`opscrew env set ${environment} --runner server\`, then \`opscrew provision\`.`,
    });
  }
  const mesh = plan.network?.mesh;
  const device = await networkDevice(deps, plan);
  if (mesh !== undefined && (isMeshOnlyNetwork(plan.network) || device === undefined)) {
    const providerLabel = mesh.provider === "headscale" ? "Headscale" : "Tailscale";
    const connectFix =
      mesh.provider === "headscale"
        ? `Connect this computer to Headscale (\`tailscale up --login-server=${mesh.controlUrl}\`) and confirm \`tailscale status\` shows it connected.`
        : "Sign in to the same tailnet with the Tailscale app and confirm `tailscale status` shows this computer connected.";
    deps.reporter.step(`Checking this computer's ${providerLabel} mesh connection (read-only)`);
    if (!(await localMeshConnected(deps, services))) {
      missing.push({
        condition: `this computer is not connected to the app's ${providerLabel} mesh network, so OpsCrew could not reach the servers once public SSH is closed`,
        fix: connectFix,
      });
      return missing;
    }
    const readStatus = services.readTailscaleStatus ?? readTailscaleStatus;
    const remoteOf = services.remote ?? ((server: string) => serverRemote(deps, plan, server));
    const missingAddresses: string[] = [];
    const disconnected: string[] = [];
    for (const server of deviceServers(plan)) {
      if (networkMemberAddress(plan.network, server) === undefined) {
        missingAddresses.push(`server ${server}`);
        continue;
      }
      const status = await remoteOf(server)
        .then((remote) => readStatus(remote))
        .catch(() => undefined);
      if (status?.backendState !== "Running") {
        disconnected.push(
          `server ${server}: ${status === undefined ? "not read" : status.backendState}`,
        );
      }
    }
    if (missingAddresses.length > 0) {
      missing.push({
        condition: `${listText(missingAddresses)} has no recorded tailnet address in opscrew/plan.yaml`,
        fix: `Run \`opscrew vpn mesh ${mesh.provider}${mesh.provider === "headscale" ? ` --control-url ${mesh.controlUrl}` : ""}\` to join the servers and record their tailnet addresses.`,
      });
    }
    if (disconnected.length > 0) {
      missing.push({
        condition: `not every server is connected to the ${providerLabel} mesh (${disconnected.join("; ")})`,
        fix: `Re-join the servers with \`opscrew vpn mesh ${mesh.provider}${mesh.provider === "headscale" ? ` --control-url ${mesh.controlUrl}` : ""}\` and verify \`tailscale status\`.`,
      });
    }
    return missing;
  }
  if (device === undefined) {
    missing.push({
      condition:
        "this computer is not a device on the app's private network, so OpsCrew could not reach the servers once public SSH is closed",
      fix: "Add it with `opscrew vpn add <name> --this-computer` and turn its WireGuard tunnel on.",
    });
    return missing;
  }
  deps.reporter.step("Reading this computer's tunnel on each server (read-only)");
  const links = await readNetwork(deps, plan, services);
  const stale = deviceServers(plan).flatMap((server) => {
    const link = links.find((l) => l.from === server && l.kind === "device" && l.to === device);
    if (link?.up === true) return [];
    if (link === undefined) return [`server ${server}: not on the network`];
    return [
      `server ${server}: ${link.reason !== undefined ? notReadText(link) : handshakeText(link)}`,
    ];
  });
  if (stale.length > 0) {
    missing.push({
      condition: `this computer's tunnel (device ${device}) had no handshake in the last 3 minutes with every server (${stale.join("; ")})`,
      fix: "Turn the WireGuard tunnel on (your WireGuard app, or `sudo wg show` in a terminal, lists it with a recent handshake) and check it with `opscrew vpn list`.",
    });
  }
  return missing;
}

/**
 * A new login to the server `name` where `plan` reaches it, running `true` within 30 seconds;
 * `undefined` when it failed before ssh returned (this computer's tunnel looks down).
 */
async function freshLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
): Promise<CommandResult | undefined> {
  const remote = await serverRemote(deps, plan, name, { fresh: true });
  return remote.run("true", { timeoutMs: 30_000 }).catch(() => undefined);
}

/**
 * Proves, before anything changes, that SSH answers each server with a public address over the
 * private network (`closed`, the plan with public SSH closed): a new login running `true`, which
 * also pins each host key under the server's private address.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the servers that did not answer.
 */
async function requireNetworkSsh(deps: PhaseDeps, closed: DeployPlan): Promise<void> {
  const silent: string[] = [];
  for (const name of deviceServers(closed)) {
    if ((await freshLogin(deps, closed, name))?.exitCode !== 0) {
      silent.push(`server ${name}`);
    }
  }
  if (silent.length === 0) return;
  const meshOnly = isMeshOnlyNetwork(closed.network);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew could not log in to ${listText(silent)} over the app's private network, so closing public SSH would cut this computer off. Nothing was changed.`,
    {
      hint: meshOnly
        ? "Check that this computer and the servers are connected to the Tailscale/Headscale tailnet (`tailscale status`) and that ACLs allow SSH to the servers, then try again."
        : `${TUNNEL_DOWN_HINT} If the tunnel is on, run \`opscrew provision\` first: it lets SSH in on the network's interface on each server.`,
    },
  );
}

/**
 * Provision, for the cloud firewalls, the workflow, the check and the deploy-setup pull request.
 * When it stops, its hint says how to finish (`then`). With `privateSshUntilApply`, its
 * connections reach the servers over the private network until its infrastructure apply opens SSH
 * in the cloud firewalls. A `--plan-only` run opens nothing, so every connection it makes to one of
 * `privately` stays on the private network. When it stops, nothing was started that has to be
 * finished: its error says nothing more.
 */
async function provisionStep(
  deps: PhaseDeps,
  options: PublicSshOptions,
  then: string,
  privately: ReadonlySet<string> = new Set(),
): Promise<ProvisionResult> {
  const provision = options.services?.provision ?? runProvision;
  const given: ProvisionOptions = {
    ...(options.approveHashes !== undefined ? { approveHashes: options.approveHashes } : {}),
    ...(options.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
  };
  if (options.planOnly === true) {
    return provision(withPrivateReach(deps, privately), { ...given, planOnly: true });
  }
  // Until the apply, only the app's server is reached.
  const privateSshUntilApply = privately.has(APP_SERVER);
  try {
    return await provision(deps, {
      ...given,
      ...(privateSshUntilApply ? { privateSshUntilApply } : {}),
    });
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    throw new OpsCrewError(error.code, error.message, {
      hint: error.hint === undefined ? upperFirst(then) : `${error.hint} Then ${then}`,
      cause: error,
    });
  }
}

/**
 * Each server with a public address, `app` first: its `public-ssh` host plan (`planPublicSsh`),
 * reached and inspected over the private network (`closed`, the plan with public SSH closed), shown
 * with the server's name, approved by its own hash and applied under the automatic undo, whose new
 * login goes over the private network too. Closing removes the public rules for the port sshd
 * listens on; opening puts them back for `allowedCidrs`, which the approval's details name (never
 * its title, which is audited).
 */
async function publicSshPlans(
  deps: PhaseDeps,
  closed: DeployPlan,
  input: {
    open: boolean;
    allowedCidrs: string[];
    command: string;
    services: PublicSshServices;
    /** The plans are only shown and saved. */
    planOnly?: boolean | undefined;
    /** The plan each server is reached through, when not `closed` ({@link openingReach}). */
    reach?: ReadonlyMap<string, DeployPlan>;
  },
): Promise<HostPlanOutcome[]> {
  const outcomes: HostPlanOutcome[] = [];
  for (const name of deviceServers(closed)) {
    const at = input.reach?.get(name) ?? closed;
    const login = await serverLogin(deps, closed, name);
    const server = await networkServer(deps, at, name, input.services);
    const hostPlan = publicSshHostPlan(closed, name, server.facts, {
      open: input.open,
      allowedCidrs: input.allowedCidrs,
      sshPort: server.sshPort,
      cloudServer: !login.own,
      command: input.command,
    });
    const where = `server ${name}`;
    outcomes.push(
      await approveAndApplyHostPlan(deps, {
        plan: hostPlan,
        remote: server.remote,
        apply: server.apply,
        verifyLogin: async () => (await freshLogin(deps, at, name))?.exitCode === 0,
        title: input.open
          ? `Open SSH on server ${name} again`
          : `Close public SSH on server ${name}`,
        ...(input.open
          ? {
              intro: [
                `OpsCrew opens SSH on server ${name} to ${listText(input.allowedCidrs)} again, the allow-list the plan held before public SSH closed.`,
              ],
            }
          : {}),
        server: where,
        planOf: where,
        upToDate: input.open
          ? `SSH is open on server ${name} already.`
          : `Public SSH is closed on server ${name} already.`,
        command: input.command,
        phase: PHASE,
        ...(input.planOnly === true ? { planOnly: true } : {}),
        secrets: async () => ({}),
      }),
    );
  }
  return outcomes;
}

/**
 * Looks, before the first change, at each of the user's own servers {@link publicSshPlans} changes: a
 * login that can't read its settings ({@link networkServer}) stops here, with no server changed.
 */
async function requireReadableServers(
  deps: PhaseDeps,
  closed: DeployPlan,
  services: PublicSshServices,
  reach?: ReadonlyMap<string, DeployPlan>,
): Promise<void> {
  for (const name of deviceServers(closed)) {
    if (!(await serverLogin(deps, closed, name)).own) continue;
    await networkServer(deps, reach?.get(name) ?? closed, name, services);
  }
}

/**
 * Provision runs after a first change here, and stops for an app its Buildpacks builder can't build:
 * so before that change.
 */
async function requireBuilds(
  deps: PhaseDeps,
  plan: DeployPlan,
  flag: "--close-public-ssh" | "--open-public-ssh",
): Promise<void> {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  requireOfferedRuntime(plan, { command: `opscrew secure ${flag}`, flags });
}

/** The command as the user runs it again: `opscrew secure --close-public-ssh --env staging`. */
async function commandOf(deps: PhaseDeps, flag: "--close-public-ssh" | "--open-public-ssh") {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  return `opscrew secure ${flag}${flags}`;
}

/** What ssh prints when the server's host key is not the one pinned on this computer. */
const HOST_KEY_REFUSED = /host key verification failed|remote host identification has changed/i;

/**
 * Where OpsCrew reaches each server with a public address to open SSH again: over the private
 * network (`closed`), else, when that fails (this computer lost its tunnel) and the user opened
 * port 22 by hand from the provider's console, at its public address (`open`), with the host key
 * pinned there before; ssh refuses any other key. Every server is probed before any change.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a server's key at its public address is not the
 * pinned one, or when neither address answers, with both ways back in.
 */
async function openingReach(
  deps: PhaseDeps,
  closed: DeployPlan,
  open: DeployPlan,
  command: string,
): Promise<Map<string, DeployPlan>> {
  const reach = new Map<string, DeployPlan>();
  const lost: string[] = [];
  for (const name of deviceServers(closed)) {
    if ((await freshLogin(deps, closed, name))?.exitCode === 0) {
      reach.set(name, closed);
      continue;
    }
    const result = await freshLogin(deps, open, name);
    if (result?.exitCode === 0) {
      deps.reporter.info(
        `Server ${name} did not answer over the app's private network; OpsCrew connects over its public address, where SSH answers with the host key pinned on this computer.`,
      );
      reach.set(name, open);
    } else if (result !== undefined && HOST_KEY_REFUSED.test(result.stderr)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The SSH host key of server ${name} at its public address is not the one pinned on this computer, so OpsCrew did not connect: it never trusts a new key. Nothing was changed.`,
        {
          hint: `Compare the key from the provider's console (\`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\`): a key that changed while the server was not rebuilt means someone may be intercepting the connection. Or get back in over the app's private network, then run \`${command}\` again.`,
        },
      );
    } else {
      lost.push(`server ${name}`);
    }
  }
  if (lost.length === 0) return reach;
  const meshOnly = isMeshOnlyNetwork(closed.network);
  const device = (await readServerAddresses(deps.paths)).thisDevice ?? "<name>";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew could not reach ${listText(lost)}: not over the app's private network (${meshOnly ? "this computer's mesh connection looks down" : "this computer's tunnel looks down"}), and not at the public address, where SSH is closed. Nothing was changed.`,
    {
      hint: meshOnly
        ? `Get back in one of two ways: reconnect this computer to the Tailscale/Headscale tailnet (\`tailscale status\`), or, from the provider's console, run \`sudo ufw allow 22/tcp\` on the server and allow port 22 in its cloud firewall. Then run \`${command}\` again.`
        : `Get back in one of two ways: from another device on the network, run \`opscrew vpn add ${device} --again\` and import the new configuration into this computer's WireGuard app; or, from the provider's console, run \`sudo ufw allow 22/tcp\` on the server and allow port 22 in its cloud firewall. Then run \`${command}\` again.`,
    },
  );
}

/** The servers `reach` ({@link openingReach}) reaches through `plan`. */
function reachedAt(reach: ReadonlyMap<string, DeployPlan>, plan: DeployPlan): Set<string> {
  return new Set([...reach].flatMap(([name, at]) => (at === plan ? [name] : [])));
}

/**
 * Runs `change`; with `planOnly`, `opscrew/plan.yaml` is afterwards the file it was before, byte
 * for byte, also when `change` stopped or a signal (Ctrl-C) ends the run: the plans are made from
 * the changed plan, which only a run that applies them may leave behind. A file someone else
 * changed meanwhile stays as it is, with a warning and `planLeft` in the result.
 */
async function keepingPlan(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  options: Pick<PublicSshOptions, "planOnly" | "services">,
  change: () => Promise<PublicSshResult>,
): Promise<PublicSshResult> {
  const file = deps.paths.files.plan;
  const before = options.planOnly === true ? await readTextIfExists(file) : undefined;
  if (before === undefined) return change();
  const writes = watchPlanWrites(file);
  const edited = (now: string | undefined) =>
    now !== before && (now === undefined || !writes.wrote(now));
  const warnEdited = () => {
    const name = toPosixRelative(deps.paths.root, file);
    deps.reporter.warn(
      `${name} was changed while this run was going, so OpsCrew left it as it is now. It may hold what this run only planned: before the next \`opscrew provision\`, check \`network.publicSsh\` and \`security.sshAllowedCidrs\` in it (\`git diff\` shows what changed).`,
    );
  };
  const stopListening = beforeStopping(() => {
    const now = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (edited(now)) warnEdited();
    else if (now !== before) writeFileSync(file, before);
  }, options.services?.process);
  let planLeft = false;
  const putBack = async () => {
    const now = await readTextIfExists(file);
    planLeft = edited(now);
    if (planLeft) warnEdited();
    else if (now !== before) await writeFileAtomic(file, before);
    stopListening();
    writes.end();
  };
  let result: PublicSshResult;
  try {
    result = await change();
  } catch (error) {
    await putBack();
    throw error;
  }
  await putBack();
  return planLeft ? { ...result, planLeft: true } : result;
}

/** {@link PublicSshResult.pendingHostPlans} of `outcomes`, one per server of `plan` in order. */
function pendingOf(plan: DeployPlan, outcomes: readonly HostPlanOutcome[]) {
  return deviceServers(plan).flatMap((server, i) => {
    const outcome = outcomes[i];
    return outcome?.plan.steps.some((step) => step.state === "change") === true
      ? [{ server, hash: outcome.hash }]
      : [];
  });
}

/** True when the app has a server OpsCrew created, whose cloud firewall provision changes. */
function hasCloudServer(plan: DeployPlan): boolean {
  return plan.target.provider !== "own" || extraCloudServers(plan).length > 0;
}

/**
 * `opscrew secure --close-public-ssh`: SSH answers only on the app's private network.
 * - Refuses before any change, with each condition that is not met and its fix: the deploys run
 *   on the server's own runner, this computer is a device on the network, and its device's link
 *   had a handshake in the last three minutes on every server with a public address.
 * - Proves, still before any change, that SSH answers each of them over the private network, and
 *   pins each host key under its private address.
 * - Writes `opscrew/plan.yaml` with `network.publicSsh: false` and `security.sshAllowedCidrs: []`,
 *   keeping the allow-list it held in `network.publicSshAllowedCidrs`.
 * - Runs provision: the infrastructure plan that closes SSH in the cloud firewalls, the workflow
 *   and the check rendered for the private network, in the deploy-setup pull request.
 * - Then each server's `public-ssh` host plan, over the private network, approved by its hash.
 *
 * Running it again after a stop continues where it stopped. With `planOnly` every one of these
 * plans is shown, none is applied, and `opscrew/plan.yaml` is put back as it was.
 */
export async function closePublicSsh(
  deps: PhaseDeps,
  options: PublicSshOptions = {},
): Promise<PublicSshResult> {
  return keepingPlan(deps, options, () => closeSsh(deps, options));
}

async function closeSsh(deps: PhaseDeps, options: PublicSshOptions): Promise<PublicSshResult> {
  const services = options.services ?? {};
  const plan = await readArtifact("plan", deps.paths.files.plan);
  requireServers(plan, "opscrew secure --close-public-ssh");
  const command = await commandOf(deps, "--close-public-ssh");
  // Provision runs after the first change here, and stops without a native game's Steam login (#636).
  await requireSteamLogin(deps, plan);
  await requireBuilds(deps, plan, "--close-public-ssh");
  // A second app's server is its first app's, and its deploys reach it over public SSH (FR-3011).
  const first = plan.target.provider === "own" ? plan.target.shares?.app : undefined;
  if (first !== undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `This app shares the server OpsCrew created for "${first}", whose SSH settings are "${first}"'s, and this app's deploys reach that server over public SSH.`,
      "Leave public SSH open while apps share the server, or move this app to a server of its own with `opscrew retarget` first.",
    );
  }
  // Not while a preview environment names this server: GitHub's machines reach previews over
  // public SSH (FR-2228).
  await requireNoSharedPreviews(
    deps.paths,
    `closing public SSH on ${deps.paths.environment}'s server`,
    command,
    true,
  );
  // Nor while apps from other repositories share the server OpsCrew created (FR-3012).
  await requireNoOtherApps(deps, plan, "closing public SSH", command, {
    skip: options.skipOtherAppsCheck,
    services: services.otherApps,
  });
  const missing = await missingConditions(deps, plan, services);
  if (missing.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't close public SSH yet: ${listText(missing.map((m) => m.condition))}. Nothing was changed.`,
      { hint: `${missing.map((m) => m.fix).join(" ")} Then run \`${command}\` again.` },
    );
  }
  const closed = closedPlan(plan);
  await requireNetworkSsh(deps, closed);
  await requireReadableServers(deps, closed, services);
  await writePlanIfChanged(deps, closed);
  const provision = await provisionStep(
    deps,
    options,
    `run \`${command}\` again to finish closing.`,
  );
  const outcomes = await publicSshPlans(deps, closed, {
    open: false,
    allowedCidrs: [],
    command,
    services,
    planOnly: options.planOnly,
  });
  if (options.planOnly === true) {
    return {
      open: plan.network?.publicSsh !== false,
      provision,
      hostPlanHashes: outcomeSummary(outcomes).hostPlanHashes,
      hostApplied: false,
      pendingHostPlans: pendingOf(closed, outcomes),
    };
  }
  // Provision may have recorded its own approvals: the plan is read again before adding these.
  const current = await readArtifact("plan", deps.paths.files.plan);
  await writePlanIfChanged(deps, withApprovals(current, outcomes));
  deps.reporter.success(
    "Public SSH is closed: SSH answers only on the app's private network, and OpsCrew connects to the servers there.",
  );
  const { hostPlanHashes, applied: hostApplied } = outcomeSummary(outcomes);
  return { open: false, provision, hostPlanHashes, hostApplied };
}

/**
 * `opscrew secure --open-public-ssh`: the reverse of {@link closePublicSsh}. Each server's
 * `public-ssh` host plan opens SSH again, over the private network, to the allow-list the plan
 * held before it closed (`reopenedPlan`); then `opscrew/plan.yaml` says public SSH is open with
 * that allow-list, and provision runs its infrastructure plan for the cloud firewalls and renders
 * the workflow and the check again, in the deploy-setup pull request. Until its infrastructure
 * apply opens SSH in the cloud firewalls, provision reaches the app's server (every connection
 * it makes before that apply goes there) the way the host plan did: over the private network,
 * unless it answered only at its public address. While the plan says public SSH is open already,
 * only provision runs, for an app with a cloud server (an earlier run may have stopped before its
 * cloud firewalls opened), over the private network while this computer is a device on it and the
 * app's server answers there; nothing for one on the user's own servers. With `planOnly` every one
 * of these plans is shown, none is applied, and `opscrew/plan.yaml` is put back as it was.
 */
export async function openPublicSsh(
  deps: PhaseDeps,
  options: PublicSshOptions = {},
): Promise<PublicSshResult> {
  return keepingPlan(deps, options, () => openSsh(deps, options));
}

async function openSsh(deps: PhaseDeps, options: PublicSshOptions): Promise<PublicSshResult> {
  const services = options.services ?? {};
  const plan = await readArtifact("plan", deps.paths.files.plan);
  requireServers(plan, "opscrew secure --open-public-ssh");
  const finish = "run `opscrew provision` to open SSH in the cloud firewalls.";
  if (plan.network?.publicSsh !== false) {
    if (!hasCloudServer(plan)) {
      deps.reporter.info("Public SSH is open already; nothing was changed.");
      return { open: true, hostPlanHashes: [], hostApplied: false };
    }
    await requireBuilds(deps, plan, "--open-public-ssh");
    deps.reporter.info(
      "Public SSH is open on the servers as opscrew/plan.yaml says; provision checks the cloud firewalls follow it.",
    );
    // An earlier run may have stopped before the cloud firewalls opened: this computer on the
    // network reaches the servers there until provision opens them.
    const closed = closedPlan(plan);
    const hasPrivatePath =
      (await networkDevice(deps, plan)) !== undefined ||
      (plan.network?.mesh !== undefined && (await localMeshConnected(deps, services)));
    const reach = hasPrivatePath
      ? await openingReach(deps, closed, plan, await commandOf(deps, "--open-public-ssh"))
      : new Map<string, DeployPlan>();
    const provision = await provisionStep(deps, options, finish, reachedAt(reach, closed));
    return { open: true, provision, hostPlanHashes: [], hostApplied: false };
  }
  // Provision runs after the servers' own plans, and stops without a native game's Steam login (#636).
  await requireSteamLogin(deps, plan);
  await requireBuilds(deps, plan, "--open-public-ssh");
  const command = await commandOf(deps, "--open-public-ssh");
  const open = reopenedPlan(plan);
  const reach = await openingReach(deps, plan, open, command);
  await requireReadableServers(deps, plan, services, reach);
  const outcomes = await publicSshPlans(deps, plan, {
    open: true,
    allowedCidrs: open.security.sshAllowedCidrs,
    command,
    services,
    planOnly: options.planOnly,
    reach,
  });
  await writePlanIfChanged(deps, withApprovals(open, outcomes));
  const provision = await provisionStep(deps, options, finish, reachedAt(reach, plan));
  if (options.planOnly === true) {
    return {
      open: false,
      provision,
      hostPlanHashes: outcomeSummary(outcomes).hostPlanHashes,
      hostApplied: false,
      pendingHostPlans: pendingOf(plan, outcomes),
    };
  }
  deps.reporter.success(
    `Public SSH is open again to ${listText(open.security.sshAllowedCidrs)}, as opscrew/plan.yaml says.`,
  );
  const { hostPlanHashes, applied: hostApplied } = outcomeSummary(outcomes);
  return { open: true, provision, hostPlanHashes, hostApplied };
}
