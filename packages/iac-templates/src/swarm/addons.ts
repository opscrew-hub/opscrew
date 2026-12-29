// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm stack YAML interpolation, not JavaScript templates.
/**
 * Add-ons on Docker Swarm as dedicated stacks (`opscrew-<addon>`) with global monitoring agents
 * and allowlist Docker socket proxies (Feature 113, T11313, FR-11318, Plan D9).
 *
 * Security & architecture invariants:
 * - Every add-on (`monitoring`, `beszel`, `grafana-cloud`, `gitea`, `headscale`, and Own Swarm
 *   only `portainer`) deploys in its own Swarm stack `opscrew-<addon>`, separate from app stacks.
 * - Monitoring agents (`alloy`, `beszel-agent`) run `deploy.mode: global` (omitting `replicas`),
 *   constrained to `node.platform.os == linux`, with read-only `/proc` and `/sys` mounts and NO
 *   `network_mode: host`.
 * - NO add-on service mounts `/var/run/docker.sock` (not even `:ro`). Agents read Docker strictly
 *   through a dedicated global allowlist proxy (`docker-proxy`, from `../addons/proxy`) publishing
 *   zero ports and allowing only the read calls that specific agent needs.
 * - Stateful hubs/UIs (`prometheus`, `loki`, `grafana`, `beszel`, `gitea`, `headscale`,
 *   `portainer`) run `replicas: 1`, `update_config.order: stop-first`, pinned to `dataNodeId`.
 * - Multi-app sharing: each app that enables `<addon>` carries `dev.opscrew.addon.<addon>=true`
 *   on its `app` service. A second app reuses an existing add-on stack; turning an add-on off or
 *   destroying an app removes `opscrew-<addon>` ONLY when no other stack still carries that label.
 * - `portainer` add-on stays refused on `target.provider === "portainer"`.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  ADDON_MEMORY_DEFAULTS,
  type DeployPlan,
  type HeadscaleSettings,
  MONITORING_GRAFANA_PORT,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import {
  allowedPathPattern,
  PROXY_SOCKET,
  PROXY_SOCKET_DIR,
  PROXY_VOLUME,
  renderProxyCaddyfile,
} from "../addons/proxy";
import { GITEA_HTTP_PORT, GITEA_SSH_CONTAINER_PORT } from "../gitea/compose";
import { HEADSCALE_HTTP_PORT, renderHeadscaleAddonConfig } from "../headscale/compose";
import { IMAGES } from "../pins";
import { composeLiteral, serviceLogging } from "../runtime/services";
import { BESZEL_PORT, PORTAINER_PORT } from "../tunnel";
import { planFilePath } from "../workflow/shared";
import type { SwarmRefusal } from "./ignored";
import { swarmStackEnvKeys } from "./stack";

/** All add-ons supported as dedicated Swarm stacks (`opscrew-<kind>`). */
export const SWARM_ADDON_KINDS = [
  "monitoring",
  "beszel",
  "grafana-cloud",
  "gitea",
  "headscale",
  "portainer",
] as const;
export type SwarmAddonKind = (typeof SWARM_ADDON_KINDS)[number];

/** Prefix for Swarm service labels recording which apps use each shared add-on stack. */
export const SWARM_ADDON_LABEL_PREFIX = "dev.opscrew.addon.";

/** Header marker proving a Swarm add-on stack was created and is managed by OpsCrew. */
export const SWARM_ADDON_MANAGED_MARKER = "# OpsCrew-Managed: swarm-addon";

/** Service label proving a Swarm stack belongs to an OpsCrew-managed add-on (L2). */
export const SWARM_ADDON_STACK_LABEL = "dev.opscrew.addon-stack";

/** Service label recording the content hash of a managed add-on stack so updates apply in place (L3). */
export const SWARM_ADDON_SPEC_HASH_LABEL = "dev.opscrew.addon-spec-sha256";

/** Add-ons whose global agent or proxy mounts host paths (`/proc`, `/sys`, `/var/run/docker.sock`). */
export const SWARM_BIND_MOUNT_ADDONS: ReadonlySet<SwarmAddonKind> = new Set([
  "monitoring",
  "beszel",
  "grafana-cloud",
  "portainer",
]);

const NODE_ID_RE = /^[a-z0-9]{25}$/;

