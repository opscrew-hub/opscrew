/**
 * A benchmark's two files (feature 106, FR-10609, FR-10610, FR-10620): the plan and the report, for
 * people's scripts and the hosted dashboard; `specs/106-benchmarks/contracts/commands.md` is their
 * contract. Neither holds an address, a domain, a container's name, a path or a secret. The report
 * is made from the run's own log, so any computer can make it.
 */
import {
  BENCHMARK_STOPS,
  type BenchmarkEvent,
  type BenchmarkPlan,
  BenchmarkPlanSchema,
  type BenchmarkRemoval,
  BenchmarkRunIdSchema,
  type BenchmarkTest,
  benchmarkPlanHash,
  busyStealPercent,
} from "@opscrew/connector-ssh-host";
import { canonicalJson, isUserFacingError, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { figuresOf } from "./figures";
import { meaningOf, verdictOf } from "./meaning";
import { BENCHMARK_UNITS } from "./services";
import {
  type BenchmarkFactsNow,
  LEFT_OUT_CODES,
  type LeftOut,
  type TestChoice,
  testTitle,
} from "./tests";

export const BENCHMARK_FILE_VERSION = 1;

const TimeSchema = z.iso.datetime();
const IdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);
const Whole = z.number().int().nonnegative();

const SkippedSchema = z.object({
  /** The test's id, the same in every plan and report. */
  id: IdSchema,
  title: z.string(),
  code: z.enum(LEFT_OUT_CODES),
  message: z.string(),
});
export type SkippedTest = z.infer<typeof SkippedSchema>;

/** What both files say of themselves and of the server. */
const COMMON = {
  schemaVersion: z.literal(BENCHMARK_FILE_VERSION),
  cliVersion: z.string(),
  runId: BenchmarkRunIdSchema,
  /** The app and the environment the command was for; no app for a server measured before one. */
  app: z.string().nullable(),
  environment: z.string(),
  /** The same for every app on the server; `null` when the server has no id of its own. */
  serverId: z.string().nullable(),
  /** The server's name in the app's plan: `app`, or an extra server's. */
  server: z.string(),
  hardware: z.object({
    cpu: z.string(),
    cores: z.number().int().positive(),
    memoryMb: Whole,
    arch: z.enum(["amd64", "arm64"]),
    virtualization: z.string(),
  }),
};

export const BenchmarkPlanFileSchema = z.object({
  kind: z.literal("opscrew-benchmark-plan"),
  ...COMMON,
  createdAt: TimeSchema,
  /** What `--approve` takes. It holds in a later run on another computer. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  tests: z.array(
    z.object({
      id: IdSchema,
      title: z.string(),
      seconds: Whole,
      memoryBytes: Whole,
      writesBytes: Whole,
      /** Only for the internet test: the most it moves at 1 Gbit/s. */
      trafficBytes: Whole.optional(),
    }),
  ),
  totalSeconds: Whole,
  /** The run stops itself after this long, whatever it does. */
  maxSeconds: Whole,
  writesBytes: Whole,
  /** What this server can't be tested for. */
  skipped: z.array(SkippedSchema),
  /** Tests of the plan that wouldn't fit in what is free at this moment. */
  skippedNow: z.array(SkippedSchema),
  /** Everything that gets slower meanwhile; the environment only of the command's own app. */
  affectedApps: z.array(z.object({ app: z.string(), environment: z.string().nullable() })),
  /** How long the finished report waits on the server to be fetched. */
  reportWaitsSeconds: Whole,
  /** An earlier benchmark was cut off there; this one removes what it left. */
  leftovers: z.boolean(),
  /** Absent unless the internet test was asked for. */
  internet: z
    .object({ provider: z.string(), privacyPolicy: z.url(), consent: z.string() })
    .optional(),
});
export type BenchmarkPlanFile = z.infer<typeof BenchmarkPlanFileSchema>;

