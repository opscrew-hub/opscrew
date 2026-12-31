import type { PinnedRequest } from "@opscrew/connector-portainer";
import { sha256Hex } from "@opscrew/core";
import {
  PREVIEW_GATE_MANAGED_MARKER,
  swarmAddonRecordIn,
  swarmAddonServices,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { parse } from "yaml";
import {
  type FakePortainer,
  type FakePortainerOptions,
  fakePortainer,
  type PortainerPlanOptions,
  portainerPlan,
} from "../../testing/portainer";

const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
const STACK_NAMESPACE_LABEL = "com.docker.stack.namespace";
const SERVICE_LABEL = "com.docker.swarm.service.name";
const NODE_LABEL = "com.docker.swarm.node.id";
/** The label OpsCrew puts on each Swarm config it creates (connector-portainer's). */
const APP_LABEL = "opscrew.app";
/** The label OpsCrew puts on each Swarm secret of an add-on (connector-portainer's). */
const ADDON_SECRET_LABEL = "dev.opscrew.addon-secret";

/** The Swarm node Portainer reaches in {@link swarmPortainer} (25 lower-case letters and digits). */
export const NODE_ID = "n0de1d0f7hemanager0000001";
/** Its host name, which each call about a container, a volume or a network must name. */
export const NODE_NAME = "swarm-1";
/** What Portainer's agents add to an item of a list that is on that node. */
const ON_NODE = { Agent: { NodeName: NODE_NAME } };
/** Another node of the same Swarm. */
export const OTHER_NODE_ID = "n0de1d0f7heotherone000002";
export const SWARM_ID = "swarmcluster0000000000001";

/**
 * {@link portainerPlan} on a Swarm (`target.swarm`) as design plans it there: no snapshots, which
 * a Swarm stack refuses.
 */
export function swarmPlan(options: PortainerPlanOptions = {}): DeployPlan {
  const plan = portainerPlan(options);
  const { snapshots: _snapshots, ...rest } = plan;
  return DeployPlanSchema.parse({
    ...rest,
    target: { ...plan.target, swarm: true },
    deploy: { ...plan.deploy, snapshots: false },
  });
}

/** A service on the Swarm that no stack of the fake's accounts for: another stack's, or a preview's. */
export interface ExtraService {
  name: string;
  stack?: string;
  image?: string;
  labels?: Record<string, string>;
  /** Its log as Docker answers it for a service with a terminal: each line after its time. */
  log?: string;
}

/** What a command run in the preview gate's runner answers. */
export type GateExec = (command: readonly string[]) => { exitCode: number; output?: string };

/** The services of the fake's stack `Name`: an add-on's by its file, and one for any other. */
const servicesOf = ({ Name, file }: { Name: string; file: string }): string[] => {
  const services = swarmAddonRecordIn(file).specSha256 === undefined ? [] : swarmAddonServices(file);
  return services.length === 0 ? ["app"] : services;
};

const serviceId = (stack: string, service: string) => sha256Hex(`${stack}_${service}`).slice(0, 25);

/** The stack whose services or tasks the request `path` asks for, by its label. */
function stackAsked(path: string): string | undefined {
  const filters = new URL(`http://portainer${path}`).searchParams.get("filters");
  return filters === null ? undefined : /namespace=([^"]+)"/.exec(filters)?.[1];
}

/** A call that only one node of a Swarm can answer. */
const NODE_LOCAL =
  /^\/(?:containers\/(?!json$)|exec\/|volumes\/|networks\/|images\/(?!json$)|system\/)/;

export interface SwarmPortainerOptions extends FakePortainerOptions {
  /** Services beside those of the stacks (the array is read on each request). */
  services?: ExtraService[];
  /** Answers what is run in the preview gate's runner (default: exit code 0, no output). */
  gateExec?: GateExec;
  /** The node Portainer reaches (default {@link NODE_ID}). */
  nodeId?: string;
  /** How many managers the Swarm has (default 1). */
  managers?: number;
  /** Configs the Swarm has already, by name (made elsewhere: no app label). */
  configs?: Record<string, string>;
  /** The Swarm's networks by name, and whether each is encrypted (default none). */
  networks?: Record<string, boolean>;
  /** Configs a service uses: Docker refuses to remove them (400, "… is in use …"). */
  inUse?: readonly string[];
  /** Add-on labels (`dev.opscrew.addon.<addon>`) carried by running app stacks, keyed by stack name. */
  serviceAddonLabels?: Record<string, readonly string[]>;
}

/** {@link FakePortainer} as a Swarm, with what was asked of the Swarm. */
export interface SwarmPortainer extends FakePortainer {
  /** The Swarm's configs' contents, by name. */
  readonly configs: Map<string, string>;
  /** The Swarm's secrets by name: their values and the add-on each is labelled with. */
  readonly secrets: Map<string, { value: string; addon?: string }>;
  /** The app each config is labelled with (`opscrew.app`), by name. */
  readonly configApps: Map<string, string>;
  /** `METHOD path` of every request, as sent (Swarm paths included). */
  readonly swarmCalls: string[];
  /** The `SwarmID` each Swarm stack was created with, by name. */
  readonly swarmIds: Map<string, string>;
  /** The Swarm stacks whose services someone removed by hand, by name. */
  readonly emptied: Set<string>;
  /** Each command run in the preview gate's runner, in order. */
  readonly gateCommands: string[][];
  /** The Swarm stacks whose service waits for a node that takes it, by name. */
  readonly waiting: Set<string>;
  /** Mutable map of stack name -> enabled add-on names emitted as `dev.opscrew.addon.<addon>` service labels. */
  readonly serviceAddonLabels: Map<string, string[]>;
}

/**
 * The agents' fake Portainer ({@link fakePortainer}) as a Docker Swarm with one manager: Docker's
 * info says so, the Swarm's configs can be listed, created (with their app label) and removed
 * (but not those `inUse`), a Swarm stack is created as the fake creates any stack (research R2, R3)
 * and has one service until it is `emptied`, and its volumes carry its namespace label.
 */
export function swarmPortainer(options: SwarmPortainerOptions): SwarmPortainer {
  const fake = fakePortainer(options);
  const envId = options.environmentId ?? 3;
  const configs = new Map(Object.entries(options.configs ?? {}));
  const configApps = new Map<string, string>();
  const secrets: SwarmPortainer["secrets"] = new Map();
  const inUse = new Set(options.inUse ?? []);
  /** A Swarm stack's volumes are labelled with its namespace, not a Compose project. */
  const relabel = () => {
    for (const volume of fake.volumes) {
      const stack = volume.Labels[COMPOSE_PROJECT_LABEL];
      if (stack !== undefined && swarmIds.has(stack)) {
        volume.Labels = { [STACK_NAMESPACE_LABEL]: stack };
      }
    }
  };
  const swarmCalls: string[] = [];
  const swarmIds = new Map<string, string>();
  const emptied = new Set<string>();
  const waiting = new Set<string>();
  const serviceAddonLabels = new Map<string, string[]>(
    Object.entries(options.serviceAddonLabels ?? {}).map(([k, v]) => [k, [...v]]),
  );
  const json = (status: number, body?: unknown) => ({
    status,
    body: body === undefined ? "" : JSON.stringify(body),
  });
  const gateCommands: string[][] = [];
  const execs = new Map<string, { exitCode: number; output: string }>();
  /** The services of a preview gate's stack `name`, as its file has them; none for another stack. */
  const gateServices = (name: string, file: string): ExtraService[] => {
    if (!file.startsWith(PREVIEW_GATE_MANAGED_MARKER)) return [];
    const { services } = parse(file) as { services: Record<string, { image: string }> };
    return Object.entries(services).map(([service, { image }]) => ({
      name: `${name}_${service}`,
      stack: name,
      image,
    }));
  };
  /** The volumes Docker makes for a preview gate's stack. */
  const gateVolumes = (name: string, file: string) => {
    if (!file.startsWith(PREVIEW_GATE_MANAGED_MARKER)) return;
    const { volumes } = parse(file) as { volumes?: Record<string, unknown> };
    for (const volume of Object.keys(volumes ?? {})) {
      const Name = `${name}_${volume}`;
      if (fake.volumes.some((other) => other.Name === Name)) continue;
      fake.volumes.push({ Name, Labels: { [STACK_NAMESPACE_LABEL]: name }, Portainer: ON_NODE });
    }
  };
  const gates = () => fake.stacks.flatMap(({ Name, file }) => gateServices(Name, file));
  /** The containers of the gates' services on the node Portainer reaches. */
  const gateContainers = () =>
    gates().map(({ name, stack, image }) => ({
      Id: sha256Hex(name),
      Image: image,
      State: "running",
      Labels: {
        [STACK_NAMESPACE_LABEL]: stack,
        [SERVICE_LABEL]: name,
        [NODE_LABEL]: options.nodeId ?? NODE_ID,
      },
      Ports: [],
      Portainer: ON_NODE,
    }));
  /** What `docker/<path>` answers for the containers and commands of the gates; else `undefined`. */
  const gateDocker = async (init: Parameters<PinnedRequest>[0], path: string) => {
    if (init.method === "GET" && path === "/containers/json") {
      const response = await fake.request(init);
      if (response.status !== 200) return response;
      return json(200, [...(JSON.parse(response.body) as unknown[]), ...gateContainers()]);
    }
    const [, container] = /^\/containers\/([0-9a-f]{64})\/exec$/.exec(path) ?? [];
    if (init.method === "POST" && gateContainers().some(({ Id }) => Id === container)) {
      const { Cmd } = JSON.parse(init.body ?? "{}") as { Cmd: string[] };
      gateCommands.push(Cmd);
      const id = sha256Hex(`exec ${gateCommands.length}`);
      execs.set(id, { output: "", ...(options.gateExec?.(Cmd) ?? { exitCode: 0 }) });
      return json(201, { Id: id });
    }
    const [, id = "", what] = /^\/exec\/([0-9a-f]{64})\/(start|json)$/.exec(path) ?? [];
    const ran = execs.get(id);
    if (ran === undefined) return undefined;
    if (what === "json") return json(200, { Running: false, ExitCode: ran.exitCode });
    const text = Buffer.from(ran.output);
    const head = Buffer.alloc(8);
    head.writeUInt8(1, 0);
    head.writeUInt32BE(text.length, 4);
    return { status: 200, body: "", bytes: Buffer.concat([head, text]) };
  };
  const request: PinnedRequest = async (init) => {
    swarmCalls.push(`${init.method} ${init.path}`);
    const path = new URL(`http://portainer${init.path}`).pathname;
    const authorized = init.headers["X-API-Key"] === options.token;
    const docker = `/api/endpoints/${envId}/docker`;
    if (authorized && path.startsWith(`${docker}/`)) {
      const target = init.headers["X-PortainerAgent-Target"];
      if (NODE_LOCAL.test(path.slice(docker.length)) && target !== NODE_NAME) {
        throw new Error(
          `${init.method} ${path} names ${target ?? "no node"}, so another node than the app's could answer it.`,
        );
      }
      const answered = await gateDocker(init, path.slice(docker.length));
      if (answered !== undefined) return answered;
    }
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
    if (authorized && init.method === "GET" && path === `${docker}/nodes`) {
      const reached = options.nodeId ?? NODE_ID;
      const other = reached === OTHER_NODE_ID ? NODE_ID : OTHER_NODE_ID;
      return json(200, [
        { ID: other, Description: { Hostname: "swarm-2" }, Status: { State: "ready" } },
        { ID: reached, Description: { Hostname: NODE_NAME }, Status: { State: "ready" } },
      ]);
    }
    if (authorized && init.method === "GET" && path === `${docker}/swarm`) {
      return json(200, { ID: SWARM_ID });
    }
    if (authorized && init.method === "GET" && path === `${docker}/configs`) {
      return json(
        200,
        [...configs].map(([name, content]) => {
          const app = configApps.get(name);
          return {
            ID: sha256Hex(name).slice(0, 25),
            Spec: {
              Name: name,
              ...(app === undefined ? {} : { Labels: { [APP_LABEL]: app } }),
              Data: Buffer.from(content).toString("base64"),
            },
          };
        }),
      );
    }
    if (authorized && init.method === "POST" && path === `${docker}/configs/create`) {
      const body = JSON.parse(init.body ?? "{}") as {
        Name: string;
        Data: string;
        Labels?: Record<string, string>;
      };
      if (configs.has(body.Name)) return json(409, { message: "config already exists" });
      configs.set(body.Name, Buffer.from(body.Data, "base64").toString("utf8"));
      const app = body.Labels?.[APP_LABEL];
      if (app !== undefined) configApps.set(body.Name, app);
      return json(201, { ID: sha256Hex(body.Name).slice(0, 25) });
    }
    const removed = new RegExp(`^${docker}/configs/([^/]+)$`).exec(path);
    if (authorized && init.method === "DELETE" && removed !== null) {
      const name = decodeURIComponent(removed[1] as string);
      if (!configs.has(name)) return json(404, { message: `config ${name} not found` });
      if (inUse.has(name)) {
        return json(400, { message: `config '${name}' is in use by the following service: svc` });
      }
      configs.delete(name);
      configApps.delete(name);
      return json(204);
    }
    if (authorized && init.method === "GET" && path === `${docker}/secrets`) {
      return json(
        200,
        [...secrets].map(([name, { addon }]) => ({
          ID: sha256Hex(name).slice(0, 25),
          Spec: { Name: name, Labels: addon === undefined ? null : { [ADDON_SECRET_LABEL]: addon } },
        })),
      );
    }
    if (authorized && init.method === "POST" && path === `${docker}/secrets/create`) {
      const body = JSON.parse(init.body ?? "{}") as {
        Name: string;
        Data: string;
        Labels?: Record<string, string>;
      };
      if (secrets.has(body.Name)) return json(409, { message: "secret already exists" });
      const addon = body.Labels?.[ADDON_SECRET_LABEL];
      secrets.set(body.Name, {
        value: Buffer.from(body.Data, "base64").toString("utf8"),
        ...(addon === undefined ? {} : { addon }),
      });
      return json(201, { ID: sha256Hex(body.Name).slice(0, 25) });
    }
    const secret = new RegExp(`^${docker}/secrets/([^/]+)$`).exec(path);
    if (authorized && init.method === "DELETE" && secret !== null) {
      const name = decodeURIComponent(secret[1] as string);
      if (!secrets.has(name)) return json(404, { message: `secret ${name} not found` });
      if (fake.stacks.some(({ Env }) => (Env ?? []).some(({ value }) => value === name))) {
        return json(400, { message: `secret '${name}' is in use by the following service: svc` });
      }
      secrets.delete(name);
      return json(204);
    }
    if (authorized && init.method === "GET" && path === `${docker}/services`) {
      const asked = stackAsked(init.path);
      const running = fake.stacks.filter(
        ({ Name, file }) =>
          swarmIds.has(Name) && !emptied.has(Name) && !file.startsWith(PREVIEW_GATE_MANAGED_MARKER),
      );
      if (asked !== undefined) {
        return json(
          200,
          running
            .filter(({ Name }) => Name === asked)
            .flatMap((stack) =>
              servicesOf(stack).map((service) => ({
                ID: serviceId(stack.Name, service),
                Spec: {
                  Name: `${stack.Name}_${service}`,
                  TaskTemplate: {},
                  Mode: { Replicated: { Replicas: 1 } },
                },
              })),
            ),
        );
      }
      const extra = [...gates(), ...(options.services ?? [])];
      const knownNames = new Set(running.map((s) => s.Name));
      const extraStacks = [...serviceAddonLabels.keys()].filter((name) => !knownNames.has(name));
      return json(200, [
        ...extra.map(({ name, stack, image, labels }) => ({
          ID: sha256Hex(name).slice(0, 25),
          Spec: {
            Name: name,
            Labels: {
              ...(stack === undefined ? {} : { [STACK_NAMESPACE_LABEL]: stack }),
              ...labels,
            },
            ...(image === undefined ? {} : { TaskTemplate: { ContainerSpec: { Image: image } } }),
          },
        })),
        ...running.map(({ Name, Env }) => ({
          ID: sha256Hex(Name).slice(0, 25),
          Spec: {
            Name: `${Name}_app`,
            TaskTemplate: {
              ContainerSpec: {
                Secrets: (Env ?? []).flatMap(({ value }) =>
                  secrets.has(value) ? [{ SecretName: value }] : [],
                ),
              },
            },
            Labels: {
              [STACK_NAMESPACE_LABEL]: Name,
              ...Object.fromEntries(
                (serviceAddonLabels.get(Name) ?? []).map((addon) => [
                  `dev.opscrew.addon.${addon}`,
                  "true",
                ]),
              ),
            },
          },
        })),
        ...extraStacks.map((Name) => ({
          ID: sha256Hex(Name).slice(0, 25),
          Spec: {
            Name: `${Name}_app`,
            Labels: {
              [STACK_NAMESPACE_LABEL]: Name,
              ...Object.fromEntries(
                (serviceAddonLabels.get(Name) ?? []).map((addon) => [
                  `dev.opscrew.addon.${addon}`,
                  "true",
                ]),
              ),
            },
          },
        })),
      ]);
    }
    const logged = [...gates(), ...(options.services ?? [])].find(
      ({ name }) => path === `${docker}/services/${sha256Hex(name).slice(0, 25)}/logs`,
    );
    if (authorized && init.method === "GET" && logged !== undefined) {
      return { status: 200, body: "", bytes: Buffer.from(logged.log ?? "", "utf8") };
    }
    if (authorized && init.method === "GET" && path === `${docker}/tasks`) {
      const asked = stackAsked(init.path) ?? "";
      const stack = fake.stacks.find(({ Name }) => Name === asked);
      return json(
        200,
        (stack === undefined ? ["app"] : servicesOf(stack)).map((service) => ({
          ID: sha256Hex(`${asked} ${service} task`).slice(0, 25),
          ServiceID: serviceId(asked, service),
          Spec: {},
          Status: { State: waiting.has(asked) ? "pending" : "running" },
        })),
      );
    }
    const network = path.startsWith(`${docker}/networks/`) ? path.split("/").at(-1) : undefined;
    const encrypted = options.networks?.[network ?? ""];
    if (authorized && init.method === "GET" && encrypted !== undefined) {
      return json(200, {
        Name: network,
        Internal: false,
        Options: encrypted ? { encrypted: "true" } : {},
      });
    }
    const created = /^\/api\/stacks\/create\/swarm\/(repository|string)$/.exec(path);
    if (authorized && init.method === "POST" && created !== null) {
      const { SwarmID, ...body } = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      swarmIds.set(String(body.Name), String(SwarmID));
      const response = await fake.request({
        ...init,
        path: init.path.replace("/create/swarm/", "/create/standalone/"),
        body: JSON.stringify(body),
      });
      gateVolumes(String(body.Name), String(body.StackFileContent));
      relabel();
      return response;
    }
    const response = await fake.request(init);
    relabel();
    return response;
  };
  return {
    ...fake,
    request,
    configs,
    configApps,
    secrets,
    swarmCalls,
    swarmIds,
    emptied,
    gateCommands,
    waiting,
    serviceAddonLabels,
  };
}
