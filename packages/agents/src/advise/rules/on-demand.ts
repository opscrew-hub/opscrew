/**
 * Advise's proposal of web servers on demand (feature 100, T10010; ADR 0042): only to save money,
 * so only where OpsCrew can create servers billed by the hour, and only when the hours the history
 * was under load make that cheaper than keeping the servers. Read-only.
 */
import type { Money } from "@opscrew/contracts";
import { formatMoney, listText, plural } from "@opscrew/core";
import { createsServers } from "@opscrew/iac-templates";
import { APP_SERVER, type CostEstimate, isMeshOnlyNetwork } from "@opscrew/plan-schema";
import { convertMoney, convertRate, roundCents } from "../../design/cost";
import { designWording } from "../../design/wording";
import { providerProfile, VPS_PROVIDERS } from "../../providers";
import { poolTokenVariables } from "../../provision/autoscale-pool";
import { poolPlace } from "../../shared/pool-place";
import { createsOnDemand } from "../on-demand";
import { type Proposal, type Readings, type Reason, THRESHOLDS } from "../types";
import { type AddedServer, copyGroups, costsOf, holdsOnly, serverLike, sumOf } from "./copies";
import {
  cheapestAt,
  EXCHANGE_RATE,
  fairSaving,
  MOVE_SAVING_PARTS,
  sideText,
  vatReasons,
} from "./cost";
import { canHaveCopies, ONE_FEWER_WEB } from "./growth";
import {
  cloudServers,
  historyBasis,
  isPriced,
  offerText,
  PLAN,
  type PricedCost,
  type PricedServer,
  priceChange,
} from "./shared";
import { webCopyBlockers } from "./stateless";

/** The hours of an average month, which a monthly price stands for. */
const MONTH_HOURS = 730;

/** The hours of the longest month: what a server that is never deleted is billed (ADR 0042). */
const LONGEST_MONTH_HOURS = 744;

/** A cent amount never rounds an hourly price away: `€0.0095`. */
function hourText({ amount, currency }: Money): string {
  return `${currency === "EUR" ? "€" : "$"}${amount.toFixed(4)}`;
}

/** What one hour of `cost`'s server costs, with its address; undefined when a part has no price. */
function hourlyOf(cost: CostEstimate): Money | undefined {
  const { currency } = cost.monthly;
  let amount = 0;
  for (const line of cost.breakdown) {
    if (line.monthly.amount === 0) continue;
    if (line.hourly === undefined) return undefined;
    amount += convertRate(line.hourly, currency).amount;
  }
  return amount > 0 ? { amount, currency } : undefined;
}

/** Where the pool's servers would be: at the app's own provider when it can, else at another. */
function poolOf(
  readings: Readings,
  app: PricedServer,
): (Pick<AddedServer, "offer" | "cost"> & { provider: PricedServer["provider"] }) | undefined {
  if (createsOnDemand(app.provider)) return serverLike(readings, APP_SERVER);
  const region = readings.requirements?.region;
  if (region === undefined) return undefined;
  return VPS_PROVIDERS.filter((id) => id !== app.provider && createsOnDemand(id))
    .flatMap((other) => {
      const found = cheapestAt(readings, app, other, region, false);
      return found === undefined ? [] : [{ provider: other, offer: found.offer, cost: found.cost }];
    })
    .sort(
      (a, b) =>
        convertMoney(a.cost.monthly, "EUR").amount - convertMoney(b.cost.monthly, "EUR").amount,
    )[0];
}

/**
 * The web copies beside the first one as servers OpsCrew creates while the load needs them:
 * - for an app on one server, when `others` propose a second web server;
 * - for one with kept web servers, when each of the others holds only its copy.
 * Priced three ways over the same month: expected from the hours of the history, at most, and with
 * the servers kept. Nothing on less than `minHistoryDaysToShrink` days, when the load doesn't rise
 * and fall through the day, with something in the way of a second copy, on a private network that is
 * Tailscale or Headscale alone (a created server can't join it), or when it saves less than a tenth.
 */
