/**
 * When a server or a container needs a kernel setting (feature 106, FR-10612, FR-10615; plan.md
 * decision 9): one row per setting, with its evidence, its value, what it does, what it risks and
 * its source. A setting is proposed only with that evidence. A server's settings are for every app
 * on it: a service's own need is proposed by the app that has the service, a container's losses by
 * the app that has the container, and what two programs want differently by none, with the reason.
 */
import {
  HOST_TUNING,
  type HOST_TUNING_KEYS,
  type NetworkCounts,
  type TuningFacts,
  type TuningLook,
  type TuningLookContainer,
  tuningNewer,
  tuningOutcome,
} from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  servicesOn,
  type TuningEntry,
  tunableServices,
  webProcessOf,
} from "@opscrew/plan-schema";
import type { BenchmarkReport } from "../../benchmark/report";
import { serverWords } from "../../shared";
import { desiredTuning } from "../../tuning";
import { type Basis, type Proposal, type Readings, type Reason, THRESHOLDS } from "../types";
import { PLAN } from "./shared";

type HostKey = (typeof HOST_TUNING_KEYS)[number];

/** What each row reads: one server, seen from one app. */
interface Place {
  plan: DeployPlan;
  server: string;
  facts: TuningFacts;
  look: TuningLook;
  report: BenchmarkReport | undefined;
  at: Basis;
  /** The counts of the app's own containers, the server's network and what is no app's. */
  networks: NetworkCounts[];
}

/** Evidence, with the values it asks for; or why a needed setting isn't proposed. */
type Found =
  | { why: Omit<Reason, "basis"> & { basis?: Basis }; values: Partial<Record<HostKey, string>> }
  | { not: string };

interface Row {
  id: string;
  does: string;
  risk: string;
  source: string;
  /** What of the value is OpsCrew's own choice, when no source gives it. */
  ours?: string;
  urgency?: Proposal["urgency"];
  find(place: Place): Found | undefined;
}

const REDIS = "https://redis.io/docs/latest/operate/oss_and_stack/management/admin/";
const POSTGRES = "https://www.postgresql.org/docs/current/kernel-resources.html";
const MONGODB = "https://www.mongodb.com/docs/manual/tutorial/transparent-huge-pages/";
const KERNEL = "https://docs.kernel.org";
const SYSCTL_NET = `${KERNEL}/admin-guide/sysctl/net.html`;
const SYSCTL_VM = `${KERNEL}/admin-guide/sysctl/vm.html`;
const SYSCTL_IP = `${KERNEL}/networking/ip-sysctl.html`;

/** The ports a container's outgoing connections get when it needs more of them. */
const WIDE_PORTS = { low: 15_000, high: 64_999 };

const repository = (image: string): string => image.replace(/@.*$/, "").replace(/:[^:/]*$/, "");
const runs = (pattern: RegExp) => (container: TuningLookContainer) =>
  pattern.test(repository(container.image));
const isRedis = runs(/(^|\/)(redis|valkey)[^/]*$/);
const isMongo = runs(/(^|\/)mongo(db)?[^/]*$/);
const isPostgres = runs(/postgres|postgis|pgvector|timescaledb/);

const redisOf = ({ plan, server }: Place) =>
  servicesOn(plan, server).find(({ kind }) => kind === "redis" || kind === "valkey");

/** The app's Redis or Valkey whose process takes huge pages; current versions turn them off themselves. */
const redisWithHugePages = ({ plan, server, look }: Place) =>
  servicesOn(plan, server).find(({ name }) =>
    look.containers.some(
      (one) => one.project === plan.app.name && one.service === name && one.hugePages === true,
    ),
  );

/** False for a MongoDB before 8.0, which wants huge pages off as Redis does. */
const wantsHugePages = (container: TuningLookContainer): boolean => {
  const tag = /:v?(\d+)[^:/]*$/.exec(container.image.replace(/@.*$/, ""))?.[1];
  return isMongo(container) && (tag === undefined || Number(tag) >= 8);
};

const live = ({ facts }: Place, key: HostKey): number => Number(facts.live[key]);

/** Twice what the server has, at most `most`; what to say when it has that already. */
function twice(
  place: Place,
  key: HostKey,
  most: number,
  instead: string,
): string | { not: string } {
  const now = live(place, key);
  return now >= most
    ? {
        not: `${key} on ${serverWords(place.server)} is ${now} already, and more doesn't help: ${instead}.`,
      }
    : String(Math.min(now * 2, most));
}

