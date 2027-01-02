/**
 * {@link copiesWorld} behind its provider's load balancer (feature 126, SC-12604): the app's other
 * servers run and serve, the main one is lost. The fake balancer has the targets the applied plans
 * give it, asks each the way the provider does, and sends a client's requests to the healthy ones in
 * turn. That client asks at every event of the move, so a test sees whether any request failed, and
 * whether two releases ever answered.
 */
import {
  type HostFacts,
  HostFactsSchema,
  type HostStep,
  NetworkFilterParamsSchema,
  NetworkStepParamsSchema,
  networkFileHashes,
  networkFilterFileHashes,
  networkUfwRules,
  PRIVATE_INTERFACE_FILE,
} from "@opscrew/connector-ssh-host";
import type { LoadBalancerHealth, ResourceChange } from "@opscrew/contracts";
import { APP_COPY_HEALTH_GATE_PORT, APP_COPY_PROXY_PORT } from "@opscrew/iac-templates";
import { type CloudProvider, type DeployPlan, ScalingSchema } from "@opscrew/plan-schema";
import { DOMAIN, NEW_SERVERS } from "../../testing";
import { cloudFacts } from "../network.fakes";
import { type CopiesWorldOptions, copiesWorld } from "./lost-copies";

export const WEB2_IPV4 = "203.0.113.52";
export const WEB3_IPV4 = "203.0.113.53";
export const BALANCER = "lb-42";
/** The ids of the other servers at their provider. */
/** The balancer's public address in its provider's state. */
export const BALANCER_IPV4 = "198.51.100.42";
const IDS: Readonly<Record<string, string>> = { web2: "5002", web3: "5003", worker1: "5004" };

/** The image a deploy of `digit`s pushed. */
export const release = (digit: string): string =>
  `ghcr.io/acme/shop@sha256:${digit.repeat(64)}`;

export interface BalancedWorldOptions extends Omit<CopiesWorldOptions, "from"> {
  provider?: CloudProvider;
  /** Where the balancer stands (default: it serves the visitors). */
  stage?: "prepare" | "active" | "rollback";
  /** Whether the domain leads to it (default: as the stage says). */
  leads?: boolean;
  autoscale?: boolean;
  /** Who may reach the app (default: everyone). */
  allowedFrom?: DeployPlan["security"]["httpAllowedFrom"];
  /** `id`: the balancer isn't made yet; `kind`: the plan turns it off. */
  without?: "id" | "kind";
  /** How the provider names a target (default: by the server's id). */
  targetsBy?: "id" | "name";
  /** What the plan that makes the new server does around the balancer (default: {@link swapped}). */
  around?: (added: string, lost: string) => Around[];
}

/** One more change of a plan, with what it does to each attribute. */
export interface Around extends Pick<ResourceChange, "address" | "action"> {
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  unknown?: Record<string, unknown>;
}

const TARGET = "hcloud_load_balancer_target.servers";
/** The lost server's target goes with it, and the new one's takes its place. */
export const swapped: NonNullable<BalancedWorldOptions["around"]> = () => [
  { address: `module.load_balancer.hcloud_server_network.servers["app"]`, action: "create" },
  { address: `module.load_balancer.${TARGET}["app"]`, action: "create" },
];

const words = (text: unknown): string[] =>
  String(text ?? "")
    .split(" ")
    .filter((word) => word !== "");

