// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose/Swarm and shell syntax, not JavaScript templates.
/**
 * Docker Swarm stack renderer & validator (feature 075): renders a Compose v3.8 stack file valid
 * for `docker stack deploy` and Portainer Swarm stacks (`Type: 1`).
 *
 * Key differences from standalone Compose (see `specs/075-docker-swarm/research.md`):
 * - `version: "3.8"` header
 * - Zero-downtime rolling updates on stateless services (`deploy.update_config.order: start-first`,
 *   `failure_action: rollback`, `deploy.rollback_config`)
 * - Memory limits under `deploy.resources.limits.memory` (never top-level `mem_limit`)
 * - Restart policy under `deploy.restart_policy` (never top-level `restart`)
 * - Overlay networks (`edge` and `internal` with `internal: true`, both `driver: overlay`)
 * - No `depends_on` conditions, no `env_file`, no `container_name`, no `build`, no `security_opt`
 * - Stateful backing services and local-volume apps (`sqlite`/`files`) pinned to one node
 *   (`deploy.placement.constraints`, default `node.role == manager`) with `replicas: 1` and
 *   `order: stop-first` so local named volumes never float to another node.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type PlanService,
  type PortainerWeb,
  webProcessOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml, stringify } from "yaml";
import {
  appVariables,
  enabledServices,
  renderContext,
  serviceSpec,
  workerVariables,
} from "../catalog";
import type { ServiceSpec } from "../catalog/types";
import { isBuildValue } from "../docker";
import { CADDY_MEMORY_MB } from "../edge";
import { IMAGES } from "../pins";
import {
  PORTAINER_IMAGE_PLACEHOLDER,
  PORTAINER_STACK_VARIABLES,
  portainerServiceVariable,
} from "../portainer-target/stack";
import { previousValueVariables } from "../previous-values";
import { imageEnvironment } from "../railpack-laravel";
import { type RuntimeContext, siteHosts } from "../runtime";
import { renderCompanions } from "../runtime/companions";
import {
  appVolumes,
  crontab,
  renderProcesses,
  renderServices,
  STACK_CRONTAB,
} from "../runtime/components";
import {
  caddyfile,
  cloudflaredService,
  composeLiteral,
  serviceLogging,
  shellQuote,
} from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderedFile } from "../types";
import { hasCronJobs, planFilePath } from "../workflow/shared";

/** Default Swarm placement constraint for stateful services and local-volume apps. */
export const DEFAULT_STATEFUL_CONSTRAINT = "node.role == manager";

/** Swarm stack file name inside the app's runtime directory. */
export const SWARM_STACK_FILE = "swarm-stack.yaml";

/** Options for {@link renderSwarmStack}. */
export interface SwarmStackOptions {
  /**
   * Image reference for the app (and workers/cron). Defaults to {@link PORTAINER_IMAGE_PLACEHOLDER}
   * so CI/deploy workflows can substitute the immutable digest ref.
   */
  image?: string;
  /** Number of `app` replicas for stateless web apps (default `1`, or `plan.app.replicas`). */
  replicas?: number;
  /**
   * Ingress mode for web apps: `caddy` (ports 80/443), `proxy` (publish `proxyPort:80`),
   * `tunnel` (cloudflared), or `none` (non-web app). Defaults to the plan's Portainer web mode
   * when targeting Portainer, `caddy` for web apps on own Swarm, or `none` for non-web apps.
   */
  web?: PortainerWeb | { mode: "none" };
  /**
   * Placement constraint pinning stateful services and local-volume apps (`sqlite`/`files`) to a
   * single node so named volumes stay attached. Defaults to {@link DEFAULT_STATEFUL_CONSTRAINT}.
   */
  statefulConstraint?: string;
  /** Target output path relative to the repo root (default `<runtimeDir>/swarm-stack.yaml`). */
  outputPath?: string;
}

/** Keys that `docker stack deploy` ignores or rejects in Swarm mode. */
const UNSUPPORTED_SWARM_KEYS = [
  "mem_limit",
  "memswap_limit",
  "restart",
  "depends_on",
  "env_file",
  "container_name",
  "build",
  "security_opt",
] as const;

