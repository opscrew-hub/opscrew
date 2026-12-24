/**
 * The pool in `opscrew/plan.yaml` (`scaling.pool`, feature 100; ADR 0042, amendment of 2026-12-23,
 * points 7 to 9): where the app's copies on demand get their servers, how large those are, their
 * places on the app's private network and the most they can cost.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type Money } from "@opscrew/contracts";
import { listText, orText } from "@opscrew/core";
import { z } from "zod";
import { APP_SERVER, ServerNameSchema } from "./components";
import type { AutoscalePolicy, WorkerAutoscalePolicy } from "./controller-policies";
import { type CloudProvider, CloudProviderSchema, IsoDateTimeSchema } from "./enums";
import {
  type AppCopyFields,
  createdCopies,
  isMeshOnlyNetwork,
  type Network,
  SERVER_ADDRESS_RANGE,
  WireGuardKeySchema,
} from "./placement";
import { type StorageVolume, storageVolumesOf } from "./storage-volumes";

/** The hours of the longest month: what a created server that is never deleted is billed for. */
export const POOL_HOURS_A_MONTH = 744;

/** The most servers one pool can have: the addresses an app's network has for servers. */
export const MAX_POOL_SLOTS = SERVER_ADDRESS_RANGE.last - SERVER_ADDRESS_RANGE.first + 1;

/** A location or server type as providers write them: `nbg1`, `de/fra/1`, `STARTER-2xCPU-4GB`. */
const providerId = (what: string, example: string) => {
  const message = `must be the provider's own name of a ${what}, such as ${example}`;
  return z
    .string()
    .max(64, { message })
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/, { message });
};

/** What one hour of a created server costs, with its public address and its disk. */
export const PoolHourlyPriceSchema = z.strictObject({
  amount: z.number().finite().positive(),
  currency: z.enum(["EUR", "USD"]),
  /** When the provider's price was read. */
  asOf: IsoDateTimeSchema,
});
export type PoolHourlyPrice = z.output<typeof PoolHourlyPriceSchema>;

/** The server type of every created server that runs one of the app's services. */
export const PoolSizeSchema = z.strictObject({
  /** `app` for the web copies, or the name of a worker that scales. */
  runs: z.string().regex(/^[a-z][a-z0-9-]*$/, {
    message: `must be "${APP_SERVER}" (the web copies) or the name of a worker that scales`,
  }),
  serverType: providerId("server type", "cpx22"),
  /** Written by design from the provider's prices, and approved with the plan. */
  hourlyPrice: PoolHourlyPriceSchema,
});
export type PoolSize = z.output<typeof PoolSizeSchema>;

/** A created server's place on the app's private network, kept for it from the install. */
export const PoolSlotSchema = z.strictObject({
  /** A name of `statelessCopies` or of a worker's `copies`. */
  name: ServerNameSchema,
  /** Written by design: one of the network's addresses for servers. */
  address: z.ipv4(),
  /**
   * The public half of the key the install makes on `app`. Recorded by the install, so absent
   * before it; the private half never leaves `app` but in the server's own first-boot data.
   */
  publicKey: WireGuardKeySchema.optional(),
});
export type PoolSlot = z.output<typeof PoolSlotSchema>;

/**
 * `scaling.pool`: one per environment, for its web copies and its workers. The user names the
 * provider and the location, which need not be the app's; design fills in the rest.
 */
export const PoolSchema = z.strictObject({
  provider: CloudProviderSchema,
  /** The provider's own name of the location. */
  location: providerId("location", "nbg1"),
  /** One entry for each service that runs on created servers. */
  sizes: z.array(PoolSizeSchema).max(11),
  /** One entry for each server the pool may create. */
  slots: z.array(PoolSlotSchema).max(MAX_POOL_SLOTS, {
    message: `can't be more than ${MAX_POOL_SLOTS}: the app's private network has no more addresses for servers`,
  }),
});
export type Pool = z.output<typeof PoolSchema>;

/** The cloud providers a pool can create servers at: those that declare `controllerToken`. */
export function poolProviders(): CloudProvider[] {
  return CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.controllerToken !== undefined).map(
    (d) => d.id as CloudProvider,
  );
}

/** Why `provider` can't have a pool, or undefined when it can. */
export function poolProviderRefusal(provider: string): string | undefined {
  const able = poolProviders();
  if (able.some((id) => id === provider)) return undefined;
  return `can't be "${provider}": it has no API token OpsCrew can hold to the pool's servers alone; use ${orText(able)}, or poolMode: "kept"`;
}

/** What the pool's functions read of a plan. */
export type PoolFields = AppCopyFields & {
  readonly scaling?: { readonly pool?: Pool | undefined } | undefined;
};

