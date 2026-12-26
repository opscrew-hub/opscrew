import {
  inspectSwarmHost,
  swarmServiceVersions,
  swarmStackName,
  swarmStackState,
} from "@opscrew/connector-ssh-host";
import { errorText, isUserFacingError } from "@opscrew/core";
import { swarmOneShots } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { checkLeftOut } from "../check/settings";
import type { PhaseDeps } from "../context";
import {
  longRunning,
  readOwnSwarmPin,
  SWARM_SHOWS,
  SWARM_UNFINISHED,
  SWARM_UPDATES,
} from "../own/swarm";
import { oneShotResults } from "../own/swarm-stages";
import { hasDeployment } from "../shared";
import { connectOwnServer } from "../shared/own-server";
import { componentStatusLines } from "./components";
import { ownSwarmDeploysReport } from "./deploys";
import type { ComponentStatusOptions, ComponentStatusReport } from "./run";

/**
 * `status` of an app on the user's own Docker Swarm, read over SSH from its manager, read-only: each
 * service of the stack with its copies and how its last update went, then the version that runs.
 * Before the first deploy the plan's components only; a manager that can't be read is a note.
 */
export async function ownSwarmStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> } = {},
): Promise<ComponentStatusReport> {
  const planned = componentStatusLines(plan, undefined);
  // Recorded before the first stage, so a first deploy that stopped there counts too (#619).
  if (!hasDeployment(plan) && (await readOwnSwarmPin(deps.paths)) === undefined) {
    return { lines: planned };
  }
  const stack = swarmStackName(plan.app.name);
  try {
    await options.check?.();
    const { remote } = await connectOwnServer(deps, {
      hostKey: options.hostKey,
      services: options.services?.own,
    });
    deps.reporter.step("Reading the app's services on your Docker Swarm (read-only)");
    const facts = await inspectSwarmHost(remote);
    const versions = await swarmServiceVersions(remote, stack);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the app's Docker Swarm services (read-only)",
      target: "own server",
      decision: "allow",
    });
    const prefix = `${stack}_`;
    const services = facts.services.filter((service) => service.stack === stack);
    if (services.length === 0) {
      return {
        lines: [
          ...planned,
          deps.redactor.redact(
            `The stack ${stack} isn't on your Docker Swarm. \`opscrew provision\` deploys it again.`,
          ),
        ],
      };
    }
    const state =
      swarmOneShots(plan).length === 0 ? [] : ((await swarmStackState(remote, stack)) ?? []);
    const once = oneShotResults(plan, stack, state).map(({ text }) => `  ${text}`);
    const pin = await readOwnSwarmPin(deps.paths);
    const lines = longRunning(plan, services).map(({ name, replicas }) => {
      const update = versions.find((version) => version.name === name)?.update ?? "";
      const said = SWARM_UPDATES[update];
      return `  ${name.slice(prefix.length)}: ${replicas} running${said === undefined ? "" : `; ${said}`}`;
    });
    // An app without a website has only its workers and its scheduled jobs.
    const app = ["app", ...plan.processes.workers.map(({ name }) => name), "cron"]
      .map((service) => versions.find(({ name }) => name === prefix + service)?.image)
      .find((image) => image !== undefined);
    const noCheck = checkLeftOut(plan);
    const deploys = await ownSwarmDeploysReport(deps, plan, options, app);
    return {
      lines: [
        `Services of the stack ${stack} on your Docker Swarm:`,
        ...[...lines, ...once].map((line) => deps.redactor.redact(line)),
        ...(pin?.unfinished === true ? [`  ${SWARM_UNFINISHED}`] : []),
        `  ${SWARM_SHOWS}`,
        "",
        ...deploys.lines,
        ...(noCheck === undefined ? [] : ["", noCheck]),
      ],
      deploys: deploys.deploys,
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        ...planned,
        deps.redactor.redact(`OpsCrew could not read your Docker Swarm. ${errorText(error)}`),
      ],
    };
  }
}