const DB_ENV = [
  ["POSTGRES_USER", PORTAINER_STACK_VARIABLES.dbUser],
  ["POSTGRES_DB", PORTAINER_STACK_VARIABLES.dbName],
  ["POSTGRES_PASSWORD", PORTAINER_STACK_VARIABLES.dbPassword],
] as const;

function swarmStackVariable(service: PlanService, secret: string): string {
  return service.kind === "postgres" && secret === "password"
    ? PORTAINER_STACK_VARIABLES.dbPassword
    : portainerServiceVariable(service.name, secret);
}

function swarmStackRef(service: PlanService, secret: string): string {
  return `\${${swarmStackVariable(service, secret)}}`;
}

function swarmServiceEnvironment(plan: DeployPlan) {
  return (service: PlanService, spec: ServiceSpec): Record<string, string> => {
    const ref = (secret: string) => swarmStackRef(service, secret);
    const environment = spec.environment(renderContext(plan, service, ref));
    if (service.kind !== "postgres") return environment;
    const db = Object.fromEntries(DB_ENV.map(([name, variable]) => [name, `\${${variable}}`]));
    return { ...environment, ...db };
  };
}

function swarmAppEnvKeys(plan: DeployPlan): string[] {
  const keys = new Set<string>();
  for (const service of enabledServices(plan)) {
    const vars = appVariables(renderContext(plan, service, () => ""));
    for (const name of Object.keys(vars)) keys.add(name);
  }
  for (const entry of plan.app.env) {
    if (entry.name !== "PORT" && !isBuildValue(entry)) keys.add(entry.name);
  }
  return [...keys].sort();
}

/** Normalizes Compose memory strings (`512m`, `1024m`) into Swarm deploy syntax (`512M`, `1024M`). */
function normalizeSwarmMemory(raw: unknown, fallbackMb: number): string {
  if (typeof raw === "string") {
    const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kmgKMG])[bB]?$/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return `${match[1]}${match[2].toUpperCase()}`;
    }
  }
  return `${fallbackMb}M`;
}

/**
 * Swarm `deploy` block for one service:
 * - Stateless services get `order: start-first`, `failure_action: rollback`, and `rollback_config`
 *   for zero-downtime rolling updates.
 * - Stateful services get `replicas: 1`, `order: stop-first`, and `placement.constraints` so local
 *   named volumes stay pinned to one node.
 */
function swarmDeployBlock(options: {
  memory: string;
  replicas: number;
  stateful: boolean;
  recreate?: boolean;
  statefulConstraint: string;
  restartCondition?: "any" | "on-failure" | "none";
}): Record<string, unknown> {
  const stopFirst = options.stateful || options.recreate === true;
  const replicas =
    options.stateful || options.recreate === true ? 1 : Math.max(1, options.replicas);
  return {
    mode: "replicated",
    replicas,
    update_config: stopFirst
      ? {
          parallelism: 1,
          delay: "10s",
          failure_action: "pause",
          order: "stop-first",
        }
      : {
          parallelism: 1,
          delay: "10s",
          failure_action: "rollback",
          monitor: "30s",
          order: "start-first",
        },
    ...(!stopFirst
      ? {
          rollback_config: {
            parallelism: 1,
            order: "start-first",
          },
        }
      : {}),
    restart_policy: {
      condition: options.restartCondition ?? "any",
      delay: "5s",
    },
    resources: {
      limits: {
        memory: options.memory,
      },
    },
    ...(stopFirst
      ? {
          placement: {
            constraints: [options.statefulConstraint],
          },
        }
      : {}),
  };
}

/**
 * Strips standalone-only keys (`mem_limit`, `restart`, `depends_on`, `env_file`, `container_name`,
 * `build`, `security_opt`) from a rendered Compose service object and attaches a valid Swarm
 * `deploy` block + log rotation.
 */
function toSwarmService(
  raw: Record<string, unknown>,
  options: {
    fallbackMemoryMb: number;
    replicas: number;
    stateful: boolean;
    recreate?: boolean;
    statefulConstraint: string;
    networks?: readonly string[];
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((UNSUPPORTED_SWARM_KEYS as readonly string[]).includes(key)) continue;
    if (key === "deploy") continue;
    out[key] = value;
  }
  const memory = normalizeSwarmMemory(raw.mem_limit, options.fallbackMemoryMb);
  out.deploy = swarmDeployBlock({
    memory,
    replicas: options.replicas,
    stateful: options.stateful,
    ...(options.recreate === true ? { recreate: true } : {}),
    statefulConstraint: options.statefulConstraint,
  });
  if (out.logging === undefined) {
    out.logging = serviceLogging();
  }
  if (options.networks !== undefined) {
    out.networks = [...options.networks];
  }
  return out;
}