/** Stack name for a Swarm add-on: `opscrew-<kind>`. */
export function swarmAddonStackName(kind: SwarmAddonKind): string {
  return `opscrew-${kind}`;
}

/** Label key placed on an app's `app` service when it enables `kind`: `dev.opscrew.addon.<kind>`. */
export function swarmAddonLabel(kind: SwarmAddonKind): string {
  return `${SWARM_ADDON_LABEL_PREFIX}${kind}`;
}

/** Enabled Swarm add-ons declared in `plan`, in canonical order. */
export function enabledSwarmAddons(plan: DeployPlan): SwarmAddonKind[] {
  const found: SwarmAddonKind[] = [];
  if (plan.observability?.monitoring?.enabled === true) found.push("monitoring");
  if (plan.observability?.beszel?.enabled === true) found.push("beszel");
  if (plan.observability?.grafanaCloud?.enabled === true) found.push("grafana-cloud");
  if (plan.gitea?.enabled === true) found.push("gitea");
  if (plan.headscale?.enabled === true) found.push("headscale");
  if (plan.portainer?.enabled === true) found.push("portainer");
  return found;
}

/** Labels placed on `services.app` in `renderSwarmStack` so shared add-on stacks track their users. */
export function swarmAddonAppLabels(plan: DeployPlan): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const kind of enabledSwarmAddons(plan)) {
    labels[swarmAddonLabel(kind)] = "true";
  }
  return labels;
}

/**
 * Refuses the `portainer` add-on on `target.provider === "portainer"` (the user already runs
 * Portainer there). Returns `undefined` on Own Swarm or when `portainer` is not enabled.
 */
export function portainerSwarmPortainerAddonRefusal(plan: DeployPlan): SwarmRefusal | undefined {
  if (plan.portainer?.enabled !== true) return undefined;
  if (plan.target.provider !== "portainer") return undefined;
  return {
    problem:
      "the Portainer add-on (portainer) on a Portainer target: this target already runs in your existing Portainer, so OpsCrew does not deploy a second Portainer stack inside it",
    fix: `turn portainer off in ${planFilePath(plan)} (portainer.enabled: false)`,
  };
}

/**
 * Plain-English warning for Portainer Swarm plans that enable add-ons with host bind mounts
 * (`/proc`, `/sys`, and the read-only Docker proxy's `/var/run/docker.sock`): Portainer blocks
 * host bind mounts for regular users unless `AllowBindMountsForRegularUsers` is enabled or an
 * Admin API token is used.
 */
export function portainerSwarmBindMountWarning(plan: DeployPlan): string | undefined {
  if (plan.target.provider !== "portainer" || plan.target.swarm !== true) return undefined;
  const bindAddons = enabledSwarmAddons(plan).filter((k) => SWARM_BIND_MOUNT_ADDONS.has(k));
  if (bindAddons.length === 0) return undefined;
  return `Swarm add-on stacks (${bindAddons.join(", ")}) use host bind mounts (/proc, /sys, and the allowlist proxy's /var/run/docker.sock). On Portainer Swarm, deploying stacks with host bind mounts requires either a Portainer Admin token or enabling AllowBindMountsForRegularUsers in Portainer's environment security settings.`;
}

/** Read-only Docker API path regex enforced by each agent's allowlist proxy (`../addons/proxy`). */
export function swarmAddonProxyPattern(agent: "alloy" | "beszel"): string {
  return allowedPathPattern(agent === "beszel" ? "beszel" : "grafana-cloud");
}

/** Options to render a dedicated Swarm add-on stack (`opscrew-<kind>`). */
export interface RenderSwarmAddonOptions {
  /** Pinned Swarm node ID for stateful hubs/UIs (`node.id == <dataNodeId>`). */
  dataNodeId: string;
  /**
   * How non-secret config files are supplied:
   * - `"file"` (Own Swarm): mounted from `./configs/<key>` beside the stack file on the manager.
   * - `"inline"` (Portainer Swarm static string stack): written to tmpfs at container startup.
   */
  configs: "file" | "inline";
}

