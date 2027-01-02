/**
 * `opscrew rotate <service>…` on the user's own Docker Swarm over SSH (#631), the app's own secrets
 * included: each service's `begin` and `finish` run in the container Swarm labels with the stack,
 * the service and the node its data stays on, looked up before every command, the values on SSH's
 * standard input. The new values reach the app's stack in rounds (`./swarm-switch`) through one
 * Swarm plan, sent again for each: the stack file as the last deploy wrote it but for its run
 * number, with the image that runs, and the values that run but for those of the rotation. Its hash
 * is bound into the rotation's (or its undo's) one approval.
 *
 * GitHub has no login to that Swarm, so nothing is paused there. The hold on the manager
 * (`.snapshots/.held` saying `rotation <hash>`, taken under the deploys' own lock) keeps every
 * other computer's deploy from changing the stack until the rotation or its undo has run to its
 * end; on this computer, provision also refuses while the rotation is unfinished.
 */
import { posix } from "node:path";
import {
  applySwarmPlan,
  holdSwarmApp,
  inspectSwarmHost,
  lastSwarmRotation,
  planSwarmDeploy,
  recordSwarmGeneration,
  releaseSwarmApp,
  requireSwarmTurn,
  type SwarmConfigFile,
  type SwarmHold,
  type SwarmHostFacts,
  type SwarmHostPlan,
  swarmFileDigests,
  swarmPlanHash,
  swarmServiceEnv,
  swarmServiceExec,
  swarmServiceStart,
  swarmServiceVersions,
  swarmStackFilePath,
  swarmStackName,
  swarmStackState,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, RemoteExec } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, realSleep, sha256Hex } from "@opscrew/core";
import {
  portainerSecretVariables,
  previousValueVariables,
  ROTATION_HOLDER,
  SNAPSHOT_GENERATIONS,
  swarmAppVariable,
  swarmOneShots,
  swarmStackEnvKeys,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  ownSwarmStack,
  ownSwarmStackEnv,
  readOwnSwarmPin,
  requireRunningImages,
  resolveOwnSwarmNode,
  runningStackValues,
} from "../own/swarm";
import { lastSwarmRun, type SwarmWait } from "../own/swarm-stages";
import { readRequirements } from "../provision/render";
import type { ProvisionServices } from "../provision/types";
import { registerAppSecrets } from "../shared/app-secrets";
import { connectOwnServer } from "../shared/own-server";
import { heldPreviousValues } from "../shared/portainer-stacks";
import { appFingerprints, serviceFingerprints } from "./app-values";
import {
  boundHash,
  type DockerRotation,
  type DockerRotationOptions,
  type DockerUndo,
  rotateThroughDocker,
} from "./portainer-localhost";
import {
  type HeldServiceState,
  leavingValues,
  presentSides,
  requireSteadyStack,
  roundSides,
  runInService,
  type StackSides,
  type SwitchRound,
  sideValues,
  switchRounds,
  waitForRound,
} from "./swarm-switch";
import { serviceValues, swapAppRecord } from "./values";
import {
  asItBegan,
  type PendingRotation,
  type RotationValues,
  rotateCommand,
} from "./values-pending";

/** Where it runs, in the plan's and the reporter's words. */
const WHERE = "on your Docker Swarm";

/** The app's stack as the manager had it when this command looked. */
interface Manager {
  remote: RemoteExec;
  facts: SwarmHostFacts;
  dataNodeId: string;
  /** The app's own environment, which holds its secrets. */
  app: ReadonlyMap<string, string>;
  /** The value that runs for each of the stack's variables. */
  running: ReadonlyMap<string, string>;
  /** The run this command sends the stack as: the next one. */
  run: number;
  /** The last rotation that ended there, from before the values were read. */
  rotated: string;
  /** The stack file of a run, and what else the deploy sends. */
  render: (run: number) => ReturnType<typeof ownSwarmStack>;
  hold: SwarmHold;
  /** How far an earlier run of the command got; undefined while nothing was changed yet. */
  step: PendingRotation["step"] | undefined;
}

