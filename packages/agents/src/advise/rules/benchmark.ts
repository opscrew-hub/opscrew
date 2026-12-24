/**
 * What a benchmark of the last year showed (feature 106, FR-10611): a disk that keeps a database
 * waiting, CPU time the host takes away, and a game that misses its steps. No official source
 * gives a limit for these, so each threshold is OpsCrew's own, stated with the figure and in
 * docs/guide/benchmark.md.
 */
import { APP_SERVER, type DeployPlan, gameServerAgentOf, linuxGsmOf } from "@opscrew/plan-schema";
import { figureIn } from "../../benchmark/known";
import type { BenchmarkReport } from "../../benchmark/report";
import { serverWords } from "../../shared";
import { targetOf } from "../../shared/servers";
import { type Basis, type Proposal, type Readings, THRESHOLDS } from "../types";

/** The services that wait for the disk before they say a change is saved. */
const DATABASES: ReadonlySet<string> = new Set(["postgres", "mysql", "mariadb", "mongodb"]);

export function benchmarkRules(readings: Readings): Proposal[] {
  return [
    ...Object.entries(readings.benchmarks ?? {}).flatMap(([server, report]) => [
      ...slowDisk(readings.plan, server, report),
      ...stolenCpu(readings.plan, server, report),
      ...lateGame(readings.plan, server, report),
    ]),
    ...(readings.benchmarkLeftovers ?? []).map((server) => leftBehind(readings, server)),
  ];
}

/** A benchmark that was cut off, as by a power cut, before it removed what it brought. */
function leftBehind({ at, flags }: Readings, server: string): Proposal {
  const which = server === APP_SERVER ? "" : ` --server-name ${server}`;
  return {
    id: `upkeep.${server}.benchmark-left`,
    category: "upkeep",
    urgency: "when-convenient",
    server,
    title: `Remove what a benchmark left on ${serverWords(server)}`,
    reasons: [
      {
        text: "A benchmark was cut off there, as by a restart, before it removed its throwaway containers and files; they take space and do nothing",
        basis: { kind: "one-reading", at },
      },
    ],
    apply: { kind: "command", command: `opscrew benchmark --stop${which}${flags}` },
  };
}

const day = (report: BenchmarkReport): string => report.startedAt.slice(0, 10);
const basisOf = (report: BenchmarkReport): Basis => ({ kind: "one-reading", at: report.startedAt });

/** What to do about a server that is too slow, by who runs it. */
const elsewhere = (plan: DeployPlan, server: string, need: string, own: string): string =>
  targetOf(plan, server)?.provider === "own"
    ? `${own}, or move the app to a server ${need} with \`opscrew retarget\``
    : `Choose a server type ${need} in opscrew/plan.yaml, or another provider with \`opscrew retarget\`; measure the new server too`;

function slowDisk(plan: DeployPlan, server: string, report: BenchmarkReport): Proposal[] {
  const databases = plan.services.filter(
    (service) =>
      service.enabled && DATABASES.has(service.kind) && (service.server ?? APP_SERVER) === server,
  );
  const synced = figureIn(report, "disk.synced-write");
  if (databases.length === 0 || synced === undefined) return [];
  if (synced.value >= THRESHOLDS.syncedWrites) return [];
  const names = databases.map(({ name }) => name).join(", ");
  return [
    {
      id: `size.${server}.slow-disk`,
      category: "size",
      urgency: "when-convenient",
      server,
      title: `Give the database on ${serverWords(server)} a faster disk`,
      reasons: [
        {
          text: `The benchmark of ${day(report)} measured fewer than ${THRESHOLDS.syncedWrites} writes a second that wait until the disk has them for good, and ${names} waits like that for every change it saves`,
          figure: `${synced.value.toFixed(0)} per second`,
          basis: basisOf(report),
        },
      ],
      apply: {
        kind: "manual",
        text: elsewhere(
          plan,
          server,
          "with a faster disk (a local SSD instead of a hard disk or network storage)",
          "Put the server's data on a local SSD",
        ),
      },
    },
  ];
}

function stolenCpu(plan: DeployPlan, server: string, report: BenchmarkReport): Proposal[] {
  const { stealPercent: steal } = report;
  const one = figureIn(report, "cpu-one.rate");
  if (steal === null || one === undefined || one.value === 0) return [];
  // Below its own spread the run can't tell the host's share from chance.
  const spread = ((one.high - one.low) / one.value) * 100;
  if (steal <= Math.max(spread, THRESHOLDS.stealPercent)) return [];
  return [
    {
      id: `size.${server}.cpu-steal`,
      category: "size",
      urgency: "when-convenient",
      server,
      title: `Ask why the host of ${serverWords(server)} gives its CPU time to others`,
      reasons: [
        {
          text: `In the benchmark of ${day(report)} the host gave more of the CPU time the tests asked for to others than the runs differed among themselves, so the apps there get less than the server's size says`,
          figure: `${steal.toFixed(1)} %`,
          basis: basisOf(report),
        },
      ],
      apply: {
        kind: "manual",
        text: `Measure again at another time of day with \`opscrew benchmark\`. If the share stays high, ask the provider. ${elsewhere(
          plan,
          server,
          "with CPU cores of its own",
          "Give the virtual server cores of its own on its host",
        )}`,
      },
    },
  ];
}

function lateGame(plan: DeployPlan, server: string, report: BenchmarkReport): Proposal[] {
  if (server !== APP_SERVER) return [];
  const step = THRESHOLDS.gameStepMs;
  const wake = figureIn(report, "wake.worst");
  // Measured only while a game ran there.
  const idle = figureIn(report, "game.idle-p99");
  const game = idle ?? gameServerAgentOf(plan) ?? linuxGsmOf(plan);
  if (game === undefined) return [];
  const busy = figureIn(report, "game.busy-p99");
  const late = wake !== undefined && wake.value >= step * 1000;
  const slowed = idle !== undefined && busy !== undefined && busy.value - idle.value >= step;
  if (!late && !slowed) return [];
  const basis = basisOf(report);
  return [
    {
      id: `size.${server}.game-steps`,
      category: "size",
      urgency: "when-convenient",
      server,
      title: "Give the game a server that keeps its steps",
      reasons: [
        ...(late
          ? [
              {
                text: `In the benchmark of ${day(report)} the server woke a waiting program later than a whole step of a game with 20 steps a second (${step} ms), which players feel as a stutter`,
                figure: `${(wake.value / 1000).toFixed(0)} ms`,
                basis,
              },
            ]
          : []),
        ...(slowed
          ? [
              {
                text: `In the benchmark of ${day(report)} the game's slowest answers took a step (${step} ms) or more longer while another core was busy`,
                figure: `${busy.value.toFixed(0)} ms instead of ${idle.value.toFixed(0)} ms`,
                basis,
              },
            ]
          : []),
      ],
      apply: {
        kind: "manual",
        text: elsewhere(
          plan,
          server,
          "with CPU cores of its own",
          "Run less beside the game on this server",
        ),
      },
    },
  ];
}
