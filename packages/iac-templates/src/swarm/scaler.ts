// biome-ignore-all lint/suspicious/noTemplateCurlyInString: generated Node.js script template literals, not TypeScript templates.
/**
 * Global Swarm metrics collector and static non-Git scale-gate stack templates
 * (Feature 113, T11321, FR-11325, FR-11326, FR-11327, FR-11329, Plan D11, ADR 0042 Swarm amendment).
 *
 * Security & isolation invariants:
 * - Static non-Git stack `opscrew-<app>-scaler`: holds NO `PORTAINER_API_KEY` and no external
 *   cloud/GitHub/registry credential.
 * - `scale-gate` is pinned to `node.id == <dataNodeId>` AND `node.role == manager`, runs
 *   `read_only: true`, `cap_drop: ["ALL"]`, publishes zero ports, attaches to `internal: true`
 *   overlay `scaler_internal`, and mounts its immutable content-hashed Swarm `config` recipe.
 * - Multi-node Swarms (`nodeCount > 1`) render a `GET`-only `deploy.mode: global`
 *   (`node.platform.os == linux`, no `replicas`, no `network_mode: host`, no published ports)
 *   `metrics-collector` on `scaler_internal`, filtered strictly to
 *   `com.docker.stack.namespace == opscrew-<app>`. Note: `metrics-collector` bind-mounts
 *   `/var/run/docker.sock` on every Linux node (and `read_only: true` on a Unix socket does not
 *   restrict Docker API writes), which is explicitly disclosed in {@link swarmAutoscaleDisclosure}.
 * - Single-node Swarms (`nodeCount === 1`) omit `metrics-collector` and read local manager stats
 *   directly (`OPSCREW_METRICS_MODE=local`).
 * - Worker backlog commands execute in `--read-only --cap-drop ALL --network <stack>_internal`
 *   with timeout (`5..30s`) and 64-byte stdout cap, never logging raw stdout/stderr.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import { serviceLogging } from "../runtime/services";
import { onSwarm, swarmOverlayEncrypted } from "./own";
import type { SwarmConfig } from "./stack";

/** Stack name suffix for a Swarm app's static non-Git autoscaler stack. */
export const SWARM_SCALER_STACK_SUFFIX = "-scaler";

/** Header marker proving a Swarm scaler stack was created and is managed by OpsCrew. */
export const SWARM_SCALER_MANAGED_MARKER = "# OpsCrew-Managed: swarm-scaler";

/** Service name of the manager-pinned scale-gate inside `opscrew-<app>-scaler`. */
export const SWARM_SCALER_SERVICE = "scale-gate";

/** Service name of the global multi-node metrics collector inside `opscrew-<app>-scaler`. */
export const SWARM_METRICS_COLLECTOR_SERVICE = "metrics-collector";

/** Internal HTTP port served by `metrics-collector` on the `internal: true` overlay network. */
export const SWARM_METRICS_COLLECTOR_PORT = 9108;

/** Overlay network connecting `scale-gate` and (on multi-node Swarms) `metrics-collector`. */
export const SWARM_SCALER_INTERNAL_NETWORK = "scaler_internal";

/** Persistent volume holding `state.json` and append-only `actions.log` on `dataNodeId`. */
export const SWARM_SCALER_STATE_VOLUME = "scaler_state";

/** Maximum stdout bytes accepted from a worker backlog command (ADR 0042 Swarm amendment). */
export const SWARM_SCALER_BACKLOG_MAX_BYTES = 64;

const NODE_ID_RE = /^[a-z0-9]{25}$/;

/** Static scaler stack name for `app`: `opscrew-<app>-scaler`. */
export function swarmScalerStackName(app: string): string {
  return `opscrew-${app}${SWARM_SCALER_STACK_SUFFIX}`;
}

/**
 * Mandatory ADR 0042 Swarm amendment point 7 disclosure text for Own Swarm or Portainer Swarm.
 * Explicitly discloses manager `/var/run/docker.sock` access and multi-node global
 * `metrics-collector` worker-node `/var/run/docker.sock` access (bind-mounting a Unix socket
 * `read_only` does not restrict Docker API writes).
 */