/** The Swarm plan the approval covers, with the values its rounds send. */
interface Prepared {
  plan: SwarmHostPlan;
  hash: string;
  stackContent: string;
  configFiles: readonly SwarmConfigFile[];
  /** The SHA-256 of the manager's files the plan was made beside, by path. */
  files: ReadonlyMap<string, string>;
  /** The stack's environment with the app and its services on these sides. */
  envOf: (on: StackSides) => Record<string, string>;
  /** The hash the approval is bound to: the rotation's, the plan's and the rounds'. */
  bound: string;
  /** Whether this command's run is on the Swarm already. */
  started: boolean;
}

/**
 * What the hold on the manager calls the rotation of `values`: always the same, while the
 * rotation's own hash changes when it goes on with a new Swarm plan.
 */
function holderOf(values: RotationValues): string {
  const { names, services, app } = values;
  const id = { names, services: serviceFingerprints(services), app: appFingerprints(app) };
  return `${ROTATION_HOLDER} ${sha256Hex(canonicalJson(id))}`;
}

/**
 * Rotates the generated secrets of the services `names` of `plan`'s environment, and the app's own
 * secrets they name, on the user's own Docker Swarm (`rotateThroughDocker`). Refused before
 * anything changes when SSH reaches another Swarm or node than the one with the app's data, the app
 * doesn't run as its last deploy from this computer left it, or another rotation holds it. With
 * `options.undo`, the unfinished rotation's undo.
 * @throws OpsCrewError as `rotateThroughDocker`, and `PHASE_PRECONDITION` for those refusals.
 */
