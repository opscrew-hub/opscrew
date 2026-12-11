// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose/Swarm and shell syntax, not JavaScript templates.
/**
 * Docker Swarm stack renderer (feature 075): renders a Compose v3.8 stack file valid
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
 * - A web app's image version served at `/.well-known/opscrew-version`, as in the standalone
 *   Portainer stack, which the deploy workflow waits for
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
import { stringify } from "yaml";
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
  PORTAINER_VERSION_PLACEHOLDER,
  portainerImageVersion,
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

/**
 * The stamp's volume, which Caddy reads: `<stack>_version`, as the standalone stack's, which
 * destroy knows holds no data.
 */
const VERSION_VOLUME = "version";
const CADDY_VERSION_DIR = "/srv/opscrew-version";

/** The stamp's memory limit: one `printf`, then `sleep`. */
const STAMP_MEMORY_MB = 16;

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
      fix: `run the migrations in the app's start command instead of app.releaseCommand (${file})`,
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

/**
 * Refuses what `plan` asks for that a Swarm stack does not do yet (FR-7509), as
 * {@link renderSwarmStack} does, without rendering: design runs it before it writes a plan, and
 * provision before it changes anything.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each feature and what to change.
 */
export function requireSwarmStackSupport(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "originTls">,
  options: Pick<SwarmStackOptions, "image" | "web"> = {},
): void {
  const refused = unsupported(plan, ctx, resolveSwarmWeb(plan, options.web), options.image);
  if (refused.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew cannot deploy ${plan.app.name} to a Docker Swarm yet: it uses ${listText(refused.map((item) => item.problem))}.`,
    {
      hint: `To deploy it to the Swarm, ${listText(refused.map((item) => item.fix))}, then run the command again; or deploy it to a server or a Docker host without Swarm.`,
    },
  );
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

/**
 * The service `stamp`: the pinned curl image, with the image's `version` in its own environment,
 * writes it to {@link VERSION_VOLUME}, where Caddy serves it at `/.well-known/opscrew-version`,
 * then sleeps. Swarm has no one-off service a stack waits for, so it keeps running, and a restart
 * writes the version again. Only the stamp and the app's containers change from one image to the
 * next, so Caddy keeps running. It runs as root, which owns the new volume, with no capabilities.
 */
function stampService(version: string): Record<string, unknown> {
  const write = `printf '%s\\n' "$OPSCREW_APP_VERSION" > /version/version`;
  return {
    image: IMAGES.curl.ref,
    user: "0:0",
    environment: { OPSCREW_APP_VERSION: version },
    entrypoint: ["/bin/sh", "-c", composeLiteral(`${write} && while true; do sleep 3600; done`)],
    init: true,
    volumes: [`${VERSION_VOLUME}:/version`],
    read_only: true,
    cap_drop: ["ALL"],
  };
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
 * @throws OpsCrewError `PHASE_PRECONDITION` for what a Swarm stack does not do yet
 * ({@link requireSwarmStackSupport}: a release command, a service's one-time setup, a service that
 * needs a kernel setting, HTTP Basic Auth, origin TLS, snapshots, an app variable named `OPSCREW_*`
 * or `COMPOSE_*`, an image not pinned by digest); `INVALID_INPUT` for a data node that is not a
 * Swarm node id.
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
  requireSwarmStackSupport(plan, ctx, {
    web,
    ...(options.image === undefined ? {} : { image: options.image }),
  });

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
        versionDir: CADDY_VERSION_DIR,
      }).join("\n"),
    );

    const ports = swarmCaddyPorts(web);
    const caddyRaw: Record<string, unknown> = {
      image: IMAGES.caddy.ref,
      ...(ports === undefined ? {} : { ports }),
      configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
      volumes: [
        ...(web.mode === "caddy" ? ["caddy_data:/data", "caddy_config:/config"] : []),
        `${VERSION_VOLUME}:${CADDY_VERSION_DIR}:ro`,
      ],
      ...(web.mode === "caddy" ? {} : { read_only: true, tmpfs: ["/data", "/config"] }),
      cap_drop: ["ALL"],
      ...(web.mode === "caddy" ? { cap_add: ["NET_BIND_SERVICE"] } : {}),
      logging: serviceLogging(),
    };
    if (web.mode === "caddy") extraVolumes.push("caddy_data", "caddy_config");
    extraVolumes.push(VERSION_VOLUME);

    // On the data node in every mode, where the stamp's volume is; only certificates of its own
    // make it stop its old task first.
    services.caddy = toSwarmService(caddyRaw, {
      fallbackMemoryMb: CADDY_MEMORY_MB,
      placement: { replicas: 1, stopFirst: web.mode === "caddy", pinned: true },
      dataNodeId,
      networks: ["edge"],
    });
    const version =
      options.image === undefined
        ? PORTAINER_VERSION_PLACEHOLDER
        : portainerImageVersion(options.image);
    services.stamp = toSwarmService(stampService(version), {
      fallbackMemoryMb: STAMP_MEMORY_MB,
      placement: { replicas: 1, stopFirst: true, pinned: true },
      dataNodeId,
      networks: ["internal"],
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
    edge: { driver: "overlay" },
    internal: { driver: "overlay", internal: true },
  };

  // 8. Top-level named volumes
  const seenVolumes = new Set<string>();
  const volumes: Record<string, Record<string, never>> = {};
  for (const vol of [...backing.volumes, ...companions.volumes, ...extraVolumes]) {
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
