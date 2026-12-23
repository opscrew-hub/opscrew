/**
 * Advise's one decision on capacity (feature 100, T10010): what fills or idles each server decides
 * what may be proposed for it, and of that at most one change for each load stands, up or down, with
 * its alternatives compared in it. Nothing that takes capacity away stands beside something that
 * adds it: the figures say that the app is short of it somewhere. Read-only.
 */
import { formatMoney } from "@opscrew/core";
import { convertMoney, roundCents } from "../../design/cost";
import type { Proposal, Readings, Reason } from "../types";
import { autoscalingRules } from "./autoscaling";
import { cantTakeMore, copyGroups, fillerOf, inTrouble } from "./copies";
import { growthRules, withGrowthChoice } from "./growth";
import { scalingRules } from "./scaling";
import { PLAN } from "./shared";
import { sizeRules } from "./size";

const isLarger = (p: Proposal) => p.id === `size.${p.server}.larger`;
const isSmaller = (p: Proposal) => p.id === `size.${p.server}.smaller`;

/** The size, scale-out and growth proposals that stand together. */
export function capacityRules(readings: Readings): Proposal[] {
  const sizes = sizeRules(readings);
  const growth = growthRules(readings);
  const fewer = growth.find((p) => p.category === "cost");
  const more = [...scalingRules(readings), ...growth.filter((p) => p !== fewer)];
  const adds =
    more.length > 0 ||
    // A type with a larger disk is a larger server too.
    sizes.some((p) => isLarger(p) || (p.price !== undefined && !isSmaller(p))) ||
    // Autoscaling at its most copies is short of a server; with `soon`, for its load.
    autoscalingRules(readings).some((p) => p.category === "size" && p.urgency === "soon");
  const fitting = sizes.filter((p) => isSmaller(p) && !holdsTrouble(readings, p.server ?? ""));
  const smaller = adds ? [] : keptSmaller(readings, fitting, fewer);
  const kept = sizes
    .filter((p) => !isSmaller(p) || smaller.includes(p))
    .map((p) => (isLarger(p) ? withFiller(readings, p) : p));
  if (fewer === undefined || adds) return withGrowthChoice(readings, [...kept, ...more]);
  return [...kept, withSmallerChoice(readings, fewer, fitting)];
}

/**
 * True when `server` must not get smaller, whatever its low use says: something on it, or a copy on
 * another server of what it shares, lacks memory or doesn't stay up, or a disk there is filling.
 */
function holdsTrouble(readings: Readings, server: string): boolean {
  const figures = readings.servers[server];
  const services = new Set(
    [...(figures?.history?.containers ?? []), ...(figures?.now.containers ?? [])].map(
      (c) => c.service,
    ),
  );
  return (
    (figures !== undefined && [...services].some((service) => inTrouble(service, figures))) ||
    copyGroups(readings.plan).some(
      (group) => group.servers.includes(server) && cantTakeMore(readings, group),
    )
  );
}

/** The servers that share the app's processes, when one of these has several copies. */
function sharedServers({ plan }: Readings): Set<string> {
  const groups = copyGroups(plan).filter((group) => group.servers.length > 1);
  return new Set(groups.flatMap((group) => group.servers));
}

/**
 * The smaller types that stand: of the servers that share the app's processes at most one, and none
 * while a copy of one can go or while the figures of one hold other copies than today's.
 */
function keptSmaller(
  readings: Readings,
  smaller: readonly Proposal[],
  fewer: Proposal | undefined,
): Proposal[] {
  const shared = sharedServers(readings);
  const unsettled = [...shared].some(
    (name) => readings.servers[name]?.history?.unsettled !== undefined,
  );
  const [first] = smaller.filter((p) => shared.has(p.server ?? ""));
  const one = fewer === undefined && !unsettled ? first : undefined;
  return smaller.filter((p) => p === one || !shared.has(p.server ?? ""));
}

/** `larger` with why only it gives more room, when a worker that must run alone fills the server. */
function withFiller(readings: Readings, larger: Proposal): Proposal {
  const filler = fillerOf(readings, larger.server ?? "");
  if (filler?.kind !== "worker" || filler.group !== undefined) return larger;
  const alone: Reason = {
    text: `Worker ${filler.name} is what fills it, and it must run as one copy (\`single: true\`), so another server can't take a part of its work`,
    figure: filler.share,
    basis: filler.reason.basis,
  };
  return { ...larger, reasons: [...larger.reasons, alone] };
}

/** `fewer` with the smaller types that count the same idle capacity, and what each way saves. */
function withSmallerChoice(
  readings: Readings,
  fewer: Proposal,
  smaller: readonly Proposal[],
): Proposal {
  const shared = sharedServers(readings);
  const same = smaller.filter((p) => shared.has(p.server ?? ""));
  if (same.length === 0) return fewer;
  const currency = fewer.price?.currency ?? "EUR";
  const saved = (proposals: readonly Proposal[]) =>
    roundCents(
      proposals.reduce(
        (sum, { price }) =>
          price === undefined
            ? sum
            : sum +
              convertMoney(
                { amount: price.before - price.after, currency: price.currency },
                currency,
              ).amount,
        0,
      ),
    );
  const money = (amount: number) => formatMoney({ amount, currency });
  const compared = fewer.price !== undefined;
  const choice: Reason = {
    text: `The other way to spend less is a smaller type instead (${same.map((p) => p.title).join("; ")}). Both ways count the same idle CPUs and memory, so do one of them, never both${compared ? ". They save this much a month" : ""}`,
    ...(compared ? { figure: `${money(saved([fewer]))} against ${money(saved(same))}` } : {}),
    basis: PLAN,
  };
  return { ...fewer, reasons: [...fewer.reasons, choice] };
}