/** A server the pool may create, with all the plan says about it. */
export interface PoolServer extends PoolSlot {
  /** The one service it runs: `app` for a web copy, or a worker's name. */
  runs: string;
  serverType: string;
  hourlyPrice: PoolHourlyPrice;
}

/**
 * The servers the pool may create, in the plan's order; none without a pool. In a plan
 * {@link poolIssues} accepts, every created copy is among them.
 */
export function poolServers(plan: PoolFields): PoolServer[] {
  const pool = plan.scaling?.pool;
  if (pool === undefined) return [];
  return createdCopies(plan).flatMap(({ server, services: [runs = APP_SERVER] }) => {
    const slot = pool.slots.find((s) => s.name === server);
    const size = pool.sizes.find((s) => s.runs === runs);
    if (slot === undefined || size === undefined) return [];
    return [{ ...slot, runs, serverType: size.serverType, hourlyPrice: size.hourlyPrice }];
  });
}

/**
 * The most the pool's servers can cost a month, in the provider's currency: each slot's hourly
 * price for {@link POOL_HOURS_A_MONTH} hours, without the provider's monthly maximum, which belongs
 * to one server while a slot can get several. `runs` counts one service's servers only. Rounded up
 * to a cent; undefined when there are none.
 */
export function poolMonthlyMost(plan: PoolFields, runs?: string): Money | undefined {
  const servers = poolServers(plan).filter((s) => runs === undefined || s.runs === runs);
  const [first] = servers;
  if (first === undefined) return undefined;
  const amount = servers.reduce((sum, s) => sum + s.hourlyPrice.amount, 0) * POOL_HOURS_A_MONTH;
  // A sum such as 14.880000000000001 is 14.88, not a cent more.
  return {
    amount: Math.ceil(Number((amount * 100).toFixed(6))) / 100,
    currency: first.hourlyPrice.currency,
  };
}

/** What {@link poolIssues} reads of a plan. */
export type PoolCheckFields = Omit<AppCopyFields, "scaling"> & {
  readonly environment?: { readonly previews?: unknown } | undefined;
  readonly target?: { readonly provider: string; readonly access?: string } | undefined;
  readonly servers?: readonly { readonly name: string }[] | undefined;
  readonly network?: Network | undefined;
  readonly storage?:
    | {
        readonly sqlite?: unknown;
        readonly files?: unknown;
        readonly volumes?: readonly StorageVolume[] | undefined;
      }
    | undefined;
  readonly scaling?:
    | {
        readonly pool?: Pool | undefined;
        readonly autoscale?: AutoscalePolicy | undefined;
        readonly workerAutoscale?: WorkerAutoscalePolicy | undefined;
      }
    | undefined;
};

/** A refusal of the plan's pool, with its path in the plan. */
export interface PoolIssue {
  path: (string | number)[];
  message: string;
}

/**
 * What a plan with copies on demand and no pool is told. An earlier version accepted such a plan
 * and never installed it, so `readDeployedPlan` goes on without those copies.
 */
export const MISSING_POOL: PoolIssue = {
  path: ["scaling", "pool"],
  message:
    'is required with poolMode: "on-demand": name the provider and the location of the servers to create, then run opscrew design, which adds their sizes, prices and addresses',
};

/** `amount currency` for a refusal. */
const moneyText = (money: { amount: number; currency: string }) =>
  `${money.amount.toFixed(2)} ${money.currency}`;

/**
 * Checks `scaling.pool` against the plan it is in: present only when a policy creates servers,
 * at a provider that can hold a token to it, one size for each service, one slot for each server,
 * free names and addresses, and a cost within the cap and the shares, in the prices' currency.
 * Design and the install add the environment's fixed cost, which may be in another one.
 */
