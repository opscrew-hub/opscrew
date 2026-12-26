import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type HostFacts,
  type SwarmConfigFile,
  type SwarmHostFacts,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import {
  listText,
  OpsCrewError,
  type ProjectPaths,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  type RenderedSwarmStack,
  type RuntimeContext,
  renderSwarmStack,
  swarmStackEnvKeys,
} from "@opscrew/iac-templates";
import { type DeployPlan, type OwnDeployTarget, webProcessOf } from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { requireSwarmStack } from "../portainer/swarm";
import { planFile } from "../runners/words";

/**
 * `.opscrew/own-swarm.json`: the Swarm cluster and manager node that keeps the app's data,
 * recorded on the first deploy (local only, never committed, no secrets; ADR 0045).
 */
export const OwnSwarmPinSchema = z.strictObject({
  /** Swarm cluster ID (`docker info` → `Swarm.Cluster.ID`). */
  clusterId: z.string().min(1).max(128),
  /** Swarm node ID (`docker info` → `Swarm.NodeID`): 25 lower-case letters and digits. */
  dataNodeId: z.string().regex(/^[a-z0-9]{25}$/),
});
export type OwnSwarmPin = z.output<typeof OwnSwarmPinSchema>;

/** Path to `.opscrew/own-swarm.json` inside the environment's state directory. */
export function ownSwarmPinFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "own-swarm.json");
}

/** True when `plan` targets the user's own Docker Swarm manager over SSH (ADR 0045). */
export function isOwnSwarmPlan(
  plan: Pick<DeployPlan, "target">,
): plan is { target: OwnDeployTarget & { swarm: true } } {
  return plan.target.provider === "own" && plan.target.swarm === true;
}

/**
 * Reads `.opscrew/own-swarm.json`, or returns `undefined` before the first deploy (ENOENT).
 * A damaged or unreadable file stops immediately so OpsCrew never treats unknown data placement
 * as "not deployed yet".
 */
export async function readOwnSwarmPin(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
): Promise<OwnSwarmPin | undefined> {
  const file = ownSwarmPinFile(paths);
  const damaged = () =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew's record of the Swarm cluster and node that keep your app's data (${toPosixRelative(paths.root, file)}) is damaged, so it cannot verify where the data lives. Nothing was changed.`,
      {
        hint: `Write {"clusterId": "<cluster-id>", "dataNodeId": "<node-id>"} back into ${toPosixRelative(paths.root, file)} (from \`docker info\` on the manager that runs your app's database), then run the command again.`,
      },
    );
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw damaged();
  }
  try {
    return OwnSwarmPinSchema.parse(JSON.parse(text));
  } catch {
    throw damaged();
  }
}

/** Records the Swarm cluster and data node atomically in `.opscrew/own-swarm.json`. */
export async function recordOwnSwarmPin(
  paths: Pick<ProjectPaths, "stateDir">,
  pin: OwnSwarmPin,
): Promise<void> {
  const valid = OwnSwarmPinSchema.parse(pin);
  await writeFileAtomic(ownSwarmPinFile(paths), `${JSON.stringify(valid, null, 2)}\n`);
}

/** Removes `.opscrew/own-swarm.json` after the Swarm stack has been removed by `destroy`. */
export async function removeOwnSwarmPin(paths: Pick<ProjectPaths, "stateDir">): Promise<void> {
  await rm(ownSwarmPinFile(paths), { force: true });
}

/**
 * Refuses provisioning an own server with standalone Compose while `.opscrew/own-swarm.json`
 * still records a Swarm stack for this app (for every app, #623).
 */
export async function requireNoOwnSwarmPin(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: Pick<DeployPlan, "app">,
  flags = "",
): Promise<void> {
  const pin = await readOwnSwarmPin(paths);
  if (pin === undefined) return;
  const stackName = swarmStackName(plan.app.name);
  const pinRel = toPosixRelative(paths.root, ownSwarmPinFile(paths));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This app is still recorded as a Docker Swarm stack ("${stackName}") in ${pinRel}, so deploying it with standalone Docker Compose would run it beside that stack. Nothing was changed.`,
    {
      hint: `Remove the Swarm stack first: either run \`docker stack rm ${stackName}\` on the Swarm manager, wait until \`docker ps\` no longer shows its containers, and delete ${pinRel}; or set \`server.swarm\` back to \`yes\` in \`opscrew interview${flags}\`, run \`opscrew design${flags}\` and \`opscrew destroy${flags}\`, then set \`server.swarm\` back to \`no\` in \`opscrew interview${flags}\` and run \`opscrew design${flags}\`. Then run \`opscrew provision${flags}\` again. Compose uses different volume names (\`${plan.app.name}_…\`) than Swarm (\`${stackName}_…\`), so Compose starts empty; copy the data from the Swarm volumes first if you want to keep it.`,
    },
  );
}

/**
 * Refuses provisioning an own server with standalone Compose while the server still has the app's
 * Docker Swarm stack (`opscrew-<app>`) or while `docker stack ls` failed on an active Swarm
 * manager (for every app, #623).
 */
