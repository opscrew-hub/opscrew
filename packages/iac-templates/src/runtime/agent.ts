// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  gameServerRuntimeOf,
  isHostingTarget,
  isServerlessTarget,
  servicesOn,
} from "@opscrew/plan-schema";
import { AGENT_SCRIPT } from "@opscrew/server-agent";
import {
  PROXY_SOCKET,
  PROXY_SOCKET_DIR,
  PROXY_VOLUME,
  proxyService,
  renderAgentCaddyfile,
} from "../addons/proxy";
import { IMAGES } from "../pins";
import { runtimeDir } from "../runtime-dir";
import { isOwnSwarmPlan } from "../swarm/own";
import type { RenderContext, RenderedFile } from "../types";
import {
  ACTIVE_WORKERS_DIR,
  environmentName,
  planFilePath,
  processServices,
  scaledWorkers,
} from "../workflow/shared";
import { memoryLimit } from "./components";
import { hardened } from "./services";

/** OpsCrew's agent's Compose service (ADR 0036). */
export const AGENT_SERVICE = "opscrew-agent";

/** The agent's read-only Docker proxy's Compose service. */
export const AGENT_PROXY_SERVICE = "opscrew-agent-proxy";

/** The agent's own network: it reaches the internet and nothing of the app's. */
export const AGENT_NETWORK = "agent";

/** The agent's memory limit (Node with a 32 MB heap). */
export const AGENT_MEMORY_MB = 64;

/** The agent's proxy's memory limit, as the add-ons' proxy has. */
export const AGENT_PROXY_MEMORY_MB = 32;

/** Where the agent reads the env files it redacts. */
const ENV_DIR = "/run/opscrew/env";

/**
 * Where OpsCrew's agent can't run for `plan` (FR-4002), in words after "can't run" or "installs
 * none": previews, the user's Portainer, this computer, the user's own Docker Swarm, a hosting
 * account, a site, a mail server; undefined on the app's server of a server OpsCrew created or one
 * the user owns.
 */
export function agentUnavailable(plan: DeployPlan): string | undefined {
  const { target } = plan;
  if (plan.environment?.previews !== undefined) return "for previews";
  if (target.provider === "portainer") return "in your existing Portainer";
  if (target.provider === "localhost") return "on this computer";
  if (isOwnSwarmPlan(plan)) return "on your own Docker Swarm";
  if (isHostingTarget(target)) return "on a hosting account";
  if (isServerlessTarget(target)) return "for a site without a server of its own";
  if (plan.mailServer !== undefined) return "on a mail server";
  return undefined;
}

/**
 * Refuses `serverAgent` (either value) where the agent can't run ({@link agentUnavailable}), and
 * when one of the plan's services, workers or cron jobs is named as one of the agent's two services
 * (the deploy starts and removes those by name).
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export function checkServerAgent(
  plan: DeployPlan,
  serverAgent: RenderContext["serverAgent"],
): void {
  if (serverAgent === undefined) return;
  const where = agentUnavailable(plan);
  if (where !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew's agent for the dashboard runs only on the app's server, a server OpsCrew created or one you own, so it can't run ${where}.`,
      {
        hint:
          plan.mailServer !== undefined
            ? "Leave OpsCrew's agent off for a mail server, then run `opscrew provision` again."
            : "Remove the agent's token from the environment's secrets where your repository is, then run `opscrew provision` again.",
      },
    );
  }
  const names = [
    ...plan.services.map((service) => ({ what: "service", name: service.name })),
    ...plan.processes.workers.map((worker) => ({ what: "worker", name: worker.name })),
    ...plan.processes.cron.map((job) => ({ what: "cron job", name: job.name })),
  ];
  const taken = names.find(({ name }) => name === AGENT_SERVICE || name === AGENT_PROXY_SERVICE);
  if (taken !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${taken.what} \`${taken.name}\` in ${planFilePath(plan)} has a name OpsCrew's agent uses for itself.`,
      { hint: `Rename it in ${planFilePath(plan)}, then run \`opscrew provision\` again.` },
    );
  }
}

/**
 * The Compose services whose logs and status the agent offers: `app`, the workers and cron that run
 * (`processServices`), and each enabled service on the app's server (as `plannedComponents` lists
 * them on it). Not the release, the seed, the edge, a service on an extra server or the agent's own.
 */
export function offeredServices(plan: DeployPlan): string[] {
  return [
    "app",
    ...processServices(plan),
    ...servicesOn(plan, APP_SERVER).map((service) => service.name),
  ];
}

/**
 * The offered services that autoscaling adds copies of or stops (feature 100): `app` when the web
 * copies scale, and each scaled worker.
 */
function scaledServices(plan: DeployPlan): string[] {
  return [...(plan.scaling?.autoscale === undefined ? [] : ["app"]), ...scaledWorkers(plan)];
}

