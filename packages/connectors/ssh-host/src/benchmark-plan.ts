/**
 * A benchmark's plan (feature 106, FR-10604): the server, every test with its duration and limits,
 * what it writes, the tools it brings and the apps that get slower meanwhile. It is approved by its
 * SHA-256 hash, and the script that runs on the server is made from it alone, so the hash covers
 * every command. The plan holds no reading that changes by the minute, such as the free memory: the
 * runner reads those again before each test, so an approval still holds in a later run on another
 * computer. The schema is the limit of what a run can do: an image is pinned by its digest, a
 * container gets no folder of the server but the run's own, and only a loopback address can be
 * called.
 */
import { canonicalJson, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { ServerIdSchema } from "./benchmark-look";
import { PINNED_IMAGE_RE } from "./privilege";
import { AppNameSchema, ServerNameSchema, ServiceNameSchema } from "./types";

const PinnedImageSchema = z.string().regex(PINNED_IMAGE_RE);
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
/** A test's or a step's name in the plan and in the results. */
const IdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
/** Text of one line, which Docker's env files and the runner's own files can hold. */
const LineSchema = z
  .string()
  .max(4096)
  .refine((text) => !/[\0\r\n]/.test(text), { message: "must be a single line" });
const ScriptSchema = z
  .string()
  .min(1)
  .max(16_384)
  .refine((text) => !text.includes("\0"));
/** A path in a container: never one with `..`, a colon or a comma, which Docker's `-v` splits at. */
const ContainerPathSchema = z.string().regex(/^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/);
const SecondsSchema = z.number().int().min(1).max(600);
const MegabytesSchema = z.number().int().min(0).max(1_048_576);

/** What every test says of itself. */
const COMMON = {
  id: IdSchema,
  /** About how long it takes, start and removal included. */
  seconds: SecondsSchema,
  /** The free memory it needs; the runner leaves it out when there is less by then. */
  memoryMb: MegabytesSchema,
  /** At most what it writes to the disk. */
  writesMb: MegabytesSchema,
};
/** How long one run of a measurement lasts, and how often it is made. */
const RUNS = {
  runSeconds: z.number().int().min(1).max(60),
  repeat: z.number().int().min(1).max(5),
};

/** The container of the app's own that a test joins the network of, by its Compose labels. */
const AppContainerSchema = z.strictObject({ project: AppNameSchema, service: ServiceNameSchema });

/** The one kind of address a web test can call. */
const LoopbackUrlSchema = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[A-Za-z0-9._~,=:@%/?+-]*$/);

/** The capabilities a service's own start may need: to own its files, to leave root, to end its setup. */
const CapabilitySchema = z.enum(["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"]);

/** A throwaway server of a service: the app's own image, version, settings and memory limit. */
const ServiceContainerSchema = z.strictObject({
  image: PinnedImageSchema,
  /** The name the service knows itself by, which leads to the container's own loopback. */
  hostname: ServiceNameSchema,
  entrypoint: z.array(z.string().max(16_384)).min(1).optional(),
  command: z.array(z.string().max(16_384)).min(1).optional(),
  /** Its environment; `@@<secret>@@` stands for one of the run's own random values. */
  environment: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]*$/), LineSchema),
  files: z.array(z.strictObject({ target: ContainerPathSchema, content: z.string().max(65_536) })),
  /** Its data folders, each a new empty folder of the run's. */
  dataDirs: z.array(ContainerPathSchema),
  /** True for an image that starts as its own user and must write to a new folder. */
  ownUser: z.boolean(),
  capabilities: z.array(CapabilitySchema),
  memoryMb: z.number().int().min(16),
  openFiles: z.number().int().positive().optional(),
});

/** One load on a service's throwaway server, or a step that prepares it. */
const ServiceStepSchema = z.strictObject({
  id: IdSchema,
  /** In the service's own container, or in one beside it that shares only its network. */
  in: z.union([
    z.literal("service"),
    z.literal("tools"),
    z.strictObject({ image: PinnedImageSchema }),
  ]),
  script: ScriptSchema,
  /** The step is stopped after this long. */
  limitSeconds: SecondsSchema,
  repeat: z.number().int().min(1).max(5),
  /** False for a step that only prepares: its output isn't a result, and its failure ends the test. */
  measures: z.boolean(),
  memoryMb: z.number().int().min(16),
});

