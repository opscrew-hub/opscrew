/**
 * Advise's way from one larger server to several (feature 100, T10010): another copy of the worker
 * that fills a server, one copy more when every server with one is under load, one fewer when they
 * are all idle, and, where a larger server would do as well, both prices compared. Every figure is
 * over the history; the copies autoscaling keeps idle are never judged by their low use. Read-only.
 */
import { formatMoney, listText, plural } from "@opscrew/core";
import {
  APP_SERVER,
  isServerlessProvider,
  onOneServer,
  webServers,
  workerServers,
} from "@opscrew/plan-schema";
import { convertMoney, roundCents } from "../../design/cost";
import { cancelTerm } from "../../destroy/texts";
import { designWording } from "../../design/wording";
import {
  type Basis,
  type Proposal,
  type Readings,
  type Reason,
  type ServerHistory,
  type ServerReadings,
  THRESHOLDS,
} from "../types";
import {
  type CopyGroup,
  copyGroups,
  costsOf,
  type Filling,
  holdsOnly,
  oneMoreServer,
  sumOf,
  workerFilling,
} from "./copies";
import { cloudServers, isPriced, PLAN, percent, priceChange } from "./shared";
import { statelessBlockers } from "./stateless";

/** True when the app's servers can hold copies: not a site, a Portainer, this computer or previews. */
export function canHaveCopies({ plan }: Pick<Readings, "plan">): boolean {
  return (
    !isServerlessProvider(plan.target.provider) &&
    onOneServer(plan.target.provider) &&
    plan.environment?.previews === undefined
  );
}

/** One server's readings with a history. */
type Known = { name: string; history: ServerHistory; cpus: number };

/** Each of `servers` with at least `days` of history and its CPUs; undefined when one lacks them. */
function known(
  servers: Readings["servers"],
  names: readonly string[],
  days: number,
): Known[] | undefined {
  const found = names.flatMap((name): Known[] => {
    const figures: ServerReadings | undefined = servers[name];
    const { history } = figures ?? {};
    const cpus = figures?.now.server?.cpus;
    return history === undefined || history.days < days || cpus === undefined
      ? []
      : [{ name, history, cpus }];
  });
  return found.length === names.length ? found : undefined;
}

/** The figures of several servers rest on the shortest of their histories. */
function shortest(servers: readonly Known[]): Basis {
  return { kind: "history", days: Math.min(...servers.map((s) => s.history.days)) };
}

/** Another copy of the worker that fills `server`, on a server of its own; what stops it first. */
export function anotherWorkerCopy(
  readings: Readings,
  { worker, reason }: Filling,
  pressure: readonly Reason[],
): Proposal {
  const { plan, facts, flags } = readings;
  const name = worker.process;
  const id = `size.${APP_SERVER}.worker-${name}-copy`;
  const blockers = statelessBlockers(plan, facts);
  if (blockers.length > 0) {
    return {
      id: `${id}-blocked`,
      category: "size",
      urgency: "when-convenient",
      server: APP_SERVER,
      title: `Let worker ${name} run on a second server: move what it keeps on this one first`,
      reasons: [
        ...pressure,
        reason,
        ...blockers.map((text): Reason => ({ text, basis: PLAN })),
      ],
      apply: {
        kind: "manual",
        text: `Resolve what is listed above, run \`opscrew analyze${flags}\`, then add a server under \`servers\` and list it in the worker's \`servers\` in opscrew/plan.yaml and run \`opscrew design${flags}\``,
      },
    };
  }
  const more = oneMoreServer(readings, worker);
  return {
    id,
    category: "size",
    urgency: "when-convenient",
    server: APP_SERVER,
    title: `Run another copy of worker ${name}, on a server of its own`,
    reasons: [
      ...pressure,
      reason,
      {
        text: `The new copy takes a part of the worker's jobs off ${listText(worker.servers.map((s) => `server ${s}`))}; OpsCrew keeps the first copy on server ${APP_SERVER}`,
        basis: PLAN,
      },
      ...more.reasons,
    ],
    ...(more.price === undefined ? {} : { price: more.price }),
    apply: {
      kind: "manual",
      text: `Add a server (for example \`worker${worker.servers.length}\`) under \`servers\` and list it in the \`servers\` of worker ${name} under \`processes.workers\` in opscrew/plan.yaml, then run \`opscrew design${flags}\` and \`opscrew provision${flags}\``,
    },
  };
}

/** What every server of `group` is under, when all are: the load above its CPUs. */
function allUnderLoad(readings: Readings, group: CopyGroup): Reason | undefined {
  const servers = known(readings.servers, group.servers, THRESHOLDS.minHistoryDaysToGrow);
  if (servers === undefined) return undefined;
  const shares = servers.map((s) => s.history.loadOverCpus ?? 0);
  if (shares.some((share) => share < THRESHOLDS.loadHighShare)) return undefined;
  return {
    text: `The 15-minute load was above the CPUs of every server with a copy of ${group.words} (${listText(group.servers)})`,
    figure: `at least ${percent(Math.min(...shares))} of the time on each`,
    basis: shortest(servers),
  };
}