export interface RenderedSwarmAddonStack {
  kind: SwarmAddonKind;
  stackName: string;
  /** v3.8 Swarm stack YAML prefixed with {@link SWARM_ADDON_MANAGED_MARKER}. */
  compose: string;
  composeSha256: string;
  /** Content hash stamped as `dev.opscrew.addon-spec-sha256` on every add-on service (L3). */
  specSha256: string;
  /** Non-secret config files written beside the stack file when `configs === "file"`. */
  configFiles: { path: string; content: string; sha256: string }[];
  /** Sorted environment variable names interpolated by `compose` (never values). */
  envKeys: string[];
  /** Whether the stack includes host bind mounts (`/proc`, `/sys`, or proxy socket). */
  usesHostBindMounts: boolean;
}

/** Content-hashed Swarm config name (max 64 chars) matching `stack.ts` (B4). */
function addonSwarmConfigName(kind: SwarmAddonKind, key: string, content: string): string {
  const hash = sha256Hex(content).slice(0, 12);
  const prefix = `opscrew-${kind}-${key}`.slice(0, 64 - hash.length - 1);
  return `${prefix}-${hash}`;
}

/** Compose v3.8 host-mode port publishing entry pinned to `dataNodeId` (B5). */
function hostPort(published: number, target = published): Record<string, unknown> {
  return { target, published, protocol: "tcp", mode: "host" };
}

function pinnedStatefulDeploy(memoryMb: number, dataNodeId: string): Record<string, unknown> {
  return {
    mode: "replicated",
    replicas: 1,
    update_config: {
      parallelism: 1,
      delay: "10s",
      failure_action: "pause",
      order: "stop-first",
    },
    restart_policy: { condition: "any", delay: "5s" },
    resources: { limits: { memory: `${memoryMb}M` } },
    placement: {
      constraints: [`node.id == ${dataNodeId}`],
    },
  };
}

function globalLinuxDeploy(memoryMb: number): Record<string, unknown> {
  return {
    mode: "global",
    update_config: {
      parallelism: 1,
      delay: "5s",
      failure_action: "rollback",
      order: "stop-first",
    },
    restart_policy: { condition: "any", delay: "5s" },
    resources: { limits: { memory: `${memoryMb}M` } },
    placement: {
      constraints: ["node.platform.os == linux"],
    },
  };
}

/**
 * Renders the global allowlist Docker socket proxy service (`docker-proxy`) for an agent.
 * This is the ONLY service that mounts `/var/run/docker.sock`; it publishes zero ports, enforces
 * GET/HEAD allowlist patterns from `../addons/proxy.ts`, and exposes the filtered Unix socket on
 * the node-local `docker_ro` volume shared with the global agent on the same node.
 */
function swarmDockerProxyService(
  memoryMb: number,
  configsMode: "file" | "inline",
  caddyfileContent: string,
  deployOverride?: Record<string, unknown>,
): Record<string, unknown> {
  const baseVolumes: unknown[] = [
    "/var/run/docker.sock:/var/run/docker.sock",
    `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`,
    { type: "tmpfs", target: "/data" },
    { type: "tmpfs", target: "/config" },
  ];
  const deploy = deployOverride ?? globalLinuxDeploy(memoryMb);
  if (configsMode === "file") {
    return {
      image: IMAGES.caddy.ref,
      configs: [{ source: "proxy_caddyfile", target: "/etc/caddy/Caddyfile" }],
      volumes: baseVolumes,
      read_only: true,
      cap_drop: ["ALL"],
      cap_add: ["NET_BIND_SERVICE"],
      logging: serviceLogging(),
      networks: ["internal"],
      deploy,
    };
  }
  const b64 = Buffer.from(caddyfileContent, "utf8").toString("base64");
  return {
    image: IMAGES.caddy.ref,
    entrypoint: [
      "/bin/sh",
      "-c",
      composeLiteral(
        `printf '%s' '${b64}' | base64 -d > /run/opscrew-proxy/Caddyfile && exec caddy run --config /run/opscrew-proxy/Caddyfile --adapter caddyfile`,
      ),
    ],
    volumes: [{ type: "tmpfs", target: "/run/opscrew-proxy" }, ...baseVolumes],
    read_only: true,
    cap_drop: ["ALL"],
    cap_add: ["NET_BIND_SERVICE"],
    logging: serviceLogging(),
    networks: ["internal"],
    deploy,
  };
}

