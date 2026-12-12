import { otherActiveApps, tunnelOf } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { AGENT_SERVICE } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget, replicasOn } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { onAppServer } from "../design/placement";
import { staticCatalog } from "../design/run";
import { ownServerMemory, type ServerApp } from "../design/sizing";
import { appMemoryMb, serverEdgeMemoryMb } from "../shared/memory";
import { ownServerFacts } from "../shared/own-server";
import { containerService } from "../status/components";
import { AGENT_TOTAL_MEMORY_MB } from "./agent";
import type { OwnServerInspection } from "./own";

/**
 * Design's memory check, run again by provision before it plans anything (FR-3024): on the app's
 * own server as `inspected` found it, the plan's limits on the app's server must fit beside the
 * other OpsCrew apps there (a second app's first app, from its plan, and the active records of
 * every other app, this app's own left out), the edge and the system's reserve. A server that holds
 * other apps is checked, so a limit raised by hand in opscrew/plan.yaml can't overcommit it, and so
 * is one that holds this app alone when the agent runs, whose 96 MB design may not have counted.
 * A PostgreSQL standby there (057) counts with its pooler's 32 MB, as its primary would.
 * Below 15% free it warns and goes on. With OpsCrew's agent (`agent`), this app's limits include its
 * 96 MB (FR-4020), and so do another app's where its containers there show its agent.
 * @throws OpsCrewError `PHASE_PRECONDITION` in design's words, ending "Nothing was changed.",
 * saying to run design and `again` after lowering the limits.
 */
export function requireServerFit(
  deps: Pick<PhaseDeps, "reporter">,
  plan: DeployPlan,
  inspected: Pick<OwnServerInspection, "facts" | "first">,
  again: string,
  agent = false,
): void {
  const { facts, first } = inspected;
  /** `memoryMb` of the app `name`, with its agent's 96 MB where its containers show the agent. */
  const withAgent = (name: string, memoryMb: number) =>
    memoryMb +
    (facts.containers.some(
      (container) =>
        container.project === name && containerService(name, container.name) === AGENT_SERVICE,
    )
      ? AGENT_TOTAL_MEMORY_MB
      : 0);
  const others: ServerApp[] = [
    ...(first === undefined
      ? []
      : [
          {
            name: first.plan.app.name,
            memoryMb: withAgent(first.plan.app.name, appMemoryMb(first.plan)),
            tunnel: false,
          },
        ]),
    ...otherActiveApps(facts.apps, plan.app.name).map((record) => ({
      name: record.app,
      memoryMb: withAgent(record.app, record.memoryMb),
      tunnel: tunnelOf(facts, record.app).installed,
    })),
  ];
  if (others.length === 0 && !agent) return;
  const memory = ownServerMemory(
    ownServerFacts(facts).memoryGb * 1024,
    appServerMb(plan) + (agent ? AGENT_TOTAL_MEMORY_MB : 0),
    others,
    // Apps that share the server share its Caddy, which then has at least its default limit.
    serverEdgeMemoryMb(plan, others.length > 0),
    undefined,
    { again },
  );
  if (memory?.refused !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
      hint: memory.refused.hint,
    });
  }
  if (memory?.warning !== undefined) deps.reporter.warn(memory.warning);
}

/**
 * The same check on the server OpsCrew creates at a cloud provider for this app alone, when
 * OpsCrew's agent runs: a first design has no opscrew/plan.yaml to read the agent from, so it sizes
 * the server without the agent's 96 MB (FR-4020). The server type's memory is the provider's
 * dated list's; a type the list doesn't have is not checked.
 * @throws OpsCrewError `PHASE_PRECONDITION` in design's words, ending "Nothing was changed."; when
 * the agent is what overfills the server, saying to run design again, which then counts it.
 */
export async function requireCloudServerFit(
  deps: PhaseDeps,
  plan: DeployPlan,
  again: string,
): Promise<void> {
  const { target } = plan;
  if (!isCloudTarget(target)) return;
  const { catalog } = await staticCatalog(deps, target.provider, target.location);
  const offers = await catalog.listOffers(target.location);
  const memoryGb = offers.find((offer) => offer.id === target.serverType)?.memoryGb;
  if (memoryGb === undefined) return;
  const serverMb = Math.round(memoryGb * 1024);
  const appMb = appServerMb(plan);
  const edgeMb = serverEdgeMemoryMb(plan, false);
  const agentTips = ownServerMemory(serverMb, appMb, [], edgeMb)?.refused === undefined;
  const memory = ownServerMemory(serverMb, appMb + AGENT_TOTAL_MEMORY_MB, [], edgeMb, undefined, {
    server: target.serverType,
    hint: agentTips
      ? `OpsCrew's agent for the dashboard takes ${AGENT_TOTAL_MEMORY_MB} MB, which a first design doesn't count. Run \`opscrew design\` again, which counts it now that opscrew/plan.yaml exists, then run \`${again}\` again.`
      : `Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), or run \`opscrew design\` again for a server type with more memory, then run \`${again}\` again.`,
  });
  if (memory?.refused !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
      hint: memory.refused.hint,
    });
  }
  if (memory?.warning !== undefined) deps.reporter.warn(memory.warning);
}

/** The memory limits on the app's server: its containers and a PostgreSQL standby there (057). */
function appServerMb(plan: DeployPlan): number {
  const here = onAppServer(plan);
  return appMemoryMb({ ...here, services: [...here.services, ...replicasOn(plan, APP_SERVER)] });
}