const sum = (networks: readonly NetworkCounts[], of: (counts: NetworkCounts) => number): number =>
  networks.reduce((total, counts) => total + of(counts), 0);

const percent = (share: number): string => `${(share * 100).toFixed(1).replace(/\.0$/, "")} %`;

/** The UDP packets lost to full receive buffers: in the look, or in the last benchmark. */
function udpLost({ networks, plan, server, report }: Place): Found | undefined {
  const lost = sum(networks, (counts) => counts.udpReceive);
  if (lost > 0) {
    return {
      why: {
        text: "In the seconds OpsCrew watched, the kernel dropped UDP packets because a program's receive buffer was full; a game or a call misses those",
        figure: `${lost} dropped`,
      },
      values: {},
    };
  }
  // A report from before the setting says nothing about the server as it is now.
  const tuned = desiredTuning(plan, server)?.["net.core.rmem_max"] !== undefined;
  if (tuned || report === undefined || (report.udpErrors ?? 0) === 0) return undefined;
  return {
    why: {
      text: `During the benchmark of ${report.startedAt.slice(0, 10)} the kernel dropped UDP packets that a program should have received; a game or a call misses those`,
      figure: `${report.udpErrors} dropped`,
      basis: { kind: "one-reading", at: report.startedAt },
    },
    values: {},
  };
}