export async function rotateOwnSwarmServices(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: DockerRotationOptions & { services?: Pick<ProvisionServices, "own" | "sleep"> } = {},
): Promise<DockerRotation | DockerUndo> {
  const { root, environment, app: key } = deps.paths;
  const flags = await commandFlags(root, environment, key);
  const command = rotateCommand(names, flags);
  const again = options.undo === true ? `${command} --undo` : command;
  const stack = swarmStackName(plan.app.name);
  const stackFile = swarmStackFilePath(plan.app.name);
  let found: Manager | undefined;
  let prepared: Prepared | undefined;
  const manager = (): Manager => {
    if (found === undefined) throw new Error("The Swarm's manager is read before anything else.");
    return found;
  };
  /** The refusal of an app that doesn't run as this computer's last deploy left it. */
  const notAsDeployed = async (why: string, step: Manager["step"]) =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `${why}, so OpsCrew does not ${step === undefined ? "rotate yet" : "go on with the rotation"}. Nothing was changed.`,
      {
        hint:
          step === undefined
            ? `Run \`opscrew provision${flags}\` first, then \`${again}\` again.`
            : await asItBegan(deps, command, step),
      },
    );
  /** The stack's variables of the services' secrets that `values` changes. */
  const rotatedVariables = (values: RotationValues) =>
    portainerSecretVariables(plan).filter(
      ({ service, secret }) => values.services[service]?.[secret] !== undefined,
    );
  /** The app's services as the Swarm runs them, and which of the values `leaving` each holds. */
  const watch = (leaving: Readonly<Record<string, string>>): SwarmWait<HeldServiceState> => ({
    stack,
    clock: deps.clock,
    sleep: options.services?.sleep ?? realSleep,
    async state() {
      const { remote } = manager();
      const state = await swarmStackState(remote, stack);
      const env = await swarmServiceEnv(remote, stack).catch(() => undefined);
      if (env === undefined) return undefined;
      return state?.map((service) => {
        const texts = [...(env.get(service.name)?.values() ?? [])];
        const holds = Object.entries(leaving)
          .filter(([, value]) => texts.some((text) => text.includes(value)))
          .map(([name]) => name);
        return { ...service, holds };
      });
    },
  });
  /**
   * Plans the stack's next run, sent once for each of `rounds` with that round's values. `sent`:
   * an earlier run of the command may have sent the stack.
   */
  const planRounds = async (
    values: RotationValues,
    rounds: readonly SwitchRound[],
    identity: string,
    sent: boolean,
  ): Promise<{ hash: string; what: string }> => {
    const { remote, facts, running, run, render, step } = manager();
    const { rendered, configFiles, ports } = render(run);
    // The whole stack alone: the release command stays at rest.
    const whole = { stack: rendered.stack, configs: rendered.configs };
    const at = (path: string) => `${posix.dirname(stackFile)}/${path}`;
    const files = await swarmFileDigests(remote, [
      stackFile,
      ...configFiles.map(({ path }) => at(path)),
    ]);
    // A round that was cut may have written its file and not sent it.
    const ours = (sent ? [run - 1, run] : [run - 1]).map((number) =>
      sha256Hex(render(number).rendered.stack.content),
    );
    if (
      !ours.includes(files.get(stackFile) ?? "") ||
      configFiles.some(({ path, content }) => files.get(at(path)) !== sha256Hex(content))
    ) {
      throw await notAsDeployed(
        "The app's stack files on your Docker Swarm differ from what the plan and this version of OpsCrew write there",
        step,
      );
    }
    const swarmPlan = planSwarmDeploy(facts, {
      app: plan.app.name,
      stackContent: whole.stack.content,
      configFiles,
      ports,
      ownedByOpsCrew: true,
    });
    if (swarmPlan.findings.length > 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't change the app's stack on your Docker Swarm yet: ${swarmPlan.findings.map(({ message }) => message).join(" ")} Nothing was changed.`,
        { hint: swarmPlan.findings.map(({ hint }) => hint).join(" ") },
      );
    }

    // Every value stays the one that runs, but for the rotation's.
    const keys = swarmStackEnvKeys(whole.stack.content);
    const previous = previousValueVariables(plan);
    const live = Object.fromEntries(
      [...manager().app].filter(
        ([name]) => keys.includes(swarmAppVariable(name)) || previous.includes(name),
      ),
    );
    const appNames = Object.keys(live);
    const appKeys = appNames.map(swarmAppVariable);
    const sides = {
      old: await serviceValues(deps, plan, values, "old"),
      new: await serviceValues(deps, plan, values, "new"),
    };
    // After a round that was cut, the app may have either side.
    const back = { from: sides.new, to: sides.old };
    const forth = { from: sides.old, to: sides.new };
    const old = swapAppRecord(plan, live, values, back, "old");
    const apps = { old, new: swapAppRecord(plan, old, values, forth, "new") };
    const envOf = (on: StackSides) => {
      const of = sideValues(on, sides);
      const opscrew = Object.fromEntries([
        ...keys.filter((name) => !appKeys.includes(name)).map((name) => [name, running.get(name)]),
        ...rotatedVariables(values).map(({ service, secret, variable }) => [
          variable,
          of[service]?.[secret],
        ]),
      ]);
      const app = apps[on.app];
      return ownSwarmStackEnv(whole, { app, appNames, opscrew }, heldPreviousValues(plan, app));
    };
    const planned = swarmPlanHash(swarmPlan);
    // The approval covers the rounds too, which the stack file doesn't name.
    const what = rounds.map((round) => round.what);
    const hash = sha256Hex(canonicalJson({ plan: planned, rounds: what }));
    prepared = {
      plan: swarmPlan,
      hash: planned,
      stackContent: whole.stack.content,
      configFiles,
      files,
      envOf,
      bound: boundHash(identity, hash),
      started: false,
    };
    return {
      hash,
      what: `The Swarm plan's hash: ${planned}. It deploys the stack ${stack} from ${stackFile} (sha256 ${sha256Hex(whole.stack.content).slice(0, 12)}) with the image that runs now, ${what.length === 1 ? "once" : `${what.length} times`}: ${listText(what)}.`,
    };
  };
  /** Sends `round` with the values of `on`, only under the rotation's (or its undo's) `approval`. */
  const send = async (round: SwitchRound, on: StackSides, approval: ApprovalRecord | undefined) => {
    const { remote, hold, run, rotated } = manager();
    if (prepared === undefined) {
      throw new OpsCrewError("INTERNAL", "The rotation's Swarm plan was not planned before it.");
    }
    // Its hash is bound into the approval's, as the approval store records it.
    if (approval?.approved !== true || approval.planHash !== prepared.bound) {
      throw new OpsCrewError(
        "INTERNAL",
        "The rotation's Swarm plan is applied only under the approval bound to its hash.",
      );
    }
    await deps.approvals.assertApprovedRemoteExec(prepared.bound);
    await applySwarmPlan(remote, prepared.plan, {
      approvedHash: prepared.hash,
      turn: { run, started: prepared.started, again, holder: hold.holder, rotated },
      stackContent: prepared.stackContent,
      configFiles: prepared.configFiles,
      env: prepared.envOf(on),
    });
    // Only the services that run once say which deploy sent them.
    prepared.started = swarmOneShots(plan).length > 0;
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `deploy Swarm stack "${stack}" (${prepared.hash.slice(0, 12)}), ${round.what}`,
      target: "own server",
      decision: "allow",
    });
  };

  return rotateThroughDocker(
    deps,
    plan,
    names,
    {
      target: "own-swarm",
      where: WHERE,
      valuesText:
        "The app's stack gets the new values through one Swarm plan, sent again for each step under this approval (the values over SSH's standard input, never in a file or on a command line). Docker Swarm replaces the copies of the services a step changes, and OpsCrew goes on once every copy runs on it and none from before is left.",
      async check(_steps, values, _hash, step) {
        await registerAppSecrets(deps, plan);
        deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
        const { remote } = await connectOwnServer(deps, { services: options.services?.own });
        const facts = await inspectSwarmHost(remote);
        await deps.audit.append({
          kind: "remote-exec",
          actor: "opscrew",
          action: "inspect Docker Swarm manager (read-only)",
          target: "own server",
          decision: "allow",
        });
        const { clusterId, dataNodeId } = await resolveOwnSwarmNode(deps.paths, plan, facts, again);
        const pin = await readOwnSwarmPin(deps.paths);
        if (
          pin?.image === undefined ||
          pin.unfinished === true ||
          !facts.stacks.some(({ name }) => name === stack)
        ) {
          throw await notAsDeployed(
            "The app has no finished deploy to your Docker Swarm from this computer",
            step,
          );
        }
        const { image } = pin;
        const rotated = await lastSwarmRotation(remote, stack);
        const services = await swarmServiceEnv(remote, stack);
        const run = lastSwarmRun(services) + 1;
        const contactEmail = (await readRequirements(deps))?.contactEmail;
        const context = contactEmail ? { acmeEmail: contactEmail } : {};
        // A rotation changes values only: every service goes back with the image that runs, also an older
        // one than this OpsCrew pins. `opscrew provision` moves it, and says so first.
        const images = await requireRunningImages(plan, stack, remote, facts, again, true);
        const render = (number: number) =>
          ownSwarmStack(plan, context, dataNodeId, image, String(number), undefined, images, true);
        const running = runningStackValues(render(run).rendered, stack, services);
        const hold = { clusterId, stackName: stack, holder: holderOf(values) };
        const app = services.get(`${stack}_app`) ?? new Map<string, string>();
        found = { remote, facts, dataNodeId, app, running, run, rotated, render, hold, step };
        // Before the approval: another computer's rotation, or a release command that runs.
        const turn = { run, started: false, again, holder: hold.holder, rotated };
        await requireSwarmTurn(remote, stack, turn);
        for (const { service, secret, variable } of rotatedVariables(values)) {
          const pair = values.services[service]?.[secret];
          const has = running.get(variable);
          if (has !== undefined && (has === pair?.old || has === pair?.new)) continue;
          throw await notAsDeployed(
            `${service} runs on your Docker Swarm with another ${secret} than this computer keeps`,
            step,
          );
        }
        // A run that ended inside its first `begin` may have changed a login without recording it: the
        // app is then unhealthy until this rotation goes on, or is undone.
        if (step !== undefined) return;
        await requireSteadyStack(watch({}), plan);
        const versions = await swarmServiceVersions(remote, stack);
        if (versions.find(({ name }) => name === `${stack}_app`)?.image !== image) {
          throw await notAsDeployed(
            "The app runs another version on your Docker Swarm than the last one deployed from this computer",
            step,
          );
        }
      },
      prepare: (values, identity, untouched, switched, dropped) =>
        planRounds(
          values,
          switchRounds(plan, values, "new", 0, dropped).slice(switched),
          identity,
          !untouched,
        ),
      prepareUndo: (values, identity, begun) =>
        planRounds(values, switchRounds(plan, values, "old", begun), identity, true),
      async switchedTo(values) {
        const { remote, render, run } = manager();
        const services = await swarmServiceEnv(remote, stack);
        const running = runningStackValues(render(run).rendered, stack, services);
        const app = services.get(`${stack}_app`);
        const has = [
          ...rotatedVariables(values).map(({ service, secret, variable }) => ({
            value: running.get(variable),
            pair: values.services[service]?.[secret],
          })),
          ...Object.entries(values.app ?? {}).map(([name, pair]) => ({
            value: app?.get(name) ?? "",
            pair,
          })),
        ];
        if (has.some(({ value, pair }) => value !== pair?.old && value !== pair?.new)) {
          return "other";
        }
        // The app and its workers hold the services' values within others, such as an address.
        const leaving = Object.values(leavingValues(values, "new"));
        const once = swarmOneShots(plan).map((name) => `${stack}_${name}`);
        const held = [...services].some(
          ([name, env]) =>
            !once.includes(name) &&
            [...env.values()].some((text) => leaving.some((value) => text.includes(value))),
        );
        return held || has.some(({ value, pair }) => value !== pair?.new) ? "old" : "new";
      },
      async locked(fn) {
        const { remote, hold, run, rotated } = manager();
        await holdSwarmApp(remote, hold, { run, again, rotated }, prepared?.files ?? new Map());
        return fn();
      },
      release: () => releaseSwarmApp(manager().remote, manager().hold),
      // Its snapshots name it (T2514), as on a server.
      generation(service, generation) {
        const { remote, hold } = manager();
        return recordSwarmGeneration(remote, hold, {
          file: SNAPSHOT_GENERATIONS,
          ...{ service, generation },
        });
      },
      startCommand(service) {
        const { remote, dataNodeId } = manager();
        return swarmServiceStart(remote, { stackName: stack, service, nodeId: dataNodeId });
      },
      async exec(service, words, values) {
        const { remote, hold, dataNodeId } = manager();
        const pinned = { stackName: stack, service, nodeId: dataNodeId };
        const exitCode = await runInService(watch({}), plan, service, () =>
          swarmServiceExec(remote, hold, pinned, words, values),
        );
        if (exitCode !== undefined) return exitCode;
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `${service} does not run on the node ${dataNodeId} of your Docker Swarm, so OpsCrew could not change its value.`,
          { hint: `\`docker stack ps ${stack}\` on the manager shows why.` },
        );
      },
      // The values reach the services with the stack alone.
      async writeValues() {},
      rounds: (to, values, begun, dropped) =>
        switchRounds(plan, values, to, begun, dropped).map((round) => ({
          what: round.what,
          async run(approval) {
            const wait = watch(leavingValues(values, to));
            // Sent again, only some of the stack may have the old values.
            const on =
              to === "new" && !dropped
                ? roundSides(plan, round)
                : await presentSides(wait, plan, round);
            await send(round, on, approval);
            await waitForRound(
              wait,
              plan,
              round,
              "OpsCrew sends the stack again when the command runs again.",
            );
          },
        })),
      async switchApp() {
        throw new Error("A Docker Swarm switches in rounds.");
      },
    },
    options,
  );
}
