/**
 * A lost main server behind a provider's load balancer (feature 126, FR-12609 to FR-12611): what
 * the plan says about it, and what the plan that makes the replacement may change around the
 * balancer. The app's other servers go on serving meanwhile, so that plan puts the new server in the
 * balancer's targets in the lost one's place and touches no other target. The new server gets no
 * visitor by that: the balancer's own check fails until the app runs there.
 *
 * Nothing here compares a provider's id: its modules name each target by its server (`["app"]`), or
 * keep them in one list of ids or addresses.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { usesManagedLoadBalancer } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  isCloudTarget,
  webServers,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { isServerResource, lostServerId } from "./lost-provider";
import { type MoveSession, stateOutputs } from "./session";
import { givenUpServers } from "./shared-key";

/** Where the balancer OpsCrew made stands: made but not serving, serving, or being turned off. */
export type BalancerStage = "prepare" | "active" | "rollback";

/** The stage of the app's load balancer at its provider; undefined without one that exists. */
export function balancerStage(
  plan: Pick<DeployPlan, "scaling" | "deployment">,
): BalancerStage | undefined {
  const recorded = plan.deployment.loadBalancer;
  if (recorded?.id === undefined) return undefined;
  if (!usesManagedLoadBalancer(plan)) return recorded.stage;
  return recorded.stage === "active" ? "active" : "prepare";
}

/** True while the app's domain leads to its provider's load balancer, whatever server is lost. */
export const balancerServes = (plan: Pick<DeployPlan, "scaling" | "deployment">): boolean =>
  balancerStage(plan) === "active";

/** The other servers that run the app and share the balancer's work with the lost one. */
export const balancedCopies = (plan: DeployPlan): string[] =>
  balancerStage(plan) === undefined ? [] : appCopyServers(plan);

/**
 * The location the new server has to be made in: the provider's private network and its balancer are
 * there, with the app's other servers. Undefined when it may be anywhere.
 */
export function boundLocation(
  plan: DeployPlan,
): { provider: string; location: string } | undefined {
  const { target } = plan;
  if (!isCloudTarget(target)) return undefined;
  if (balancerStage(plan) === undefined && plan.deployment.privateNetwork === undefined) {
    return undefined;
  }
  return { provider: target.provider, location: target.location };
}

/** What the plan for the new server is held against, read before it is made. */
export interface BalancerBounds {
  /** The domain's records lead to the balancer, so nothing may change them. */
  serves: boolean;
  /** The balancer's public IPv4 address, from the state. */
  address: string | undefined;
  /** The web servers that go on serving, by name. */
  serving: readonly string[];
  /** Their ids at the provider and private addresses, as far as OpsCrew has them. */
  servingIds: ReadonlySet<string>;
  /** How many of them have no id in the state. */
  unnamed: number;
  /** The lost server's id there, when OpsCrew knows it. */
  lostId: string | undefined;
  /** The servers the user gave up as well (`provision --server-lost <name>`), by name. */
  givenUp: readonly string[];
  /** Their ids and private addresses. */
  givenUpIds: ReadonlySet<string>;
  /** How many of those OpsCrew has neither of. */
  givenUpUnnamed: number;
}

const ExtraIdsSchema = z.record(
  z.string(),
  z.looseObject({ id: z.union([z.string(), z.number()]).transform(String) }),
);

/** {@link BalancerBounds} of the move, or undefined for an app in no provider network. */
export async function balancerBounds(session: MoveSession): Promise<BalancerBounds | undefined> {
  const { plan, deps } = session;
  if (boundLocation(plan) === undefined) return undefined;
  const serving = webServers(plan).filter((name) => name !== APP_SERVER);
  const givenUp = await givenUpServers(session);
  const outputs = await stateOutputs(session);
  const extra = ExtraIdsSchema.safeParse(outputs.extra_servers);
  const { loadBalancer, privateNetwork } = plan.deployment;
  const idOf = (name: string) => (extra.success ? extra.data[name]?.id : undefined);
  const known = (name: string): string[] =>
    [idOf(name), loadBalancer?.serverPrivateIps?.[name], privateNetwork?.servers[name]].filter(
      (each) => each !== undefined,
    );
  return {
    serves: balancerServes(plan),
    address: z.string().optional().catch(undefined).parse(outputs.load_balancer_ipv4),
    serving,
    servingIds: new Set(serving.flatMap(known)),
    unnamed: serving.filter((name) => idOf(name) === undefined).length,
    lostId: await lostServerId(deps),
    givenUp,
    givenUpIds: new Set(givenUp.flatMap(known)),
    givenUpUnnamed: givenUp.filter((name) => known(name).length === 0).length,
  };
}

const PlanJsonSchema = z.looseObject({
  resource_changes: z.array(
    z.looseObject({
      address: z.string(),
      change: z.looseObject({
        before: z.record(z.string(), z.unknown()).nullish(),
        after: z.record(z.string(), z.unknown()).nullish(),
        after_unknown: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
      }),
    }),
  ),
});

/**
 * True when the domain's records lead to the balancer although the plan file doesn't say that it
 * serves: `provision` records that only after the whole apply, so one that moved the domain and then
 * failed leaves it unsaid.
 */
export function servesUnrecorded(planJson: unknown, { serves, address }: BalancerBounds): boolean {
  if (serves || address === undefined) return false;
  const parsed = PlanJsonSchema.safeParse(planJson);
  return (
    parsed.success &&
    parsed.data.resource_changes.some(
      ({ address: resource, change }) =>
        resource.startsWith("module.dns.") &&
        Object.values(change.before ?? {}).some((value) => [value].flat().includes(address)),
    )
  );
}