/** Decision 9's rows for a whole server. */
const SERVER_ROWS: readonly Row[] = [
  {
    id: "overcommit",
    does: "The kernel then promises a program memory without checking that all of it is free, which Redis and Valkey need to save their data in the background",
    risk: "A program that asks for far too much memory is no longer refused at once; when the memory really runs out, the kernel stops a program",
    source: REDIS,
    find(place) {
      const redis = redisOf(place);
      if (redis === undefined || place.facts.live["vm.overcommit_memory"] === "1") return undefined;
      const { containers, outside } = place.look;
      const unlimited = containers.some((one) => isPostgres(one) && one.memoryBytes === 0);
      if (unlimited || outside.includes("postgres")) {
        return {
          not: `vm.overcommit_memory on ${serverWords(place.server)}: ${redis.name} wants 1 (${REDIS}), and the PostgreSQL that runs there without a memory limit wants 2 (${POSTGRES}); the server has one value for both. Give that PostgreSQL a container with a memory limit, and advise proposes it.`,
        };
      }
      return {
        why: {
          text: `${redis.name} runs there, and its own instructions ask for this; without it, saving its data can fail when memory is short`,
        },
        values: { "vm.overcommit_memory": "1" },
      };
    },
  },
  {
    id: "huge-pages",
    does: "The kernel then gives large pieces of memory only to programs that ask for them (madvise), or to none (never); with them, Redis answers late after each save and uses more memory",
    risk: "It is for every program on the server; one that gains from large pieces without asking for them gets slower. Restart Redis or Valkey once afterwards: what it holds already stays as it is",
    source: REDIS,
    ours: "Redis's instructions say never. OpsCrew uses madvise where other programs run beside it",
    find(place) {
      const redis = redisWithHugePages(place);
      if (redis === undefined || place.facts.live["transparent-hugepages"] !== "always") {
        return undefined;
      }
      const { containers, outside } = place.look;
      if (containers.some(wantsHugePages) || outside.includes("mongodb")) {
        return {
          not: `transparent-hugepages on ${serverWords(place.server)}: ${redis.name} wants them off (${REDIS}), and the MongoDB that runs there wants them on, as every version from 8.0 does (${MONGODB}); the server has one value for both. Put one of the two on another server if it answers late.`,
        };
      }
      const alone =
        containers.length > 0 &&
        containers.every(isRedis) &&
        outside.length === 0 &&
        place.plan.gameServer === undefined;
      return {
        why: {
          text: `${redis.name} runs there and uses them, and its own instructions ask to turn them off; current versions do so for themselves, and this one doesn't`,
        },
        values: { "transparent-hugepages": alone ? "never" : "madvise" },
      };
    },
  },
  {
    id: "udp-receive",
    does: "A program may then ask for a larger buffer for the packets it hasn't read yet. It helps only a program that asks for one",
    risk: "Each such buffer takes its memory",
    source: SYSCTL_NET,
    ours: "The counter is the kernel's; twice the value, at most 8 MB, is OpsCrew's own choice",
    find(place) {
      const lost = udpLost(place);
      if (lost === undefined || "not" in lost) return lost;
      const value = twice(
        place,
        "net.core.rmem_max",
        8_388_608,
        "the kernel still drops UDP packets, so the program or the CPU is too slow to read them",
      );
      return typeof value === "string"
        ? { ...lost, values: { "net.core.rmem_max": value } }
        : value;
    },
  },
  {
    id: "udp-send",
    does: "A program may then ask for a larger buffer for the packets it is sending. It helps only a program that asks for one, and not when the network card's queue is what was full",
    risk: "Each such buffer takes its memory",
    source: SYSCTL_NET,
    ours: "The counter is the kernel's; twice the value, at most 8 MB, is OpsCrew's own choice",
    find(place) {
      const lost = sum(place.networks, (counts) => counts.udpSend);
      if (lost === 0) return undefined;
      const value = twice(
        place,
        "net.core.wmem_max",
        8_388_608,
        "the kernel still can't take UDP packets fast enough, so the network or its card is too slow for them",
      );
      if (typeof value !== "string") return value;
      return {
        why: {
          text: "In the seconds OpsCrew watched, the kernel could not take UDP packets because a program's send buffer or the network card's queue was full; its counter doesn't say which",
          figure: `${lost} not sent`,
        },
        values: { "net.core.wmem_max": value },
      };
    },
  },
  {
    id: "packet-queue",
    does: "More packets can then wait for the CPU before the kernel drops them",
    risk: "A longer queue hides a CPU that is too slow, and packets wait longer in it",
    source: SYSCTL_NET,
    ours: "The counter is the kernel's; twice the value, at most 8000, is OpsCrew's own choice",
    find(place) {
      const { packetsDropped: lost } = place.look;
      if (lost === 0) return undefined;
      const value = twice(
        place,
        "net.core.netdev_max_backlog",
        8000,
        "the kernel still drops packets before a program sees them, so the CPU is too slow for them",
      );
      if (typeof value !== "string") return value;
      return {
        why: {
          text: "In the seconds OpsCrew watched, the kernel dropped packets because too many were waiting for the CPU",
          figure: `${lost} dropped`,
        },
        values: { "net.core.netdev_max_backlog": value },
      };
    },
  },
  {
    id: "connection-queue",
    does: "More connections can then wait until a program accepts them",
    risk: "Each waiting connection takes a little memory, and a program that is too slow only answers later",
    source: SYSCTL_IP,
    ours: "The counter is the kernel's; twice the value is OpsCrew's own choice",
    find(place) {
      const { counts, limits } = place.look.host;
      if (counts.listenOverflows === 0) return undefined;
      const short = shortQueue(limits, `A program on ${serverWords(place.server)}`);
      if (short !== undefined) return { not: short };
      const value = twice(
        place,
        "net.core.somaxconn",
        65_535,
        "connections are still refused, so the program that accepts them is too slow",
      );
      if (typeof value !== "string") return value;
      return {
        why: {
          text: "In the seconds OpsCrew watched, connections to a program outside the containers were refused because its queue was full",
          figure: `${counts.listenOverflows} refused`,
        },
        values: {
          "net.core.somaxconn": value,
          "net.ipv4.tcp_max_syn_backlog": String(
            Math.min(live(place, "net.ipv4.tcp_max_syn_backlog") * 2, 65_535),
          ),
        },
      };
    },
  },
  {
    id: "tracked-connections",
    does: "The firewall can then follow more connections at once; when its table is full, the kernel drops new ones",
    risk: "Each connection it follows takes a little memory",
    source: `${KERNEL}/networking/nf_conntrack-sysctl.html`,
    ours: "Twice the value is OpsCrew's own choice",
    urgency: "soon",
    find(place) {
      const { conntrack } = place.look;
      if (conntrack === undefined || conntrack.used <= conntrack.max * THRESHOLDS.limitNear) {
        return undefined;
      }
      const value = twice(
        place,
        "net.netfilter.nf_conntrack_max",
        4_194_304,
        "find what opens so many connections",
      );
      if (typeof value !== "string") return value;
      return {
        why: {
          text: "The table of the connections the firewall follows is more than three quarters full",
          figure: `${conntrack.used} of ${conntrack.max}`,
        },
        values: { "net.netfilter.nf_conntrack_max": value },
      };
    },
  },
  {
    id: "cpu-governor",
    does: "The CPU then stays at its highest speed instead of slowing down between the game's steps",
    risk: "The server uses more power and gets warmer",
    source: `${KERNEL}/admin-guide/pm/cpufreq.html`,
    find(place) {
      const { plan, server, look, facts } = place;
      const governor = facts.live["cpu-governor"];
      if (
        plan.gameServer === undefined ||
        server !== APP_SERVER ||
        look.virtualization !== "none" ||
        governor === undefined ||
        governor === "performance"
      ) {
        return undefined;
      }
      return {
        why: {
          text: "The game runs on a machine of its own (no virtual server), whose CPU slows down when it has little to do, so a step that comes then takes longer",
          figure: `governor ${governor}`,
        },
        values: { "cpu-governor": "performance" },
      };
    },
  },
  {
    id: "bbr",
    does: "TCP then sends at the speed it measures instead of slowing down at each lost packet. It is for TCP only and does nothing for a game's UDP",
    risk: "Other connections on the same line can get a smaller share. The server's network card and its containers take it on after a restart of the server",
    source: "https://github.com/torvalds/linux/blob/v6.12/net/ipv4/tcp_bbr.c",
    ours: "The limit of 2 % is OpsCrew's own choice",
    find(place) {
      const { plan, look, networks } = place;
      // A web app, or one that people connect to over TCP, as a radio's stream.
      const overTcp =
        webProcessOf(plan) !== undefined ||
        (plan.gameServer === undefined &&
          (plan.app.publicPorts ?? []).some((port) => port.protocol !== "udp"));
      if (!overTcp || !look.bbr) return undefined;
      const sent = sum(networks, (counts) => counts.sent);
      const lost = sum(networks, (counts) => counts.resent) / sent;
      if (sent < THRESHOLDS.resentOf || !(lost > THRESHOLDS.resentShare)) return undefined;
      return {
        why: {
          text: "In the seconds OpsCrew watched, the server had to send that share of its TCP data again, so the network to its visitors loses packets",
          figure: percent(lost),
        },
        values: { "net.ipv4.tcp_congestion_control": "bbr", "net.core.default_qdisc": "fq" },
      };
    },
  },
  {
    id: "swappiness",
    does: "The kernel then moves programs' memory to the disk only when it has to",
    risk: "The kernel keeps less of the files it read in memory when memory is short",
    source: SYSCTL_VM,
    ours: "The kernel's page describes the setting; the value 10 is OpsCrew's own choice",
    find(place) {
      const { swappedPages, compressedSwap, memoryFree } = place.look;
      if (swappedPages < THRESHOLDS.swappedPages || compressedSwap) return undefined;
      if (memoryFree < THRESHOLDS.memoryFree || live(place, "vm.swappiness") <= 10)
        return undefined;
      return {
        why: {
          text: "In the seconds OpsCrew watched, the server moved memory to or from the disk (swap) though it has memory free for programs, and each such move makes a program wait",
          figure: `${percent(memoryFree)} free`,
        },
        values: { "vm.swappiness": "10" },
      };
    },
  },
];

