import { OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import { PortainerApiError, type PortainerClient, type PortainerEnvironment } from "./client";
import {
  atLeast,
  type EnvironmentKind,
  MIN_COMPOSE_VERSION,
  MIN_PORTAINER_VERSION,
  type PortainerEnvironmentFacts,
  type PortainerFacts,
  type PortainerFinding,
  type PortainerStackFacts,
} from "./facts";
import { findings as finding } from "./findings";
import { OpsCrewNameSchema, withNextStackNames } from "./names";

const OptionsSchema = z.strictObject({
  environmentId: z.int().positive().optional(),
  names: z.array(OpsCrewNameSchema).max(16),
  allowSwarm: z.boolean().optional(),
});

/** Stops inspecting after a rejected token: every further call would be refused too. */
class TokenRejected extends Error {}

/**
 * Reads, without changing anything, what OpsCrew needs to know about the user's Portainer
 * (research R1–R4, R6): version and Compose, the token's user and role, the environments, and for
 * the chosen environment its architecture, the stacks with OpsCrew's `names` and, for an app whose
 * stacks are all named, its beside stacks `-tunnel-next` and `-portainer-tunnel-next` (env keys
 * only), the
 * registry entries usable there and, for an administrator, the Compose projects with those names
 * and the published host ports. A rejected token and refused reads (401, 403) become findings;
 * an unreachable Portainer or a changed certificate throws.
 */
export async function inspectPortainer(
  client: PortainerClient,
  opts: { environmentId?: number; names: readonly string[]; allowSwarm?: boolean },
): Promise<PortainerFacts> {
  const parsed = OptionsSchema.safeParse({ ...opts, names: [...opts.names] });
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `inspectPortainer needs a positive environment id and OpsCrew's stack names (opscrew-<app>…): ${zodIssues(parsed.error, Number.POSITIVE_INFINITY)}`,
    );
  }
  const { environmentId, allowSwarm = false } = parsed.data;
  // An app's beside stacks (while it moves to another Cloudflare account) are read by name too.
  const names = withNextStackNames(new Set(parsed.data.names.map((name) => name.toLowerCase())));
  const found: PortainerFinding[] = [];

  /**
   * 401 stops the inspection with a finding; 403 is a finding naming `access`, or without
   * `access` a read that is fine to miss (the planner explains what that means).
   */
  async function read<T>(produce: () => Promise<T>, access?: string): Promise<T | undefined> {
    try {
      return await produce();
    } catch (error) {
      if (error instanceof PortainerApiError && error.status === 401) {
        found.push(finding.tokenRejected());
        throw new TokenRejected();
      }
      if (error instanceof PortainerApiError && error.status === 403) {
        if (access !== undefined) found.push(finding.accessDenied(access));
        return undefined;
      }
      throw error;
    }
  }

  // Unauthenticated: an unreachable Portainer or a changed certificate stops here.
  const status = await client.systemStatus();
  const facts: PortainerFacts = {
    version: status.version,
    environments: [],
    stacks: [],
    findings: found,
  };
  try {
    await inspectInto(facts);
  } catch (error) {
    if (!(error instanceof TokenRejected)) throw error;
  }
  return facts;

  async function inspectInto(out: PortainerFacts): Promise<void> {
    const version = await read(() => client.systemVersion(), "read Portainer's version");
    if (version !== undefined) {
      out.version = version.version;
      if (version.composeVersion !== undefined) out.composeVersion = version.composeVersion;
      if (version.dockerVersion !== undefined) out.dockerVersion = version.dockerVersion;
    }
    if (!atLeast(out.version, MIN_PORTAINER_VERSION)) {
      found.push(finding.portainerVersion(out.version));
    }
    if (version !== undefined) {
      if (out.composeVersion === undefined) {
        found.push(finding.composeVersionUnknown());
      } else if (!atLeast(out.composeVersion, MIN_COMPOSE_VERSION)) {
        found.push(finding.composeVersion(out.composeVersion.replace(/^v/, "")));
      }
    }
    const user = await read(() => client.currentUser(), "read which user the token belongs to");
    if (user !== undefined) out.user = user;
    const environments = await read(() => client.listEnvironments(), "list the environments");
    out.environments = (environments ?? []).map(environmentFacts);
    if (environmentId === undefined) return;

    const env = out.environments.find((item) => item.id === environmentId);
    if (env === undefined) {
      if (environments !== undefined) found.push(finding.environmentMissing(environmentId));
      return;
    }
    out.environment = { id: env.id, name: env.name };
    const kind = unsupportedKind(env, allowSwarm);
    if (kind !== undefined) {
      found.push(finding.environmentType(env.name, kind));
      return;
    }
    if (env.status === "down") {
      found.push(finding.environmentDown(env.name));
      return;
    }
    const info = await read(() => client.dockerInfo(env.id), "use the environment");
    if (info !== undefined) {
      if (info.swarmActive) {
        if (!allowSwarm) {
          found.push(finding.environmentType(env.name, "a Docker Swarm"));
          return;
        }
        if (info.swarmControlAvailable === false) {
          found.push(finding.swarmWorkerNode(env.name));
          return;
        }
        const swarmId =
          info.swarmId ??
          (await read(() => client.swarmInfo(env.id), "inspect the Docker Swarm"))?.id;
        if (swarmId === undefined) {
          found.push(finding.swarmWorkerNode(env.name));
          return;
        }
        out.environment.swarm = {
          id: swarmId,
          ...(info.swarmNodeId !== undefined && { nodeId: info.swarmNodeId }),
          ...(info.swarmNodes !== undefined && { nodes: info.swarmNodes }),
          ...(info.swarmManagers !== undefined && { managers: info.swarmManagers }),
        };
        // One manager, so every plan reads the same node, which the stack keeps its data on.
        if (info.swarmManagers !== undefined && info.swarmManagers > 1) {
          found.push(finding.swarmManagers(env.name, info.swarmManagers));
        }
        if (info.swarmNodeId === undefined) found.push(finding.swarmNodeIdMissing(env.name));
      }
      const arch = dockerArchitecture(info.architecture);
      if (arch === undefined) {
        found.push(finding.architecture(env.name, info.architecture ?? "an unknown architecture"));
      } else {
        out.environment.arch = arch;
      }
      if (info.serverVersion !== undefined) out.environment.dockerVersion = info.serverVersion;
    }

    const stacks = await read(() => client.listStacks(env.id), "manage stacks on the environment");
    for (const stack of stacks ?? []) {
      if (!names.has(stack.name.toLowerCase())) continue;
      const item: PortainerStackFacts = { ...stack };
      const file = await read(() => client.getStackFile(stack.id)).catch((error: unknown) => {
        if (error instanceof PortainerApiError) return undefined;
        throw error;
      });
      if (file !== undefined) {
        item.file = file;
        item.fileSha256 = sha256Hex(file);
      }
      out.stacks.push(item);
    }

    if (out.environment.swarm !== undefined) {
      const configs = await read(
        () => client.listSwarmConfigs(env.id),
        "list the environment's Swarm configs",
      );
      if (configs !== undefined) out.swarmConfigs = configs;
      // With every token: a plan keeps the configs the services use (the running release's).
      const services = await read(
        () => client.listSwarmServices(env.id),
        "list the environment's Swarm services",
      );
      if (services !== undefined) out.swarmServices = services;
    }
    const registries = await read(() => client.listEnvironmentRegistries(env.id));
    if (registries !== undefined) out.registries = registries;
    const volumes = await read(() => client.listVolumes(env.id));
    if (volumes !== undefined) {
      // OpsCrew's projects' volumes, and any volume named like them (`opscrew-<app>_…`) whatever
      // its label says, so a teardown can refuse one that is not the app stack's.
      const prefixes = [...names].map((name) => `${name}_`);
      out.volumes = volumes.filter(
        (volume) =>
          (volume.project !== undefined && names.has(volume.project.toLowerCase())) ||
          prefixes.some((prefix) => volume.name.startsWith(prefix)),
      );
    }

    if (out.user?.role !== "admin") return;
    const entries = await read(
      () => client.listRegistries(),
      "list the registries (administrators only)",
    );
    if (entries !== undefined) out.registryEntries = entries;
    const { swarmServices } = out;
    const containers = await read(
      () => client.listContainers(env.id),
      "list the environment's containers",
    );
    if (containers !== undefined || swarmServices !== undefined) {
      const projects = new Map<string, number>();
      const ports = new Map<string, { port: number; protocol?: "tcp" | "udp"; project?: string }>();
      for (const container of containers ?? []) {
        const project = container.project?.toLowerCase();
        if (project !== undefined && names.has(project)) {
          projects.set(project, (projects.get(project) ?? 0) + 1);
        }
        if (!container.running) continue;
        // Swarm task containers are already reported via `swarmServices` with their stack name;
        // skipping them here prevents duplicate/unowned port entries and self-collision (L2).
        if (container.swarm !== undefined) continue;
        if (container.publishedPortSpecs !== undefined && container.publishedPortSpecs.length > 0) {
          for (const spec of container.publishedPortSpecs) {
            ports.set(`${spec.port}/${spec.protocol}/${container.project ?? ""}`, {
              port: spec.port,
              protocol: spec.protocol,
              ...(container.project !== undefined && { project: container.project }),
            });
          }
        } else {
          for (const port of container.publishedPorts) {
            ports.set(`${port}//${container.project ?? ""}`, {
              port,
              ...(container.project !== undefined && { project: container.project }),
            });
          }
        }
      }
      for (const svc of swarmServices ?? []) {
        if (svc.publishedPortSpecs !== undefined && svc.publishedPortSpecs.length > 0) {
          for (const spec of svc.publishedPortSpecs) {
            ports.set(`${spec.port}/${spec.protocol}/${svc.stack ?? svc.name}`, {
              port: spec.port,
              protocol: spec.protocol,
              project: svc.stack ?? svc.name,
            });
          }
        } else {
          for (const port of svc.publishedPorts) {
            ports.set(`${port}//${svc.stack ?? svc.name}`, {
              port,
              project: svc.stack ?? svc.name,
            });
          }
        }
      }
      out.projects = [...projects]
        .map(([name, count]) => ({ name, containers: count }))
        .sort((a, b) => a.name.localeCompare(b.name));
      out.publishedPorts = [...ports.values()].sort(
        (a, b) =>
          a.port - b.port ||
          (a.protocol ?? "").localeCompare(b.protocol ?? "") ||
          (a.project ?? "").localeCompare(b.project ?? ""),
      );
    }
  }
}

