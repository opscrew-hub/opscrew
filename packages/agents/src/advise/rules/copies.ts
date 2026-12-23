/**
 * What the growth rules share (feature 100, T10010): the app's processes with the servers that hold
 * a copy of each, what fills a server, and what one server more costs. Not exported from the package.
 */
import type { ComputeOffer } from "@opscrew/contracts";
import {
  APP_SERVER,
  type CloudProvider,
  type CostEstimate,
  type DeployPlan,
  monitoringServerName,
  replicasOn,
  servicesOn,
  webServers,
  workerServers,
} from "@opscrew/plan-schema";
import { convertMoney, offerTerms, roundCents } from "../../design/cost";
import { cheapestServerOffer } from "../../design/servers";
import { scaledCopies } from "../../scaling/copies";
import {
  type PriceList,
  type ProposalPrice,
  type Readings,
  type Reason,
  type ServerReadings,
  THRESHOLDS,
} from "../types";
import {
  cloudServers,
  diskFilling,
  historyBasis,
  isPriced,
  offerText,
  otherTypes,
  PLAN,
  type PricedCost,
  percent,
  priceChange,
  priceSource,
  serverCost,
  sizeOf,
  withoutStop,
} from "./shared";
import { atLimit } from "./size";

/** One of the app's processes that can have several copies, one on each of its servers. */
export interface CopyGroup {
  /** `app` for the web process, else the worker's name: also its Compose service. */
  process: string;
  /** `the web process`, `worker emails`. */
  words: string;
  /** The servers with a copy, `app` first. */
  servers: string[];
  /** The containers of one copy (a worker's `count`). */
  containers: number;
  /** True when autoscaling starts and stops its copies: some are idle on purpose. */
  scaled: boolean;
}

/** The web process and each enabled worker that can have a second copy (not a `single` one). */
export function copyGroups(plan: DeployPlan): CopyGroup[] {
  const scaled = scaledCopies(plan);
  return [
    {
      process: APP_SERVER,
      words: "the web process",
      servers: webServers(plan),
      containers: 1,
      scaled: scaled.has(APP_SERVER),
    },
    ...plan.processes.workers
      .filter((worker) => worker.enabled && !worker.single)
      .map((worker) => ({
        process: worker.name,
        words: `worker ${worker.name}`,
        servers: workerServers(worker),
        containers: worker.count,
        scaled: scaled.has(worker.name),
      })),
  ];
}

/**
 * True when `service` has too little memory or doesn't stay up on a server: it was killed for lack
 * of memory, reached its memory limit or restarted `restarts` times or more.
 */
export function inTrouble(service: string, figures: ServerReadings): boolean {
  const { now, history } = figures;
  const past = history?.containers.find((c) => c.service === service);
  const restarts =
    history === undefined
      ? now.containers.filter((c) => c.service === service).map((c) => c.restarts)
      : [past?.restarts ?? 0];
  return (
    (past?.oomKills ?? 0) > 0 ||
    restarts.some((count) => count >= THRESHOLDS.restarts) ||
    atLimit({ service, container: { kind: "web" }, words: service, copies: 1 }, figures) !==
      undefined
  );
}

/**
 * True when a removal among `group`'s servers would move work to where it already goes wrong: its
 * process is {@link inTrouble} on one of them, or the disk of one is filling.
 */
export function cantTakeMore(readings: Readings, group: CopyGroup): boolean {
  return group.servers.some((name) => {
    const figures = readings.servers[name];
    return (
      figures !== undefined &&
      (diskFilling(name, figures) !== undefined || inTrouble(group.process, figures))
    );
  });
}

/** True when `server` holds the copy of `process` and nothing else of the plan. */
export function holdsOnly(plan: DeployPlan, server: string, process: string): boolean {
  return (
    server !== APP_SERVER &&
    plan.servers?.some((s) => s.name === server && s.storage === undefined) === true &&
    servicesOn(plan, server).length === 0 &&
    replicasOn(plan, server).length === 0 &&
    monitoringServerName(plan) !== server &&
    (process === APP_SERVER || !webServers(plan).includes(server)) &&
    plan.processes.workers.every(
      (w) => w.name === process || !w.enabled || !workerServers(w).includes(server),
    )
  );
}

/**
 * What fills a busy server: the web process, the app's services (its database), or a worker, with
 * its copies when it can have several (none for a `single` one) and why.
 */
export type Filler =
  | { kind: "web" | "services" }
  | { kind: "worker"; name: string; group?: CopyGroup; share: string; reason: Reason };

/**
 * What takes at least {@link THRESHOLDS.workerShare} of a busy server over the history: of its CPUs
 * while its load is above them, or else of its memory while that is short. The workers count
 * together, `single` ones and those with several copies included, as the services do; the one that
 * uses the most stands for them. Undefined when nothing does, or on too little history or without
 * the containers' figures.
 */