export function swarmAutoscaleDisclosure(app: string, target: "own" | "portainer"): string {
  const where =
    target === "own"
      ? `a local systemd service (\`opscrew-swarm-autoscale@${app}\`)`
      : `a separate static non-Git Portainer stack \`opscrew-${app}-scaler\``;
  return (
    `The Swarm autoscaler runs on your Swarm manager (\`dataNodeId\`) as ${where}. ` +
    `It holds no Portainer, cloud, GitHub, or registry credential, checks its hashed recipe on every run, ` +
    `and changes only the replica counts of \`opscrew-${app}\`'s allowlisted services within \`[min, max]\`. ` +
    `Because Docker Swarm has no per-service access control, the scale-gate mounts the manager's Docker socket (\`/var/run/docker.sock\`), ` +
    `and on multi-node Swarms the global \`metrics-collector\` also mounts \`/var/run/docker.sock\` on every Linux node ` +
    `(bind-mounting a Unix socket \`read_only\` does not restrict Docker API writes); ` +
    `anyone with root on a Swarm node, in its \`docker\` group, or with Portainer administrator access can exceed the recipe's limits or reach other stacks on the Swarm. ` +
    `With worker queue triggers, whoever can change the app's image can change what the backlog command prints, and so when it scales, but never past the approved counts.`
  );
}

/** Kept-cluster monthly pricing written into the hashed Swarm autoscaler recipe. */
export interface SwarmScalerRecipePricing {
  readonly billing: "kept";
  readonly monthlyTotal: number;
  readonly currency: "EUR" | "USD";
}

/** Canonical hashed recipe payload bound into the scale-gate unit drop-in or Swarm `config`. */
export interface RenderedSwarmScalerRecipe {
  readonly stackName: string;
  readonly recipeJson: string;
  readonly recipeSha256: string;
  readonly allowlistedServices: readonly string[];
}

/**
 * Renders the canonical JSON recipe and SHA-256 hash for `plan.scaling.swarmAutoscale`.
 * The hash binds the app, environment, stack namespace, bounds, triggers, backlog commands,
 * and kept-cluster pricing.
 */
export function renderSwarmScalerRecipe(
  plan: DeployPlan,
  pricing: SwarmScalerRecipePricing,
): RenderedSwarmScalerRecipe {
  if (!onSwarm(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Cannot render a Swarm autoscaler recipe for a non-Swarm plan.",
      { hint: "Set target.swarm: true on an own or Portainer target." },
    );
  }
  const policy = plan.scaling?.swarmAutoscale;
  if (policy === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Cannot render a Swarm autoscaler recipe without scaling.swarmAutoscale.",
      { hint: "Configure scaling.swarmAutoscale in plan.yaml first." },
    );
  }
  const stackName = `opscrew-${plan.app.name}`;
  const environment = plan.environment?.name ?? "prod";
  const allowlistedServices = [
    ...(policy.web === undefined ? [] : ["app"]),
    ...(policy.workers ?? []).map((w) => w.worker),
  ];
  const payload = {
    app: plan.app.name,
    environment,
    stackName,
    policy,
    pricing,
  };
  const recipeJson = `${JSON.stringify(payload, null, 2)}\n`;
  return {
    stackName,
    recipeJson,
    recipeSha256: sha256Hex(recipeJson),
    allowlistedServices,
  };
}

/**
 * Hardened `docker run` arguments for executing a worker queue backlog command on the Swarm
 * manager (`--read-only --cap-drop ALL --network <stack>_internal`, timeout `5..30s`, 64-byte cap).
 */
export function swarmBacklogDockerArgs(options: {
  readonly stackName: string;
  readonly image: string;
  readonly command: string;
  readonly timeoutSeconds: number;
}): {
  readonly args: readonly string[];
  readonly timeoutSeconds: number;
  readonly maxStdoutBytes: number;
} {
  return {
    args: [
      "run",
      "--rm",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--network",
      `${options.stackName}_internal`,
      options.image,
      "/bin/sh",
      "-c",
      options.command,
    ],
    timeoutSeconds: options.timeoutSeconds,
    maxStdoutBytes: SWARM_SCALER_BACKLOG_MAX_BYTES,
  };
}