type Attributes = Record<string, unknown>;

/** What the plan does to `address`, attribute by attribute. */
function attributesOf(planJson: unknown, address: string) {
  const parsed = PlanJsonSchema.safeParse(planJson);
  const change = parsed.success
    ? parsed.data.resource_changes.find((each) => each.address === address)?.change
    : undefined;
  if (change?.before == null || change.after == null) return undefined;
  const unknown: Attributes = typeof change.after_unknown === "object" ? change.after_unknown : {};
  return { before: change.before, after: change.after, unknown };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const BALANCER = "module.load_balancer.";
const NETWORK = "module.private_network.";
/** A range of addresses that may reach the balancer, such as `192.0.2.0/24`: no target. */
const isRange = (value: unknown): boolean => typeof value === "string" && value.includes("/");
const isId = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

/**
 * Whether a balancer's one list of targets may go from `before` to `after` (undefined: known only
 * after the apply, as the new server's id is). Only the lost server and those given up may leave it.
 * A provider's list is the plan's web servers, so one that isn't known yet drops no server OpsCrew
 * knows.
 */
function listKeepsServing(
  before: readonly unknown[],
  after: readonly unknown[] | undefined,
  bounds: BalancerBounds,
): boolean {
  if (!before.every(isId) || after?.every(isId) === false) return false;
  const staying = new Set(after?.filter(isId).map(String));
  const gone = before.map(String).filter((each) => !staying.has(each));
  const others = gone.filter((each) => each !== bounds.lostId && !bounds.givenUpIds.has(each));
  /** The servers that may leave it under an id OpsCrew doesn't know. */
  const nameless = bounds.givenUpUnnamed + (bounds.lostId === undefined ? 1 : 0);
  const strangers = others.filter((each) => !bounds.servingIds.has(each));
  if (after === undefined) return strangers.length <= bounds.unnamed + nameless;
  if (strangers.length < others.length) return false;
  // One of them could be a serving server that the state has no id of.
  return strangers.length <= (bounds.unnamed > 0 ? 0 : nameless);
}

/** What an in-place change of the balancer or its network may not touch, by attribute. */
function touched(change: ResourceChange, planJson: unknown, bounds: BalancerBounds): string[] {
  const read = attributesOf(planJson, change.address);
  if (read === undefined) return ["OpsCrew can't read what changes in it"];
  const { before, after, unknown } = read;
  const idle = !bounds.serves && change.address.startsWith(BALANCER);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => {
    const was = before[name];
    if (Array.isArray(was) && was.every(isId) && !(idle && was.every(isRange))) {
      const wholly = unknown[name] === true;
      const now = after[name];
      if (!wholly && same(was, now)) return false;
      const list = wholly ? undefined : Array.isArray(now) ? now : [];
      return !listKeepsServing(was, list, bounds);
    }
    // Before the domain leads to the balancer, its own settings stop no visitor.
    if (idle) return false;
    // A figure the provider computes anew is no change of OpsCrew's.
    return !same(was, after[name]) && unknown[name] !== true;
  });
}

/**
 * What stays as it is at every stage, by the last words of its type: the balancer itself, what holds
 * its targets, and its network with its addresses. The rest of it is settings: a listener, a rule,
 * a firewall, a check.
 */
const LASTING =
  /_(?:[a-z]*balancer|lb|backend|pool|target|member|node|network|subnet|vrack|gateway|ip|ip_address)s?$/;

/** True for a setting of the balancer, which may be made anew while no visitor uses it. */
export const isBalancerSetting = ({ type }: Pick<ResourceChange, "type">): boolean =>
  !LASTING.test(type);

/** What a plan takes away around the balancer of the server `name`, which the user gave up. */
export const leavesBalancer = (
  name: string,
  { action, address }: Pick<ResourceChange, "action" | "address">,
): boolean =>
  action === "delete" &&
  (address.startsWith(BALANCER) || address.startsWith(NETWORK)) &&
  serverOfResource(address) === name;

/** The server a resource made per server is for: `module.load_balancer.<type>.<name>["<server>"]`. */
const serverOfResource = (address: string): string | undefined =>
  /\["([^"]+)"\]$/.exec(address)?.[1];

/**
 * Whether the plan for the new server may make `change` around the balancer: true, or what is in
 * the way. Undefined for a change that has nothing to do with it.
 */
export function balancerChange(
  change: ResourceChange,
  planJson: unknown,
  bounds: BalancerBounds,
): true | string | undefined {
  const { address, action } = change;
  if (bounds.serves && address.startsWith("module.dns.")) {
    return "the domain has to stay at the load balancer";
  }
  const serving = bounds.serving.find((name) => address.startsWith(`module.server_${name}.`));
  if (serving !== undefined && action !== "create" && isServerResource(change)) {
    return `${serving} serves your visitors now`;
  }
  const balancer = address.startsWith(BALANCER);
  if (!balancer && !address.startsWith(NETWORK)) return undefined;
  const server = serverOfResource(address);
  if (server === APP_SERVER) return true;
  if (server !== undefined && bounds.givenUp.includes(server) && action === "delete") return true;
  if (server !== undefined) return `it belongs to ${server}, which serves your visitors now`;
  const what = balancer ? "the load balancer" : "the private network behind the load balancer";
  // Some providers replace a rule to change it, as when this computer's address is another one.
  if (balancer && !bounds.serves && isBalancerSetting(change)) return true;
  if (action !== "update") return `it is part of ${what}, which your other servers use`;
  const names = touched(change, planJson, bounds);
  return names.length === 0 ? true : `it changes ${what}: ${names.join(", ")}`;
}