/** Default HTTP healthcheck for Swarm rolling updates (`order: start-first`) on a web app. */
function swarmAppHealthcheck(port: number, healthPath: string): Record<string, unknown> {
  const target = `http://127.0.0.1:${port}${healthPath}`;
  return {
    test: [
      "CMD-SHELL",
      `wget -qO- ${shellQuote(target)} >/dev/null 2>&1 || curl -fsS ${shellQuote(target)} >/dev/null 2>&1`,
    ],
    interval: "15s",
    timeout: "5s",
    retries: 3,
    start_period: "30s",
  };
}

function resolveSwarmWeb(
  plan: DeployPlan,
  override: SwarmStackOptions["web"],
): PortainerWeb | { mode: "none" } {
  if (override !== undefined) return override;
  if (webProcessOf(plan) === undefined) return { mode: "none" };
  if (plan.target.provider === "portainer") return plan.target.web;
  return { mode: "caddy" };
}

function swarmCaddyPorts(web: PortainerWeb): string[] | undefined {
  if (web.mode === "tunnel") return undefined;
  if (web.mode === "proxy") return [`${web.port}:80`];
  return ["80:80", "443:443", "443:443/udp"];
}

/**
 * Renders a Docker Swarm v3.8 stack file for `plan`.
 *
 * Works for both a user's own Docker Swarm (`docker stack deploy -c ... --with-registry-auth --prune`)
 * and Portainer Swarm environments (`POST /api/stacks/create/swarm/*`).
 */