/**
 * Why a longer queue in the kernel would change nothing: the program itself asked for a shorter
 * one. No other setting of the kernel's helps then.
 */
function shortQueue(limits: TuningLook["host"]["limits"], who: string): string | undefined {
  const queue = limits?.longestQueue;
  if (limits === undefined || queue === undefined || queue >= limits.somaxconn) return undefined;
  return `${who} refused connections because its queue was full, and it asked for a queue of ${queue} itself, which is less than the ${limits.somaxconn} the kernel allows. No kernel setting changes that: raise the program's own setting (often called backlog), or make it accept faster.`;
}

/** An entry as the plan holds it: a number, or the kernel's word. */
const entryOf = (
  setting: TuningEntry["setting"],
  value: string,
  where: Pick<TuningEntry, "server" | "service">,
): TuningEntry => ({ setting, value: /^\d+$/.test(value) ? Number(value) : value, ...where });

/** The reasons every row gives after its evidence. */
const explained = (row: Pick<Row, "does" | "risk" | "source" | "ours">): Reason[] => [
  { text: `What it does: ${row.does}`, basis: PLAN },
  { text: `What it risks: ${row.risk}`, basis: PLAN },
  {
    text: `Source: ${row.source}${row.ours === undefined ? "" : `. ${row.ours}`}`,
    basis: PLAN,
  },
];

interface Advice {
  proposals: Proposal[];
  /** What is needed and isn't proposed, each with why. */
  notProposed: string[];
}