function swarmAlloyConfig(kind: "monitoring" | "grafana-cloud"): string {
  const pushMetrics =
    kind === "monitoring"
      ? '  endpoint {\n    url = "http://prometheus:9090/api/v1/write"\n  }'
      : '  endpoint {\n    url = env("GRAFANA_METRICS_URL")\n    basic_auth {\n      username = env("GRAFANA_METRICS_USER")\n      password = env("GRAFANA_API_KEY")\n    }\n  }';
  const pushLogs =
    kind === "monitoring"
      ? '  endpoint {\n    url = "http://loki:3100/loki/api/v1/push"\n  }'
      : '  endpoint {\n    url = env("GRAFANA_LOGS_URL")\n    basic_auth {\n      username = env("GRAFANA_LOGS_USER")\n      password = env("GRAFANA_API_KEY")\n    }\n  }';
  return [
    `// Generated by OpsCrew: Grafana Alloy global Swarm agent (${kind}).`,
    `// Reads Docker strictly through OpsCrew's read-only allowlist proxy (${PROXY_SOCKET}).`,
    `discovery.docker "containers" {`,
    `  host = "${PROXY_SOCKET}"`,
    "}",
    "",
    `prometheus.exporter.unix "host" {`,
    `  procfs_path = "/host/proc"`,
    `  sysfs_path  = "/host/sys"`,
    "}",
    "",
    `prometheus.scrape "host" {`,
    `  targets    = prometheus.exporter.unix.host.targets`,
    `  forward_to = [prometheus.remote_write.target.receiver]`,
    "}",
    "",
    `prometheus.remote_write "target" {`,
    pushMetrics,
    "}",
    "",
    `loki.source.docker "containers" {`,
    `  host       = "${PROXY_SOCKET}"`,
    `  targets    = discovery.docker.containers.targets`,
    `  forward_to = [loki.write.target.receiver]`,
    "}",
    "",
    `loki.write "target" {`,
    pushLogs,
    "}",
    "",
  ].join("\n");
}

function swarmAlloyAgentService(
  memoryMb: number,
  configsMode: "file" | "inline",
  alloyConfig: string,
  extraEnv: Record<string, string>,
  networks: readonly string[] = ["internal"],
): Record<string, unknown> {
  const baseVolumes: unknown[] = [
    "/proc:/host/proc:ro",
    "/sys:/host/sys:ro",
    `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`,
  ];
  const env = {
    DOCKER_HOST: PROXY_SOCKET,
    ...extraEnv,
  };
  if (configsMode === "file") {
    return {
      image: IMAGES.alloy.ref,
      command: ["run", "/etc/alloy/config.alloy", "--disable-reporting"],
      environment: env,
      configs: [{ source: "alloy_config", target: "/etc/alloy/config.alloy" }],
      volumes: baseVolumes,
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: [...networks],
      deploy: globalLinuxDeploy(memoryMb),
    };
  }
  const b64 = Buffer.from(alloyConfig, "utf8").toString("base64");
  return {
    image: IMAGES.alloy.ref,
    entrypoint: [
      "/bin/sh",
      "-c",
      composeLiteral(
        `printf '%s' '${b64}' | base64 -d > /run/opscrew-alloy/config.alloy && exec alloy run /run/opscrew-alloy/config.alloy --disable-reporting`,
      ),
    ],
    environment: env,
    volumes: [{ type: "tmpfs", target: "/run/opscrew-alloy" }, ...baseVolumes],
    cap_drop: ["ALL"],
    logging: serviceLogging(),
    networks: [...networks],
    deploy: globalLinuxDeploy(memoryMb),
  };
}

/**
 * Renders a dedicated Docker Swarm v3.8 add-on stack (`opscrew-<kind>`).
 * @throws OpsCrewError on invalid `dataNodeId` or `portainer` add-on on a Portainer target.
 */