function environmentFacts(env: PortainerEnvironment): PortainerEnvironmentFacts {
  return {
    id: env.id,
    name: env.name,
    kind: environmentKind(env.type),
    type: env.type,
    ...(env.swarm !== undefined && { swarm: env.swarm }),
    status: env.status === 1 ? "up" : env.status === 2 ? "down" : "unknown",
  };
}

/**
 * What kind of environment Portainer's raw environment type is (1 Docker, 2 an agent on Docker,
 * 3 ACI, 4 and 7 Edge, 5 and 6 Kubernetes; anything else `unknown`). Swarm is not a type: see the
 * environment's `swarm` snapshot flag and Docker's `info`.
 */
export function environmentKind(type: number): EnvironmentKind {
  switch (type) {
    case 1:
      return "docker";
    case 2:
      return "docker-agent";
    case 3:
      return "azure";
    case 4:
    case 7:
      return "edge";
    case 5:
    case 6:
      return "kubernetes";
    default:
      return "unknown";
  }
}

/** Plain-English kind of an environment OpsCrew refuses, or `undefined` for a supported Docker host/Swarm. */
function unsupportedKind(env: PortainerEnvironmentFacts, allowSwarm: boolean): string | undefined {
  switch (env.kind) {
    case "docker":
    case "docker-agent":
      return env.swarm === true && !allowSwarm ? "a Docker Swarm" : undefined;
    case "edge":
      return "an Edge agent environment";
    case "kubernetes":
      return "a Kubernetes cluster";
    case "azure":
      return "an Azure Container Instances environment";
    default:
      return `an environment of a type OpsCrew does not know (${env.type})`;
  }
}

/**
 * The architecture OpsCrew builds images for, from Docker's name for it (`x86_64` or `amd64`,
 * `aarch64` or `arm64`); `undefined` for any other.
 */
export function dockerArchitecture(text: string | undefined): "amd64" | "arm64" | undefined {
  switch (text?.toLowerCase()) {
    case "x86_64":
    case "amd64":
      return "amd64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      return undefined;
  }
}