export function renderSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail"> = {},
  options: SwarmStackOptions = {},
): RenderedFile {
  const image = options.image ?? PORTAINER_IMAGE_PLACEHOLDER;
  const statefulConstraint = options.statefulConstraint ?? DEFAULT_STATEFUL_CONSTRAINT;
  const web = resolveSwarmWeb(plan, options.web);
  const appWeb = webProcessOf(plan);

  if (web.mode !== "none" && appWeb === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Cannot render a Swarm web ingress for a plan without a web process.",
      { hint: "Pass web: { mode: 'none' } for non-web plans." },
    );
  }

  const appHasLocalVolumes =
    plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined ||
    (plan.storage?.volumes?.length ?? 0) > 0;
  const recreate = plan.deploy.strategy === "recreate" || appHasLocalVolumes;
  const replicas = options.replicas ?? 1;

  const appEnv: Record<string, string | null> = {
    ...(appWeb === undefined ? {} : { PORT: String(appWeb.port) }),
    ...Object.fromEntries(swarmAppEnvKeys(plan).map((name) => [name, `\${${name}}`])),
    ...Object.fromEntries(previousValueVariables(plan).map((name) => [name, null])),
    ...imageEnvironment(plan),
  };

  const backing = renderServices(plan, {
    kind: "portainer",
    environment: swarmServiceEnvironment(plan),
  });

  const services: Record<string, Record<string, unknown>> = {};

  // 1. App service (zero-downtime start-first rolling updates when stateless)
  const appBase: Record<string, unknown> = {
    image,
    environment: appEnv,
    ...appVolumes(plan),
    cap_drop: ["ALL"],
    logging: serviceLogging(),
    ...(appWeb === undefined
      ? {}
      : { healthcheck: swarmAppHealthcheck(appWeb.port, appWeb.healthPath) }),
  };
  const appNetworks = web.mode === "none" ? ["internal"] : ["edge", "internal"];
  services.app = toSwarmService(appBase, {
    fallbackMemoryMb: plan.app.memoryMb,
    replicas,
    stateful: appHasLocalVolumes,
    recreate,
    statefulConstraint,
    networks: appNetworks,
  });

  // 2. Workers & cron processes
  const processes = renderProcesses(plan, {
    image,
    environment: (kind) => ({
      environment: {
        ...appEnv,
        ...(kind === "worker" ? workerVariables(plan, swarmStackRef) : {}),
      },
    }),
    dependsOn: {},
    crontab: { configs: [STACK_CRONTAB] },
  });
  for (const [name, raw] of Object.entries(processes)) {
    const isCron = name === "cron";
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: plan.app.memoryMb,
      replicas: 1,
      stateful: isCron,
      recreate: isCron || appHasLocalVolumes,
      statefulConstraint,
      networks: ["internal"],
    });
  }

  // 3. Companion containers
  const companions = renderCompanions(plan, {
    kind: "portainer",
    backingDependsOn: {},
    ready: {},
  });
  for (const [name, raw] of Object.entries(companions.services)) {
    const rec = raw as Record<string, unknown>;
    const hasVolumes = Array.isArray(rec.volumes) && rec.volumes.length > 0;
    services[name] = toSwarmService(rec, {
      fallbackMemoryMb: 256,
      replicas: 1,
      stateful: hasVolumes,
      statefulConstraint,
      networks: ["internal"],
    });
  }

  // 4. Backing services (pinned to stateful node with stop-first so volumes stay attached)
  const planServiceMap = new Map(enabledServices(plan).map((s) => [s.name, s]));
  for (const [name, raw] of Object.entries(backing.services)) {
    const planSvc = planServiceMap.get(name);
    const spec = planSvc === undefined ? undefined : serviceSpec(planSvc.kind);
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: planSvc?.memoryMb ?? spec?.memory.defaultMb ?? 256,
      replicas: 1,
      stateful: true,
      statefulConstraint,
      networks: ["internal"],
    });
  }

  // 5. Optional ingress (Caddy and/or cloudflared)
  const configs: Record<string, { content: string }> = { ...backing.configs };
  if (hasCronJobs(plan)) {
    configs[STACK_CRONTAB.source] = { content: composeLiteral(crontab(plan)) };
  }
  const extraVolumes: string[] = [];

  if (web.mode !== "none" && appWeb !== undefined) {
    const caddyConfig = caddyfile({
      mode: web.mode === "caddy" ? "direct" : web.mode,
      hosts: siteHosts(plan),
      upstream: `app:${appWeb.port}`,
      ...(ctx.acmeEmail === undefined ? {} : { acmeEmail: ctx.acmeEmail }),
    }).join("\n");
    configs.caddyfile = { content: composeLiteral(caddyConfig) };

    const ports = swarmCaddyPorts(web);
    const caddyRaw: Record<string, unknown> = {
      image: IMAGES.caddy.ref,
      ...(ports === undefined ? {} : { ports }),
      configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
      ...(web.mode === "caddy"
        ? { volumes: ["caddy_data:/data", "caddy_config:/config"] }
        : { read_only: true, tmpfs: ["/data", "/config"] }),
      cap_drop: ["ALL"],
      ...(web.mode === "caddy" ? { cap_add: ["NET_BIND_SERVICE"] } : {}),
      logging: serviceLogging(),
    };
    if (web.mode === "caddy") extraVolumes.push("caddy_data", "caddy_config");

    services.caddy = toSwarmService(caddyRaw, {
      fallbackMemoryMb: CADDY_MEMORY_MB,
      replicas: 1,
      stateful: web.mode === "caddy",
      statefulConstraint,
      networks: ["edge"],
    });

    if (web.mode === "tunnel") {
      const cfRaw = cloudflaredService(
        { environment: { TUNNEL_TOKEN: `\${${PORTAINER_STACK_VARIABLES.tunnelToken}}` } },
        false,
      ) as Record<string, unknown>;
      services.cloudflared = toSwarmService(cfRaw, {
        fallbackMemoryMb: CONNECTOR_MEMORY_MB,
        replicas: 1,
        stateful: false,
        statefulConstraint,
        networks: ["edge"],
      });
    }
  }

  // 6. Top-level overlay networks
  const networks: Record<string, Record<string, unknown>> = {
    internal: {
      driver: "overlay",
      internal: true,
      attachable: true,
    },
  };
  if (web.mode !== "none") {
    networks.edge = {
      driver: "overlay",
      attachable: true,
    };
  }

  // 7. Top-level named volumes
  const seenVolumes = new Set<string>();
  const volumes: Record<string, Record<string, never>> = {};
  for (const vol of [
    ...backing.volumes,
    ...companions.volumes,
    ...(plan.storage?.sqlite ? ["sqlite"] : []),
    ...(plan.storage?.files ? ["files"] : []),
    ...(plan.storage?.volumes?.map((v) => v.name) ?? []),
    ...extraVolumes,
  ]) {
    if (seenVolumes.has(vol)) continue;
    seenVolumes.add(vol);
    volumes[vol] = {};
  }

  const doc: Record<string, unknown> = {
    version: "3.8",
    services,
    networks,
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    ...(Object.keys(configs).length > 0 ? { configs } : {}),
  };

  const header = [
    `# Generated by OpsCrew from ${planFilePath(plan)} for Docker Swarm (feature 075).`,
    "# Deploy with: docker stack deploy -c <this-file> --with-registry-auth --prune <stack>",
    "# Secrets stay out of this file; supply values through Portainer stack Env or the manager's environment.",
  ].join("\n");

  const content = `${header}\n${stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false })}`;
  return {
    path: options.outputPath ?? `${runtimeDir(plan)}/${SWARM_STACK_FILE}`,
    content,
    kind: "runtime",
  };
}