export function onDemandRules(readings: Readings, others: readonly Proposal[]): Proposal[] {
  const { plan, facts, flags } = readings;
  if (!canHaveCopies(readings)) return [];
  if (createsServers(plan) || isMeshOnlyNetwork(plan.network)) return [];
  if (webCopyBlockers(plan, facts).length > 0) return [];
  // One change for a load: not beside the advice to take one of these servers away.
  if (others.some((p) => p.id === ONE_FEWER_WEB)) return [];
  const [web] = copyGroups(plan);
  const app = cloudServers(readings).find((s) => s.name === APP_SERVER);
  if (web === undefined || app === undefined || !isPriced(app)) return [];
  const copies = web.servers.slice(1);
  if (copies.length === 0 && !others.some((p) => p.id === `size.${APP_SERVER}.scale-out`)) {
    return [];
  }
  if (copies.some((name) => !holdsOnly(plan, name, web.process))) return [];

  // The history: enough of it, with a load that comes and goes.
  const history = readings.servers[APP_SERVER]?.history;
  const { extraCopyHours: hours, extraCopyDays: days } = history ?? {};
  if (history === undefined || history.days < THRESHOLDS.minHistoryDaysToShrink) return [];
  if (hours === undefined || days === undefined || hours <= 0) return [];
  const slots = Math.max(1, copies.length);
  if (days < history.days * THRESHOLDS.loadedDays) return [];
  if (hours > days * slots * THRESHOLDS.loadedHoursADay) return [];

  // The three prices of one month.
  const first = sumOf(costsOf(readings, [APP_SERVER]));
  const like = copies.length === 0 ? serverLike(readings, APP_SERVER) : undefined;
  const beside =
    copies.length === 0 ? (like === undefined ? [] : [like.cost]) : costsOf(readings, copies);
  const pool = poolOf(readings, app);
  const hourly = pool === undefined ? undefined : hourlyOf(pool.cost);
  if (first === undefined || beside.length < slots || pool === undefined || hourly === undefined) {
    return [];
  }
  const kept = sumOf([first, ...beside]) ?? first;
  const monthHours = Math.min(
    Math.ceil((hours / (history.days * 24)) * MONTH_HOURS),
    slots * LONGEST_MONTH_HOURS,
  );
  const withHours = (count: number): PricedCost =>
    sumOf([
      first,
      { ...pool.cost, monthly: { ...hourly, amount: roundCents(count * hourly.amount) } },
    ]) ?? first;
  const expected = withHours(monthHours);
  const most = withHours(slots * LONGEST_MONTH_HOURS);
  const saving = fairSaving(priceChange(kept, expected));
  if (saving * MOVE_SAVING_PARTS < kept.monthly.amount) return [];

  const here = designWording(app.provider).name;
  const there = designWording(pool.provider).name;
  const elsewhere = pool.provider !== app.provider;
  const place = providerProfile(pool.provider).locationNames[pool.offer.location];
  const where = place === undefined ? there : `${there} in ${place}`;
  const a = (cost: PricedCost) => formatMoney(cost.monthly);
  return [
    {
      id: `cost.${APP_SERVER}.servers-on-demand`,
      category: "cost",
      urgency: "when-convenient",
      server: APP_SERVER,
      title: `Have OpsCrew create ${slots === 1 ? "the second web server" : `web servers 2 to ${slots + 1}`} only while the load needs ${slots === 1 ? "it" : "them"}`,
      reasons: [
        {
          text: `The load rises and falls: it needed more than one web server on ${plural(Math.round(days), "day")}, for a part of each`,
          figure: `${plural(Math.round(hours), "server hour")} beside the first server`,
          basis: historyBasis(history),
        },
        {
          text: `The app's web servers would cost about this much a month at that load, against keeping ${slots === 1 ? "a second one" : `all ${slots + 1}`} all month`,
          figure: `${a(expected)} against ${a(kept)}`,
          basis: PLAN,
        },
        {
          text: "The most they can cost in a month, with every one of them running all the time",
          figure: a(most),
          basis: PLAN,
        },
        {
          text: `A ${offerText(pool.offer)} at ${where}, with its public address, is billed by the hour, and an hour that started counts whole: about ${plural(monthHours, "hour")} a month at the history's load`,
          figure: `${hourText(hourly)} an hour`,
          basis: PLAN,
        },
        ...(elsewhere ? elsewhereReasons(readings, app, pool, { here, there }) : []),
        ...(pool.cost.monthly.currency === first.monthly.currency ? [] : [EXCHANGE_RATE]),
        ...vatReasons({ here, there }, first, pool.cost),
        {
          text: "This is advice on the price only: you can keep the servers instead, at any provider",
          basis: PLAN,
        },
      ],
      price: priceChange(copies.length === 0 ? first : kept, expected),
      apply: {
        kind: "manual",
        text: `Set \`scaling.autoscale\` in opscrew/plan.yaml to \`poolMode: "on-demand"\` and \`scaling.pool\` to \`provider: ${pool.provider}\` and \`location: ${pool.offer.location}\`, with a \`monthlyBudgetCap\` of at least the most it can cost${copies.length === 0 ? "" : `, take ${listText(copies.map((name) => `\`${name}\``))} out of \`app.servers\` and \`servers\``}, and run \`opscrew design${flags}\`. Make a ${poolPlace(pool.provider)} at ${there} for these servers alone, with a token that can create and delete servers, set ${listText(poolTokenVariables(pool))} to it, and run \`opscrew provision${flags}\`. Merge OpsCrew's pull request and let it deploy, then run \`opscrew provision${flags}\` again: it tries one server, which costs an hour of it or more, and then turns scaling on`,
      },
    },
  ];
}

/**
 * For an app at a provider without servers on demand: that only the added servers go to `pool`'s
 * provider, and what moving the whole app there would cost and take.
 */
function elsewhereReasons(
  readings: Readings,
  app: PricedServer,
  pool: { provider: PricedServer["provider"]; cost: CostEstimate },
  { here, there }: { here: string; there: string },
): Reason[] {
  const names = VPS_PROVIDERS.filter(createsOnDemand).map((id) => designWording(id).name);
  return [
    {
      text: `OpsCrew can create servers on demand only at ${listText(names)}. The app stays at ${here} and nothing has to move: only the added web servers run at ${there}, and reach server ${APP_SERVER} over the app's private network, across the internet`,
      basis: PLAN,
    },
    {
      text: `\`opscrew retarget --to ${pool.provider}${readings.flags}\` would move the whole app there, so both are in one place: a short maintenance window, a new server and the data copied to it. A server with at least the vCPUs, memory and disk of ${app.serverType} there costs this much a month`,
      figure: sideText(pool.cost),
      basis: PLAN,
    },
  ];
}