export function requireNoOwnSwarmStackOnHost(
  plan: Pick<DeployPlan, "app">,
  facts: Pick<HostFacts, "docker">,
  flags = "",
): void {
  const stackName = swarmStackName(plan.app.name);
  const volumeNote = `Compose uses different volume names (\`${plan.app.name}_…\`) than Swarm (\`${stackName}_…\`), so Compose starts empty; copy the data from the Swarm volumes first if you want to keep it.`;
  if (facts.docker.swarmStacksCheckFailed === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your server is an active Docker Swarm manager, and OpsCrew could not run \`docker stack ls\` to check whether the Swarm stack "${stackName}" is still running there. Nothing was changed.`,
      {
        hint: `Check \`docker stack ls\` on the Swarm manager. If "${stackName}" is still there, remove it with \`docker stack rm ${stackName}\` and wait until \`docker ps\` no longer shows its containers, then run \`opscrew provision${flags}\` again. ${volumeNote}`,
      },
    );
  }
  if (!facts.docker.swarmStacks?.includes(stackName)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your server still has the Docker Swarm stack "${stackName}", so deploying "${plan.app.name}" with standalone Docker Compose would run two copies on the same server. Nothing was changed.`,
    {
      hint: `Run \`docker stack rm ${stackName}\` on the Swarm manager, wait until \`docker ps\` no longer shows its containers, then run \`opscrew provision${flags}\` again. ${volumeNote}`,
    },
  );
}

/** Resolved own-Swarm cluster/node identity, plus any multi-manager advisory (ADR 0045). */
export interface ResolvedOwnSwarm {
  clusterId: string;
  dataNodeId: string;
  managers: number;
  /** True when `.opscrew/own-swarm.json` already existed (repeat deploy / owned stack). */
  pinned: boolean;
  /** Plain-English note when the cluster has more than one manager (ADR 0045). */
  multiManagerNote?: string;
}

/**
 * Validates read-only {@link SwarmHostFacts} against the plan and `.opscrew/own-swarm.json`:
 * - Refuses inactive Swarm, worker nodes, or missing cluster/node IDs.
 * - Refuses any cluster ID or node ID mismatch against the recorded pin (L1: data never moves
 *   silently to another node's empty volume).
 * - Allows multi-manager Swarms (`managers > 1`, ADR 0045) and returns an advisory explaining that
 *   stateful services stay pinned to `dataNodeId` while stateless services schedule across the
 *   cluster.
 */
export async function resolveOwnSwarmNode(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: DeployPlan,
  facts: SwarmHostFacts,
  command: string,
): Promise<ResolvedOwnSwarm> {
  if (!facts.active) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${planFile(plan)} deploys the app to your own Docker Swarm, but Docker Swarm is not active on this server. Nothing was changed.`,
      {
        hint: "Initialize or join your Docker Swarm cluster yourself (`docker swarm init`), or switch back to standalone Compose with `opscrew interview` and `opscrew design`. OpsCrew never initializes Swarm clusters.",
      },
    );
  }
  if (!facts.controlAvailable) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This server is a Docker Swarm worker node, which cannot deploy Swarm stacks. Nothing was changed.",
      {
        hint: "Connect OpsCrew to a Swarm manager node in `opscrew interview`, then run the command again.",
      },
    );
  }
  if (facts.clusterId === undefined || facts.nodeId === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Docker did not report this manager's Swarm cluster ID and node ID, so OpsCrew cannot safely pin the app's data. Nothing was changed.",
      { hint: "Check `docker info` on the Swarm manager and ensure the cluster is healthy." },
    );
  }

  const recorded = await readOwnSwarmPin(paths);
  const pinRel = toPosixRelative(paths.root, ownSwarmPinFile(paths));
  if (recorded !== undefined) {
    if (recorded.clusterId !== facts.clusterId) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This app is pinned to Docker Swarm cluster ${recorded.clusterId}, but SSH now reaches cluster ${facts.clusterId}. OpsCrew never deploys to a different Swarm cluster automatically. Nothing was changed.`,
        {
          hint: `Connect OpsCrew back to a manager of cluster ${recorded.clusterId} and run \`${command}\` again. To move intentionally to cluster ${facts.clusterId}, copy your volumes (${swarmStackName(plan.app.name)}_…) there, delete ${pinRel}, and run \`${command}\`.`,
        },
      );
    }
    if (recorded.dataNodeId !== facts.nodeId) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Your app's data is pinned to Swarm node ${recorded.dataNodeId}, where OpsCrew first deployed it, but SSH now reaches node ${facts.nodeId}. OpsCrew never moves the app's data to another node: its databases would start there on empty volumes. Nothing was changed.`,
        {
          hint: `Connect OpsCrew back to manager node ${recorded.dataNodeId}, then run \`${command}\` again. To move the data on purpose: stop the app, copy its volumes (${swarmStackName(plan.app.name)}_…) to node ${facts.nodeId}, delete ${pinRel}, then run \`${command}\`: it pins the data to the new node.`,
        },
      );
    }
  }

  const managers = facts.managers ?? 1;
  const multiManagerNote =
    managers > 1
      ? `This Swarm has ${managers} managers. OpsCrew pins stateful services (databases and persistent volumes) to manager node ${facts.nodeId} (node.id == ${facts.nodeId}), while stateless services can schedule across the cluster.`
      : undefined;

  return {
    clusterId: facts.clusterId,
    dataNodeId: facts.nodeId,
    managers,
    pinned: recorded !== undefined,
    ...(multiManagerNote !== undefined ? { multiManagerNote } : {}),
  };
}