/** The facts of a server once `step` set up its private network, or the filter on it. */
function afterNetworkStep(facts: HostFacts, step: HostStep): HostFacts {
  const { params } = step;
  const empty = { dropIn: null, interfaces: [], filterUnit: null, filters: [] };
  const network = facts.network ?? empty;
  if (step.id === "network") {
    const set = NetworkStepParamsSchema.parse({
      ...params,
      peers: JSON.parse(String(params.peers)),
      otherInterfaces: words(params.otherInterfaces),
      localPorts: words(params.localPorts).map(Number),
      removedPeers: words(params.removedPeers),
    });
    const { config, dropIn } = networkFileHashes(set);
    const { interface: name, publicKey, address, peers } = set;
    const made = {
      name,
      config,
      publicKey,
      enabled: true,
      active: true,
      addresses: [address],
      peers: peers.map((peer) => peer.publicKey),
      presharedPeers: peers.filter((peer) => peer.presharedKey).map((peer) => peer.publicKey),
    };
    return HostFactsSchema.parse({
      ...facts,
      firewall: {
        ...facts.firewall,
        ufwRules: [...facts.firewall.ufwRules, ...networkUfwRules(set)],
      },
      network: {
        ...network,
        dropIn,
        interfaces: [...network.interfaces.filter((each) => each.name !== name), made],
      },
    });
  }
  if (step.id !== "network-filter") return facts;
  const set = NetworkFilterParamsSchema.parse({
    ...params,
    rules: words(params.rules).map((rule) => {
      const [port, sources = ""] = rule.split("=");
      return { port: Number(port), sources: sources.split(",").filter((source) => source !== "") };
    }),
  });
  const { script, unit, dropIn } = networkFilterFileHashes(set);
  const name = set.interface;
  const filter = { name, script, dropIn, enabled: true, active: true, jump: true, rules: set.rules };
  return HostFactsSchema.parse({
    ...facts,
    network: {
      ...network,
      filterUnit: unit,
      filters: [...network.filters.filter((each) => each.name !== name), filter],
    },
  });
}

