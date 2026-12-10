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
 * - Two overlay networks: `edge`, with a way out, and `internal` (`internal: true`), which only the
 *   backing services and the app's containers that reach them share
 * - No `depends_on` conditions, no `env_file`, no `container_name`, no `build`, no `security_opt`
 * - Settings files as Swarm configs, each named after a hash of its content (Swarm never changes a
 *   config): files next to the stack file on the user's own Swarm, configs OpsCrew creates first
 *   in Portainer
 * - Every service that keeps data on its node pinned to one node by its id (`node.id == <id>`),
 *   with `replicas: 1` and `order: stop-first`, so it never starts on another node's empty volume
 */
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  type PlanService,
  type PortainerWeb,
  RESERVED_PREFIXES,
  snapshotsOn,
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
  appCapAdd,
  appVolumes,
  crontab,
  renderProcesses,
  renderServices,
  STACK_CRONTAB,
} from "../runtime/components";
import { caddyfile, cloudflaredService, serviceLogging, shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderedFile } from "../types";
import { DIGEST_REF_PATTERN, hasCronJobs, planFilePath } from "../workflow/shared";

/** Swarm stack file name inside the app's runtime directory. */
export const SWARM_STACK_FILE = "swarm-stack.yaml";

/** Options for {@link renderSwarmStack}. */
export interface SwarmStackOptions {
  /**
   * Where the stack's settings files (the Caddyfile, the crontab, the services' files) come from:
   * `file`, files next to the stack file that `docker stack deploy` reads (the user's own Swarm
   * over SSH); `external`, Swarm configs OpsCrew creates before the stack (Portainer, whose stack
   * has no folder).
   */
  configs: "file" | "external";
  /**
   * The Swarm node every service that keeps data on its node runs on (`docker info` →
   * `Swarm.NodeID` of the node OpsCrew inspected): its id, never its role or name, so a second
   * manager or a renamed node never moves a database to an empty volume.
   */
  dataNodeId: string;
  /**
   * Image reference for the app (and workers/cron): a GHCR image pinned by digest. Defaults to
   * {@link PORTAINER_IMAGE_PLACEHOLDER} so CI/deploy workflows can substitute the immutable ref.
   */
  image?: string;
  /** Number of `app` replicas for stateless web apps (default `1`). */
  replicas?: number;
  /**
   * Ingress mode for web apps: `caddy` (ports 80/443), `proxy` (publish `proxyPort:80`),
   * `tunnel` (cloudflared), or `none` (non-web app). Defaults to the plan's Portainer web mode
   * when targeting Portainer, `caddy` for web apps on own Swarm, or `none` for non-web apps.
   */
  web?: PortainerWeb | { mode: "none" };
  /** Target output path relative to the repo root (default `<runtimeDir>/swarm-stack.yaml`). */
  outputPath?: string;
}

/** One settings file of the stack, as a Swarm config. */
export interface SwarmConfig {
  /** Its name in Swarm: `opscrew-<app>-<key>` (shortened to fit) and 12 hex of its SHA-256. */
  name: string;
  /** Where a `file` stack reads it, relative to the stack file's folder: `configs/<key>`. */
  path: string;
  content: string;
  /** SHA-256 (hex) of `content`, which a plan binds. */
  sha256: string;
}