/**
 * Refuses any feature in `plan` that a Swarm stack does not support yet (FR-7509), delegating to
 * the shared {@link requireSwarmStack} check.
 */
export function requireOwnSwarmStack(plan: DeployPlan): void {
  if (!isOwnSwarmPlan(plan)) return;
  requireSwarmStack(plan);
}

/** Parses Docker Swarm replica counts (`"1/1"`, `"2/3"`) consistently across verify and drift. */
export function parseSwarmReplicas(
  replicas: string,
): { running: number; desired: number } | undefined {
  const match = replicas.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { running: Number.parseInt(match[1], 10), desired: Number.parseInt(match[2], 10) };
}

/** Host/ingress ports an own Swarm stack publishes (`[80, 443]` for public web, `[]` for tunnel or worker). */
export function ownSwarmPublishedPorts(plan: DeployPlan): number[] {
  if (webProcessOf(plan) === undefined) return [];
  if (plan.target.provider === "own" && plan.target.access === "tunnel") return [];
  return [80, 443];
}

/**
 * Renders the Swarm stack for the user's own Swarm manager over SSH:
 * settings files use `configs: "file"` (`./configs/<key>`) written beside `/srv/apps/<app>/swarm-stack.yaml`,
 * and stateful services are pinned to `dataNodeId`.
 */
export function ownSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  dataNodeId: string,
  image?: string,
): { rendered: RenderedSwarmStack; configFiles: SwarmConfigFile[]; ports: number[] } {
  const rendered = renderSwarmStack(plan, ctx, {
    configs: "file",
    dataNodeId,
    ...(image !== undefined ? { image } : {}),
  });
  const configFiles: SwarmConfigFile[] = rendered.configs.map(({ path, content }) => ({
    path,
    content,
  }));
  return {
    rendered,
    configFiles,
    ports: ownSwarmPublishedPorts(plan),
  };
}

/**
 * What the running services `services` ({@link swarmServiceEnv}) have for each variable the
 * rendered stack passes to them, alone (`POSTGRES_PASSWORD: ${OPSCREW_DB_PASSWORD}`) or within
 * other text (`NEO4J_AUTH: neo4j/${OPSCREW_SVC_GRAPH_PASSWORD}`); one passed alone goes first.
 */
export function runningStackValues(
  swarm: RenderedSwarmStack,
  stackName: string,
  services: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Map<string, string> {
  const stack = StackEnvironmentSchema.parse(parseYaml(swarm.stack.content));
  const values = new Map<string, string>();
  for (const [service, { environment }] of Object.entries(stack.services)) {
    const env = services.get(`${stackName}_${service}`);
    for (const [name, text] of Object.entries(environment ?? {})) {
      const [, before = "", variable, after = ""] =
        (typeof text === "string" ? /^([^$]*)\$\{(\w+)\}([^$]*)$/.exec(text) : null) ?? [];
      const value = env?.get(name);
      if (variable === undefined || value === undefined) continue;
      const alone = before === "" && after === "";
      if (
        (alone || !values.has(variable)) &&
        value.length > before.length + after.length &&
        value.startsWith(before) &&
        value.endsWith(after)
      ) {
        values.set(variable, value.slice(before.length, value.length - after.length));
      }
    }
  }
  return values;
}

const StackEnvironmentSchema = z.object({
  services: z.record(
    z.string(),
    z.object({ environment: z.record(z.string(), z.unknown()).optional() }),
  ),
});

/**
 * Assembles the exact environment map required by `applySwarmPlan` (streamed over stdin only,
 * never written to disk or argv). Missing OpsCrew-managed variables stop plainly rather than
 * passing empty passwords.
 */
export function ownSwarmStackEnv(
  swarm: RenderedSwarmStack,
  values: {
    app: Readonly<Record<string, string>>;
    appNames: readonly string[];
    opscrew: Readonly<Record<string, string | undefined>>;
  },
  held: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  const keys = [...new Set([...swarmStackEnvKeys(swarm.stack.content), ...held])].sort();
  const appNames = new Set([...values.appNames, ...Object.keys(values.app)]);
  for (const key of keys) {
    if (Object.hasOwn(values.opscrew, key)) {
      const value = values.opscrew[key];
      if (value === undefined) missing.push(key);
      else env[key] = value;
    } else if (appNames.has(key)) {
      env[key] = values.app[key] ?? "";
    } else {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew has no value for ${listText(missing)}, which the app's Swarm stack names, so it sends none rather than an empty one. Nothing on the Swarm was changed.`,
    );
  }
  return env;
}
