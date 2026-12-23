import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import { formatMoney, OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  type CloudProvider,
  type CostEstimate,
  createdCopies,
  type DeployPlan,
  type Network,
  POOL_HOURS_A_MONTH,
  type Pool,
  PoolSchema,
  type PoolSize,
  PoolSizeSchema,
  poolMonthlyMost,
  poolProviderRefusal,
  ScalingSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { allocatePoolSlots } from "../network";
import { convertedNote, convertMoney, pricedOffer, priceLabel, roundCents } from "./cost";
import { copyServerLimits } from "./scaling";
import { cheapestServerOffer, extraServerNeed } from "./servers";
import { designWording } from "./wording";

/**
 * `scaling.pool` as the user writes it (feature 100): where its servers are, and their types when
 * the user wants others than the cheapest that fit. Design adds the rest, and every price anew.
 */
const EditedPoolSchema = z.strictObject({
  provider: PoolSchema.shape.provider,
  location: PoolSchema.shape.location,
  sizes: z.array(PoolSizeSchema.partial({ hourlyPrice: true })).optional(),
  slots: PoolSchema.shape.slots.optional(),
});
export type EditedPool = z.output<typeof EditedPoolSchema>;

/** `scaling` as the user writes it: its pool may still miss what design adds. */
export const EditedScalingSchema = ScalingSchema.extend({ pool: EditedPoolSchema.optional() });
export type EditedScaling = z.output<typeof EditedScalingSchema>;

/** {@link designPool}'s input. */
export interface PoolInput {
  /** The designed plan with its scaling policies and its cost, without the pool. */
  plan: Pick<DeployPlan, "app" | "processes" | "scaling"> & { cost: Pick<CostEstimate, "monthly"> };
  edited: EditedPool;
  network: Pick<Network, "range" | "members">;
  /** What the app's image is built for. */
  architecture: ComputeOffer["architecture"];
  catalogFor: (provider: CloudProvider, location: string) => Promise<ComputeCatalog>;
}

const refuse = (message: string, hint: string) =>
  new OpsCrewError("INVALID_INPUT", `${message} plan.yaml was not changed.`, {
    hint: `${hint}, then run \`opscrew design\` again.`,
  });

/**
 * The pool of copies on demand, completed from what the user wrote (ADR 0042, amendment of
 * 2026-12-23, points 7 to 9): for each service, the server type (the cheapest that holds it unless
 * the user set one) and its price for one hour with the public address, and for each server its
 * place on the network. `lines` say where the servers are, their size and price, and the most they
 * can cost.
 * @throws OpsCrewError `INVALID_INPUT` for a provider without a token for the pool, a type that is
 * not offered there, too small, for another processor or without an hourly price, and a cost over
 * the cap or a worker's share.
 */
export async function designPool(input: PoolInput): Promise<{ pool: Pool; lines: string[] }> {
  const { plan, edited, network, architecture } = input;
  const { provider, location } = edited;
  const refusal = poolProviderRefusal(provider);
  if (refusal !== undefined) {
    throw refuse(`scaling.pool.provider ${refusal}.`, "Change scaling.pool in opscrew/plan.yaml");
  }
  const created = createdCopies(plan);
  const { name, profile } = designWording(provider);
  const noun = profile.serverNoun;
  const catalog = await input.catalogFor(provider, location);
  const here = (await catalog.listOffers(location)).filter((o) => o.location === location);
  const extras = await catalog.extras(location);
  const lines: string[] = [];
  const sizes: PoolSize[] = [];
  for (const runs of new Set(created.flatMap((copy) => copy.services))) {
    const servers = created.filter((copy) => copy.services.includes(runs));
    const what = runs === APP_SERVER ? "the web copies" : `worker ${runs}`;
    // Every server of one service runs the same containers.
    const limits = copyServerLimits(plan, servers[0]?.server ?? "");
    const need = extraServerNeed([], limits);
    const needs = `${Math.round((need.memoryMb / 1024) * 10) / 10} GB of memory`;
    const sized = cheapestServerOffer(here, location, need, 0, architecture);
    const such = sized === undefined ? "" : `, such as ${sized.id}`;
    const set = edited.sizes?.find((size) => size.runs === runs)?.serverType;
    const offer = set === undefined ? sized : here.find((o) => o.id === set);
    if (offer === undefined) {
      throw refuse(
        set === undefined
          ? `No available ${name} ${noun} in ${location} has the ${needs} that ${what} on a server of the pool need with the system.`
          : `${name} offers no ${noun} type ${set} in ${location}, which scaling.pool.sizes names for ${what}.`,
        set === undefined
          ? "Set another scaling.pool.location in opscrew/plan.yaml, or lower the memory limit"
          : `Choose a type ${name} offers there${such}, or remove that entry so OpsCrew picks one`,
      );
    }
    if (offer.architecture !== architecture) {
      throw refuse(
        `${offer.id} (scaling.pool.sizes, for ${what}) has ${offer.architecture === "arm" ? "an ARM" : "an x86"} processor, but the app's image is built for ${architecture === "arm" ? "ARM" : "x86"}, as its own server.`,
        `Choose another type${such}, or remove that entry so OpsCrew picks one`,
      );
    }
    if (offer.memoryGb * 1024 < need.memoryMb || offer.vcpus < need.vcpus) {
      throw refuse(
        `${offer.id} (scaling.pool.sizes, for ${what}) has ${offer.memoryGb} GB of memory, but ${what} need ${needs} with the system.`,
        `Choose a bigger type${such}, or remove that entry so OpsCrew picks one`,
      );
    }
    const { cost } = pricedOffer(offer, extras, { backups: false });
    const hourly = hourlyOf(cost);
    if (hourly === undefined) {
      throw refuse(
        `${name} has no hourly price for ${offer.id} in ${location}, and OpsCrew creates servers on demand only where it knows what an hour costs.`,
        "Choose another scaling.pool.location or type in opscrew/plan.yaml",
      );
    }
    const { currency } = cost.monthly;
    sizes.push({
      runs,
      serverType: offer.id,
      hourlyPrice: { amount: hourly, currency, asOf: cost.asOf },
    });
    lines.push(
      `Servers on demand for ${what}: up to ${servers.length} ${offer.id} (${offer.vcpus} vCPU and ${offer.memoryGb} GB memory) at ${name} in ${profile.locationNames[location] ?? location}, ${hourly} ${currency} an hour each (${priceLabel(cost)}).`,
    );
  }
  const slots = allocatePoolSlots(
    network,
    created.map((copy) => copy.server),
    edited.slots ?? [],
  );
  const pool: Pool = { provider, location, sizes, slots };
  const most = checkPoolCost({ ...plan, scaling: { ...plan.scaling, pool } });
  if (most !== undefined) lines.push(most);
  return { pool, lines };
}

/** What an hour of all of `cost` costs, in its currency; undefined when a line has no such price. */
function hourlyOf(cost: CostEstimate): number | undefined {
  let total = 0;
  for (const { hourly } of cost.breakdown) {
    if (hourly === undefined) return undefined;
    total += hourly.amount;
  }
  return total > 0 ? Math.round(total * 1e6) / 1e6 : undefined;
}

/**
 * Holds the most the environment can cost against the cap (point 7): its fixed cost, plus every
 * slot's hourly price for the whole month; and each worker's servers against its share. Amounts in
 * another currency are converted at design's fixed rate. Returns the line that says the most.
 * @throws OpsCrewError `INVALID_INPUT` when one is over.
 */
function checkPoolCost(plan: PoolInput["plan"]): string | undefined {
  const most = poolMonthlyMost(plan);
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  const cap = (autoscale ?? workerAutoscale)?.monthlyBudgetCap;
  if (most === undefined || cap === undefined) return undefined;
  const pool = convertMoney(most, cap.currency);
  const fixed = convertMoney(plan.cost.monthly, cap.currency);
  const total = { amount: roundCents(pool.amount + fixed.amount), currency: cap.currency };
  const hours = `every server on demand running for all ${POOL_HOURS_A_MONTH} hours of a month`;
  const note = most.currency === cap.currency ? "" : `, ${convertedNote(most)}`;
  if (total.amount > cap.amount) {
    throw refuse(
      `The app can cost up to ${formatMoney(total)} a month (${hours}${note}), over monthlyBudgetCap (${formatMoney(cap)}).`,
      "Raise monthlyBudgetCap, name fewer copies or choose a smaller type in opscrew/plan.yaml",
    );
  }
  for (const { worker, monthlyShare } of workerAutoscale?.workers ?? []) {
    const own = poolMonthlyMost(plan, worker);
    if (own === undefined) continue;
    const cost = convertMoney(own, monthlyShare.currency);
    if (cost.amount <= monthlyShare.amount) continue;
    throw refuse(
      `Worker ${worker}'s servers can cost up to ${formatMoney(cost)} a month (${hours}), over its monthlyShare (${formatMoney(monthlyShare)}).`,
      "Raise its monthlyShare, name fewer copies or choose a smaller type in opscrew/plan.yaml",
    );
  }
  return `The most the app can cost is ${formatMoney(total)} a month: ${formatMoney(fixed)} for what always runs, and ${formatMoney(pool)} with ${hours}${note}. monthlyBudgetCap is ${formatMoney(cap)}.`;
}