export const BenchmarkTestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("cpu"),
    ...COMMON,
    ...RUNS,
    threads: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("memory"),
    ...COMMON,
    ...RUNS,
    threads: z.array(z.number().int().positive()).min(1).max(2),
    blockMb: z.number().int().min(16).max(256),
  }),
  z.strictObject({
    kind: z.literal("disk"),
    ...COMMON,
    ...RUNS,
    fileMb: z.number().int().min(64).max(1024),
    /** What one run of random writes, and one of synced writes, writes at most. */
    ioMb: z.number().int().min(16).max(1024),
    syncMb: z.number().int().min(4).max(256),
  }),
  z.strictObject({ kind: z.literal("tls"), ...COMMON, ...RUNS }),
  z.strictObject({ kind: z.literal("wake"), ...COMMON, ...RUNS }),
  z.strictObject({
    kind: z.literal("web"),
    ...COMMON,
    ...RUNS,
    container: AppContainerSchema,
    url: LoopbackUrlSchema,
    ratePerSecond: z.number().int().min(1).max(100),
  }),
  z.strictObject({
    kind: z.literal("game"),
    ...COMMON,
    ...RUNS,
    app: AppNameSchema,
    /** The game's container; none for a game that runs on the server itself. */
    container: AppContainerSchema.optional(),
    protocol: z.literal("a2s"),
    port: z.number().int().min(1).max(65_535),
    /** Also while one other core is busy; false on a server with one core. */
    busy: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("service"),
    ...COMMON,
    /** What it is, such as `postgres`. */
    service: IdSchema,
    server: ServiceContainerSchema,
    /** The random values it gets, by the name its environment and steps use. */
    secrets: z.array(
      z.strictObject({ name: IdSchema, format: z.enum(["hex32", "garage-key-id"]) }),
    ),
    /** The command in its container that succeeds once it is ready. */
    ready: z.array(z.string().max(4096)).min(1),
    readySeconds: z.number().int().min(5).max(180),
    steps: z.array(ServiceStepSchema).min(1),
  }),
  /** SQLite has no server: the load opens a database file of the run's own. */
  z.strictObject({ kind: z.literal("sqlite"), ...COMMON, ...RUNS }),
  z.strictObject({
    kind: z.literal("internet"),
    ...COMMON,
    image: PinnedImageSchema,
    /** M-Lab's own client, from npm. */
    client: z.strictObject({
      url: z.url({ protocol: /^https$/, hostname: /^registry\.npmjs\.org$/ }),
      sha256: Sha256Schema,
      version: z.string().regex(/^\d+\.\d+\.\d+$/),
    }),
    /** The most it can move at 1 Gbit/s, down and up together. */
    trafficMb: MegabytesSchema,
    /** What the user agreed to, word for word, and who measures under which policy. */
    provider: LineSchema,
    privacyPolicy: z.url({ protocol: /^https$/ }),
    consent: LineSchema,
  }),
]);
export type BenchmarkTest = z.infer<typeof BenchmarkTestSchema>;
export type BenchmarkTestKind = BenchmarkTest["kind"];
export type BenchmarkServiceTest = Extract<BenchmarkTest, { kind: "service" }>;
export type BenchmarkServiceStep = BenchmarkServiceTest["steps"][number];

/** Debian packages the tools come from: unpacked into the run's folder, never installed. */
export const BENCHMARK_PACKAGES = [
  "ca-certificates",
  "curl",
  "fio",
  "openssl",
  "python3",
  "rt-tests",
  "sysbench",
] as const;

/** A file OpsCrew downloads for the run and checks against its SHA-256. */
const DownloadSchema = z.strictObject({
  name: z.enum(["oha"]),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
  sha256: Sha256Schema,
});

export const BenchmarkPlanSchema = z
  .strictObject({
    kind: z.literal("benchmark"),
    version: z.literal(1),
    /** The app and the environment whose command it is; neither for a server without an app. */
    app: AppNameSchema.nullable(),
    environment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    /** The server's name in the app's plan (`app`, or an extra server's), or the user's own. */
    server: z.strictObject({
      id: ServerIdSchema.nullable(),
      name: ServerNameSchema,
      model: LineSchema,
      cores: z.number().int().positive(),
      memoryMb: MegabytesSchema,
      arch: z.enum(["amd64", "arm64"]),
      virtualization: LineSchema,
    }),
    /** `docker`: every tool in a throwaway container; `host`: unpacked in the run's folder. */
    mode: z.enum(["docker", "host"]),
    tools: z.strictObject({
      image: PinnedImageSchema,
      packages: z.array(z.enum(BENCHMARK_PACKAGES)),
      downloads: z.array(DownloadSchema),
      seconds: SecondsSchema,
    }),
    /** The folder with the apps' data when it is on another file system than /var/lib. */
    dataPath: z.enum(["/srv/data", "/srv/apps"]).optional(),
    /** OpsCrew's apps on the server: nothing deploys, restores or restarts them during the run. */
    apps: z.array(AppNameSchema),
    /** Everything on the server that gets slower meanwhile, by its name. */
    slower: z.array(LineSchema),
    /**
     * The systemd units of game servers without a container: those that run are watched like a
     * container's health.
     */
    units: z.array(z.string().regex(/^opscrew-gamesrv-[a-z0-9-]+\.service$/)),
    limits: z.strictObject({
      /** The run stops below this much available memory. */
      minAvailableMb: z.number().int().min(64),
      /** The run stops below this much free disk. */
      minFreeDiskMb: z.number().int().min(512),
      /** The run stops when all work waited for memory for this share of ten seconds, in percent. */
      maxMemoryPressure: z.number().int().min(1).max(100),
    }),
    tests: z.array(BenchmarkTestSchema).min(1),
    /** The whole run, as planned. */
    totalSeconds: z.number().int().positive(),
    /** The run is stopped after this long, whatever it does. */
    maxSeconds: z.number().int().positive().max(14_400),
  })
  .superRefine((plan, ctx) => {
    const ids = plan.tests.map((test) => test.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["tests"], message: "must each have their own id" });
    }
    if (plan.maxSeconds < plan.totalSeconds) {
      ctx.addIssue({ code: "custom", path: ["maxSeconds"], message: "must cover the whole run" });
    }
    const inContainer = (test: BenchmarkTest): boolean =>
      test.kind === "service" ||
      test.kind === "web" ||
      test.kind === "internet" ||
      (test.kind === "game" && test.container !== undefined);
    if (plan.mode === "host" && plan.tests.some(inContainer)) {
      ctx.addIssue({ code: "custom", path: ["tests"], message: "must not need Docker" });
    }
  });
export type BenchmarkPlan = z.infer<typeof BenchmarkPlanSchema>;

/** The SHA-256 an approval binds a benchmark to. */
export function benchmarkPlanHash(plan: BenchmarkPlan): string {
  return sha256Hex(canonicalJson(BenchmarkPlanSchema.parse(plan)));
}
