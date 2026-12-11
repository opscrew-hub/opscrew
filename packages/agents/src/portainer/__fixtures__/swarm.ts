import type { PinnedRequest } from "@opscrew/connector-portainer";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import {
  type FakePortainer,
  type FakePortainerOptions,
  fakePortainer,
  type PortainerPlanOptions,
  portainerPlan,
} from "../../testing/portainer";

/** The Swarm node Portainer reaches in {@link swarmPortainer} (25 lower-case letters and digits). */
export const NODE_ID = "n0de1d0f7hemanager0000001";
/** Another node of the same Swarm. */
export const OTHER_NODE_ID = "n0de1d0f7heotherone000002";
export const SWARM_ID = "swarmcluster0000000000001";

/**
 * {@link portainerPlan} on a Swarm (`target.swarm`), without what a Swarm stack refuses: no
 * release command and no snapshots.
 */
export function swarmPlan(options: PortainerPlanOptions = {}): DeployPlan {
  const plan = portainerPlan(options);
  const { releaseCommand: _release, ...app } = plan.app;
  const { snapshots: _snapshots, ...rest } = plan;
  return DeployPlanSchema.parse({
    ...rest,
    app,
    target: { ...plan.target, swarm: true },
    deploy: { ...plan.deploy, snapshots: false },
  });
}

export interface SwarmPortainerOptions extends FakePortainerOptions {
  /** The node Portainer reaches (default {@link NODE_ID}). */
  nodeId?: string;
  /** How many managers the Swarm has (default 1). */
  managers?: number;
  /** Configs the Swarm has already, by name. */
  configs?: Record<string, string>;
}

/** {@link FakePortainer} as a Swarm, with what was asked of the Swarm. */
export interface SwarmPortainer extends FakePortainer {
  /** The Swarm's configs, by name. */
  readonly configs: Map<string, string>;
  /** `METHOD path` of every request, as sent (Swarm paths included). */
  readonly swarmCalls: string[];
  /** The `SwarmID` each Swarm stack was created with, by name. */
  readonly swarmIds: Map<string, string>;
}

/**
 * The agents' fake Portainer ({@link fakePortainer}) as a Docker Swarm with one manager: Docker's
 * info says so, the Swarm's configs can be listed and created, it has no services, and a Swarm
 * stack is created as the fake creates any stack (research R2, R3).
 */
export function swarmPortainer(options: SwarmPortainerOptions): SwarmPortainer {
  const fake = fakePortainer(options);
  const envId = options.environmentId ?? 3;
  const configs = new Map(Object.entries(options.configs ?? {}));
  const swarmCalls: string[] = [];
  const swarmIds = new Map<string, string>();
  const json = (status: number, body?: unknown) => ({
    status,
    body: body === undefined ? "" : JSON.stringify(body),
  });
  const request: PinnedRequest = async (init) => {
    swarmCalls.push(`${init.method} ${init.path}`);
    const path = new URL(`http://portainer${init.path}`).pathname;
    const authorized = init.headers["X-API-Key"] === options.token;
    const docker = `/api/endpoints/${envId}/docker`;
    if (authorized && init.method === "GET" && path === `${docker}/info`) {
      return json(200, {
        Architecture: options.architecture ?? "x86_64",
        OSType: "linux",
        ServerVersion: "28.5.1",
        Swarm: {
          LocalNodeState: "active",
          ControlAvailable: true,
          NodeID: options.nodeId ?? NODE_ID,
          Nodes: 3,
          Managers: options.managers ?? 1,
          Cluster: { ID: SWARM_ID },
        },
      });
    }
    if (authorized && init.method === "GET" && path === `${docker}/configs`) {
      return json(
        200,
        [...configs].map(([name, content]) => ({
          ID: sha256Hex(name).slice(0, 25),
          Spec: { Name: name, Data: Buffer.from(content).toString("base64") },
        })),
      );
    }
    if (authorized && init.method === "POST" && path === `${docker}/configs/create`) {
      const body = JSON.parse(init.body ?? "{}") as { Name: string; Data: string };
      if (configs.has(body.Name)) return json(409, { message: "config already exists" });
      configs.set(body.Name, Buffer.from(body.Data, "base64").toString("utf8"));
      return json(201, { ID: sha256Hex(body.Name).slice(0, 25) });
    }
    if (authorized && init.method === "GET" && path === `${docker}/services`) return json(200, []);
    const created = /^\/api\/stacks\/create\/swarm\/(repository|string)$/.exec(path);
    if (authorized && init.method === "POST" && created !== null) {
      const { SwarmID, ...body } = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      swarmIds.set(String(body.Name), String(SwarmID));
      return fake.request({
        ...init,
        path: init.path.replace("/create/swarm/", "/create/standalone/"),
        body: JSON.stringify(body),
      });
    }
    return fake.request(init);
  };
  return { ...fake, request, configs, swarmCalls, swarmIds };
}