export const FigureSchema = z.object({
  /** `<test>.<figure>`, the same in every report. */
  id: z.string(),
  test: IdSchema,
  title: z.string(),
  /** The middle one of the runs. */
  value: z.number(),
  unit: z.enum(BENCHMARK_UNITS),
  higherIsBetter: z.boolean(),
  low: z.number(),
  high: z.number(),
  runs: z.number().int().positive(),
  meaning: z.string(),
  /** `null` where no official source gives a limit. */
  verdict: z.object({ good: z.boolean(), limit: z.string(), source: z.url() }).nullable(),
  /** Two figures mean the same only when this is equal. */
  comparableWith: z.string(),
  /** The same figure in the last report of this server that can be compared. */
  previous: z.object({ value: z.number(), at: TimeSchema }).optional(),
});
export type BenchmarkFigure = z.infer<typeof FigureSchema>;

/** Why a run did not complete: the runner's own words, and what only the reader can know. */
export const OUTCOME_CODES = [...BENCHMARK_STOPS, "nothing-measured", "log-lost"] as const;
export type OutcomeCode = (typeof OUTCOME_CODES)[number];

export const BenchmarkReportSchema = z.object({
  kind: z.literal("opscrew-benchmark-report"),
  ...COMMON,
  planHash: z.string().regex(/^[0-9a-f]{64}$/),
  startedAt: TimeSchema,
  endedAt: TimeSchema,
  outcome: z.enum(["completed", "stopped", "failed"]),
  /** `null` when it completed. */
  reason: z.object({ code: z.enum(OUTCOME_CODES), message: z.string() }).nullable(),
  figures: z.array(FigureSchema),
  skipped: z.array(SkippedSchema),
  /**
   * What the host gave to others of the CPU time the CPU tests asked for, while they were at work;
   * `null` when it isn't known.
   */
  stealPercent: z.number().min(0).max(100).nullable(),
  /** UDP packets the server dropped during the run. */
  udpErrors: Whole.nullable(),
  /** Whether the internet speed was measured, in a sentence too. */
  internet: z.object({ measured: z.boolean(), message: z.string() }),
  cleanup: z.object({
    /** The server has nothing of the run any more. */
    complete: z.boolean(),
    left: z.array(z.enum(["files", "containers", "the run itself"])),
  }),
});
export type BenchmarkReport = z.infer<typeof BenchmarkReportSchema>;

const skippedOf = ({ id, title, code, why }: LeftOut): SkippedTest => ({
  id,
  title,
  code,
  message: why,
});

const serverOf = ({ app, environment, server }: BenchmarkPlan) => ({
  app,
  environment,
  serverId: server.id,
  server: server.name,
  hardware: {
    cpu: server.model,
    cores: server.cores,
    memoryMb: server.memoryMb,
    arch: server.arch,
    virtualization: server.virtualization,
  },
});

const MB = 1024 ** 2;

/** The plan as a file. */
export function planFileOf(
  { plan, leftOut, now }: TestChoice,
  o: BenchmarkFactsNow & { runId: string; cliVersion: string; createdAt: Date },
): BenchmarkPlanFile {
  const internet = plan.tests.find((test) => test.kind === "internet");
  return BenchmarkPlanFileSchema.parse({
    kind: "opscrew-benchmark-plan",
    schemaVersion: BENCHMARK_FILE_VERSION,
    cliVersion: o.cliVersion,
    runId: o.runId,
    createdAt: o.createdAt.toISOString(),
    hash: benchmarkPlanHash(plan),
    ...serverOf(plan),
    tests: plan.tests.map((test) => ({
      id: test.id,
      title: testTitle(test),
      seconds: test.seconds,
      memoryBytes: test.memoryMb * MB,
      writesBytes: test.writesMb * MB,
      ...(test.kind === "internet" ? { trafficBytes: test.trafficMb * 1e6 } : {}),
    })),
    totalSeconds: plan.totalSeconds,
    maxSeconds: plan.maxSeconds,
    writesBytes: plan.tests.reduce((sum, test) => sum + test.writesMb, 0) * MB,
    skipped: leftOut.map(skippedOf),
    skippedNow: now.map(skippedOf),
    affectedApps: plan.slower.map((app) => ({
      app,
      environment: app === plan.app ? plan.environment : null,
    })),
    reportWaitsSeconds: o.reportWaitsSeconds,
    leftovers: o.leftovers,
    ...(internet === undefined
      ? {}
      : {
          internet: {
            provider: internet.provider,
            privacyPolicy: internet.privacyPolicy,
            consent: internet.consent,
          },
        }),
  });
}