export async function balancedWorld(options: BalancedWorldOptions = {}) {
  const {
    provider = "hetzner",
    stage = "active",
    leads = stage === "active",
    autoscale = false,
    allowedFrom = "any",
    without,
    around = swapped,
    targetsBy = "id",
    change,
    copies = { web2: WEB2_IPV4 },
    ...rest
  } = options;
  // `worker1`, when it is there, was a web server too, and is lost with the app's own.
  const gone = rest.worker === undefined ? [] : ["worker1"];
  const servers = ["app", ...Object.keys(copies), ...gone];
  const w = await copiesWorld({
    dns: "cloudflare",
    ...rest,
    from: provider,
    to: provider,
    copies,
    change: (given) => {
      const plan = change?.(given) ?? given;
      return {
        ...plan,
        dns: { ...plan.dns, proxied: true },
        security: { ...plan.security, httpAllowedFrom: allowedFrom },
        scaling: ScalingSchema.parse({
          loadBalancer: {
            kind: without === "kind" || stage === "rollback" ? "edge" : "provider",
            policy: "round_robin",
          },
          ...(autoscale
            ? {
                autoscale: {
                  app: plan.app.name,
                  environment: "prod",
                  poolMode: "kept",
                  billing: "kept",
                  statelessCopies: Object.keys(copies),
                  minCopies: 1,
                  maxCopies: servers.length,
                  triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
                  monthlyBudgetCap: { amount: 500, currency: "EUR" },
                  allowScaleInRemoval: true,
                },
              }
            : {}),
        }),
        deployment: {
          ...plan.deployment,
          loadBalancer: {
            ...(without === "id" ? {} : { id: BALANCER }),
            stage,
            certificateId: "cert-1",
            certificateName: "shop-lb-origin",
            serverPrivateIps: Object.fromEntries(
              servers.map((name, at) => [name, `10.10.1.${10 + at}`]),
            ),
            ...(stage === "rollback" ? { rollbackAt: "2026-10-13T11:00:00.000Z" } : {}),
            ...(autoscale ? { healthGate: "active" as const } : {}),
          },
        } as DeployPlan["deployment"],
      };
    },
  });
  const added = NEW_SERVERS[provider];
  const lost = w.server.id;

  for (const [at, digit] of ["a", "d"].entries()) {
    const build = { runId: 501 + at, commit: digit.repeat(40) };
    w.github.registry.build(`sha256:${digit.repeat(64)}`, build);
  }
  // The other servers run one release, with the database they had.
  for (const ip of Object.values(copies)) {
    Object.assign(w.hosts.host(ip), { app: true, caddy: true, image: release("a") });
  }
  /** The balancer's targets, by the server's id at its provider. */
  const targets = new Map<string, string>([
    [lost, ""],
    ...Object.entries(copies).map(([name, ip]) => [IDS[name] ?? name, ip] as const),
  ]);
  for (const name of gone) targets.set(IDS[name] ?? name, "");
  /** The server's name in the plan, by its id at the provider. */
  const nameOf = (id: string) =>
    Object.keys(IDS).find((name) => IDS[name] === id) ?? "app";
  /** What the provider says is healthy though the server says no, or the other way round. */
  const says: { unhealthy: Set<string> } = { unhealthy: new Set() };
  const answers = (ip: string): boolean => ip !== "" && w.hosts.hosts.get(ip)?.app === true;
  const healthy = () =>
    [...targets].filter(([id, ip]) => answers(ip) && !says.unhealthy.has(id)).map(([, ip]) => ip);

  /** What the client got, in order: the release that answered, or undefined for an error. */
  const got: (string | undefined)[] = [];
  let turn = 0;
  const ask = (): string | undefined => {
    const ready = healthy();
    const ip = ready[turn++ % Math.max(ready.length, 1)];
    return ip === undefined ? undefined : w.hosts.hosts.get(ip)?.image;
  };
  const push = w.events.push.bind(w.events);
  w.events.push = (...events) => {
    for (const _ of events) got.push(ask());
    return push(...events);
  };

  // The plans' changes around the balancer, and what the applied ones leave.
  const extras = () => ({
    load_balancer_id: BALANCER,
    load_balancer_ipv4: BALANCER_IPV4,
    private_interfaces: { app: "02:00:00:00:00:0a" },
    extra_servers: Object.fromEntries(
      [...Object.entries(copies), ...gone.map((name) => [name, "203.0.113.54"] as const)]
        .filter(([name]) => targets.has(IDS[name] ?? name))
        .map(([name, ipv4]) => [name, { ipv4, id: IDS[name], name }]),
    ),
  });
  w.engine.tamper = (effect) => {
    if (effect.creates.length === 0) return;
    const json = effect.planJson as { resource_changes: unknown[] };
    for (const { address, action, before, after, unknown } of around(added.id, lost)) {
      const [, , type = "", name = ""] = address.split(".");
      effect.changes.push({ address, action, type, name, provider });
      // As the engine says of any plan that deletes, which its approval has to allow.
      if (action === "delete" || action === "replace") effect.clears = true;
      json.resource_changes.push({
        address,
        type,
        change: { actions: [action], before, after, after_unknown: unknown ?? {} },
      });
    }
  };
  const { apply, output } = w.engine;
  w.engine.apply = async (...args) => {
    const result = await apply.apply(w.engine, args);
    if (!result.ok || w.engine.state.servers.server?.id !== added.id) return result;
    targets.delete(lost);
    for (const name of gone) targets.delete(IDS[name] ?? name);
    targets.set(added.id, added.ipv4);
    return { ...result, outputs: { ...result.outputs, ...extras() } };
  };
  w.engine.output = async (...args) => ({ ...(await output.apply(w.engine, args)), ...extras() });

  // A server keeps its network, so a run that follows another finds it in place.
  const interfaces = new Set<string>();
  const applyHost = w.net.adapter.apply.bind(w.net.adapter);
  w.net.adapter.apply = async (shell, plan, applyOptions) => {
    const result = await applyHost(shell, plan, applyOptions);
    for (const step of plan.steps.filter(({ state }) => state === "change")) {
      const { host } = shell;
      if (step.id === "private-interface") interfaces.add(host);
      w.net.facts[host] = afterNetworkStep(w.net.facts[host] ?? cloudFacts(), step);
    }
    return result;
  };

  /** What a server says it runs when that isn't what the last deploy left there. */
  const releases = new Map<string, { image: string; finishedAtMs: number }>();
  /** The servers where a canary runs, by address. */
  const canaries = new Set<string>();
  /** Each question of a health check on a server itself, as `<address> <port><path>`. */
  const probes: string[] = [];
  const { remote } = w.services;
  w.services.remote = (ip) => {
    const shell = remote?.(ip);
    if (shell === undefined) throw new Error("the world has no shells");
    return {
      ...shell,
      run: async (command, runOptions) => {
        const port = [APP_COPY_HEALTH_GATE_PORT, APP_COPY_PROXY_PORT].find((each) =>
          command.includes(`:${each}/`),
        );
        const ran = command.includes("release=%s") ? releases.get(ip) : undefined;
        if (ran !== undefined) {
          const record = { digest: ran.image.split("@")[1], finishedAtMs: ran.finishedAtMs };
          const stdout = `image=${ran.image}\nrunning=${ran.image}\nrelease=${JSON.stringify(record)}\n`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        if (`${command}${runOptions?.input ?? ""}`.includes(PRIVATE_INTERFACE_FILE)) {
          const stdout = interfaces.has(ip) ? "state=in-place\n" : "state=change\n";
          return { exitCode: 0, stdout, stderr: "" };
        }
        if (command.includes("canary=%s") && canaries.has(ip)) {
          const result = await shell.run(command, runOptions);
          return { ...result, stdout: `${result.stdout}canary=c0ffee\n` };
        }
        if (port === undefined) return shell.run(command, runOptions);
        probes.push(`${ip} ${new RegExp(`${port}/[^" ]*`).exec(command)?.[0]}`);
        return { exitCode: 0, stdout: answers(ip) ? "200\n" : "0000\n", stderr: "" };
      },
    };
  };
  w.services.loadBalancers = {
    health: async (id): Promise<LoadBalancerHealth> => {
      if (id !== BALANCER) throw new Error(`no load balancer ${id}`);
      const ready = new Set(healthy());
      const each = [...targets].map(([targetId, ip]) => ({
        targetId: targetsBy === "name" ? nameOf(targetId) : targetId,
        healthy: ready.has(ip),
        status: ready.has(ip) ? ("healthy" as const) : ("unhealthy" as const),
      }));
      return {
        id,
        status: "healthy",
        allHealthy: each.every((target) => target.healthy),
        targets: each,
      };
    },
  };
  // The app's domain leads to the balancer.
  if (leads) w.github.checkFromOutside = () => ask() !== undefined;
  const fetch = w.deps.fetch;
  w.deps.fetch = async (input, init) => {
    if (new URL(String(input)).hostname !== DOMAIN || !leads) return fetch(input, init);
    w.events.push({ type: "fetch", url: String(input) });
    const ok = ask() !== undefined;
    return new Response(ok ? "ok" : "no healthy target", { status: ok ? 200 : 503 });
  };
  // Once nothing holds the app on the new server, a deploy reaches the others too.
  const deploy = w.hosts.deploy.bind(w.hosts);
  /** Each deploy that reached the other servers, with its image. */
  const redeployed: (string | undefined)[] = [];
  w.hosts.deploy = (address, image) => {
    const outcome = deploy(address, image);
    if (outcome !== "deployed") return outcome;
    for (const ip of Object.values(copies)) Object.assign(w.hosts.host(ip), { app: true, image });
    redeployed.push(image);
    return outcome;
  };

  // The world itself, whose hooks (`breaks`) a test sets.
  return Object.assign(w, {
    targets,
    /** The other servers' ids at the provider, by name. */
    ids: Object.fromEntries(Object.keys(copies).map((name) => [name, IDS[name] ?? name])),
    says,
    releases,
    canaries,
    got,
    probes,
    redeployed,
    /** The options that start this world's move, at the same provider. */
    lose: {
      to: provider,
      serverLost: "app",
      ...(rest.db === "promoted" ? {} : { identity: w.key.identity }),
    } as const,
  });
}

export type BalancedWorld = Awaited<ReturnType<typeof balancedWorld>>;