export function renderSwarmAddonStack(
  plan: DeployPlan,
  kind: SwarmAddonKind,
  options: RenderSwarmAddonOptions,
): RenderedSwarmAddonStack {
  if (!NODE_ID_RE.test(options.dataNodeId)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `"${options.dataNodeId}" is not a Docker Swarm node ID (25 lowercase alphanumerics).`,
    );
  }
  if (kind === "portainer" && plan.target.provider === "portainer") {
    const refusal = portainerSwarmPortainerAddonRefusal(plan) ?? {
      problem: "the Portainer add-on (portainer) on a Portainer target",
      fix: `turn portainer off in ${planFilePath(plan)}`,
    };
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot render Portainer add-on: ${refusal.problem}.`,
      {
        hint: refusal.fix,
      },
    );
  }

  const stackName = swarmAddonStackName(kind);
  const configFiles: { path: string; content: string; sha256: string }[] = [];
  const configsDoc: Record<string, { name: string; file: string }> = {};
  const addConfig = (sourceKey: string, fileKey: string, content: string) => {
    if (options.configs === "file") {
      const path = `configs/${fileKey}`;
      configFiles.push({ path, content, sha256: sha256Hex(content) });
      configsDoc[sourceKey] = {
        name: addonSwarmConfigName(kind, sourceKey, content),
        file: `./${path}`,
      };
    }
  };

  const services: Record<string, Record<string, unknown>> = {};
  const volumes: Record<string, Record<string, unknown>> = {};
  const networks: Record<string, Record<string, unknown>> = {
    internal: { driver: "overlay", internal: true },
  };
  let usesHostBindMounts = false;

  if (kind === "monitoring") {
    usesHostBindMounts = true;
    const mem = plan.observability?.monitoring?.memoryMb ?? ADDON_MEMORY_DEFAULTS.monitoring;
    const proxyCaddy = renderProxyCaddyfile("grafana-cloud");
    const alloyCfg = swarmAlloyConfig("monitoring");
    addConfig("proxy_caddyfile", "proxy-caddyfile", proxyCaddy);
    addConfig("alloy_config", "config.alloy", alloyCfg);

    services.prometheus = {
      image: IMAGES.prometheus.ref,
      command: [
        "--config.file=/etc/prometheus/prometheus.yml",
        "--storage.tsdb.path=/prometheus",
        "--web.enable-remote-write-receiver",
      ],
      volumes: ["prometheus_data:/prometheus"],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal"],
      deploy: pinnedStatefulDeploy(mem.prometheus, options.dataNodeId),
    };
    services.loki = {
      image: IMAGES.loki.ref,
      command: ["-config.file=/etc/loki/local-config.yaml"],
      volumes: ["loki_data:/loki"],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal"],
      deploy: pinnedStatefulDeploy(mem.loki, options.dataNodeId),
    };
    services.grafana = {
      image: IMAGES.grafana.ref,
      ports: [hostPort(MONITORING_GRAFANA_PORT)],
      environment: {
        GF_SECURITY_ADMIN_USER: "admin",
        GF_SECURITY_ADMIN_PASSWORD: "${OPSCREW_GRAFANA_PASSWORD}",
        GF_USERS_ALLOW_SIGN_UP: "false",
      },
      volumes: ["grafana_data:/var/lib/grafana"],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal"],
      deploy: pinnedStatefulDeploy(mem.grafana, options.dataNodeId),
    };
    services["docker-proxy"] = swarmDockerProxyService(
      ADDON_MEMORY_DEFAULTS.grafanaCloud.proxy,
      options.configs,
      proxyCaddy,
    );
    services.alloy = swarmAlloyAgentService(
      ADDON_MEMORY_DEFAULTS.grafanaCloud.alloy,
      options.configs,
      alloyCfg,
      {},
      ["internal"],
    );
    volumes.prometheus_data = {};
    volumes.loki_data = {};
    volumes.grafana_data = {};
    volumes[PROXY_VOLUME] = {};
  } else if (kind === "beszel") {
    usesHostBindMounts = true;
    const beszel = plan.observability?.beszel;
    const mem = beszel?.memoryMb ?? ADDON_MEMORY_DEFAULTS.beszel;
    const proxyCaddy = renderProxyCaddyfile("beszel");
    addConfig("proxy_caddyfile", "proxy-caddyfile", proxyCaddy);

    const hubMode = beszel?.mode !== "agent";
    if (hubMode) {
      services.beszel = {
        image: IMAGES.beszel.ref,
        ports: [hostPort(BESZEL_PORT)],
        environment: {
          USER_EMAIL: "${BESZEL_USER_EMAIL}",
          USER_PASSWORD: "${BESZEL_PASSWORD}",
          CONTAINER_DETAILS: "false",
          DISABLE_SSH: "true",
        },
        volumes: ["beszel_data:/beszel_data"],
        cap_drop: ["ALL"],
        logging: serviceLogging(),
        networks: ["internal"],
        deploy: pinnedStatefulDeploy(mem.hub, options.dataNodeId),
      };
      volumes.beszel_data = {};
    } else {
      // External hub: agent needs outbound internet egress to reach the external Beszel hub (B5).
      networks.egress = { driver: "overlay" };
    }
    services["docker-proxy"] = swarmDockerProxyService(mem.proxy, options.configs, proxyCaddy);
    services["beszel-agent"] = {
      image: IMAGES.beszelAgent.ref,
      environment: {
        DOCKER_HOST: PROXY_SOCKET,
        HUB_URL: hubMode ? `http://beszel:${BESZEL_PORT}` : (beszel?.hubUrl ?? "${BESZEL_HUB_URL}"),
        KEY: "${BESZEL_KEY}",
        TOKEN: "${BESZEL_TOKEN}",
        DISABLE_SSH: "true",
        DOCKER_IMAGE_CHECK: "false",
      },
      volumes: ["/proc:/host/proc:ro", "/sys:/host/sys:ro", `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: hubMode ? ["internal"] : ["internal", "egress"],
      deploy: globalLinuxDeploy(mem.agent),
    };
    volumes[PROXY_VOLUME] = {};
  } else if (kind === "grafana-cloud") {
    usesHostBindMounts = true;
    const gc = plan.observability?.grafanaCloud;
    const mem = gc?.memoryMb ?? ADDON_MEMORY_DEFAULTS.grafanaCloud;
    const proxyCaddy = renderProxyCaddyfile("grafana-cloud");
    const alloyCfg = swarmAlloyConfig("grafana-cloud");
    addConfig("proxy_caddyfile", "proxy-caddyfile", proxyCaddy);
    addConfig("alloy_config", "config.alloy", alloyCfg);

    // Outbound metrics/logs push requires a non-internal overlay network for internet egress (B5).
    networks.egress = { driver: "overlay" };
    services["docker-proxy"] = swarmDockerProxyService(mem.proxy, options.configs, proxyCaddy);
    services.alloy = swarmAlloyAgentService(
      mem.alloy,
      options.configs,
      alloyCfg,
      {
        GRAFANA_METRICS_URL: gc?.metrics?.url ?? "${GRAFANA_METRICS_URL}",
        GRAFANA_METRICS_USER: gc?.metrics?.user ?? "${GRAFANA_METRICS_USER}",
        GRAFANA_LOGS_URL: gc?.logs?.url ?? "${GRAFANA_LOGS_URL}",
        GRAFANA_LOGS_USER: gc?.logs?.user ?? "${GRAFANA_LOGS_USER}",
        GRAFANA_API_KEY: "${GRAFANA_API_KEY}",
      },
      ["internal", "egress"],
    );
    volumes[PROXY_VOLUME] = {};
  } else if (kind === "gitea") {
    const gitea = plan.gitea;
    const memoryMb = gitea?.memoryMb?.gitea ?? 512;
    networks.egress = { driver: "overlay" };
    const ports: Record<string, unknown>[] = [hostPort(GITEA_HTTP_PORT)];
    if (gitea?.ssh?.enabled === true) {
      ports.push(hostPort(gitea.ssh.port, GITEA_SSH_CONTAINER_PORT));
    }
    services.gitea = {
      image: IMAGES.gitea.ref,
      ports,
      environment: {
        GITEA__security__INSTALL_LOCK: "true",
        GITEA__server__ROOT_URL: "${GITEA_ROOT_URL}",
        GITEA__security__SECRET_KEY: "${GITEA_SECRET_KEY}",
      },
      volumes: ["gitea_data:/var/lib/gitea"],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal", "egress"],
      deploy: pinnedStatefulDeploy(memoryMb, options.dataNodeId),
    };
    volumes.gitea_data = {};
  } else if (kind === "headscale") {
    const hs: HeadscaleSettings = plan.headscale ?? {
      enabled: true,
      version: "0.29.8",
      hostname: `mesh.${plan.dns.domain ?? "example.com"}`,
      baseDomain: "mesh.internal",
      adminUsers: [],
      memoryMb: 128,
    };
    const headscaleConfig = renderHeadscaleAddonConfig(hs);
    addConfig("headscale_config", "headscale-config.yaml", headscaleConfig);
    networks.egress = { driver: "overlay" };
    const baseHeadscale: Record<string, unknown> = {
      image: IMAGES.headscale.ref,
      ports: [hostPort(HEADSCALE_HTTP_PORT)],
      volumes: [
        "headscale_data:/var/lib/headscale",
        { type: "tmpfs", target: "/var/run/headscale" },
      ],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal", "egress"],
      deploy: pinnedStatefulDeploy(hs.memoryMb, options.dataNodeId),
    };
    if (options.configs === "file") {
      services.headscale = {
        ...baseHeadscale,
        command: ["serve", "-c", "/etc/headscale/config.yaml"],
        configs: [{ source: "headscale_config", target: "/etc/headscale/config.yaml" }],
      };
    } else {
      const b64 = Buffer.from(headscaleConfig, "utf8").toString("base64");
      services.headscale = {
        ...baseHeadscale,
        entrypoint: [
          "/bin/sh",
          "-c",
          composeLiteral(
            `printf '%s' '${b64}' | base64 -d > /run/opscrew-headscale/config.yaml && exec headscale serve -c /run/opscrew-headscale/config.yaml`,
          ),
        ],
        volumes: [
          { type: "tmpfs", target: "/run/opscrew-headscale" },
          ...(baseHeadscale.volumes as unknown[]),
        ],
      };
    }
    volumes.headscale_data = {};
  } else if (kind === "portainer") {
    // Own Swarm only: Portainer CE hub pinned to dataNodeId, backed by OpsCrew's allowlist
    // docker-proxy on the same dataNodeId (never mounting raw /var/run/docker.sock on portainer).
    usesHostBindMounts = true;
    const proxyCaddy = renderProxyCaddyfile("grafana-cloud");
    addConfig("proxy_caddyfile", "proxy-caddyfile", proxyCaddy);
    services["docker-proxy"] = swarmDockerProxyService(
      ADDON_MEMORY_DEFAULTS.grafanaCloud.proxy,
      options.configs,
      proxyCaddy,
      pinnedStatefulDeploy(ADDON_MEMORY_DEFAULTS.grafanaCloud.proxy, options.dataNodeId),
    );
    services.portainer = {
      image: IMAGES.portainer.ref,
      ports: [hostPort(PORTAINER_PORT)],
      command: ["--http-disabled", "-H", PROXY_SOCKET],
      volumes: ["portainer_data:/data", `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      networks: ["internal"],
      deploy: pinnedStatefulDeploy(256, options.dataNodeId),
    };
    volumes.portainer_data = {};
    volumes[PROXY_VOLUME] = {};
  }

  // Compute specSha256 before stamping service labels so updates to pins/memory/configs are detected (L3).
  const specBasis = stringify(
    {
      version: "3.8",
      services,
      networks,
      ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
      ...(Object.keys(configsDoc).length > 0 ? { configs: configsDoc } : {}),
      configFiles: configFiles.map(({ path, sha256 }) => ({ path, sha256 })),
    },
    { lineWidth: 0 },
  );
  const specSha256 = sha256Hex(specBasis);

  // Stamp managed marker & spec hash labels on every add-on service (L2, L3).
  for (const svc of Object.values(services)) {
    const deploy = (svc.deploy as Record<string, unknown> | undefined) ?? {};
    deploy.labels = {
      ...((deploy.labels as Record<string, string> | undefined) ?? {}),
      [SWARM_ADDON_STACK_LABEL]: kind,
      [SWARM_ADDON_SPEC_HASH_LABEL]: specSha256,
    };
    svc.deploy = deploy;
  }

  const doc: Record<string, unknown> = {
    version: "3.8",
    services,
    networks,
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    ...(Object.keys(configsDoc).length > 0 ? { configs: configsDoc } : {}),
  };
  const header = [
    SWARM_ADDON_MANAGED_MARKER,
    `# Dedicated Docker Swarm add-on stack: ${stackName} (shared across apps carrying ${swarmAddonLabel(kind)}=true).`,
  ].join("\n");
  const compose = `${header}\n${stringify(doc, { lineWidth: 0 })}`;
  return {
    kind,
    stackName,
    compose,
    composeSha256: sha256Hex(compose),
    specSha256,
    configFiles,
    envKeys: swarmStackEnvKeys(compose),
    usesHostBindMounts,
  };
}