/** What the run keeps in its own log, for a report made by any computer. */
export const RunNoteSchema = z.object({
  plan: BenchmarkPlanSchema,
  skipped: z.array(SkippedSchema),
});

export const noteOf = ({ plan, leftOut }: TestChoice): string =>
  JSON.stringify({ plan, skipped: leftOut.map(skippedOf) });

/** An image without its digest: a new build of the same version still measures the same. */
const tagOf = (image: string): string => image.replace(/@sha256:[0-9a-f]{64}$/, "");

/** Equal for two runs of `test` that measure the same: the same settings, tools and versions. */
function comparableKey(test: BenchmarkTest, plan: BenchmarkPlan): string {
  // What it needs and how long it may take doesn't change what a figure means.
  const { seconds: _seconds, memoryMb: _memory, writesMb: _writes, ...what } = test;
  const settings: unknown =
    what.kind === "service"
      ? {
          ...what,
          id: undefined,
          server: { ...what.server, image: tagOf(what.server.image), hostname: undefined },
          steps: what.steps.map((step) => ({
            ...step,
            in: typeof step.in === "object" ? tagOf(step.in.image) : step.in,
            // The name the service has in the app's plan isn't part of the measurement.
            script: step.script.replaceAll(what.server.hostname, "@service"),
          })),
        }
      : what.kind === "internet"
        ? { client: what.client, provider: what.provider }
        : what;
  const tools = {
    image: tagOf(plan.tools.image),
    downloads: plan.tools.downloads.map(({ name, version }) => `${name} ${version}`),
  };
  return sha256Hex(canonicalJson(JSON.parse(JSON.stringify({ settings, tools })))).slice(0, 16);
}

const STOP_WORDS: Record<OutcomeCode, string> = {
  memory: "The server's free memory fell below 200 MB, so OpsCrew stopped the benchmark.",
  pressure:
    "Programs on the server waited for memory for several seconds, so OpsCrew stopped the benchmark.",
  killed:
    "The kernel ended a program on the server for lack of memory, so OpsCrew stopped the benchmark.",
  disk: "The server's free disk fell below 2 GB, so OpsCrew stopped the benchmark.",
  app: "A container on the server that was healthy stopped answering, so OpsCrew stopped the benchmark.",
  asked: "The benchmark was stopped before it was through.",
  folder: "OpsCrew could not make the benchmark's folder on the server.",
  ids: "OpsCrew could not note the benchmark's id on the server, so it measured nothing: the server may have no room for files in its memory.",
  time: "The benchmark took far longer than planned, so the server stopped it.",
  interrupted: "The benchmark was cut off on the server, as by a restart or a killed process.",
  "nothing-measured": "None of the tests gave a figure.",
  "log-lost":
    "The benchmark's report is no longer on the server, as after a restart, so only what was read before is known.",
};
/** Why the run ended, in a sentence; `app` is whose answer stopped. */
const stopWords = (code: OutcomeCode, app: string | undefined): string =>
  code === "app" && app !== undefined
    ? `The app ${app} on the server was healthy and stopped answering, so OpsCrew stopped the benchmark.`
    : STOP_WORDS[code];
const FAILED: ReadonlySet<OutcomeCode> = new Set([
  "folder",
  "ids",
  "interrupted",
  "nothing-measured",
  "log-lost",
]);

const SKIP_WORDS = {
  memory: { code: "memory", why: "Too little of the server's memory was free when its turn came." },
  disk: { code: "disk", why: "Too little of the server's disk was free when its turn came." },
  tool: { code: "not-brought", why: "Its tool could not be brought to the server." },
  image: { code: "not-brought", why: "Its container image could not be brought to the server." },
  container: { code: "not-running", why: "What it measures doesn't run on the server." },
} as const;