/**
 * Renders the minimal `GET`-only Node.js metrics collector script run as a `deploy.mode: global`
 * service on multi-node Swarms. Exposes `GET /metrics` on the internal overlay network, querying
 * ONLY containers whose `com.docker.stack.namespace` equals `stackName`. Zero write calls.
 */
export function renderSwarmMetricsCollectorScript(stackName: string): string {
  return [
    "// OpsCrew GET-only Swarm metrics collector (Feature 113, ADR 0042 Swarm amendment).",
    "// Queries ONLY containers in com.docker.stack.namespace via GET /containers/json and /stats.",
    'import http from "node:http";',
    `const STACK = ${JSON.stringify(stackName)};`,
    `const PORT = Number(process.env.OPSCREW_COLLECTOR_PORT || ${SWARM_METRICS_COLLECTOR_PORT});`,
    'const SOCKET = "/var/run/docker.sock";',
    "function dockerGet(path) {",
    "  return new Promise((resolve, reject) => {",
    '    const req = http.request({ socketPath: SOCKET, path, method: "GET" }, (res) => {',
    "      const chunks = [];",
    '      res.on("data", (c) => chunks.push(c));',
    '      res.on("end", () => {',
    "        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }",
    "        catch (err) { reject(err); }",
    "      });",
    "    });",
    '    req.on("error", reject);',
    "    req.end();",
    "  });",
    "}",
    "async function collect() {",
    "  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.stack.namespace=${STACK}`] }));",
    "  const list = await dockerGet(`/containers/json?filters=${filters}`);",
    "  const containers = [];",
    "  for (const c of Array.isArray(list) ? list : []) {",
    "    const labels = c.Labels || {};",
    '    if (labels["com.docker.stack.namespace"] !== STACK) continue;',
    "    const stats = await dockerGet(`/containers/${c.Id}/stats?stream=false`);",
    "    const cpuDelta = (stats?.cpu_stats?.cpu_usage?.total_usage || 0) - (stats?.precpu_stats?.cpu_usage?.total_usage || 0);",
    "    const sysDelta = (stats?.cpu_stats?.system_cpu_usage || 0) - (stats?.precpu_stats?.system_cpu_usage || 0);",
    "    const cpus = stats?.cpu_stats?.online_cpus || stats?.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;",
    "    const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;",
    "    const memUsage = stats?.memory_stats?.usage || 0;",
    "    const memLimit = stats?.memory_stats?.limit || 0;",
    "    const memoryPercent = memLimit > 0 ? (memUsage / memLimit) * 100 : 0;",
    "    containers.push({",
    "      id: String(c.Id || '').slice(0, 12),",
    '      service: labels["com.docker.swarm.service.name"] || "",',
    "      cpuPercent,",
    "      memoryPercent,",
    "    });",
    "  }",
    "  return { stack: STACK, containers };",
    "}",
    "const server = http.createServer(async (req, res) => {",
    '  if (req.method !== "GET" || req.url !== "/metrics") {',
    "    res.writeHead(404); res.end(); return;",
    "  }",
    "  try {",
    "    const body = JSON.stringify(await collect());",
    '    res.writeHead(200, { "content-type": "application/json" });',
    "    res.end(body);",
    "  } catch {",
    "    res.writeHead(500); res.end();",
    "  }",
    "});",
    'server.listen(PORT, "0.0.0.0");',
    "",
  ].join("\n");
}

/** Options for rendering the static non-Git Swarm autoscaler stack. */
export interface RenderSwarmScalerStackOptions {
  /** Swarm node ID of `dataNodeId` (manager pinned for `scale-gate` and `scaler_state`). */
  readonly dataNodeId: string;
  /** Number of active nodes in the Swarm (`> 1` deploys the global metrics collector). */
  readonly nodeCount: number;
  /** Kept-cluster monthly pricing written into the hashed recipe. */
  readonly pricing: SwarmScalerRecipePricing;
  /** Bundled Swarm scale-gate ESM runtime script (`SWARM_GATE_SCRIPT` from `@opscrew/controllers`). */
  readonly gateScript: string;
  /** Optional tick interval in seconds (default 60). */
  readonly intervalSeconds?: number;
}

