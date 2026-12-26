/**
 * The numbers of each test (feature 106, FR-10609): how its tool's output is read, and what each
 * figure is called. The services have their own table (`./services`).
 */
import type { BenchmarkTest } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { SelfHostedServiceKindSchema } from "@opscrew/plan-schema";
import { z } from "zod";
import {
  type FigureWords,
  jsonIn,
  numberIn,
  type Reading,
  readOha,
  SERVICE_BENCHMARKS,
} from "./services";

/** What a test measures: its steps' readers, and its figures in the report's order. */
export interface TestFigures {
  read: Readonly<Record<string, (output: string) => Reading[]>>;
  figures: Readonly<Record<string, FigureWords>>;
}

const words = (label: string, unit: FigureWords["unit"], better: FigureWords["better"]) => ({
  label,
  unit,
  better,
});

const MIB = 1024 ** 2 / 1e6;

const CPU: TestFigures = {
  read: {
    run: (output) => [
      { figure: "rate", value: numberIn(output, /events per second:\s+([\d.]+)/, "rate") },
    ],
  },
  figures: { rate: words("Rounds of a fixed calculation", "per second", "higher") },
};

const MEMORY_STEPS = ["one", "all"].flatMap((threads) =>
  (["seq", "rnd"] as const).flatMap((mode) =>
    (["read", "write"] as const).map((operation) => ({
      id: `${mode}-${operation}-${threads}`,
      label: `${operation === "read" ? "Reading" : "Writing"} ${mode === "seq" ? "in order" : "at random places"}, ${threads === "one" ? "one core" : "all cores"}`,
    })),
  ),
);
const MEMORY: TestFigures = {
  read: Object.fromEntries(
    MEMORY_STEPS.map(({ id }) => [
      id,
      (output: string) => [
        {
          figure: id,
          value: numberIn(output, /transferred \(([\d.]+) MiB\/sec\)/, "speed") * MIB,
        },
      ],
    ]),
  ),
  figures: Object.fromEntries(
    MEMORY_STEPS.map(({ id, label }) => [id, words(label, "MB/s", "higher")]),
  ),
};

const FioSideSchema = z.object({
  bw_bytes: z.number().nonnegative(),
  iops: z.number().nonnegative(),
  clat_ns: z.object({ percentile: z.record(z.string(), z.number()).optional() }),
});
const FioSchema = z.object({
  jobs: z
    .array(
      z.object({
        error: z.number(),
        read: FioSideSchema,
        write: FioSideSchema,
        sync: z
          .object({ lat_ns: z.object({ percentile: z.record(z.string(), z.number()).optional() }) })
          .optional(),
      }),
    )
    .min(1),
});

/** One side of `fio`'s only job, and the delay below which 99 in 100 of its calls stayed, in ms. */
function fio(output: string, side: "read" | "write") {
  const job = jsonIn(output, FioSchema, "disk figures").jobs[0];
  const slowest = (percentile: Record<string, number> | undefined): number => {
    const value = percentile?.["99.000000"];
    if (value === undefined) throw unread("delay of the disk");
    return value / 1e6;
  };
  if (job === undefined || job.error !== 0 || job[side].iops === 0) throw unread("disk figures");
  return {
    megabytes: job[side].bw_bytes / 1e6,
    rate: job[side].iops,
    p99: () => slowest(job[side].clat_ns.percentile),
    syncP99: () => slowest(job.sync?.lat_ns.percentile),
  };
}

const unread = (what: string): OpsCrewError =>
  new OpsCrewError(
    "INVALID_INPUT",
    `The benchmark's tool printed no ${what} that OpsCrew can read.`,
    {
      hint: "Run the benchmark again; if it stays, report it as a bug with the test's name.",
    },
  );

const DISK: TestFigures = {
  read: {
    fill: (output) => [{ figure: "write", value: fio(output, "write").megabytes }],
    "random-read": (output) => {
      const { rate, p99 } = fio(output, "read");
      return [
        { figure: "random-read", value: rate },
        { figure: "random-read-p99", value: p99() },
      ];
    },
    "random-write": (output) => [{ figure: "random-write", value: fio(output, "write").rate }],
    "synced-write": (output) => {
      const { rate, syncP99 } = fio(output, "write");
      return [
        { figure: "synced-write", value: rate },
        { figure: "synced-write-p99", value: syncP99() },
      ];
    },
  },
  figures: {
    write: words("Writing one large file", "MB/s", "higher"),
    "random-read": words("Reads of 4 KB at random places", "per second", "higher"),
    "random-read-p99": words("Slowest 1 in 100 reads of 4 KB", "ms", "lower"),
    "random-write": words("Writes of 4 KB at random places", "per second", "higher"),
    "synced-write": words(
      "Writes that wait until the disk has them for good",
      "per second",
      "higher",
    ),
    "synced-write-p99": words("Slowest 1 in 100 writes that wait for the disk", "ms", "lower"),
  },
};

const TLS: TestFigures = {
  read: {
    sign: (output) => {
      // A handshake is one signature with the certificate's key and two X25519 operations: the
      // server makes its own key pair, then the shared key.
      const signs = numberIn(output, /^\+F4:\d+:\d+:([\d.]+):/m, "rate of signatures");
      const keys = numberIn(output, /^\+F5:\d+:\d+:([\d.]+):/m, "rate of key exchanges");
      if (signs === 0 || keys === 0) throw unread("rate of handshakes");
      return [{ figure: "handshakes", value: 1 / (1 / signs + 2 / keys) }];
    },
  },
  figures: {
    handshakes: words("New HTTPS connections one core can open", "per second", "higher"),
  },
};