/** What a load ends with when its own container reached its memory limit. */
const OWN_LIMIT = 137;

/** The first lines of `/proc/stat` from before and after each CPU test that came to its end. */
function cpuReadings(
  events: readonly BenchmarkEvent[],
  plan: BenchmarkPlan,
): [first: string, last: string][] {
  const cpu = new Set(plan.tests.flatMap((test) => (test.kind === "cpu" ? [test.id] : [])));
  const pairs: [string, string][] = [];
  let lines: string[] | undefined;
  for (const event of events) {
    if (event.event === "begin") lines = cpu.has(event.test) ? [] : undefined;
    if (event.event === "steal") lines?.push(event.line);
    if (event.event === "end") {
      const [first, last] = lines ?? [];
      if (first !== undefined && last !== undefined) pairs.push([first, last]);
      lines = undefined;
    }
  }
  return pairs;
}

const round = (value: number): number => Number(value.toPrecision(5));

/** What {@link reportOf} adds to a report, for the terminal only: the tools' own words. */
export interface ReportOf {
  report: BenchmarkReport;
  /** Why a load failed, as its tool said it. It may name files and is in no file. */
  details: string[];
}

/** The plan and the tests left out of it that the run's log keeps. */
export function noteIn(
  events: readonly BenchmarkEvent[],
): z.infer<typeof RunNoteSchema> | undefined {
  const note = events.find((event) => event.event === "note");
  if (note?.event !== "note") return undefined;
  try {
    return RunNoteSchema.parse(JSON.parse(note.text));
  } catch {
    return undefined;
  }
}

