/**
 * `opscrew rotate <service>…` in the user's Portainer (025 plan.md 4.): each service's `begin` and
 * `finish` run in its container through Docker's exec on Portainer's Docker proxy, the values only
 * in the exec's environment; the new values reach the app's stack through its stack plan (ADR
 * 0012: values by their keyed fingerprints), planned and shown before the rotation's approval,
 * its hash bound into the rotation's, and applied under that one approval, which creates again
 * the containers whose values changed. An undo's stack plan asks its own `stack-apply` approval.
 * The app's deploys are paused in GitHub as the servers' rotation pauses them
 * (`withDeploysPausedUntilDone`: still paused after a failure, until the rotation or its undo is
 * run to its end). OpsCrew changes nothing else in Portainer and never its host.
 *
 * On a Docker Swarm (#631) a service's container is the one Swarm labels with the stack, the
 * service and the node its data stays on, looked up before every command, and the stack is sent in
 * rounds (`./swarm-switch`): each has its own stack plan, all planned and shown before the one
 * approval and bound into its hash, and is over once every copy runs on it.
 */
import { dockerClient } from "@opscrew/connector-docker";
import type { PortainerClient } from "@opscrew/connector-portainer";
import type { ApprovalRecord } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, realSleep, sha256Hex } from "@opscrew/core";
import {
  portainerSnapshotsVolume,
  portainerStackName,
  portainerTarget,
  snapshotParts,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { withDeploysPausedUntilDone } from "../move/deploys";
import type { SwarmWait } from "../own/swarm-stages";
import { appDataNode, swarmDataNode } from "../portainer/swarm";
import { setupGitHub } from "../provision/credentials";
import { requireNoCloudflareMove } from "../provision/guard";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import {
  type PlannedStacks,
  type PortainerStacksSetup,
  portainerStacksFor,
} from "../provision/portainer-flow";
import type { ProvisionServices } from "../provision/types";
import type { AppEnvironment } from "../shared/app-env";
import { deployPauseOf } from "../shared/deploy-pause";
import { gitClient } from "../shared/github";
import { portainerClientFor } from "../shared/portainer-stacks";
import { hidePortainerAddress } from "../shared/server-address";
import { partlyChanged, placeOf, readStopped, stackContainers } from "../snapshot/portainer";
import {
  boundHash,
  type DockerRotation,
  type DockerRotationOptions,
  type DockerRound,
  type DockerUndo,
  rotateThroughDocker,
} from "./portainer-localhost";
import { refusePreviewServices } from "./previews";
import {
  type HeldServiceState,
  leavingValues,
  presentSides,
  requireReleaseAtRest,
  requireSteadyStack,
  roundSides,
  runInService,
  type Side,
  type StackSides,
  type SwitchRound,
  sideValues,
  switchRounds,
  waitForRound,
} from "./swarm-switch";
import { type ServiceValues, serviceSides, swapAppRecord } from "./values";
import { type RotationValues, readPendingRotation, rotateCommand } from "./values-pending";

/** What a rotation in Portainer reaches; each defaults to the real one. */
export interface PortainerRotationServices {
  /** Provision's services: Portainer's client, GitHub, Cloudflare, the engine, sleep and clock. */
  provision?: ProvisionServices;
  /** Docker on the environment through Portainer's proxy (default: the recorded Portainer's). */
  docker?: Pick<PortainerClient, "listContainers" | "containerExec" | "containerInspect">;
}

/**
 * Refuses to rotate, or to undo it, while a restore's data is partly changed in the app's stack
 * (#571): both set the stack up again, whose own check then keeps the app from starting, with the
 * services' values changed and the deploys paused.
 */
async function requireWholeData(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: PortainerClient,
  provision: ProvisionServices,
  recorded: readonly string[],
): Promise<void> {
  const { environmentId } = portainerTarget(plan.target);
  if (snapshotParts(plan).length === 0) return;
  const volume = portainerSnapshotsVolume(plan);
  const volumes = await client.listVolumes(environmentId);
  if (!volumes.some(({ name }) => name === volume)) return;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const node = await appDataNode(deps.paths, plan, client);
  const docker = dockerClient(
    provision.docker?.(APP_SERVER) ?? client.dockerProxyTransport(environmentId, node?.name),
  );
  const place = placeOf(client, docker, {
    plan,
    recorded,
    flags,
    ...(node === undefined ? {} : { node }),
  });
  const { parts, services } = await readStopped(place, await stackContainers(place));
  if (parts.size === 0) return;
  const { what, commands, older, keep } = partlyChanged(place, parts, services);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${what} ${WHERE}, and no version may start on it, so OpsCrew does not rotate or undo a rotation: the app would not start. Nothing was changed.`,
    { hint: `Run ${commands} first, then run the same command again. ${older} ${keep}` },
  );
}

/** Where it runs, in the plan's and the reporter's words. */
const WHERE = "in your Portainer";

/**
 * `environment` with the new side of `values`: the services' secrets (`to`), and the app's settings
 * swapped as on a server (`swapAppRecord`, which stops on a value of the user's own that quotes one).
 * With `on`, only where a round of a Swarm's switch has the new side.
 */
function withNewValues(
  plan: DeployPlan,
  environment: AppEnvironment,
  values: RotationValues,
  sides: { from: ServiceValues; to: ServiceValues },
  on?: StackSides,
): AppEnvironment {
  const { from, to } = sides;
  const services = {
    ...environment.values.services,
    ...(on === undefined ? to : sideValues(on, { old: from, new: to })),
  };
  if (on?.app === "old") {
    return { ...environment, values: { ...environment.values, services } };
  }
  const app = swapAppRecord(plan, environment.values.app, values, sides, "new");
  return { ...environment, values: { ...environment.values, app, services } };
}

/** `<hash> (2 changes)`, as the rotation's approval names a stack plan. */
function plannedText({ hash, changes }: PlannedStacks): string {
  return `${hash} (${changes} ${changes === 1 ? "change" : "changes"})`;
}

/**
 * Rotates the generated secrets of the services `names` of `plan`'s environment in the user's
 * Portainer (`rotateThroughDocker`): before the approval, the app's stack plan with the new values
 * (`portainerStacksFor`), shown and bound into the rotation's hash; once approved, the deploys
 * paused for the whole run, `begin` and `finish` through Docker's exec there, and that stack plan
 * applied under the rotation's approval (on a Docker Swarm, a stack plan for each round).
 * With `options.undo`, the unfinished rotation's undo, whose stack plan has its own approval.
 * @throws OpsCrewError as `rotateThroughDocker` and provision's preconditions, before anything
 * changes when Portainer or GitHub can't be reached.
 */
export async function rotatePortainerServices(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: DockerRotationOptions & { services?: PortainerRotationServices } = {},
): Promise<DockerRotation | DockerUndo> {
  requireNoCloudflareMove(plan);
  const { root, environment, app } = deps.paths;
  refusePreviewServices(plan, environment, await commandFlags(root, environment, app));
  const { environmentId, swarm } = portainerTarget(plan.target);
  const stack = portainerStackName(plan);
  // The rotation never asks for the app's values: one missing shows as a change of the stack.
  const { askEnv: _ask, askEnvBatch: _askBatch, ...provision } = options.services?.provision ?? {};
  let docker: PortainerRotationServices["docker"];
  /** Portainer itself, whatever `options.services.docker` is, and the volumes the last apply recorded. */
  const portainer = async () => {
    const connection = await requirePortainerConnection(deps, plan);
    // Portainer's address (and its host name) is never printed.
    hidePortainerAddress(deps.redactor, connection.url);
    const client = portainerClientFor(deps, {
      connection,
      token: requirePortainerToken(deps),
      client: provision.portainer?.client,
    });
    return { client, recorded: connection.created.volumes };
  };
  const connect = async () => {
    docker ??= options.services?.docker ?? (await portainer()).client;
    return docker;
  };
  const command = async () => {
    const { root, environment, app } = deps.paths;
    return rotateCommand(names, await commandFlags(root, environment, app));
  };
  /** The app's stacks, with the values this computer keeps (`rewrite`: changed first). */
  const stacksFor = async (
    rewrite?: (environment: AppEnvironment) => AppEnvironment,
  ): Promise<PortainerStacksSetup> =>
    portainerStacksFor(deps, plan, provision, {
      phase: "provision",
      command: await command(),
      ...(rewrite === undefined ? {} : { rewrite }),
    });
  /** A stack plan the rotation's approval covers, planned before it, with its round on a Swarm. */
  type Prepared = { setup: PortainerStacksSetup; planned: PlannedStacks; round?: SwitchRound };
  let prepared: { stacks: Prepared[]; bound: string } | undefined;
  /** Whether the stack plans shown before the approval are still those of the stack as it runs now. */
  let stillAsPlanned = async (): Promise<boolean> => true;
  let dataNode: string | undefined;
  /** On a Docker Swarm, the node the services' data and containers stay on. */
  const swarmNode = async (): Promise<string> => {
    if (dataNode !== undefined) return dataNode;
    const { swarmId = "", swarmNodeId: nodeId } = await (await portainer()).client.dockerInfo(
      environmentId,
    );
    const environment = {
      id: environmentId,
      name: WHERE,
      ...(nodeId === undefined ? {} : { swarm: { id: swarmId, nodeId } }),
    };
    dataNode = await swarmDataNode(deps.paths, plan, { environment }, await command());
    return dataNode;
  };
  /**
   * The running container of `service` in the app's stack, when there is one. On a Swarm it is
   * found by its labels every time: each start of a task makes another container.
   */
  const containerOf = async (service: string) => {
    const containers = await (await connect()).listContainers(environmentId);
    if (swarm !== true) {
      return containers.find((c) => c.project === stack && c.service === service && c.running);
    }
    const node = await swarmNode();
    return containers.find(
      ({ running, swarm: task }) =>
        running &&
        task?.stack === stack &&
        task.service === `${stack}_${service}` &&
        task.node === node,
    );
  };
  /** The app's services as the Swarm runs them, and which of the values `leaving` each holds. */
  const watch = (leaving: Record<string, string> = {}): SwarmWait<HeldServiceState> => ({
    stack,
    clock: deps.clock,
    sleep: provision.sleep ?? realSleep,
    state: async () => (await portainer()).client.swarmStackState(environmentId, stack, leaving),
  });
  /** Applies the stack plan shown (`round`'s on a Swarm), only under the rotation's `approval`. */
  const applyPrepared = async (approval: ApprovalRecord | undefined, round?: SwitchRound) => {
    const mine = prepared?.stacks.find((each) => each.round?.what === round?.what);
    if (prepared === undefined || mine === undefined) {
      throw new OpsCrewError("INTERNAL", "The rotation's stack plan was not planned before it.");
    }
    // Its hash is bound into the approval's, as the approval store records it.
    if (approval?.approved !== true || approval.planHash !== prepared.bound) {
      throw new OpsCrewError(
        "INTERNAL",
        "The rotation's stack plan is applied only under the approval bound to its hash.",
      );
    }
    await deps.approvals.assertApprovedRemoteExec(prepared.bound);
    await mine.setup.stacks.apply(mine.planned, approval);
  };
  /** The rounds of a Swarm's switch to `to`; an undo's stack plans ask their own approvals. */
  const rounds = (
    to: Side,
    values: RotationValues,
    begun: number,
    dropped: boolean,
  ): DockerRound[] =>
    switchRounds(plan, values, to, begun, dropped).map((round) => ({
      what: round.what,
      async run(approval) {
        const wait = watch(leavingValues(values, to));
        if (to === "new") {
          await applyPrepared(approval, round);
        } else {
          const sides = await serviceSides(deps, plan, values, "new");
          const on = await presentSides(wait, plan, round);
          const setup = await stacksFor((environment) =>
            withNewValues(plan, environment, values, sides, on),
          );
          await setup.stacks.step(setup.outputs, { planOnly: false });
        }
        await waitForRound(
          wait,
          plan,
          round,
          `If Docker Swarm went back to the settings before, send the stack again too: in Portainer, open Stacks → ${stack} and choose "Pull and redeploy".`,
        );
      },
    }));
  return rotateThroughDocker(
    deps,
    plan,
    names,
    {
      target: "portainer",
      where: WHERE,
      valuesText:
        swarm === true
          ? "The app's stack gets the new values through the stack plans shown above, applied in that order under this approval (the values by their fingerprints only). Docker Swarm replaces the copies of the services each one changes, and OpsCrew goes on once every copy runs on it and none from before is left."
          : "The app's stack gets the new values through its stack plan, shown above and applied under this approval (the values by their fingerprints only); Portainer creates the containers whose values changed again, the app's among them.",
      async check(_steps, _values, _hash, step) {
        const { client, recorded } = await portainer();
        await requireWholeData(deps, plan, client, provision, recorded);
        // A run that ended inside its first `begin` may have changed a login without recording it: the
        // app is then unhealthy until this rotation goes on, or is undone.
        if (swarm === true && step === undefined) await requireSteadyStack(watch(), plan);
      },
      ...(swarm === true ? { rounds } : {}),
      async prepare(values, identity, untouched, switched, dropped) {
        // Before the switch began: with the old values the stack plan is empty, or it holds
        // changes the rotation did not make, which its approval must not carry.
        if (untouched) {
          const current = await stacksFor();
          const planned = await current.stacks.plan(current.outputs);
          if (planned.changes > 0) {
            const { root, environment, app } = deps.paths;
            // Provision refuses while a rotation is unfinished.
            const begun = ((await readPendingRotation(deps))?.step ?? "planned") !== "planned";
            const again = await command();
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              `The app's stacks in your Portainer have changes besides the rotation's (${planned.changes} ${planned.changes === 1 ? "change" : "changes"} with the values this computer keeps; the stack plan is shown above), so OpsCrew doesn't ${begun ? "go on with the rotation" : "rotate"} yet. Nothing was changed.`,
              {
                hint: begun
                  ? `Run \`${again} --undo\` to put the old values back, which leaves the stacks as they are. Or give this computer what the app got elsewhere since the rotation began (the values the stack plan names, a newer plan), then run \`${again}\` again to go on.`
                  : `Run \`opscrew provision${await commandFlags(root, environment, app)}\` first so the stacks are as the plan says, then run the command again.`,
              },
            );
          }
        }
        const sides = await serviceSides(deps, plan, values, "new");
        const planFor = async (round?: SwitchRound): Promise<Prepared> => {
          const on = round && roundSides(plan, round);
          const setup = await stacksFor((environment) =>
            withNewValues(plan, environment, values, sides, on),
          );
          const planned = await setup.stacks.plan(setup.outputs);
          return { setup, planned, ...(round === undefined ? {} : { round }) };
        };
        const planAll = async (): Promise<{ stacks: Prepared[]; hash: string }> => {
          if (swarm !== true) {
            const only = await planFor();
            return { stacks: [only], hash: only.planned.hash };
          }
          const stacks: Prepared[] = [];
          for (const round of switchRounds(plan, values, "new", 0, dropped).slice(switched)) {
            deps.reporter.step(`Planning the stack for ${round.what}`);
            stacks.push(await planFor(round));
          }
          return {
            stacks,
            hash: sha256Hex(canonicalJson(stacks.map((each) => each.planned.hash))),
          };
        };
        const { stacks, hash } = await planAll();
        prepared = { stacks, bound: boundHash(identity, hash) };
        stillAsPlanned = async () => (await planAll()).hash === hash;
        const said = stacks.map(({ planned }) => plannedText(planned)).join(", ");
        return {
          hash,
          what:
            swarm === true
              ? `The stack plans' hashes, in that order: ${said}.`
              : `Its stack plan's hash: ${said}.`,
        };
      },
      async switchedTo(values) {
        const sides = await serviceSides(deps, plan, values, "new");
        const now = await stacksFor((environment) =>
          withNewValues(plan, environment, values, sides),
        );
        if ((await now.stacks.plan(now.outputs)).changes === 0) return "new";
        // The values this computer keeps are the old ones until the rotation's end.
        const before = await stacksFor();
        return (await before.stacks.plan(before.outputs)).changes === 0 ? "old" : "other";
      },
      async locked(fn, rotation) {
        // Deploys stay paused after a failure, until the rotation or its undo is run to its end.
        const github = await setupGitHub(deps, gitClient(deps), provision);
        // A deploy may have changed the stack while the approval was open: its plan would put what
        // ran before back. From here on none can.
        const ready = async () => {
          if (swarm === true) await requireReleaseAtRest(watch());
          deps.reporter.step("Reading the app's stacks again, now that no deploy runs");
          if (await stillAsPlanned()) return;
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            "The app's stacks in your Portainer changed since the stack plan you approved, most likely in a deploy, so OpsCrew did not apply it. Nothing was changed.",
            {
              hint: `Run \`${rotation.command}\` again: it shows the new stack plan and asks for its approval.`,
            },
          );
        };
        let began = false;
        try {
          return await withDeploysPausedUntilDone(
            deps,
            github,
            plan,
            provision,
            options.undo === true ? rotation : { ...rotation, ready },
            () => {
              began = true;
              return fn();
            },
          );
        } catch (error) {
          // With its pause gone too, nothing of it is left; one that stayed is its alone.
          const paused = () => deployPauseOf(github, plan).catch(() => "unknown");
          if (!began && (await paused()) === undefined) await rotation.onUnchanged?.();
          throw error;
        }
      },
      async startCommand(service) {
        const container = await containerOf(service);
        if (container === undefined) return undefined;
        const inspected = await (await connect()).containerInspect(
          environmentId,
          container.id,
          container.nodeName,
        );
        return {
          ...(inspected.command === undefined ? {} : { command: inspected.command }),
          ...(inspected.entrypoint === undefined ? {} : { entrypoint: inspected.entrypoint }),
        };
      },
      async exec(service, words, values) {
        const run = async () => {
          const container = await containerOf(service);
          if (container === undefined) return undefined;
          return (await connect()).containerExec(environmentId, container.id, {
            command: words,
            env: { OPSCREW_OLD: values.old, OPSCREW_NEW: values.new },
            node: container.nodeName,
          });
        };
        const exitCode =
          swarm === true ? await runInService(watch(), plan, service, run) : await run();
        if (exitCode !== undefined) return exitCode;
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `${service} does not run in the app's stack ${stack} in your Portainer, so OpsCrew could not change its value.`,
          { hint: `Start the stack in Portainer (Stacks → ${stack}).` },
        );
      },
      // The values this computer keeps are what the stack plan sends.
      async writeValues() {},
      async switchApp(which, approval) {
        if (which === "new") {
          await applyPrepared(approval);
          return;
        }
        // An undo: the stack plan with the old values, approved by its own hash.
        const setup = await stacksFor();
        await setup.stacks.step(setup.outputs, { planOnly: false });
      },
    },
    options,
  );
}