/** Rendered static non-Git Swarm autoscaler stack (`opscrew-<app>-scaler`). */
export interface RenderedSwarmScalerStack {
  readonly stackName: string;
  readonly yaml: string;
  readonly stackSha256: string;
  readonly recipeJson: string;
  readonly recipeSha256: string;
  readonly configs: readonly SwarmConfig[];
  readonly hasGlobalCollector: boolean;
}

/**
 * Renders the static (non-Git, non-webhook) Docker Swarm stack `opscrew-<app>-scaler` containing
 * the manager-pinned `scale-gate` (running the bundled gate script in `--loop` mode) and — on
 * multi-node Swarms (`nodeCount > 1`) — the `GET`-only `deploy.mode: global` `metrics-collector`
 * on an `internal: true` overlay network.
 */
export function renderSwarmScalerStack(
  plan: DeployPlan,
  options: RenderSwarmScalerStackOptions,
): RenderedSwarmScalerStack {
  if (!NODE_ID_RE.test(options.dataNodeId)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `"${options.dataNodeId}" is not a Docker Swarm node id (25 lower-case letters and digits).`,
      { hint: "Use the NodeID that `docker info` reports on the inspected Swarm manager." },
    );
  }
  if (!Number.isInteger(options.nodeCount) || options.nodeCount < 1) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Swarm nodeCount must be a positive integer (got ${options.nodeCount}).`,
    );
  }
  if (options.gateScript.trim().length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "Swarm scaler stack requires the bundled gateScript.");
  }

  const recipe = renderSwarmScalerRecipe(plan, options.pricing);
  const stackName = swarmScalerStackName(plan.app.name);
  const hasGlobalCollector = options.nodeCount > 1;
  const encrypted = swarmOverlayEncrypted(plan);
  const intervalSeconds = options.intervalSeconds ?? 60;

  const recipeConfigName = `${stackName}-recipe-${recipe.recipeSha256.slice(0, 12)}`;
  const gateScriptSha = sha256Hex(options.gateScript);
  const gateConfigName = `${stackName}-gate-${gateScriptSha.slice(0, 12)}`;
  const configs: SwarmConfig[] = [
    {
      name: recipeConfigName,
      path: `opscrew/swarm-scaler/${plan.app.name}-recipe.json`,
      content: recipe.recipeJson,
      sha256: recipe.recipeSha256,
    },
    {
      name: gateConfigName,
      path: `opscrew/swarm-scaler/${plan.app.name}-gate.mjs`,
      content: options.gateScript,
      sha256: gateScriptSha,
    },
  ];
  const composeConfigs: Record<string, Record<string, unknown>> = {
    [recipeConfigName]: { external: true },
    [gateConfigName]: { external: true },
  };

  const scaleGateEnv: Record<string, string> = {
    OPSCREW_STACK_NAME: recipe.stackName,
    OPSCREW_RECIPE_PATH: "/run/opscrew/recipe.json",
    OPSCREW_RECIPE_SHA256: recipe.recipeSha256,
    OPSCREW_STATE_DIR: "/var/lib/opscrew-scaler",
    OPSCREW_METRICS_MODE: hasGlobalCollector ? "global" : "local",
    OPSCREW_TICK_INTERVAL_SECONDS: String(intervalSeconds),
    OPSCREW_BACKLOG_MAX_BYTES: String(SWARM_SCALER_BACKLOG_MAX_BYTES),
    ...(hasGlobalCollector
      ? {
          OPSCREW_COLLECTOR_HOST: `tasks.${SWARM_METRICS_COLLECTOR_SERVICE}`,
          OPSCREW_COLLECTOR_PORT: String(SWARM_METRICS_COLLECTOR_PORT),
        }
      : {}),
  };

  const services: Record<string, Record<string, unknown>> = {
    [SWARM_SCALER_SERVICE]: {
      image: IMAGES.nodeAlpine.ref,
      command: ["node", "/run/opscrew/swarm-gate.mjs", "--loop"],
      read_only: true,
      cap_drop: ["ALL"],
      networks: [SWARM_SCALER_INTERNAL_NETWORK],
      environment: scaleGateEnv,
      configs: [
        {
          source: recipeConfigName,
          target: "/run/opscrew/recipe.json",
          mode: 0o444,
        },
        {
          source: gateConfigName,
          target: "/run/opscrew/swarm-gate.mjs",
          mode: 0o444,
        },
      ],
      volumes: [
        {
          type: "bind",
          source: "/var/run/docker.sock",
          target: "/var/run/docker.sock",
        },
        {
          type: "volume",
          source: SWARM_SCALER_STATE_VOLUME,
          target: "/var/lib/opscrew-scaler",
        },
        {
          type: "tmpfs",
          target: "/tmp",
        },
      ],
      logging: serviceLogging(),
      deploy: {
        mode: "replicated",
        replicas: 1,
        placement: {
          constraints: [`node.id == ${options.dataNodeId}`, "node.role == manager"],
        },
        update_config: {
          parallelism: 1,
          order: "stop-first",
        },
        restart_policy: {
          condition: "any",
          delay: "10s",
        },
        resources: {
          limits: {
            memory: "128M",
          },
        },
      },
    },
  };

  if (hasGlobalCollector) {
    const collectorScript = renderSwarmMetricsCollectorScript(recipe.stackName);
    const collectorSha = sha256Hex(collectorScript);
    const collectorConfigName = `${stackName}-collector-${collectorSha.slice(0, 12)}`;
    configs.push({
      name: collectorConfigName,
      path: `opscrew/swarm-scaler/${plan.app.name}-collector.mjs`,
      content: collectorScript,
      sha256: collectorSha,
    });
    composeConfigs[collectorConfigName] = { external: true };

    services[SWARM_METRICS_COLLECTOR_SERVICE] = {
      image: IMAGES.nodeAlpine.ref,
      command: ["node", "/run/opscrew/collector.mjs"],
      read_only: true,
      cap_drop: ["ALL"],
      networks: [SWARM_SCALER_INTERNAL_NETWORK],
      environment: {
        OPSCREW_STACK_NAMESPACE: recipe.stackName,
        OPSCREW_COLLECTOR_PORT: String(SWARM_METRICS_COLLECTOR_PORT),
      },
      configs: [
        {
          source: collectorConfigName,
          target: "/run/opscrew/collector.mjs",
          mode: 0o444,
        },
      ],
      volumes: [
        {
          type: "bind",
          source: "/var/run/docker.sock",
          target: "/var/run/docker.sock",
          read_only: true,
        },
        {
          type: "tmpfs",
          target: "/tmp",
        },
      ],
      logging: serviceLogging(),
      deploy: {
        mode: "global",
        placement: {
          constraints: ["node.platform.os == linux"],
        },
        restart_policy: {
          condition: "on-failure",
          delay: "10s",
        },
        resources: {
          limits: {
            memory: "64M",
          },
        },
      },
    };
  }

  const stackDoc: Record<string, unknown> = {
    version: "3.8",
    services,
    networks: {
      [SWARM_SCALER_INTERNAL_NETWORK]: {
        driver: "overlay",
        internal: true,
        ...(encrypted ? { driver_opts: { encrypted: "true" } } : {}),
      },
    },
    volumes: {
      [SWARM_SCALER_STATE_VOLUME]: {},
    },
    configs: composeConfigs,
  };

  const yaml = `${SWARM_SCALER_MANAGED_MARKER}\n${stringify(stackDoc, { lineWidth: 120 })}`;
  return {
    stackName,
    yaml,
    stackSha256: sha256Hex(yaml),
    recipeJson: recipe.recipeJson,
    recipeSha256: recipe.recipeSha256,
    configs,
    hasGlobalCollector,
  };
}