export function fillerOf(readings: Readings, server: string): Filler | undefined {
  const { plan } = readings;
  const { now, history } = readings.servers[server] ?? {};
  if (now === undefined || history === undefined) return undefined;
  if (history.days < THRESHOLDS.minHistoryDaysToGrow) return undefined;
  const past = (service: string) => history.containers.find((c) => c.service === service);
  const kinds = [
    {
      busy: (history.loadOverCpus ?? 0) >= THRESHOLDS.loadHighShare,
      what: "CPU time",
      whole: now.server?.cpus,
      use: (service: string, _containers: number) => past(service)?.cpuP95,
    },
    {
      busy: (history.memoryP95 ?? 0) > THRESHOLDS.memoryHigh,
      what: "memory",
      whole: now.server?.memory.totalBytes,
      // The figure is one container's: a copy has `count` of them.
      use: (service: string, containers: number) => {
        const bytes = past(service)?.memoryP95;
        return bytes === undefined ? undefined : bytes * containers;
      },
    },
  ];
  const groups = copyGroups(plan);
  const onServer = plan.processes.workers.filter(
    (w) => w.enabled && workerServers(w).includes(server),
  );
  for (const { busy, what, whole, use } of kinds) {
    if (!busy || whole === undefined || whole <= 0) continue;
    const workers = onServer
      .flatMap(({ name, count }) => {
        const used = use(name, count);
        return used === undefined ? [] : [{ name, share: used / whole }];
      })
      .sort((a, b) => b.share - a.share);
    const all = workers.reduce((sum, { share }) => sum + share, 0);
    const web = webServers(plan).includes(server) ? (use(APP_SERVER, 1) ?? 0) / whole : 0;
    const services = servicesOn(plan, server).reduce(
      (sum, { name }) => sum + (use(name, 1) ?? 0) / whole,
      0,
    );
    const [first] = workers;
    if (Math.max(web, all, services) < THRESHOLDS.workerShare) continue;
    if (web >= all && web >= services) return { kind: "web" };
    if (services > all || first === undefined) return { kind: "services" };
    const half = `at least half of server ${server}'s ${what} at the 95th percentile`;
    const group = groups.find(({ process }) => process === first.name && process !== APP_SERVER);
    return {
      kind: "worker",
      name: first.name,
      ...(group === undefined ? {} : { group }),
      share: percent(first.share),
      reason: {
        text:
          workers.length === 1
            ? `Worker ${first.name} uses ${half}`
            : `The app's workers together use ${half}, worker ${first.name} the most of them`,
        figure: percent(first.share),
        basis: historyBasis(history),
      },
    };
  }
  return undefined;
}

/** A server like another one: its type there now, and its price without automated backups. */
export interface AddedServer {
  provider: CloudProvider;
  offer: ComputeOffer;
  list: PriceList;
  cost: CostEstimate;
}

/**
 * A server like `beside`, where that one runs: of the same type while it is on sale, else the
 * cheapest with at least its CPUs, memory and disk. Undefined without a price for it.
 */
export function serverLike(readings: Readings, beside: string): AddedServer | undefined {
  const server = cloudServers(readings).find((s) => s.name === beside);
  if (server === undefined || !isPriced(server)) return undefined;
  const { provider, location, prices } = server;
  const current = prices.offer;
  const offer =
    current.available && !current.deprecated
      ? current
      : cheapestServerOffer(otherTypes(server), location, sizeOf(current), current.diskGb);
  if (offer === undefined) return undefined;
  return {
    provider,
    offer,
    list: prices.list,
    cost: serverCost(provider, offer, prices.list, false),
  };
}

/** `costs` as one price in the first one's currency; undefined without any. */
export function sumOf(costs: readonly PricedCost[]): PricedCost | undefined {
  const currency = costs[0]?.monthly.currency;
  if (currency === undefined) return undefined;
  return {
    monthly: {
      amount: roundCents(
        costs.reduce((sum, cost) => sum + convertMoney(cost.monthly, currency).amount, 0),
      ),
      currency,
    },
    pricesIncludeVat: costs.some((cost) => cost.pricesIncludeVat),
    ...priceSource(costs),
  };
}

/** What each of `servers` costs now with its backups, for those OpsCrew created and has a price for. */
export function costsOf(readings: Readings, servers: readonly string[]): CostEstimate[] {
  return cloudServers(readings)
    .filter((s) => servers.includes(s.name))
    .filter(isPriced)
    .map((s) => serverCost(s.provider, s.prices.offer, s.prices.list, s.backups));
}

/** The monthly price of `group`'s servers now and with one more, and what that price covers. */
export function oneMoreServer(
  readings: Readings,
  group: CopyGroup,
): { price?: ProposalPrice; reasons: Reason[] } {
  const beside = group.servers.at(-1) ?? APP_SERVER;
  const added = serverLike(readings, beside);
  const now = costsOf(readings, group.servers);
  const before = sumOf(now);
  if (added === undefined || before === undefined || now.length < group.servers.length) {
    return {
      reasons: [
        {
          text: "OpsCrew has no price for each of these servers, so what one more costs is not known here",
          basis: PLAN,
        },
      ],
    };
  }
  const after = sumOf([...now, added.cost]) ?? before;
  return {
    price: priceChange(before, after),
    reasons: [
      {
        text: `The price is of every server with a copy of ${group.words}, and adds a ${offerText(added.offer)} with its IPv4 address, without automated backups`,
        basis: PLAN,
      },
      ...offerTerms(added.offer, added.list.extras).map((term) => ({
        text: withoutStop(term),
        basis: PLAN,
      })),
    ],
  };
}