const WAKE: TestFigures = {
  read: {
    run: (output) => {
      const { thread } = jsonIn(
        // After its JSON the tool can print a line of its own.
        output.slice(0, output.lastIndexOf("}") + 1),
        z.object({ thread: z.record(z.string(), z.object({ avg: z.number(), max: z.number() })) }),
        "delays",
      );
      const one = Object.values(thread)[0];
      if (one === undefined) throw unread("delays");
      return [
        { figure: "mean", value: one.avg },
        { figure: "worst", value: one.max },
      ];
    },
  },
  figures: {
    mean: words("How late a waiting program wakes, on average", "µs", "lower"),
    worst: words("The latest a waiting program woke", "µs", "lower"),
  },
};

const WEB: TestFigures = {
  read: {
    run: (output) => {
      const { p50, p99, good } = readOha(output);
      return [
        { figure: "p50", value: p50 },
        { figure: "p99", value: p99 },
        { figure: "failed", value: 100 - good },
      ];
    },
  },
  figures: {
    p50: words("Middle answer time of the health address", "ms", "lower"),
    p99: words("Slowest 1 in 100 answers", "ms", "lower"),
    failed: words("Answers that failed", "%", "lower"),
  },
};

const GameSchema = z.object({
  answers: z.number(),
  lost: z.number(),
  p50: z.number().nullable(),
  p99: z.number().nullable(),
});
const game = (when: "idle" | "busy") => (output: string) => {
  const { answers, lost, p50, p99 } = jsonIn(output, GameSchema, "answers of the game");
  if (p50 === null || p99 === null) {
    throw new OpsCrewError("INVALID_INPUT", "The game answered none of its status queries.", {
      hint: "Check that the game runs, then run the benchmark again.",
    });
  }
  return [
    { figure: `${when}-p50`, value: p50 },
    { figure: `${when}-p99`, value: p99 },
    { figure: `${when}-lost`, value: (lost / (answers + lost)) * 100 },
  ];
};
const GAME: TestFigures = {
  read: { idle: game("idle"), busy: game("busy") },
  figures: {
    "idle-p50": words("Middle time of a status answer", "ms", "lower"),
    "idle-p99": words("Slowest 1 in 100 answers", "ms", "lower"),
    "idle-lost": words("Queries without an answer", "%", "lower"),
    "busy-p50": words("Middle time while another core is busy", "ms", "lower"),
    "busy-p99": words("Slowest 1 in 100 while another core is busy", "ms", "lower"),
    "busy-lost": words("Queries without an answer while another core is busy", "%", "lower"),
  },
};

const TimedSchema = z.object({ rate: z.number(), p50: z.number(), p99: z.number() });
const SQLITE: TestFigures = {
  read: {
    run: (output) => {
      const { read, write } = jsonIn(
        output,
        z.object({ read: TimedSchema, write: TimedSchema }),
        "SQLite figures",
      );
      return [
        { figure: "read.rate", value: read.rate },
        { figure: "read.p99", value: read.p99 },
        { figure: "write.rate", value: write.rate },
        { figure: "write.p99", value: write.p99 },
      ];
    },
  },
  figures: {
    "read.rate": words("Reads by one program", "per second", "higher"),
    "read.p99": words("Slowest 1 in 100 reads", "ms", "lower"),
    "write.rate": words("Transactions kept for good, by one program", "per second", "higher"),
    "write.p99": words("Slowest 1 in 100 transactions", "ms", "lower"),
  },
};

const WaySchema = z.object({
  mbps: z.number().nonnegative(),
  minRttMs: z.number().nonnegative().optional(),
  sentBytes: z.number().nonnegative().optional(),
  resentBytes: z.number().nonnegative().optional(),
});
const INTERNET: TestFigures = {
  read: {
    run: (output) => {
      const { download, upload } = jsonIn(
        output,
        z.object({ download: WaySchema.optional(), upload: WaySchema.optional() }),
        "internet figures",
      );
      if (download === undefined && upload === undefined) throw unread("internet speed");
      const { sentBytes, resentBytes } = download ?? {};
      return [
        ...(download === undefined ? [] : [{ figure: "download", value: download.mbps }]),
        ...(upload === undefined ? [] : [{ figure: "upload", value: upload.mbps }]),
        ...(download?.minRttMs === undefined
          ? []
          : [{ figure: "delay", value: download.minRttMs }]),
        ...(sentBytes === undefined || resentBytes === undefined || sentBytes === 0
          ? []
          : [{ figure: "resent", value: (resentBytes / sentBytes) * 100 }]),
      ];
    },
  },
  figures: {
    download: words("Download", "Mbit/s", "higher"),
    upload: words("Upload", "Mbit/s", "higher"),
    delay: words("Delay to M-Lab's nearest server", "ms", "lower"),
    resent: words("Data that had to be sent again on the way down", "%", "lower"),
  },
};

const FIGURES: Readonly<Record<Exclude<BenchmarkTest["kind"], "service">, TestFigures>> = {
  cpu: CPU,
  memory: MEMORY,
  disk: DISK,
  tls: TLS,
  wake: WAKE,
  web: WEB,
  game: GAME,
  sqlite: SQLITE,
  internet: INTERNET,
};

/** How `test`'s output is read, and its figures' names. */
export function figuresOf(test: Pick<BenchmarkTest, "kind"> & { service?: string }): TestFigures {
  if (test.kind !== "service") return FIGURES[test.kind];
  return SERVICE_BENCHMARKS[SelfHostedServiceKindSchema.parse(test.service)];
}