function serverRow(place: Place, row: Row): Advice {
  const { plan, server, facts, at } = place;
  const nothing: Advice = { proposals: [], notProposed: [] };
  const found = row.find(place);
  if (found === undefined) return nothing;
  if ("not" in found) return { proposals: [], notProposed: [found.not] };
  const where = serverWords(server);
  const own = desiredTuning(plan, server) ?? {};
  const values = Object.entries(found.values) as [HostKey, string][];
  const outcome = tuningOutcome(facts, plan.app.name, { ...own, ...found.values });
  const changes = values.map(([key]) => outcome.changes.find((change) => change.key === key));
  const set = values.filter(([, value], i) => {
    const change = changes[i];
    return change?.outcome === "set" && change.want === value;
  });
  // The first one is what the evidence is about; the second only goes with it.
  const [first] = changes;
  if (first === undefined) return nothing;
  const { key, live: now, want, other } = first;
  if (first.outcome === "clash") {
    const not = `${key} on ${where} would help "${plan.app.name}" at ${want}, and "${other?.app}" on the same server asks for ${other?.value} in its plan; the server has one value for both. Agree on one, or take it out of that plan.`;
    return { proposals: [], notProposed: [not] };
  }
  if (first.outcome === "owner") {
    const not = `${key} on ${where} is ${now}, which OpsCrew did not set, so it is yours and stays; ${want} would help "${plan.app.name}".`;
    return { proposals: [], notProposed: [not] };
  }
  // In effect already (another app may ask for it too), or the server doesn't have it.
  if (set[0]?.[0] !== key) return nothing;
  // The user chose another value in the plan.
  const chosen = own[key];
  if (HOST_TUNING[key].rule === "exactly" && chosen !== undefined && chosen !== want) {
    return nothing;
  }
  const on = server === APP_SERVER ? {} : { server };
  return {
    proposals: [
      {
        id: `reliability.${server}.tuning-${row.id}`,
        category: "reliability",
        urgency: row.urgency ?? "when-convenient",
        server,
        title: `Tune ${where}: ${listText(
          set.map(([key, value]) => `${key} from ${facts.live[key]} to ${value}`),
        )}`,
        reasons: [
          { basis: at, ...found.why },
          ...explained(row),
          {
            text: "It is the whole server's, so everything on it gets it. OpsCrew keeps the value from before and puts it back when you take the setting out of the plan",
            basis: PLAN,
          },
        ],
        apply: {
          kind: "plan",
          change: {
            kind: "tuning",
            entries: set.map(([key, value]) => entryOf(key, value, on)),
          },
        },
      },
    ],
    notProposed: [],
  };
}