/** One copy more of a process with several, when all of its servers are under load. */
function oneMoreCopy(readings: Readings, group: CopyGroup): Proposal[] {
  const { flags } = readings;
  if (group.servers.length < 2 || group.scaled) return [];
  const pressure = allUnderLoad(readings, group);
  if (pressure === undefined) return [];
  if (group.process !== APP_SERVER) {
    // Only when the worker is what fills each of them.
    const filling = group.servers.map((name) => {
      const figures = readings.servers[name];
      return figures === undefined ? undefined : workerFilling(name, figures, [group]);
    });
    const [first] = filling;
    if (first === undefined || filling.includes(undefined)) return [];
    return [anotherWorkerCopy(readings, first, [pressure])];
  }
  const more = oneMoreServer(readings, group);
  return [
    {
      id: `size.${APP_SERVER}.one-more-copy`,
      category: "size",
      urgency: "when-convenient",
      server: APP_SERVER,
      title: `Add one more web server to the ${group.servers.length} that share the traffic`,
      reasons: [
        pressure,
        ...statelessBlockers(readings.plan, readings.facts).map(
          (text): Reason => ({ text: `Resolve this first: ${text}`, basis: PLAN }),
        ),
        ...more.reasons,
      ],
      ...(more.price === undefined ? {} : { price: more.price }),
      apply: {
        kind: "manual",
        text: `Add a server (for example \`web${group.servers.length + 1}\`) under \`servers\` and list it under \`app.servers\` in opscrew/plan.yaml, then run \`opscrew design${flags}\` and \`opscrew provision${flags}\``,
      },
    },
  ];
}

/**
 * One copy fewer of a process with several, when all of its servers were idle over the history and
 * the others hold its load with `shrinkHeadroom` to spare: the last server that holds only that copy
 * and that OpsCrew created, so its price goes with it.
 */
function oneFewerCopy(readings: Readings, group: CopyGroup): Proposal[] {
  const { plan, flags } = readings;
  if (group.servers.length < 2 || group.scaled) return [];
  const servers = known(readings.servers, group.servers, THRESHOLDS.minHistoryDaysToShrink);
  if (servers === undefined) return [];
  const quiet = servers.every(
    ({ history }) =>
      history.cpuP95 !== undefined &&
      history.loadOverCpus !== undefined &&
      history.loadOverCpus < THRESHOLDS.quietShare &&
      history.memoryP95 !== undefined &&
      history.memoryP95 <= THRESHOLDS.memoryHigh,
  );
  if (!quiet) return [];
  const cloud = cloudServers(readings);
  const gone = group.servers.findLast(
    (name) => holdsOnly(plan, name, group.process) && cloud.some((s) => s.name === name),
  );
  if (gone === undefined) return [];
  const used = servers.reduce((sum, s) => sum + (s.history.cpuP95 ?? 0) * s.cpus, 0);
  const left = servers.filter((s) => s.name !== gone).reduce((sum, s) => sum + s.cpus, 0);
  const usable = 1 - THRESHOLDS.shrinkHeadroom;
  if (used / left > usable) return [];
  const rest = group.servers.filter((name) => name !== gone);
  const before = sumOf(costsOf(readings, group.servers));
  const after = sumOf(costsOf(readings, rest));
  const server = cloud.find((s) => s.name === gone);
  const priced = server !== undefined && isPriced(server);
  const term = server === undefined ? undefined : cancelTerm(server.provider);
  const web = group.process === APP_SERVER;
  const basis = shortest(servers);
  return [
    {
      id: web
        ? `cost.${APP_SERVER}.one-fewer-copy`
        : `cost.${APP_SERVER}.worker-${group.process}-one-fewer-copy`,
      category: "cost",
      urgency: "when-convenient",
      server: gone,
      title: `Run ${group.words} on ${plural(rest.length, "server")} instead of ${group.servers.length}: take away server ${gone}`,
      reasons: [
        {
          text: `Every server with a copy of ${group.words} was idle: its CPUs in use at the 95th percentile`,
          figure: `at most ${percent(Math.max(...servers.map((s) => s.history.cpuP95 ?? 0)))}`,
          basis,
        },
        {
          text: `The CPUs of ${listText(rest.map((name) => `server ${name}`))} hold all of it, and stay at or under ${percent(usable)} in use`,
          figure: `about ${percent(used / left)}`,
          basis,
        },
        {
          text: `Keep server ${gone} if it is there so that the app stands the loss of a server, or for a peak these days didn't have`,
          basis: PLAN,
        },
        ...(priced
          ? []
          : [
              {
                text: `OpsCrew has no price for server ${gone}, so what this saves is not known here`,
                basis: PLAN,
              },
            ]),
        ...(term === undefined || server === undefined
          ? []
          : [
              {
                text: `${designWording(server.provider).name} bills the server to the end of its term, so the saving starts after it`,
                basis: PLAN,
              },
            ]),
      ],
      ...(priced && before !== undefined && after !== undefined
        ? { price: priceChange(before, after) }
        : {}),
      apply: {
        kind: "manual",
        text: `Take \`${gone}\` out of ${web ? "`app.servers`" : `the \`servers\` of worker ${group.process}`} and out of \`servers\` in opscrew/plan.yaml, then run \`opscrew design${flags}\` and \`opscrew provision${flags}\`, which deletes the server only once you approve it`,
      },
    },
  ];
}

