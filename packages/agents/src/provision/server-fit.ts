import { otherActiveApps, tunnelOf } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { AGENT_SERVICE } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudTarget,
  linuxGsmOf,
  replicasOn,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { onAppServer } from "../design/placement";
import { ownServerFreeDiskGb, ownServerMemory, type ServerApp } from "../design/sizing";
import { providerProfile, vpsConnector } from "../providers";
import { appMemoryMb, serverEdgeMemoryMb } from "../shared/memory";
import { ownServerFacts } from "../shared/own-server";
import { hostDescription } from "../shares/first-app";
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
 * 96 MB (FR-4020), and so do another app's where its containers there show its agent. A native
 * game counts its `linuxgsm.memoryMb`, and until it's installed, the server's free disk must hold
 * its `diskGb` plus room for its updates (spec FR-9432).
 * @throws OpsCrewError `PHASE_PRECONDITION` in design's words, ending "Nothing was changed.",
 * saying to run design and `again` after lowering the limits, or what frees the disk.
 */
export function requireServerFit(
  deps: Pick<PhaseDeps, "reporter">,
  plan: DeployPlan,
  inspected: Pick<OwnServerInspection, "facts" | "first">,
  again: string,
  agent = false,
): void {
  const { facts, first } = inspected;
  requireGameDisk(plan, inspected, again);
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
            proxy: hostDescription(first.plan).web !== false,
          },
        ]),
    ...otherActiveApps(facts.apps, plan.app.name).map((record) => ({
      name: record.app,
      memoryMb: withAgent(record.app, record.memoryMb),
      tunnel: tunnelOf(facts, record.app).installed,
      proxy: record.web !== false,
    })),
  ];
  if (others.length === 0 && !agent) return;
  const serverMb = ownServerFacts(facts).memoryGb * 1024;
  // Apps that share the server share its Caddy, which then has at least its default limit. It runs
  // only when one of them serves the web (spec FR-9431).
  const edgeMb = serverEdgeMemoryMb(
    plan,
    others.length > 0,
    others.some((app) => app.proxy !== false),
  );
  const memory = ownServerMemory(
    serverMb,
    appServerMb(plan) + (agent ? AGENT_TOTAL_MEMORY_MB : 0),
    others,
    edgeMb,
    undefined,
    others.length > 0
      ? { again }
      : {
          server: "Your server",
          hint: loneServerHint(
            serverMb,
            appServerMb(plan),
            edgeMb,
            again,
            `add memory to the server, then run \`opscrew design\` and \`${again}\` again`,
          ),
        },
  );
  if (memory?.refused !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
      hint: memory.refused.hint,
    });
  }
  if (memory?.warning !== undefined) deps.reporter.warn(memory.warning);
}

/**
 * Refuses a native game with `diskGb` that isn't installed yet when the server's free disk is under
 * its `diskGb` plus room for its updates and logs (spec FR-9432); an installed game's files already
 * take their disk.
 */
function requireGameDisk(
  plan: DeployPlan,
  { facts, first }: Pick<OwnServerInspection, "facts" | "first">,
  again: string,
): void {
  const diskGb = linuxGsmOf(plan)?.diskGb;
  if (diskGb === undefined) return;
  const installed = (facts.linuxGsm ?? []).some((game) => game.app === plan.app.name && game.home);
  if (installed) return;
  const needGb = ownServerFreeDiskGb(plan, diskGb);
  const freeGb = ownServerFacts(facts).diskFreeGb;
  if (freeGb >= needGb) return;
  const server = first === undefined ? "Your server" : `The server of "${first.plan.app.name}"`;
  const room =
    first === undefined
      ? "Free disk on your server or add to it"
      : `Free disk on it, or give it a larger size from the folder of "${first.plan.app.name}" (target.serverType in its opscrew/plan.yaml, then \`opscrew provision\` there)`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${server} has ${freeGb} GB of free disk, and this game needs ${needGb} GB: its diskGb, ${diskGb} GB, and ${needGb - diskGb} GB for its updates and logs. Nothing was changed.`,
    {
      hint: `${room}, or lower linuxgsm.diskGb in opscrew/declared.yaml; then run \`${again}\` again.`,
    },
  );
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
  // The provider's dated static list, as design reads it without a token: a type's memory is fixed.
  const catalog = vpsConnector(target.provider, { ...deps, env: {} }).catalog();
  const offers = await catalog.listOffers(target.location);
  const memoryGb = offers.find((offer) => offer.id === target.serverType)?.memoryGb;
  if (memoryGb === undefined) return;
  const serverMb = Math.round(memoryGb * 1024);
  const appMb = appServerMb(plan);
  const edgeMb = serverEdgeMemoryMb(plan, false);
  const memory = ownServerMemory(serverMb, appMb + AGENT_TOTAL_MEMORY_MB, [], edgeMb, undefined, {
    server: `The ${target.serverType} ${providerProfile(target.provider).serverNoun}`,
    hint: loneServerHint(
      serverMb,
      appMb,
      edgeMb,
      again,
      // A type set by hand: design would pick its own again, so provision alone applies it.
      `set a server type with more memory in target.serverType, then run \`${again}\` again`,
    ),
  });
  if (memory?.refused !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
      hint: memory.refused.hint,
    });
  }
  if (memory?.warning !== undefined) deps.reporter.warn(memory.warning);
}

/**
 * The hint when a server holding this app alone, with OpsCrew's agent, has too little memory: when
 * the app fits without the agent, a first design didn't count the agent's 96 MB and designing again
 * does; else lower the limits or `otherwise` (more memory for the server, and what to run then).
 */
function loneServerHint(
  serverMb: number,
  appMb: number,
  edgeMb: number,
  again: string,
  otherwise: string,
): string {
  return ownServerMemory(serverMb, appMb, [], edgeMb)?.refused === undefined
    ? `OpsCrew's agent for the dashboard takes ${AGENT_TOTAL_MEMORY_MB} MB, which a first design doesn't count. Run \`opscrew design\` again, which counts it now that opscrew/plan.yaml exists, then run \`${again}\` again.`
    : `Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), or ${otherwise}.`;
}

/** The memory limits on the app's server: its containers and a PostgreSQL standby there (057). */
function appServerMb(plan: DeployPlan): number {
  const here = onAppServer(plan);
  return appMemoryMb({ ...here, services: [...here.services, ...replicasOn(plan, APP_SERVER)] });
}