/** The report of a run from its log's events. */
export function reportOf(
  events: readonly BenchmarkEvent[],
  o: {
    runId: string;
    cliVersion: string;
    plan: BenchmarkPlan;
    skipped: readonly SkippedTest[];
    removal: Pick<BenchmarkRemoval, "clean" | "left">;
    now: Date;
    /** The log was no longer there before its last line was read. */
    lost?: boolean;
    /** Earlier reports of the user's. */
    previous?: readonly BenchmarkReport[];
  },
): ReportOf {
  const { plan } = o;
  const details: string[] = [];
  const skipped = new Map(o.skipped.map((test) => [test.id, test]));
  const titles = new Map(plan.tests.map((test) => [test.id, testTitle(test)]));
  const skip = (id: string, code: SkippedTest["code"], message: string): void => {
    if (skipped.has(id)) return;
    skipped.set(id, { id, title: titles.get(id) ?? id, code, message });
  };

  const readings = new Map<string, number[]>();
  const spent = new Set<string>();
  for (const event of events) {
    if (event.event === "skipped" && titles.has(event.test)) {
      const { code, why } = SKIP_WORDS[event.why];
      skip(event.test, code, why);
    }
    if (event.event === "failed" && titles.has(event.test)) {
      details.push(`${titles.get(event.test)}: ${event.error.trim()}`);
      if (event.code === OWN_LIMIT) spent.add(event.test);
    }
    if (event.event !== "result") continue;
    const test = plan.tests.find((one) => one.id === event.test);
    const read = test === undefined ? undefined : figuresOf(test).read[event.step];
    if (read === undefined) continue;
    try {
      for (const { figure, value } of read(event.output)) {
        const id = `${event.test}.${figure}`;
        readings.set(id, [...(readings.get(id) ?? []), value]);
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      details.push(`${titles.get(event.test)}: ${error.message}`);
    }
  }
  const middle = (values: readonly number[]): number =>
    [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;
  const values = new Map([...readings].map(([id, list]) => [id, middle(list)]));

  const earlier = (o.previous ?? [])
    .filter(({ runId, serverId }) => runId !== o.runId && serverId === plan.server.id)
    .filter(({ serverId }) => serverId !== null)
    .sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  const figures = plan.tests.flatMap((test): BenchmarkFigure[] => {
    const comparableWith = comparableKey(test, plan);
    return Object.entries(figuresOf(test).figures).flatMap(([figure, words]) => {
      const id = `${test.id}.${figure}`;
      const list = readings.get(id);
      const value = values.get(id);
      if (list === undefined || value === undefined) return [];
      const last = earlier.flatMap((report) => {
        const same = report.figures.find(
          (one) => one.id === id && one.comparableWith === comparableWith,
        );
        return same === undefined ? [] : [{ value: same.value, at: report.endedAt }];
      })[0];
      return [
        {
          id,
          test: test.id,
          title: `${testTitle(test)}: ${words.label}`,
          value: round(value),
          unit: words.unit,
          higherIsBetter: words.better === "higher",
          low: round(Math.min(...list)),
          high: round(Math.max(...list)),
          runs: list.length,
          meaning: meaningOf(test, figure, value, values),
          verdict: verdictOf(test, figure, value),
          comparableWith,
          ...(last === undefined ? {} : { previous: last }),
        },
      ];
    });
  });

  const measured = new Set(figures.map((figure) => figure.test));
  const ended = new Set(events.flatMap((event) => (event.event === "end" ? [event.test] : [])));
  for (const test of plan.tests) {
    if (measured.has(test.id)) continue;
    if (spent.has(test.id)) {
      skip(test.id, "failed", "Its throwaway container reached its own memory limit.");
    } else if (ended.has(test.id)) {
      skip(test.id, "failed", "Its load ended with an error or gave no figure.");
    } else skip(test.id, "not-reached", "The benchmark ended before its turn.");
  }

  const stopped = events.findLast((event) => event.event === "stopped");
  const finished = events.some((event) => event.event === "measured");
  const code: OutcomeCode | undefined =
    stopped?.why ??
    (o.lost === true && !finished
      ? "log-lost"
      : !finished
        ? "interrupted"
        : figures.length === 0
          ? "nothing-measured"
          : undefined);
  const steal = busyStealPercent(cpuReadings(events, plan));
  const udp = events.flatMap((event) => (event.event === "udp" ? [event.errors] : []));
  const times = events.map((event) => event.at * 1000);
  const internet = plan.tests.some((test) => test.kind === "internet");
  const report = BenchmarkReportSchema.parse({
    kind: "opscrew-benchmark-report",
    schemaVersion: BENCHMARK_FILE_VERSION,
    cliVersion: o.cliVersion,
    runId: o.runId,
    planHash: benchmarkPlanHash(plan),
    ...serverOf(plan),
    startedAt: new Date(times[0] ?? o.now.getTime()).toISOString(),
    endedAt: new Date(times.at(-1) ?? o.now.getTime()).toISOString(),
    outcome: code === undefined ? "completed" : FAILED.has(code) ? "failed" : "stopped",
    reason: code === undefined ? null : { code, message: stopWords(code, stopped?.app) },
    figures,
    skipped: [...skipped.values()],
    stealPercent: steal === undefined ? null : round(steal),
    udpErrors: udp.length < 2 ? null : Math.max(0, (udp.at(-1) ?? 0) - (udp[0] ?? 0)),
    internet: {
      measured: measured.has("internet"),
      message: measured.has("internet")
        ? "The internet speed was measured by M-Lab, which publishes the result."
        : internet
          ? "The internet speed was asked for, but it could not be measured."
          : "The internet speed wasn't measured: M-Lab publishes each result, so OpsCrew measures it only when you ask for it.",
    },
    cleanup: { complete: o.removal.clean, left: o.removal.left },
  });
  return { report, details };
}

/**
 * A report file the user names (`--previous`, `advise`).
 * @throws OpsCrewError `INVALID_INPUT` for anything else.
 */
export function parseReport(text: string): BenchmarkReport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const parsed = BenchmarkReportSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new OpsCrewError("INVALID_INPUT", "This file is no benchmark report of OpsCrew's.", {
    hint: "Give the file that `opscrew benchmark --json` printed at the end of a run.",
  });
}