export function poolIssues(plan: PoolCheckFields): PoolIssue[] {
  const issues: PoolIssue[] = [];
  const issue = (path: (string | number)[], message: string) => issues.push({ path, message });
  const { pool, autoscale, workerAutoscale } = plan.scaling ?? {};
  const webOnDemand = autoscale?.poolMode === "on-demand";
  const workersOnDemand = workerAutoscale?.poolMode === "on-demand";
  const at = ["scaling", "pool"];
  if (!webOnDemand && !workersOnDemand) {
    if (pool !== undefined) {
      issue(
        at,
        'is only for copies on servers OpsCrew creates: set poolMode: "on-demand" on scaling.autoscale or scaling.workerAutoscale, or remove scaling.pool',
      );
    }
    return issues;
  }
  const created = createdCopies(plan);
  checkCreatedCopies(plan, issue);
  if (plan.environment?.previews !== undefined) {
    // Previews come and go with anyone's pull request: none of them may create servers.
    issue(
      at,
      'is refused in the environment of pull-request previews: OpsCrew never creates servers on demand for them; use poolMode: "kept" here, or put scaling.pool in another environment',
    );
  }
  if (pool === undefined) {
    issue(MISSING_POOL.path, MISSING_POOL.message);
    return issues;
  }
  const refusal = poolProviderRefusal(pool.provider);
  if (refusal !== undefined) issue([...at, "provider"], refusal);

  if (plan.target?.provider === "own" && plan.target.access === "tunnel") {
    issue(
      at,
      'is refused with target.access: "tunnel": a server OpsCrew creates opens the private network\'s connection to the app\'s server, which has no public address to reach; use target.access: "public", or poolMode: "kept"',
    );
  }

  const services = [...new Set(created.flatMap((copy) => copy.services))];
  checkSizes(pool, services, issue);
  checkSlots(pool, plan, issue);

  const cap = webOnDemand ? autoscale.monthlyBudgetCap : workerAutoscale?.monthlyBudgetCap;
  const currency = pool.sizes[0]?.hourlyPrice.currency;
  if (cap !== undefined && currency !== undefined && cap.currency !== currency) {
    // Converted at a fixed rate, the real cost could pass the cap. Both policies have the same cap.
    issue(
      ["scaling", webOnDemand ? "autoscale" : "workerAutoscale", "monthlyBudgetCap", "currency"],
      `must be ${currency}, as the prices of the pool's servers, not ${cap.currency}: write monthlyBudgetCap and each worker's monthlyShare in ${currency}`,
    );
  }

  const over = (
    path: (string | number)[],
    most: Money | undefined,
    cap: { amount: number; currency: string },
    what: string,
    name: string,
  ) => {
    if (most === undefined || most.currency !== cap.currency || most.amount <= cap.amount) return;
    issue(
      path,
      `is ${moneyText(cap)}, but ${what} can cost up to ${moneyText(most)} a month (every server running for ${POOL_HOURS_A_MONTH} hours): raise ${name}, name fewer copies or choose a smaller server type`,
    );
  };
  if (webOnDemand) {
    over(
      ["scaling", "autoscale", "monthlyBudgetCap"],
      poolMonthlyMost(plan),
      autoscale.monthlyBudgetCap,
      "the servers OpsCrew may create",
      "the cap",
    );
  }
  if (workersOnDemand) {
    // With both policies the cap is the same, and one refusal says it.
    if (!webOnDemand) {
      over(
        ["scaling", "workerAutoscale", "monthlyBudgetCap"],
        poolMonthlyMost(plan),
        workerAutoscale.monthlyBudgetCap,
        "the servers OpsCrew may create",
        "the cap",
      );
    }
    for (const [i, entry] of workerAutoscale.workers.entries()) {
      over(
        ["scaling", "workerAutoscale", "workers", i, "monthlyShare"],
        poolMonthlyMost(plan, entry.worker),
        entry.monthlyShare,
        `worker "${entry.worker}"'s servers`,
        "the share",
      );
    }
  }
  return issues;
}

type AddIssue = (path: (string | number)[], message: string) => void;

/** The names of created copies, and what an app with them can't keep on a server's disk. */
function checkCreatedCopies(plan: PoolCheckFields, issue: AddIssue): void {
  const { network } = plan;
  const servers = new Set((plan.servers ?? []).map((s) => s.name));
  const devices = new Set((network?.devices ?? []).map((d) => d.name));
  const others = new Set(
    [...(network?.members ?? []), ...(network?.mesh?.nodes ?? [])]
      .map((m) => m.name)
      .filter((name) => !servers.has(name)),
  );
  const names = (path: (string | number)[], copies: readonly string[]) => {
    for (const name of copies) {
      // A name in `servers` is refused with the policy that has it.
      if (devices.has(name)) {
        issue(path, `"${name}" is the name of a device on the network: give this copy another`);
      } else if (others.has(name)) {
        issue(path, `"${name}" is already a server on the network: give this copy another name`);
      }
    }
  };
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  if (autoscale?.poolMode === "on-demand") {
    names(["scaling", "autoscale", "statelessCopies"], autoscale.statelessCopies);
  }
  if (workerAutoscale?.poolMode === "on-demand") {
    for (const [i, { copies }] of workerAutoscale.workers.entries()) {
      names(["scaling", "workerAutoscale", "workers", i, "copies"], copies);
    }
    // The web copies' own refusals are in checkPlacement.
    const local = [
      ...(plan.storage?.sqlite === undefined ? [] : ["storage.sqlite"]),
      ...(plan.storage?.files === undefined ? [] : ["storage.files"]),
      ...(storageVolumesOf(plan).length === 0 ? [] : ["storage.volumes"]),
    ];
    if (local.length > 0) {
      issue(
        ["scaling", "workerAutoscale", "poolMode"],
        `can't be "on-demand" with ${listText(local)}: that data is on one server's disk, where a worker on a created server can't reach it; move it to a networked database or object storage first`,
      );
    }
  }
}