/** The proposals for an app whose processes already have several copies: one more, or one fewer. */
export function growthRules(readings: Readings): Proposal[] {
  if (!canHaveCopies(readings)) return [];
  return copyGroups(readings.plan).flatMap((group) => [
    ...oneMoreCopy(readings, group),
    ...oneFewerCopy(readings, group),
  ]);
}

/** The servers a proposal for one server more would relieve; undefined for any other proposal. */
function relieved({ plan }: Readings, id: string): string[] | undefined {
  if (id === `size.${APP_SERVER}.scale-out` || id === `size.${APP_SERVER}.one-more-copy`) {
    return webServers(plan);
  }
  const worker = plan.processes.workers.find(
    (w) => id === `size.${APP_SERVER}.worker-${w.name}-copy`,
  );
  return worker === undefined ? undefined : workerServers(worker);
}

/**
 * `proposals` with the two ways to more room compared where both are there (feature 100): a larger
 * type for each busy server, or one server more, each with what it adds a month, and the one OpsCrew
 * recommends with why. The same words go on both. Nothing is compared without both prices, or when
 * only one of them includes VAT.
 */
export function withGrowthChoice(readings: Readings, proposals: readonly Proposal[]): Proposal[] {
  const added = new Map<string, Reason[]>();
  const add = (id: string, reasons: Reason[]) =>
    added.set(id, [...(added.get(id) ?? []), ...reasons]);
  for (const proposal of proposals) {
    const servers = relieved(readings, proposal.id);
    const more = proposal.price;
    if (servers === undefined || more === undefined) continue;
    const larger = servers.map((name) => proposals.find((p) => p.id === `size.${name}.larger`));
    if (larger.includes(undefined)) continue;
    const prices = larger.flatMap((p) => (p?.price === undefined ? [] : [p.price]));
    if (prices.length === 0) {
      if (proposal.reasons.some((r) => r.text.includes("no larger server type"))) continue;
      add(proposal.id, [
        {
          text: "No larger server type there holds the load, so one server more is the way to more room",
          basis: PLAN,
        },
      ]);
      continue;
    }
    if (prices.length < servers.length) continue;
    if (prices.some((p) => (p.includesVat?.after ?? false) !== (more.includesVat?.after ?? false))) {
      continue;
    }
    const { currency } = more;
    const largerCost = roundCents(
      prices.reduce(
        (sum, p) =>
          sum + convertMoney({ amount: p.after - p.before, currency: p.currency }, currency).amount,
        0,
      ),
    );
    const moreCost = roundCents(more.after - more.before);
    const money = (amount: number) => formatMoney({ amount, currency });
    const one = servers.length === 1;
    const what = one ? "A larger server" : "A larger type for each of these servers";
    const web = webServers(readings.plan).every((name) => servers.includes(name));
    const choice: Reason[] = [
      {
        text: `${what} (${larger.map((p) => p?.id).join(", ")}) and one server more (${proposal.id}) both give the app more room, each for this much more a month`,
        figure: `${money(largerCost)} against ${money(moreCost)}`,
        basis: PLAN,
      },
      {
        text:
          largerCost <= moreCost
            ? `OpsCrew recommends the larger ${one ? "server: it costs no more, gives every part of the app more room, and there is still one server to look after" : "types: they cost no more, and there is no further server to look after"}`
            : `OpsCrew recommends the server more: it costs less, and no server has to change its type. ${web ? "It takes web requests only: databases and caches stay where they are" : "It takes the worker's jobs only: everything else stays where it is"}`,
        basis: PLAN,
      },
    ];
    for (const id of [...larger.flatMap((p) => (p === undefined ? [] : [p.id])), proposal.id]) {
      add(id, choice);
    }
  }
  if (added.size === 0) return [...proposals];
  return proposals.map((p) => {
    const reasons = added.get(p.id);
    return reasons === undefined ? p : { ...p, reasons: [...p.reasons, ...reasons] };
  });
}