/** What a container of the app needs, which the next deploy gives to it alone. */
function containerRows(place: Place): Advice {
  const { plan, server, look, at } = place;
  const advice: Advice = { proposals: [], notProposed: [] };
  const tunable = new Set(tunableServices(plan));
  const mine = look.containers.filter(
    ({ project, service }) =>
      project === plan.app.name && service !== undefined && tunable.has(service),
  );
  for (const service of new Set(mine.map((container) => container.service as string))) {
    const copies = mine.filter((container) => container.service === service);
    /** The copy with the most of it. */
    const worst = (of: (container: TuningLookContainer) => number) =>
      [...copies].sort((a, b) => of(b) - of(a))[0] as TuningLookContainer;
    const add = (
      id: string,
      urgency: Proposal["urgency"],
      title: string,
      why: Omit<Reason, "basis">,
      row: Pick<Row, "does" | "risk" | "source" | "ours">,
      values: [TuningEntry["setting"], string][],
    ) =>
      advice.proposals.push({
        id: `reliability.${server}.tuning-${service}-${id}`,
        category: "reliability",
        urgency,
        server,
        title: `Tune the container of ${service}: ${title}`,
        reasons: [
          { ...why, basis: at },
          ...explained(row),
          {
            text: "It is that container's alone, and the next deploy gives it",
            basis: PLAN,
          },
        ],
        apply: {
          kind: "plan",
          change: {
            kind: "tuning",
            entries: values.map(([setting, value]) => entryOf(setting, value, { service })),
          },
        },
      });

    const refusing = worst((container) => container.counts?.listenOverflows ?? 0);
    const refused = refusing.counts?.listenOverflows ?? 0;
    if (refused > 0 && refusing.limits !== undefined) {
      const { somaxconn, synBacklog } = refusing.limits;
      const short = shortQueue(refusing.limits, `The container of ${service}`);
      if (short !== undefined) advice.notProposed.push(short);
      else if (somaxconn < 65_535) {
        const [accepted, opened] = [somaxconn, synBacklog].map((now) =>
          String(Math.min(now * 2, 65_535)),
        ) as [string, string];
        add(
          "connection-queue",
          "when-convenient",
          `net.core.somaxconn from ${somaxconn} to ${accepted} and net.ipv4.tcp_max_syn_backlog from ${synBacklog} to ${opened}`,
          {
            text: "In the seconds OpsCrew watched, connections to it were refused because its queue was full",
            figure: `${refused} refused`,
          },
          {
            does: "More connections can then wait until the program accepts them",
            risk: "Each waiting connection takes a little memory, and a program that is too slow only answers later",
            source: SYSCTL_IP,
            ours: "The counter is the kernel's; twice the value is OpsCrew's own choice",
          },
          [
            ["net.core.somaxconn", accepted],
            ["net.ipv4.tcp_max_syn_backlog", opened],
          ],
        );
      }
    }

    const portShare = ({ limits }: TuningLookContainer) =>
      limits === undefined ? 0 : limits.ports.used / (limits.ports.high - limits.ports.low + 1);
    const calling = worst(portShare);
    const ports = calling.limits?.ports;
    if (
      ports !== undefined &&
      portShare(calling) > THRESHOLDS.limitNear &&
      ports.high - ports.low < WIDE_PORTS.high - WIDE_PORTS.low
    ) {
      const wide = `${WIDE_PORTS.low} ${WIDE_PORTS.high}`;
      add(
        "outgoing-ports",
        "soon",
        `net.ipv4.ip_local_port_range from ${ports.low} ${ports.high} to ${wide}`,
        {
          text: "Its outgoing connections use more than three quarters of the ports it has for them; without a free one, a new connection fails",
          figure: `${ports.used} of ${ports.high - ports.low + 1}`,
        },
        {
          does: "The container then has nearly twice as many ports for outgoing connections; the ports the app itself listens on are kept out",
          risk: "A program in the container that opens a port of its own in that range can find it taken",
          source: SYSCTL_IP,
          ours: "The range is OpsCrew's own choice",
        },
        [["net.ipv4.ip_local_port_range", wide]],
      );
    }

    const fileShare = ({ files }: TuningLookContainer) =>
      files === undefined ? 0 : files.used / files.limit;
    const full = worst(fileShare);
    if (full.files !== undefined && fileShare(full) > THRESHOLDS.limitNear) {
      const { used, limit } = full.files;
      const value = String(Math.min(Math.max(limit * 2, 1024), 1_048_576));
      if (Number(value) > limit) {
        add(
          "open-files",
          "soon",
          `open files from ${limit} to ${value}`,
          {
            text: "A program in it has more than three quarters of the files and connections open that it may have; at the limit, a new one fails",
            figure: `${used} of ${limit}`,
          },
          {
            does: "Each program in the container may then have more files and connections open at once",
            risk: "One that never closes them reaches the limit later instead of sooner, and takes more memory until then",
            source: "https://docs.docker.com/reference/compose-file/services/#ulimits",
            ours: "Twice the value is OpsCrew's own choice",
          },
          [["open-files", value]],
        );
      }
    }
  }
  return advice;
}

/** What the servers and containers of the app need, and what they need but can't be given. */
export function tuningAdvice(readings: Readings): Advice {
  const advice: Advice = { proposals: [], notProposed: [] };
  const { plan } = readings;
  for (const [server, { facts, look }] of Object.entries(readings.tuning ?? {})) {
    // Another app of OpsCrew's on the server speaks for its own containers.
    const others = new Set(look.apps.filter((app) => app !== plan.app.name));
    const place: Place = {
      plan,
      server,
      facts,
      look,
      report: readings.benchmarks?.[server],
      at: { kind: "one-reading", at: readings.at },
      networks: [
        look.host.counts,
        ...look.containers
          .filter(({ project }) => project === undefined || !others.has(project))
          .flatMap(({ counts }) => counts ?? []),
      ],
    };
    const newer = tuningNewer(facts);
    if (newer !== undefined) advice.notProposed.push(`${newer.message} ${newer.hint}`);
    for (const found of [
      ...(newer === undefined ? SERVER_ROWS.map((row) => serverRow(place, row)) : []),
      containerRows(place),
    ]) {
      advice.proposals.push(...found.proposals);
      advice.notProposed.push(...found.notProposed);
    }
  }
  return advice;
}