/**
 * Validates that a rendered Swarm stack YAML satisfies every Docker Swarm compatibility rule
 * (`specs/075-docker-swarm/spec.md`, FR-7501..FR-7505). Returns an array of plain-English problems
 * (empty when valid).
 */
export function validateSwarmStack(yamlText: string): string[] {
  const problems: string[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (error) {
    return [`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return ["Stack file root must be a YAML mapping."];
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.version !== "3.8") {
    problems.push(`Expected top-level version "3.8", got ${String(doc.version)}.`);
  }
  const services = doc.services;
  if (typeof services !== "object" || services === null || Array.isArray(services)) {
    problems.push("Missing top-level services mapping.");
  } else {
    for (const [name, raw] of Object.entries(services as Record<string, unknown>)) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        problems.push(`Service "${name}" must be a mapping.`);
        continue;
      }
      const svc = raw as Record<string, unknown>;
      for (const forbidden of UNSUPPORTED_SWARM_KEYS) {
        if (forbidden in svc) {
          problems.push(`Service "${name}" uses unsupported Swarm key "${forbidden}".`);
        }
      }
      const deploy = svc.deploy as Record<string, unknown> | undefined;
      if (typeof deploy !== "object" || deploy === null) {
        problems.push(`Service "${name}" is missing a deploy block.`);
        continue;
      }
      const limits = (deploy.resources as Record<string, unknown> | undefined)?.limits as
        | Record<string, unknown>
        | undefined;
      if (typeof limits?.memory !== "string" || limits.memory.trim() === "") {
        problems.push(`Service "${name}" is missing deploy.resources.limits.memory.`);
      }
      if (typeof deploy.restart_policy !== "object" || deploy.restart_policy === null) {
        problems.push(`Service "${name}" is missing deploy.restart_policy.`);
      }
      if (typeof svc.logging !== "object" || svc.logging === null) {
        problems.push(`Service "${name}" is missing logging configuration.`);
      }
    }
  }

  const networks = doc.networks;
  if (typeof networks !== "object" || networks === null || Array.isArray(networks)) {
    problems.push("Missing top-level networks mapping.");
  } else {
    for (const [name, raw] of Object.entries(networks as Record<string, unknown>)) {
      const net = raw as Record<string, unknown> | undefined;
      if (net?.driver !== "overlay") {
        problems.push(`Network "${name}" must use driver: overlay in Swarm mode.`);
      }
    }
  }
  return problems;
}

/**
 * Deterministic `docker stack deploy` command for deploying a rendered Swarm stack file onto a
 * user's own Swarm manager over SSH.
 */
export function renderSwarmDeployCommand(stackName: string, composePath: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(stackName)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Docker Swarm stack name "${stackName}": use lowercase letters, digits, '-' or '_'.`,
    );
  }
  return `docker stack deploy -c ${shellQuote(composePath)} --with-registry-auth --prune --resolve-image always ${shellQuote(stackName)}`;
}

/** Lists all environment variable keys referenced by the Swarm stack for `plan`. */
export function swarmStackEnvKeys(plan: DeployPlan): string[] {
  return swarmAppEnvKeys(plan);
}