/** What {@link renderSwarmStack} renders. */
export interface RenderedSwarmStack {
  stack: RenderedFile;
  /**
   * The settings files the stack names: with `configs: "file"` written at their `path` next to
   * the stack file; with `external` created in the Swarm under their `name` before the stack.
   */
  configs: SwarmConfig[];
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

/** A Swarm node's id: 25 lower-case letters and digits. */
const NODE_ID = /^[a-z0-9]{25}$/;

/** Docker's longest config name. */
const CONFIG_NAME_MAX = 64;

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

/**
 * What the plan asks for that a Swarm stack does not do yet, each with what to do about it. Every
 * one is refused rather than left out, so nothing the plan promises (a login in front of the app,
 * a snapshot before a release) silently goes missing.
 */
function unsupported(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "originTls">,
  web: PortainerWeb | { mode: "none" },
  image: string | undefined,
): { problem: string; fix: string }[] {
  const file = planFilePath(plan);
  const found: { problem: string; fix: string }[] = [];
  if (plan.app.releaseCommand !== undefined) {
    found.push({
      problem:
        "a release command (app.releaseCommand), which a Swarm stack cannot run before the new version starts",
      fix: `run it yourself before each deploy and remove app.releaseCommand from ${file}`,
    });
  }
  for (const service of enabledServices(plan)) {
    const spec = serviceSpec(service.kind);
    if ((spec.init?.(renderContext(plan, service)) ?? []).length > 0) {
      found.push({
        problem: `${spec.title} ${service.name}'s one-time setup, which a Swarm stack cannot run once the service is healthy`,
        fix: `turn the service ${service.name} off in ${file} (services → ${service.name} → enabled: false) and run ${spec.title} yourself`,
      });
    }
    const settings = Object.entries(spec.hostSettings?.sysctl ?? {});
    if (settings.length > 0) {
      found.push({
        problem: `${spec.title} ${service.name}, which needs the kernel setting ${listText(settings.map(([key, value]) => `${key} = ${value}`))} that OpsCrew never sets on a Swarm's nodes`,
        fix: `use a hosted ${spec.title}, or turn the service ${service.name} off in ${file} and run it yourself`,
      });
    }
  }
  if (plan.security.basicAuth !== undefined) {
    found.push({
      problem:
        "HTTP Basic Auth (security.basicAuth), and OpsCrew never serves the app without the login the plan asks for",
      fix: `protect the app another way, then remove security.basicAuth from ${file}`,
    });
  }
  if (web.mode === "caddy" && ctx.originTls !== undefined) {
    found.push({
      problem: "Cloudflare origin TLS between Cloudflare and the stack's Caddy",
      fix: "serve the app through a Cloudflare Tunnel (`opscrew interview`)",
    });
  }
  if (snapshotsOn(plan) || plan.snapshots !== undefined) {
    found.push({
      problem: "snapshots of the app's data (deploy.snapshots, snapshots)",
      fix: `back the data up yourself, set deploy.snapshots: false and remove snapshots from ${file}`,
    });
  }
  for (const { prefix, reason } of RESERVED_PREFIXES) {
    const taken = plan.app.env
      .map((variable) => variable.name)
      .filter((name) => name.toUpperCase().startsWith(prefix));
    if (taken.length === 0) continue;
    found.push({
      problem: `the app's ${taken.length === 1 ? "variable" : "variables"} ${taken.join(", ")}, as ${prefix} names are what ${reason}, and a Swarm stack has one environment for all its services`,
      fix: `rename ${taken.join(", ")} in the app and in ${file} (app.env)`,
    });
  }
  if (image !== undefined && !new RegExp(DIGEST_REF_PATTERN).test(image)) {
    found.push({
      problem: `the image ${image}, which is not a GitHub Container Registry image pinned by digest (ghcr.io/<owner>/<repo>@sha256:<64 hex digits>)`,
      fix: "use the digest the deploy workflow pushed (its build job reports it)",
    });
  }
  return found;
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

/** How one service is scheduled. */
interface Placement {
  replicas: number;
  /** `stop-first` (one task at a time: data, cron) or `start-first` (zero-downtime). */
  stopFirst: boolean;
  /** Pinned to the data node: it keeps data in a volume on that node. */
  pinned: boolean;
}

/**
 * Swarm `deploy` block for one service:
 * - Start-first services get `failure_action: rollback` and `rollback_config` for zero-downtime
 *   rolling updates.
 * - Stop-first services stop the old task before starting the new one; pinned ones run only on
 *   the data node, so their volume stays theirs.
 */
function swarmDeployBlock(
  memory: string,
  placement: Placement,
  dataNodeId: string,
): Record<string, unknown> {
  const { stopFirst } = placement;
  return {
    mode: "replicated",
    replicas: placement.replicas,
    update_config: stopFirst
      ? { parallelism: 1, delay: "10s", failure_action: "pause", order: "stop-first" }
      : {
          parallelism: 1,
          delay: "10s",
          failure_action: "rollback",
          monitor: "30s",
          order: "start-first",
        },
    ...(stopFirst ? {} : { rollback_config: { parallelism: 1, order: "start-first" } }),
    restart_policy: { condition: "any", delay: "5s" },
    resources: { limits: { memory } },
    ...(placement.pinned ? { placement: { constraints: [`node.id == ${dataNodeId}`] } } : {}),
  };
}

/**
 * Strips standalone-only keys (`mem_limit`, `restart`, `depends_on`, `env_file`, `container_name`,
 * `build`, `security_opt`) from a rendered Compose service object and attaches a valid Swarm
 * `deploy` block, log rotation and its networks.
 */
function toSwarmService(
  raw: Record<string, unknown>,
  options: {
    fallbackMemoryMb: number;
    placement: Placement;
    dataNodeId: string;
    networks: readonly string[];
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((UNSUPPORTED_SWARM_KEYS as readonly string[]).includes(key)) continue;
    if (key === "deploy") continue;
    out[key] = value;
  }
  const memory = normalizeSwarmMemory(raw.mem_limit, options.fallbackMemoryMb);
  out.deploy = swarmDeployBlock(memory, options.placement, options.dataNodeId);
  if (out.logging === undefined) {
    out.logging = serviceLogging();
  }
  out.networks = [...options.networks];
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

/** The settings file `key` of `plan`'s stack as a Swarm config named after its content. */
function swarmConfig(plan: DeployPlan, key: string, content: string): SwarmConfig {
  const sha256 = sha256Hex(content);
  const hash = sha256.slice(0, 12);
  const prefix = `opscrew-${plan.app.name}-${key}`.slice(0, CONFIG_NAME_MAX - hash.length - 1);
  return { name: `${prefix}-${hash}`, path: `configs/${key}`, content, sha256 };
}

/**
 * Renders a Docker Swarm v3.8 stack file for `plan`, with the settings files it names.
 *
 * Works for both a user's own Docker Swarm (`docker stack deploy -c ... --with-registry-auth --prune`)
 * and Portainer Swarm environments (`POST /api/stacks/create/swarm/*`). Every `${VAR}` it uses is
 * {@link swarmStackEnvKeys} of its content.
 * @throws OpsCrewError `INVALID_INPUT` for what a Swarm stack does not do yet (a release command, a
 * service's one-time setup, a service that needs a kernel setting, HTTP Basic Auth, origin TLS,
 * snapshots), an app variable named `OPSCREW_*` or `COMPOSE_*`, an image not pinned by digest, or a
 * data node that is not a Swarm node id.
 */
export function renderSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  options: SwarmStackOptions,
): RenderedSwarmStack {
  const image = options.image ?? PORTAINER_IMAGE_PLACEHOLDER;
  const { dataNodeId } = options;
  const web = resolveSwarmWeb(plan, options.web);
  const appWeb = webProcessOf(plan);

  if (web.mode !== "none" && appWeb === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Cannot render a Swarm web ingress for a plan without a web process.",
      { hint: "Pass web: { mode: 'none' } for non-web plans." },
    );
  }
  if (!NODE_ID.test(dataNodeId)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `"${dataNodeId}" is not a Docker Swarm node id (25 lower-case letters and digits).`,
      { hint: "Use the NodeID that `docker info` reports on the inspected Swarm node." },
    );
  }
  const refused = unsupported(plan, ctx, web, options.image);
  if (refused.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew cannot deploy ${plan.app.name} to a Docker Swarm yet: it uses ${listText(refused.map((item) => item.problem))}.`,
      {
        hint: `To deploy it to the Swarm, ${listText(refused.map((item) => item.fix))}, then run the command again; or deploy it to a server or a Docker host without Swarm.`,
      },
    );
  }

  const appHasLocalVolumes =
    plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined ||
    (plan.storage?.volumes?.length ?? 0) > 0;
  const recreate = plan.deploy.strategy === "recreate" || appHasLocalVolumes;
  // Every container of the app's image and the companions reach the backing services, and keep a
  // way out (`edge`); only the backing services are on `internal` alone.
  const appNetworks = ["edge", "internal"];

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
    ...appCapAdd(plan),
    logging: serviceLogging(),
    ...(appWeb === undefined
      ? {}
      : { healthcheck: swarmAppHealthcheck(appWeb.port, appWeb.healthPath) }),
  };
  services.app = toSwarmService(appBase, {
    fallbackMemoryMb: plan.app.memoryMb,
    placement: {
      replicas: recreate ? 1 : Math.max(1, options.replicas ?? 1),
      stopFirst: recreate,
      pinned: appHasLocalVolumes,
    },
    dataNodeId,
    networks: appNetworks,
  });

  // 2. Workers (each with its count) & cron (one task, never two at once)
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
  const counts = new Map(plan.processes.workers.map((worker) => [worker.name, worker.count]));
  for (const [name, raw] of Object.entries(processes)) {
    const isCron = name === "cron";
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: plan.app.memoryMb,
      placement: {
        replicas: isCron ? 1 : (counts.get(name) ?? 1),
        stopFirst: isCron || appHasLocalVolumes,
        pinned: appHasLocalVolumes,
      },
      dataNodeId,
      networks: appNetworks,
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
      placement: { replicas: 1, stopFirst: hasVolumes, pinned: hasVolumes },
      dataNodeId,
      networks: appNetworks,
    });
  }

  // 4. Backing services (pinned to the data node with stop-first so volumes stay attached)
  const planServiceMap = new Map(enabledServices(plan).map((s) => [s.name, s]));
  for (const [name, raw] of Object.entries(backing.services)) {
    const planSvc = planServiceMap.get(name);
    const spec = planSvc === undefined ? undefined : serviceSpec(planSvc.kind);
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: planSvc?.memoryMb ?? spec?.memory.defaultMb ?? 256,
      placement: { replicas: 1, stopFirst: true, pinned: true },
      dataNodeId,
      networks: ["internal"],
    });
  }

  // 5. Settings files: the services', the crontab and Caddy's, by their keys in the stack.
  const files = new Map<string, string>();
  for (const service of enabledServices(plan)) {
    const ctxOf = renderContext(plan, service);
    for (const file of serviceSpec(service.kind).configFiles?.(ctxOf) ?? []) {
      files.set(`${service.name}-${file.name}`, file.content);
    }
  }
  if (hasCronJobs(plan)) files.set(STACK_CRONTAB.source, crontab(plan));

  // 6. Optional ingress (Caddy and/or cloudflared)
  const extraVolumes: string[] = [];
  if (web.mode !== "none" && appWeb !== undefined) {
    files.set(
      "caddyfile",
      caddyfile({
        mode: web.mode === "caddy" ? "direct" : web.mode,
        hosts: siteHosts(plan),
        upstream: `app:${appWeb.port}`,
        ...(ctx.acmeEmail === undefined ? {} : { acmeEmail: ctx.acmeEmail }),
      }).join("\n"),
    );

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

    const keepsCertificates = web.mode === "caddy";
    services.caddy = toSwarmService(caddyRaw, {
      fallbackMemoryMb: CADDY_MEMORY_MB,
      placement: { replicas: 1, stopFirst: keepsCertificates, pinned: keepsCertificates },
      dataNodeId,
      networks: ["edge"],
    });

    if (web.mode === "tunnel") {
      const cfRaw = cloudflaredService(
        { environment: { TUNNEL_TOKEN: `\${${PORTAINER_STACK_VARIABLES.tunnelToken}}` } },
        false,
      ) as Record<string, unknown>;
      services.cloudflared = toSwarmService(cfRaw, {
        fallbackMemoryMb: CONNECTOR_MEMORY_MB,
        placement: { replicas: 1, stopFirst: false, pinned: false },
        dataNodeId,
        networks: ["edge"],
      });
    }
  }

  // 7. Top-level overlay networks: `edge` has a way out, `internal` none.
  const networks: Record<string, Record<string, unknown>> = {
    edge: { driver: "overlay", attachable: true },
    internal: { driver: "overlay", internal: true, attachable: true },
  };

  // 8. Top-level named volumes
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

  // 9. Top-level configs, each named after its content: Swarm never changes a config's data.
  const configs = [...files].map(([key, content]) => ({
    key,
    config: swarmConfig(plan, key, content),
  }));
  const configsDoc = Object.fromEntries(
    configs.map(({ key, config }) => [
      key,
      options.configs === "file"
        ? { name: config.name, file: `./${config.path}` }
        : { name: config.name, external: true },
    ]),
  );

  const doc: Record<string, unknown> = {
    version: "3.8",
    services,
    networks,
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    ...(configs.length > 0 ? { configs: configsDoc } : {}),
  };

  const header = [
    `# Generated by OpsCrew from ${planFilePath(plan)} for Docker Swarm (feature 075).`,
    "# Deploy with: docker stack deploy -c <this-file> --with-registry-auth --prune <stack>",
    "# Secrets stay out of this file; supply values through Portainer stack Env or the manager's environment.",
  ].join("\n");

  const content = `${header}\n${stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false })}`;
  return {
    stack: {
      path: options.outputPath ?? `${runtimeDir(plan)}/${SWARM_STACK_FILE}`,
      content,
      kind: "runtime",
    },
    configs: configs.map(({ config }) => config),
  };
}

/**
 * Every variable a rendered Swarm stack interpolates (`${VAR}`, `${VAR:-…}`, `$VAR`; `$$` is an
 * escape), sorted: exactly what its environment must hold when it deploys, so none is left to
 * become an empty string.
 */
export function swarmStackEnvKeys(content: string): string[] {
  const found = new Set<string>();
  const text = content.replaceAll("$$", "");
  for (const match of text.matchAll(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
  )) {
    const name = match[1] ?? match[2];
    if (name !== undefined) found.add(name);
  }
  return [...found].sort();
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
