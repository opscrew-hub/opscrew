/**
 * Add-ons on a Docker Swarm (Feature 113, FR-11318), the user's own or one in their Portainer:
 * `opscrew addon enable|disable` only write the plan, and `opscrew provision` deploys or removes
 * each `opscrew-<addon>` stack after its own plan is approved by its hash. Status reads the stacks'
 * services and says how to reach each add-on, which listens only on the data node's own 127.0.0.1.
 */
import {
  inspectSwarmAddonState,
  inspectSwarmHost,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import {
  BESZEL_PORT,
  enabledSwarmAddons,
  HEADSCALE_HTTP_PORT,
  portainerStackName,
  portainerTarget,
  SWARM_GITEA_HTTP_PORT,
  type SwarmAddonKind,
  swarmAddonRecordIn,
  swarmAddonStackName,
  swarmPrivateServices,
} from "@opscrew/iac-templates";
import {
  ADDON_MEMORY_DEFAULTS,
  type DeployPlan,
  MONITORING_GRAFANA_PORT,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { MONITORING_VERSIONS, monitoringDays, withMonitoring } from "../monitoring/settings";
import { parseSwarmReplicas } from "../own/swarm";
import { swarmPortainerLines } from "../portainer/status";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import type { ProvisionServices } from "../provision/types";
import { generatedValuesFile } from "../shared/app-secrets";
import { connectOwnServer } from "../shared/own-server";
import { portainerClientFor } from "../shared/portainer-stacks";
import { BESZEL_EMAIL } from "./secrets";
import { ADDON_NAMES, ADDON_PHASE } from "./settings";

/** One service of an add-on's stack, and its running copies out of those it should have. */
export interface SwarmAddonService {
  name: string;
  running: number;
  wanted: number;
}

/** An add-on the plan has on a Docker Swarm, as `opscrew addon status` shows it. Never a secret. */
export interface SwarmAddonState {
  addon: SwarmAddonKind;
  /** Its own stack (`opscrew-<addon>`). */
  stack: string;
  /** What runs and how to reach it, in plain words. */
  about: string[];
  /** Read from the Swarm; empty when the stack isn't there, absent when not read. */
  services?: SwarmAddonService[];
  /** The other app's stack whose project's settings the stack has, instead of this project's. */
  owner?: string;
}

/** The add-ons' names in messages. */
export const SWARM_ADDON_NAMES: Readonly<Record<SwarmAddonKind, string>> = {
  ...ADDON_NAMES,
  monitoring: "Self-hosted monitoring",
  gitea: "Self-hosted Gitea",
  headscale: "Self-hosted Headscale",
  portainer: "Portainer",
};

/** The collaborators that read a Swarm: the own server's shell, or the user's Portainer. */
export type SwarmReadServices = Pick<ProvisionServices, "own" | "portainer">;

/** `opscrew addon enable monitoring` on a Swarm: its settings, always as a stack beside the app. */
export function swarmMonitoring(
  plan: DeployPlan,
  asked: { metricsDays?: number; logsDays?: number },
): DeployPlan {
  const current = plan.observability?.monitoring;
  const grafana = plan.observability?.grafanaCloud;
  return withMonitoring(plan, {
    enabled: true,
    where: { kind: "app" },
    versions: {
      ...MONITORING_VERSIONS,
      ...(grafana?.enabled === true ? { alloy: grafana.version } : {}),
    },
    retention: {
      ...monitoringDays(asked, current?.retention),
      // The schema's own default: nothing here reads the data node's disk.
      metricsMaxGb: current?.retention.metricsMaxGb ?? 5,
    },
    memoryMb: current?.memoryMb ?? { ...ADDON_MEMORY_DEFAULTS.monitoring },
  });
}

/** The node every add-on's data and dashboard is on, in words. */
function dataNode(plan: DeployPlan): string {
  return plan.target.provider === "own"
    ? "the Swarm's data node (the server OpsCrew logs in to)"
    : "the Swarm's data node";
}

/** How to reach what listens on `port` of the data node's own 127.0.0.1. */
function throughNode(plan: DeployPlan, port: number, open: string): string {
  return `It listens only on ${dataNode(plan)} itself, on 127.0.0.1:${port}. From a computer that can log in to that node, run \`ssh -N -L ${port}:127.0.0.1:${port} <user>@<data node>\` and keep it running, then open ${open}.`;
}

/** How an add-on with a hostname of its own is served there: by what the user puts in front. */
function behindProxy(plan: DeployPlan, hostname: string, port: number): string {
  return `It listens only on ${dataNode(plan)} itself, on 127.0.0.1:${port}: to serve it at https://${hostname}, put a reverse proxy with HTTPS on that node in front of it.`;
}

/** What each add-on of `plan` runs on its Swarm and how to reach it (nothing is contacted). */
function aboutAddon(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  addon: SwarmAddonKind,
): string[] {
  const { files } = deps.paths;
  const here = "(on this computer only)";
  switch (addon) {
    case "monitoring":
      return [
        `${SWARM_ADDON_NAMES.monitoring}: Prometheus, Loki and Grafana run on the data node, and Grafana Alloy on every node sends its figures and the containers' logs to them.`,
        throughNode(plan, MONITORING_GRAFANA_PORT, `http://localhost:${MONITORING_GRAFANA_PORT}`),
        `Log in as admin; the password is monitoring.grafanaAdminPassword in ${generatedValuesFile(deps)} ${here}.`,
      ];
    case "beszel": {
      const beszel = plan.observability?.beszel;
      if (beszel?.mode === "agent") {
        return [
          `Beszel ${beszel.version}: its agent runs on every node and reports to your hub at ${beszel.hubUrl}.`,
        ];
      }
      return [
        `Beszel ${beszel?.version}: its dashboard runs on the data node, and its agent on every node.`,
        throughNode(plan, BESZEL_PORT, `http://localhost:${BESZEL_PORT}`),
        `Log in as ${BESZEL_EMAIL}; the password is the "password" in ${files.beszelSecrets} ${here}.`,
      ];
    }
    case "grafana-cloud": {
      const grafana = plan.observability?.grafanaCloud;
      const share = grafana?.logSampling ?? 100;
      return [
        `Grafana Cloud: Grafana Alloy ${grafana?.version} runs on every node and sends the node's figures to ${grafana?.metrics?.url} and the containers' logs${share < 100 ? ` (${share}% of the lines)` : ""} to ${grafana?.logs?.url}. Open your Grafana Cloud stack to search them.`,
      ];
    }
    case "gitea": {
      const { gitea } = plan;
      return [
        `Self-hosted Gitea ${gitea?.version} runs on the data node.`,
        behindProxy(plan, String(gitea?.hostname), SWARM_GITEA_HTTP_PORT),
        ...(gitea?.ssh.enabled === true
          ? [`Git over SSH listens there too, on 127.0.0.1:${gitea.ssh.port}.`]
          : []),
        `Log in as ${gitea?.adminUser}; the password is the "adminPassword" in ${files.giteaSecrets} ${here}.`,
      ];
    }
    case "headscale": {
      const open = swarmPrivateServices(plan);
      return [
        `Self-hosted Headscale ${plan.headscale?.version} runs on the data node.`,
        behindProxy(plan, String(plan.headscale?.hostname), HEADSCALE_HTTP_PORT),
        open.length === 0
          ? "Its policy lets no device reach anything, since the plan has no private service on."
          : `Its policy lets your people's devices reach only the app's ${listText(open.map(({ name, port }) => `${name} (port ${port})`))}, through a Tailscale container you add to the app's network (docs/guide/docker-swarm.md shows how).`,
      ];
    }
    case "portainer":
      return swarmPortainerLines(String(plan.portainer?.version));
  }
}

/** The add-ons of `plan` on its Swarm, from the plan and this computer only. */
export function swarmAddonsOf(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan): SwarmAddonState[] {
  return enabledSwarmAddons(plan).map((addon) => ({
    addon,
    stack: swarmAddonStackName(addon),
    about: aboutAddon(deps, plan, addon),
  }));
}

/** `states` with their stacks' services among `services`, as the manager lists them. */
export function withSwarmServices(
  states: readonly SwarmAddonState[],
  services: readonly { stack?: string; name: string; replicas: string }[],
): SwarmAddonState[] {
  return states.map((state) => ({
    ...state,
    services: services
      .filter((service) => service.stack === state.stack)
      .map(({ name, replicas }) => {
        const read = parseSwarmReplicas(replicas) ?? { running: 0, desired: 1 };
        return {
          name: name.slice(state.stack.length + 1),
          running: read.running,
          wanted: read.desired,
        };
      }),
  }));
}

/** `states` with whose settings each stack has, when that is another project's than `own`'s. */
export function withSwarmOwners(
  states: readonly SwarmAddonState[],
  own: string,
  owners: Readonly<Record<string, { owner?: string } | undefined>>,
): SwarmAddonState[] {
  return states.map((state) => {
    const owner = owners[state.stack]?.owner;
    return owner === undefined || owner === own ? state : { ...state, owner };
  });
}

/** States of a Swarm task that is on its way to running. */
const STARTING = new Set([
  "new",
  "pending",
  "assigned",
  "accepted",
  "preparing",
  "ready",
  "starting",
]);

/** The add-ons' stacks as they are now, read from the Swarm's manager or through Portainer. */
export async function readSwarmAddons(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { hostKey?: string | undefined; services?: SwarmReadServices | undefined } = {},
): Promise<SwarmAddonState[]> {
  const states = swarmAddonsOf(deps, plan);
  if (states.length === 0) return [];
  const { services = {} } = options;
  if (plan.target.provider !== "portainer") {
    const { remote } = await connectOwnServer(deps, {
      hostKey: options.hostKey,
      services: services.own,
    });
    deps.reporter.step("Reading the add-ons' services on your Docker Swarm (read-only)");
    const facts = await inspectSwarmHost(remote);
    const { managedStacks } = await inspectSwarmAddonState(remote);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the add-ons' Docker Swarm services (read-only)",
      phase: ADDON_PHASE,
      target: "own server",
      decision: "allow",
    });
    return withSwarmOwners(
      withSwarmServices(states, facts.services),
      swarmStackName(plan.app.name),
      managedStacks,
    );
  }
  const client = portainerClientFor(deps, {
    connection: await requirePortainerConnection(deps, plan),
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  const { environmentId } = portainerTarget(plan.target);
  deps.reporter.step("Reading the add-ons' services in your Portainer (read-only)");
  const read: SwarmAddonState[] = [];
  const stacks = await client.listStacks(environmentId);
  const owners: Record<string, { owner?: string }> = {};
  for (const state of states) {
    const stack = stacks.find(({ name }) => name.toLowerCase() === state.stack);
    if (stack !== undefined) {
      owners[state.stack] = swarmAddonRecordIn(await client.getStackFile(stack.id));
    }
    const found = await client.swarmStackState(environmentId, state.stack, {});
    read.push({
      ...state,
      services: found.map(({ name, replicas, tasks }) => {
        const count = (of: (state: string) => boolean) =>
          tasks.filter((task) => of(task.state)).length;
        const running = count((one) => one === "running");
        return {
          name: name.slice(state.stack.length + 1),
          running,
          // A service on every node has no number of copies: its tasks tell.
          wanted: Math.max(replicas, running + count((one) => STARTING.has(one))),
        };
      }),
    });
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "read the add-ons' Swarm services (read-only)",
    phase: ADDON_PHASE,
    target: "portainer",
    decision: "allow",
  });
  return withSwarmOwners(read, portainerStackName(plan), owners);
}

/** How the services of an add-on's stack are; nothing when they were not read. */
export function swarmAddonHealth(state: SwarmAddonState): string | undefined {
  const { services, stack } = state;
  if (services === undefined) return undefined;
  if (services.length === 0) {
    return `the stack ${stack} isn't on the Swarm: \`opscrew provision\` deploys it.`;
  }
  const down = services.filter(({ running, wanted }) => running < Math.max(wanted, 1));
  if (down.length === 0) return `every service of the stack ${stack} runs.`;
  return `of the stack ${stack}, ${listText(down.map(({ name, running, wanted }) => `${name} runs ${running} of ${wanted}`))}. \`docker service ps ${stack}_${down[0]?.name}\` on the Swarm's manager says why.`;
}

/** An add-on's text for `opscrew addon status`: what runs, how to reach it and how it is. */
export function describeSwarmAddon(state: SwarmAddonState): string {
  const health = swarmAddonHealth(state);
  return [
    ...state.about,
    ...(state.owner === undefined
      ? []
      : [
          `  The stack ${state.stack} has the settings of ${state.owner}, whose project set it up. The lines above are this project's plan: what runs may differ, and a password for it is in that project's files.`,
        ]),
    ...(health === undefined ? [] : [`  Now ${health}`]),
  ].join("\n");
}

/** `opscrew status`'s lines of the add-ons on a Swarm: one each, or why they were not read. */
export async function swarmAddonStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  read: () => Promise<SwarmAddonState[]>,
): Promise<string[]> {
  if (enabledSwarmAddons(plan).length === 0) return [];
  try {
    const states = await read();
    return [
      "Add-ons (`opscrew addon status` says how to open them):",
      ...states.map(
        (state) =>
          `  ${SWARM_ADDON_NAMES[state.addon]}: ${swarmAddonHealth(state)}${state.owner === undefined ? "" : ` It has the settings of ${state.owner}.`}`,
      ),
    ].map((line) => deps.redactor.redact(line));
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [
      deps.redactor.redact(`OpsCrew could not read the add-ons' stacks. ${errorText(error)}`),
    ];
  }
}

/** `opscrew addon open` on a Swarm: how to reach the add-on, whose tunnel is the user's own. */
export function openSwarmAddon(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: DeployPlan,
  addon: SwarmAddonKind,
): void {
  const state = swarmAddonsOf(deps, plan).find((one) => one.addon === addon);
  if (state === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${SWARM_ADDON_NAMES[addon]} is off for this app.`,
      {
        hint: `Turn it on with \`opscrew addon enable ${addon}\`, then run \`opscrew provision\`.`,
      },
    );
  }
  deps.reporter.info(describeSwarmAddon(state));
}