/**
 * The agent's mount of {@link ACTIVE_WORKERS_DIR} when a worker scales, read-only: one file per
 * worker with server names in it, and nothing else of `.controllers`, which holds the copies' SSH key.
 * Docker must not create it: a folder of root's would lock the controller out. The deploy's upload does.
 */
function activeWorkersMount(plan: DeployPlan): object[] {
  if (scaledWorkers(plan).length === 0) return [];
  return [
    {
      type: "bind",
      source: `./${ACTIVE_WORKERS_DIR}`,
      target: "/run/opscrew/active-workers",
      read_only: true,
      bind: { create_host_path: false },
    },
  ];
}

/** A Compose variable the deploy writes into `.env`, required. */
function deployId(name: string): string {
  return `\${${name}:?${name} is not set; deploy with the OpsCrew workflow}`;
}

/**
 * Data-model 5's two services in the app's Compose project, with the `agent` network and the
 * proxy's `docker_ro` volume:
 * - the agent, on the pinned Node image as the deploy user, on its own network only, with a
 *   read-only root, no capabilities and 64 MB; it reads `app.env` and each env file of a service on
 *   the app's server (for redaction), the deploy's progress and output, the lists of scaled workers
 *   that may run ({@link activeWorkersMount}), and Docker through the proxy's socket;
 * - the proxy, the add-ons' read-only Docker proxy with `agent/Caddyfile`, no network and 32 MB.
 */
export function agentServices(
  plan: DeployPlan,
  opscrewVersion: string,
): {
  services: Record<string, object>;
  networks: Record<string, object>;
  volumes: Record<string, object>;
} {
  const envFiles = ["app.env", ...servicesOn(plan, APP_SERVER).map((s) => `${s.name}.env`)];
  const scaled = scaledServices(plan);
  const agent = {
    image: IMAGES.nodeAlpine.ref,
    command: ["node", "--max-old-space-size=32", "/agent/agent.mjs"],
    restart: "unless-stopped",
    user: `${deployId("OPSCREW_DEPLOY_UID")}:${deployId("OPSCREW_DEPLOY_GID")}`,
    env_file: ["agent.env"],
    environment: {
      OPSCREW_APP: plan.app.name,
      OPSCREW_ENVIRONMENT: environmentName(plan),
      OPSCREW_PROJECT: plan.app.name,
      OPSCREW_SERVICES: offeredServices(plan).join(","),
      ...(scaled.length > 0 && { OPSCREW_SCALED_SERVICES: scaled.join(",") }),
      // A bare-metal game has no container here.
      ...(plan.gameServer !== undefined &&
        gameServerRuntimeOf(plan) === "docker" && { OPSCREW_GAME_SERVICE: "app" }),
      OPSCREW_VERSION: opscrewVersion,
      DOCKER_HOST: PROXY_SOCKET,
    },
    volumes: [
      "./agent/agent.mjs:/agent/agent.mjs:ro",
      ...envFiles.map((file) => `./${file}:${ENV_DIR}/${file}:ro`),
      "./.deploy-progress:/run/opscrew/deploy-progress:ro",
      "./.deploy-output:/run/opscrew/deploy-output:ro",
      ...activeWorkersMount(plan),
      `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`,
    ],
    networks: [AGENT_NETWORK],
    read_only: true,
    ...memoryLimit(AGENT_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
  };
  return {
    services: {
      [AGENT_SERVICE]: agent,
      [AGENT_PROXY_SERVICE]: proxyService(AGENT_PROXY_MEMORY_MB, "./agent/Caddyfile"),
    },
    networks: { [AGENT_NETWORK]: {} },
    volumes: { [PROXY_VOLUME]: {} },
  };
}

/**
 * The agent's files in {@link runtimeDir}, which the deploy copies to the app's folder:
 * `agent/agent.mjs`, the agent's `script` (the bundle), and `agent/Caddyfile`, its proxy's
 * allow-list bound to the app's containers.
 * @throws OpsCrewError `INTERNAL` for an empty script: the bundle's stub must never ship.
 */
export function agentFiles(plan: DeployPlan, script: string = AGENT_SCRIPT): RenderedFile[] {
  if (script.length === 0) {
    throw new OpsCrewError("INTERNAL", "This build of OpsCrew has no script for OpsCrew's agent.", {
      hint: "This is a bug in OpsCrew: please report it with the command you ran.",
    });
  }
  const dir = `${runtimeDir(plan)}/agent`;
  const scope = { project: plan.app.name, services: offeredServices(plan) };
  return [
    { path: `${dir}/agent.mjs`, content: script, kind: "runtime" },
    { path: `${dir}/Caddyfile`, content: renderAgentCaddyfile(scope), kind: "runtime" },
  ];
}