/** Exactly one size for each service that runs on created servers, in one currency. */
function checkSizes(pool: Pool, services: readonly string[], issue: AddIssue): void {
  const seen = new Set<string>();
  const currency = pool.sizes[0]?.hourlyPrice.currency;
  for (const [i, size] of pool.sizes.entries()) {
    const at = ["scaling", "pool", "sizes", i];
    if (seen.has(size.runs)) {
      issue([...at, "runs"], `"${size.runs}" already has a size: keep one entry for it`);
    } else if (!services.includes(size.runs)) {
      issue(
        [...at, "runs"],
        `"${size.runs}" runs on no created server: remove this entry, or use ${orText(services)}`,
      );
    }
    seen.add(size.runs);
    if (size.hourlyPrice.currency !== currency) {
      issue(
        [...at, "hourlyPrice", "currency"],
        `must be ${currency}, as the others': one provider bills in one currency; run opscrew design to read the prices again`,
      );
    }
  }
  const missing = services.filter((service) => !seen.has(service));
  if (missing.length > 0) {
    issue(
      ["scaling", "pool", "sizes"],
      `has no server type for ${listText(missing)}: run opscrew design to add it`,
    );
  }
}

/** One slot for each created server, at a free address of the WireGuard network, its key its own. */
function checkSlots(pool: Pool, plan: PoolCheckFields, issue: AddIssue): void {
  const created = createdCopies(plan).map((copy) => copy.server);
  const at = ["scaling", "pool", "slots"];
  const { network } = plan;
  const range = network?.range;
  if (network === undefined || isMeshOnlyNetwork(network) || range === undefined) {
    issue(
      ["network"],
      network === undefined
        ? "is required with servers OpsCrew creates: the private network links them to the app's server; run opscrew design to add it"
        : 'must have a WireGuard network (range and members) with servers OpsCrew creates: they can\'t join Tailscale or Headscale; remove network.mesh and run opscrew design, or use poolMode: "kept"',
    );
  }
  const prefix = range?.slice(0, range.lastIndexOf(".") + 1);
  const owners = new Map(
    [...(network?.members ?? []), ...(network?.devices ?? [])].map((m) => [m.address, m.name]),
  );
  const keyOwners = new Map(
    [...(network?.members ?? []), ...(network?.devices ?? [])].map((m) => [m.publicKey, m.name]),
  );
  const seen = new Set<string>();
  for (const [i, slot] of pool.slots.entries()) {
    if (seen.has(slot.name)) {
      issue([...at, i, "name"], `"${slot.name}" already has a slot: keep one entry for it`);
    } else if (!created.includes(slot.name)) {
      issue(
        [...at, i, "name"],
        `"${slot.name}" is no copy OpsCrew creates: run opscrew design to remove this slot, or name it in statelessCopies or a worker's copies`,
      );
    }
    seen.add(slot.name);
    if (slot.publicKey !== undefined) {
      const owner = keyOwners.get(slot.publicKey);
      if (owner !== undefined) {
        issue(
          [...at, i, "publicKey"],
          `is already the key of ${owner}, and WireGuard takes two with one key for the same computer: remove this publicKey, then run opscrew provision, which makes a new key`,
        );
      }
      keyOwners.set(slot.publicKey, slot.name);
    }
    if (prefix === undefined) continue;
    const host = Number(slot.address.slice(slot.address.lastIndexOf(".") + 1));
    const { first, last } = SERVER_ADDRESS_RANGE;
    if (!slot.address.startsWith(prefix) || host < first || host > last) {
      issue(
        [...at, i, "address"],
        `must be one of the network's addresses for servers, from ${prefix}${first} to ${prefix}${last}: remove scaling.pool.slots and run opscrew design`,
      );
      continue;
    }
    const other = owners.get(slot.address);
    if (other !== undefined) {
      issue(
        [...at, i, "address"],
        `${slot.address} is already the address of ${other}: remove scaling.pool.slots and run opscrew design`,
      );
    }
    owners.set(slot.address, slot.name);
  }
  const missing = created.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    issue(at, `has no place on the network for ${listText(missing)}: run opscrew design to add it`);
  }
}
