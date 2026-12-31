/**
 * `opscrew/declared.yaml` (a further app: `opscrew/apps/<key>/declared.yaml`): what a user or a
 * tool declares about the app itself (its port, health route, variables, builder, workers, cron
 * jobs, services and storage) for analyse, the interview and design to use over what detection
 * finds. Every field but `schemaVersion` is optional, and each field's type is the plan's own, so
 * a value the fragment accepts is one the plan accepts. Fields only design sets are refused with
 * {@link DECLARED_BY_DESIGN}.
 */
import { z } from "zod";
import {
  AppDependsOnSchema,
  CapAddSchema,
  CompanionsSchema,
  checkDeclaredCompanions,
} from "./companions";
import { COMPILED_BUILD_FIELDS, compiledBuildIssues } from "./compiled-runtime";
import {
  ComponentNameSchema,
  CronJobSchema,
  ServerNameSchema,
  ServiceEntrySchema,
  StorageSchema,
  WorkerSchema,
} from "./components";
import { ELIXIR_BUILD_FIELDS, elixirBuildIssues } from "./elixir-runtime";
import {
  CommandLineSchema,
  EnvVarNameSchema,
  ImageBuilderSchema,
  MemoryMbSchema,
  PortSchema,
  RepoPathSchema,
  UrlPathSchema,
} from "./enums";
import {
  checkGameControlRequires,
  checkGameRcon,
  checkGameRconRuntime,
  checkGameRuntime,
  checkGameWritableConfigs,
  checkLinuxGsmPortGrants,
  checkLinuxGsmRconGrants,
  GameServerAgentSchema,
  GameServerBuildMarkerPathSchema,
  GameServerConsoleSchema,
  GameServerRconSchema,
  GameServerRuntimeSchema,
  type GameServerWritableConfig,
  GameServerWritableConfigSchema,
  gameConfigRoot,
  LinuxGsmConfigSchema,
  nativeGameRootIssue,
} from "./game-server";
import { HealthCheckSchema, HealthTimeoutSecondsSchema } from "./health-check";
import { JS_BUILD_FIELDS, jsBuildIssues } from "./js-runtime";
import { linuxGsmRconGame, linuxGsmRconRefusal } from "./linuxgsm-rcon";
import { MailServerSchema } from "./mail-server";
import { PHP_BUILD_FIELDS, phpBuildIssues } from "./php-runtime";
import {
  AppBuildSchema,
  AppVariableSchema,
  MaxBodyMbSchema,
  ProbeRuleSchema,
  StreamingSchema,
} from "./plan";
import { PublicPortsIpv6Schema, PublicPortsSchema } from "./public-ports";
import { PYTHON_BUILD_FIELDS, pythonBuildIssues } from "./python-runtime";
import { ReleaseTimeoutMinutesSchema } from "./release-timeout";
import { RUBY_BUILD_FIELDS, rubyBuildIssues } from "./ruby-runtime";
import {
  checkServiceEntryVariables,
  checkServiceVariablesUnique,
  ServiceVariablesSchema,
} from "./service-variables";
import { SingleWebSchema } from "./single-web";
import { checkDeclaredStorageOverlap } from "./storage-volumes";

/** The message for a field of the plan that only design sets. */
export const DECLARED_BY_DESIGN = "is set by design, not declared; remove it";

/** Fields of the plan that only design sets: each refused with {@link DECLARED_BY_DESIGN}. */
function byDesign<const K extends string>(...keys: K[]) {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      z.never({ error: DECLARED_BY_DESIGN }).optional().describe("Set by design, not declared."),
    ]),
  ) as Record<K, z.ZodOptional<z.ZodNever>>;
}

/**
 * A refinement that checks a declared entry with the plan's own schema for it, once the fields
 * design sets are filled in: the plan's rules between fields (its `custom` issues) hold for the
 * fragment too. Each field's own type is the fragment's, which reports it already.
 */
function asInPlan(schema: z.ZodType, value: unknown, ctx: z.core.$RefinementCtx) {
  for (const issue of schema.safeParse(value).error?.issues ?? []) {
    if (issue.code === "custom")
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
}

/** A field of the plan without its default: the field itself, optional when it had one. */
type Undefaulted<T> =
  T extends z.ZodDefault<infer I extends z.core.SomeType>
    ? z.ZodOptional<I>
    : T extends z.ZodPrefault<infer I extends z.core.SomeType>
      ? z.ZodOptional<I>
      : T;

/**
 * The plan's field without its default, so an absent field stays absent and detection, then the
 * default, fill it in later.
 */
function undefaulted<T extends z.ZodType>(field: T): Undefaulted<T> {
  const bare =
    field instanceof z.ZodDefault || field instanceof z.ZodPrefault
      ? z.optional(field.unwrap())
      : field;
  return bare as Undefaulted<T>;
}

/** The plan's fields of an entry, {@link undefaulted} and described for the JSON schema. */
function declaredFields<S extends Record<string, z.ZodType>>(
  shape: S,
  docs: { [K in keyof S]: string },
): { [K in keyof S]: Undefaulted<S[K]> } {
  return Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [
      key,
      undefaulted(field).describe(docs[key] ?? ""),
    ]),
  ) as { [K in keyof S]: Undefaulted<S[K]> };
}

const { source: _source, ...workerFields } = WorkerSchema.shape;

/** One of the app's variables: its name and how to treat it, never its value. */
const DeclaredVariableSchema = z
  .strictObject({
    name: EnvVarNameSchema.describe("The variable's name, never its value."),
    secret: z
      .boolean()
      .optional()
      .describe(
        "True keeps it secret. A variable detection finds secret stays secret: false cannot unmark it.",
      ),
    optional: z
      .boolean()
      .optional()
      .describe("True when the code has a default for it, so it may be left unset."),
    buildArg: z
      .boolean()
      .optional()
      .describe("True when the image's build reads it; never with secret: true."),
    buildSecret: z
      .boolean()
      .optional()
      .describe(
        "True when the image's build reads it as a BuildKit secret of its name (a PHP app's COMPOSER_AUTH, a Ruby or JavaScript app's NPM_TOKEN); only with secret: true.",
      ),
    ...byDesign("source"),
  })
  .superRefine((variable, ctx) =>
    asInPlan(
      AppVariableSchema,
      { ...variable, secret: variable.secret ?? false, source: "user" },
      ctx,
    ),
  );

/** How the app's image is built: the builder and its runtime and health probe. */
const DeclaredBuildSchema = z
  .strictObject({
    builder: ImageBuilderSchema.optional().describe("The builder that builds the app's image."),
    runtime: AppBuildSchema.shape.runtime
      .optional()
      .describe("The language and its version the builder is given."),
    probe: AppBuildSchema.shape.probe
      .optional()
      .describe("The tool in the image the health check probes the health route with."),
    ...byDesign(
      "chosen",
      "reason",
      "automatic",
      "workdir",
      "webRoot",
      "githubToken",
      "phpExtensions",
    ),
    ...declaredFields(PHP_BUILD_FIELDS, {
      phpRuntime: 'The runtime that serves the PHP app; left out, "frankenphp".',
      phpSwooleExtension: 'With phpRuntime "swoole": "swoole" or "openswoole".',
      phpVersion: "The PHP minor version of the image, 8.2 to 8.5.",
      phpWorkers: "Web workers; left out, they are sized from the container's CPU and memory.",
      phpTaskWorkers: 'With phpRuntime "swoole": Octane\'s task workers; left out, 0.',
      phpMaxRequests: "Requests a worker serves before it is replaced.",
      phpWorkerMemoryMb: "The memory, in MB, the worker sizing budgets per worker.",
      phpMemoryLimitMb: "PHP's memory_limit, in MB; left out, 256.",
      phpRequestTimeoutSeconds: "The longest a request may run, in seconds; left out, 60.",
      phpConfigCache: "false skips Laravel's config, route and event caches at boot.",
      phpSkipPostAutoloadScripts: "true skips the app's post-autoload-dump Composer scripts.",
      phpAuthoritativeAutoload: "true dumps Composer's autoloader with --classmap-authoritative.",
      phpSymfonyBuildWarmup: "true warms Symfony's cache in the build as well as at boot.",
    }),
    ...declaredFields(PYTHON_BUILD_FIELDS, {
      pythonRuntime:
        "The server that runs the Python app; left out, the one OpsCrew starts for its framework.",
      pythonInterface: 'How the server calls the app: "wsgi", "asgi", or "rsgi" with "granian".',
      pythonWorkers:
        'Worker processes, 1 to 64; "auto" or left out, sized from the container\'s CPU and memory. Never with "daphne".',
      pythonWorkerMemoryMb: "The memory, in MB, the worker sizing budgets per worker.",
      pythonMaxRequests: "Requests a worker serves before it is replaced; 0 or left out, never.",
    }),
    ...declaredFields(RUBY_BUILD_FIELDS, {
      rubyRuntime: "The server that runs the Ruby app; left out, the app builds as it did before.",
      rubyVersion: "The Ruby minor version of the image, 3.3, 3.4 or 4.0.",
      rubyWorkers:
        'Worker processes, 1 to 32; "auto" or left out, sized from the container\'s CPU and memory.',
      rubyThreads: 'Puma\'s threads per worker, 1 to 16. Never with "falcon".',
      rubyYjit: "false turns YJIT off; left out, it is on with Ruby 3.3 and later.",
      rubyJemalloc: "false keeps Ruby's own memory allocator instead of jemalloc.",
    }),
    ...declaredFields(COMPILED_BUILD_FIELDS, {
      jvmMaxRamPercentage:
        "JVM -XX:MaxRAMPercentage (10 to 95); left out, 75.0 in the hardened Java/Kotlin image.",
      javaNativeImage: "true builds a GraalVM Native Image instead of a JVM JAR.",
      goCgoEnabled: "true enables CGO (CGO_ENABLED=1) for Go builds that link C libraries.",
      dotnetNativeAot:
        "true publishes a .NET Native AOT binary on the chiseled runtime-deps image.",
    }),
    ...declaredFields(ELIXIR_BUILD_FIELDS, {
      elixirVersion: "The Elixir minor version of the Mix Release builder image, 1.17 to 1.19.",
      otpVersion: "The Erlang/OTP major version of the Mix Release builder image, 26 to 28.",
    }),
    ...declaredFields(JS_BUILD_FIELDS, {
      jsRuntime:
        "The runtime of the JavaScript app's image; left out, the app builds as it did before.",
      denoPermissions:
        'What Deno allows the app: "net", "env", "read" or "write", each alone or with a list, such as "net=0.0.0.0:3000". Only with jsRuntime "deno".',
    }),
  })
  .superRefine((build, ctx) => {
    // Design fills in what is left out; a rule on a field not declared waits for the plan.
    for (const { path, message } of phpBuildIssues(build, build.phpRuntime)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of pythonBuildIssues(build, "declared")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of rubyBuildIssues(build, "declared")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of compiledBuildIssues(build)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of elixirBuildIssues(build)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of jsBuildIssues(build, "declared")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
  });

/** The app process (web process or process without HTTP). */
const DeclaredWebSchema = z
  .strictObject({
    port: PortSchema.optional().describe("The port the app listens on in its container."),
    healthPath: UrlPathSchema.optional().describe(
      "The route that answers when the app is healthy.",
    ),
    healthCheck: HealthCheckSchema.optional().describe(
      "Health check for an app without a web process (process, command or linuxgsm); never with port, healthPath or maxBodyMb.",
    ),
    healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional().describe(
      "The longest a new version may take to pass its health check, in seconds, 60 to 900 (the plan's deploy.healthTimeoutSeconds); left out, 60, or 120 for a PHP app and for healthCheck's kind linuxgsm.",
    ),
    releaseTimeoutMinutes: ReleaseTimeoutMinutesSchema.optional().describe(
      "The longest releaseCommand may take, in minutes, 5 to 300 (the plan's deploy.releaseTimeoutMinutes); at most 120 in a Portainer and on GitLab, Forgejo and Gitea, and 45 on Amazon EKS, Google GKE and Azure AKS. Left out: 60, 20 in a Portainer, or 45 on EKS, GKE and AKS.",
    ),
    single: SingleWebSchema.optional().describe(
      "true when the web process must never run twice: each deploy stops the old version before the new one starts; never with healthCheck.",
    ),
    streaming: StreamingSchema.optional().describe(
      "true when the app's answers never end, such as a radio stream: the policy checks refuse a proxy, CDN or tunnel in front of it.",
    ),
    publicPorts: PublicPortsSchema.optional().describe(
      "Extra public TCP/UDP ports exposed on the server outside the web edge (such as mail or game ports).",
    ),
    publicPortsIpv6: PublicPortsIpv6Schema.optional(),
    buildContext: RepoPathSchema.optional().describe(
      "The folder the image is built from, relative to the repository.",
    ),
    dockerfile: RepoPathSchema.optional().describe(
      "The app's own Dockerfile, relative to the repository.",
    ),
    releaseCommand: CommandLineSchema.optional().describe(
      "Runs before each new version takes traffic, such as the database migrations.",
    ),
    dependsOn: AppDependsOnSchema.optional().describe(
      "Companions that are up and healthy before the release command runs, such as the app's own database.",
    ),
    memoryMb: MemoryMbSchema.optional().describe("The web process's memory limit, in MB."),
    maxBodyMb: MaxBodyMbSchema.optional().describe(
      "The largest request body the proxy accepts, in MB, such as the upload limit.",
    ),
    capAdd: CapAddSchema.optional().describe(
      "Allowlisted Linux capabilities added back to the app's container after cap_drop: [ALL] (never SYS_ADMIN, NET_ADMIN, or ALL).",
    ),
    env: z
      .array(DeclaredVariableSchema)
      .optional()
      .describe("The app's variables, merged by name with the ones detection finds."),
    build: DeclaredBuildSchema.optional().describe("How the app's image is built."),
    ...byDesign("name", "key", "sharedPaths", "migrations", "servers", "replicas"),
  })
  .superRefine((app, ctx) => {
    if (
      app.healthCheck !== undefined &&
      (app.port !== undefined || app.healthPath !== undefined || app.maxBodyMb !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["healthCheck"],
        message:
          "is for an app without a web process; remove app.port, app.healthPath and app.maxBodyMb, or remove app.healthCheck",
      });
    }
    if (app.healthCheck !== undefined && app.single !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["single"],
        message:
          "is for an app with a web process; remove app.single: the container of an app without one never runs twice anyway",
      });
    }
  });

/** A cron job: the plan's. */
const DeclaredCronJobSchema = z
  .strictObject(
    declaredFields(CronJobSchema.shape, {
      name: "The job's name; a detected job of the same name is replaced.",
      schedule: "A cron schedule in UTC, such as `*/15 * * * *` or `@daily`.",
      command: "The command it runs, from the app's image; or give route.",
      route: "The app's route it calls with a GET; or give command.",
      enabled: "false turns off a job detection finds, keeping its entry.",
    }),
  )
  .superRefine((job, ctx) => asInPlan(CronJobSchema, job, ctx));

/** A worker: the plan's, without `source` (a declared worker is the user's). */
const DeclaredWorkerSchema = z
  .strictObject({
    ...declaredFields(workerFields, {
      name: "Its Compose service name; a detected worker of the same name is replaced.",
      command: "The command it runs, from the app's image.",
      count: "Copies that run; 1 for a single worker.",
      single: "True for a scheduler that must run exactly once.",
      stopGraceSeconds: "Seconds a stopping copy gets to finish its job.",
      memoryMb: "Its memory limit, in MB.",
      enabled: "false turns off a worker detection finds, keeping its entry.",
      servers: "Extra servers that also run copies of it beside the app's server.",
    }),
    ...byDesign("source"),
  })
  .superRefine((worker, ctx) => asInPlan(WorkerSchema, { ...worker, source: "user" }, ctx));

/** A kind's options object, `prefault` or not, with each of its fields {@link Undefaulted}. */
type DeclaredOptions<O> =
  O extends z.ZodPrefault<infer I>
    ? DeclaredOptions<I>
    : O extends z.ZodObject<infer S, infer C>
      ? z.ZodObject<{ [K in keyof S]: Undefaulted<S[K]> }, C>
      : never;

/**
 * A kind's options without their defaults, the object's and each field's: a setting left out
 * stays out, so design's own (a BullMQ app's hashtag locks, Prisma's replica set, a Kafka client's
 * login) fills it before the plan's default. The checks between the options (Postgres's pooler)
 * stay.
 */
function declaredOptions<O extends z.ZodType>(options: O): DeclaredOptions<O> {
  const object = (options instanceof z.ZodPrefault ? options.unwrap() : options) as z.ZodObject;
  const fields = Object.entries(object.shape).map(([key, field]) => [key, undefaulted(field)]);
  return object.safeExtend(Object.fromEntries(fields)) as unknown as DeclaredOptions<O>;
}

/** A service entry of one of the plan's kinds: what the catalog does not fill in. */
function declaredService<K extends z.ZodType, O extends z.ZodType>(entry: {
  shape: { kind: K; options: O };
}) {
  return z.strictObject({
    kind: entry.shape.kind.describe("The service's kind in OpsCrew's catalog."),
    name: ComponentNameSchema.optional().describe(
      "Its Compose service and data folder name; absent: the kind's default.",
    ),
    options: declaredOptions(entry.shape.options).optional().describe("The kind's settings."),
    enabled: z
      .boolean()
      .optional()
      .describe("false turns off a service detection finds, keeping its entry."),
    memoryMb: MemoryMbSchema.optional().describe("Its memory limit, in MB; absent: the catalog's."),
    server: ServerNameSchema.optional().describe(
      "The extra server it runs on; absent: the app's server.",
    ),
    variables: ServiceVariablesSchema.optional().describe(
      "App-specific environment variable names mapped from this service's connection settings (url, host, port, database, user, password, replicaUrl, replicaHost, replicaPort).",
    ),
    ...byDesign("version", "replica", "variable", "reason", "licence"),
  });
}

/** {@link declaredService} of each of the plan's service entries. */
type DeclaredServiceEntries<T extends readonly unknown[]> = {
  [I in keyof T]: T[I] extends {
    shape: { kind: infer K extends z.ZodType; options: infer O extends z.ZodType };
  }
    ? ReturnType<typeof declaredService<K, O>>
    : never;
};

/** A backing service OpsCrew runs next to the app. */
const DeclaredServiceSchema = z.discriminatedUnion(
  "kind",
  ServiceEntrySchema.options.map((entry) =>
    declaredService<z.ZodType, z.ZodType>(entry),
  ) as unknown as DeclaredServiceEntries<typeof ServiceEntrySchema.options>,
);

/**
 * A declared game's LinuxGSM settings: the plan's, its ports and disk included, without
 * `portOffset`, which design picks (spec FR-9408).
 */
const DeclaredLinuxGsmConfigSchema = LinuxGsmConfigSchema.safeExtend(byDesign("portOffset"));

/**
 * The agent's own issues when a declared `game.agent` isn't `{ enabled: false }`, so a typed grant's
 * message names its field and the fix rather than "Invalid input".
 */
function declaredGameAgentError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "invalid_union") return undefined;
  const input = issue.input;
  if (
    typeof input === "object" &&
    input !== null &&
    "enabled" in input &&
    input.enabled === false
  ) {
    return undefined;
  }
  return issue.errors[0]
    ?.map((inner) =>
      inner.path.length === 0 ? inner.message : `${inner.path.join(".")}: ${inner.message}`,
    )
    .join("; ");
}

/**
 * Refuses a declared native agent's paths that name `serverfiles` again, where they already start:
 * `agent`'s files, world and build marker, `game.writableConfigs`' files, or `game.buildMarkerPath`.
 */
function checkNativeGamePaths(
  game: {
    readonly agent?:
      | z.output<typeof GameServerAgentSchema>
      | { readonly enabled: false }
      | undefined;
    readonly writableConfigs?: readonly GameServerWritableConfig[] | undefined;
    readonly buildMarkerPath?: string | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  const check = (value: string | undefined, path: (string | number)[]) => {
    const message = value === undefined ? undefined : nativeGameRootIssue(value);
    if (message !== undefined) ctx.addIssue({ code: "custom", path, message });
  };
  for (const [index, entry] of (game.writableConfigs ?? []).entries()) {
    if (gameConfigRoot(entry) === "data") check(entry.path, ["writableConfigs", index, "path"]);
  }
  check(game.buildMarkerPath, ["buildMarkerPath"]);
  if (game.agent === undefined || !("allowedActions" in game.agent)) return;
  for (const [index, entry] of (game.agent.writableConfigs ?? []).entries()) {
    if (gameConfigRoot(entry) === "home") continue;
    check(entry.path, ["agent", "writableConfigs", index, "path"]);
  }
  check(game.agent.worldDir, ["agent", "worldDir"]);
  check(game.agent.updateLimits?.buildMarkerPath, ["agent", "updateLimits", "buildMarkerPath"]);
}

/**
 * `opscrew/declared.yaml`: what is declared about the app, used over what analyse detects field
 * by field; lists merge by name.
 */
export const DeclaredAppSchema = z
  .strictObject({
    schemaVersion: z.literal(1).describe("The format's version: 1."),
    app: DeclaredWebSchema.optional().describe("The web process and its image."),
    processes: z
      .strictObject({
        workers: z
          .array(DeclaredWorkerSchema)
          .optional()
          .describe("Processes that run from the app's image beside the web process."),
        cron: z
          .array(DeclaredCronJobSchema)
          .optional()
          .describe("Scheduled jobs: a command in the app's image, or a GET on one of its routes."),
      })
      .optional()
      .describe("Workers and cron jobs, merged by name with the ones detection finds."),
    services: z
      .array(DeclaredServiceSchema)
      .optional()
      .describe("Backing services OpsCrew runs, merged by name with the ones detection finds."),
    storage: z
      .strictObject({
        sqlite: StorageSchema.shape.sqlite.describe(
          "SQLite's database folder, relative to the app or (with own-dockerfile) an absolute folder in the image.",
        ),
        files: StorageSchema.shape.files.describe(
          "A folder kept across deploys, relative to the app or (with own-dockerfile) an absolute folder in the image.",
        ),
        volumes: StorageSchema.shape.volumes.describe(
          "Named persistent storage volumes kept across deploys (1–16 entries), relative to the app or (with own-dockerfile) an absolute folder in the image.",
        ),
        ...byDesign("objectStorage"),
      })
      .optional()
      .describe("Persistent folders."),
    companions: CompanionsSchema.optional().describe(
      "Additional digest-pinned container services running beside the app (1–24 entries).",
    ),
    game: z
      .strictObject({
        runtime: GameServerRuntimeSchema.optional().describe(
          'How the game server runs: "linuxgsm" (bare metal on Linux via pinned LinuxGSM, first choice for game servers) or "docker" (opt-in container runtime; default when omitted for backwards compatibility).',
        ),
        linuxgsm: DeclaredLinuxGsmConfigSchema.optional().describe(
          'With runtime: "linuxgsm" only: LinuxGSM server script name (for example armarserver), optional allowlisted Debian/Ubuntu apt packages, and optional systemd memory/CPU caps.',
        ),
        agent: z
          .union([GameServerAgentSchema, z.strictObject({ enabled: z.literal(false) })], {
            error: declaredGameAgentError,
          })
          .optional()
          .describe(
            "Native LinuxGSM only. Declare the complete action agent bounds, set { enabled: false } to remove the agent, or omit to keep the plan’s choice.",
          ),
        writableConfigs: z
          .array(GameServerWritableConfigSchema)
          .optional()
          .describe(
            "Native LinuxGSM only, and never beside game.agent. The config files and fields the action agent may change, replacing the plan's list and keeping its other bounds: a non-empty list allows config-edit (creating an agent with status and config-edit when the plan has none), [] takes the grants away, and leaving it out keeps the plan's.",
          ),
        buildMarkerPath: GameServerBuildMarkerPathSchema.optional().describe(
          "Relative path inside the game's data folder to the one-line file recording its current build (for example version.txt), never beside game.agent. When the plan's action agent allows game-update, design writes it into gameServer.agent.updateLimits.buildMarkerPath and keeps its other bounds; otherwise design notes it is not used and creates nothing.",
        ),
        console: GameServerConsoleSchema.optional().describe(
          'How console-command reaches the game: "linuxgsm" (tmux session; default on bare-metal LinuxGSM), "rcon" (the game\'s RCON; on bare metal only for the games OpsCrew sets RCON up for, in game.agent), or "attach" (Docker container stdin, Docker runtime only).',
        ),
        rcon: GameServerRconSchema.optional().describe(
          "RCON's settings in Docker: the port the game listens on for RCON (TCP for source, UDP for bercon) and the variable it reads RCON's password from, which OpsCrew generates (declare that variable in app.env only with commands: true, and with secret: true), with the protocol and the dialect when the game needs them. It serves console-command with console: rcon, and controls under any console with a dialect. With console: linuxgsm, commands: true sends console-command over RCON too, so its reply carries the game's answer. Natively, set game.agent.rcon instead.",
        ),
      })
      .superRefine((game, ctx) => {
        checkGameRuntime(game, ctx);
        checkGameRcon(game, ctx);
        checkGameRconRuntime(game, ctx, ["rcon"]);
        checkLinuxGsmPortGrants(
          game.linuxgsm,
          game.agent !== undefined && "writableConfigs" in game.agent
            ? game.agent.writableConfigs
            : undefined,
          ctx,
        );
        if (game.writableConfigs !== undefined) {
          checkGameWritableConfigs(game.writableConfigs, ctx, ["writableConfigs"]);
          checkLinuxGsmPortGrants(game.linuxgsm, game.writableConfigs, ctx, ["writableConfigs"]);
          if (game.runtime !== "linuxgsm") {
            ctx.addIssue({
              code: "custom",
              path: ["writableConfigs"],
              message:
                'is only supported with game.runtime: "linuxgsm"; for a Docker game, grant files in gameServer.agent.writableConfigs of opscrew/plan.yaml',
            });
          }
          if (game.agent !== undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["writableConfigs"],
              message:
                "allowedActions" in game.agent
                  ? "can't be set beside game.agent, which already declares every bound; keep game.agent and list the files in game.agent.writableConfigs, or remove game.agent to change only the files and keep the plan's other bounds"
                  : "can't be set beside game.agent: { enabled: false }, which removes the agent; keep game.agent and remove writableConfigs for no agent, or remove game.agent to grant these files",
            });
          }
        }
        if (game.buildMarkerPath !== undefined && game.agent !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["buildMarkerPath"],
            message:
              "allowedActions" in game.agent
                ? "can't be set beside game.agent, which already declares every bound; keep game.agent and set game.agent.updateLimits.buildMarkerPath, or remove game.agent to change only the marker path and keep the plan's other bounds"
                : "can't be set beside game.agent: { enabled: false }, which removes the agent; keep game.agent and remove buildMarkerPath for no agent, or remove game.agent to set the marker path",
          });
        }
        if (game.runtime === "linuxgsm") checkNativeGamePaths(game, ctx);
        if (game.agent !== undefined) {
          if (game.runtime !== "linuxgsm") {
            ctx.addIssue({
              code: "custom",
              path: ["agent"],
              message: 'is only supported with game.runtime: "linuxgsm"',
            });
          }
          const agentConsole = "console" in game.agent ? game.agent.console : undefined;
          if (game.runtime === "linuxgsm" && agentConsole === "rcon") {
            // #600: the agent's own console and rcon, for a game OpsCrew sets RCON up for.
            const script = game.linuxgsm?.serverScript;
            if (script !== undefined && linuxGsmRconGame(script) === undefined) {
              ctx.addIssue({
                code: "custom",
                path: ["agent", "console"],
                message: `cannot be "rcon" for ${script} on bare metal: ${linuxGsmRconRefusal(script)}. Set it to "linuxgsm" and remove game.agent.rcon`,
              });
            }
            if (game.console !== undefined || game.rcon !== undefined) {
              ctx.addIssue({
                code: "custom",
                path: [game.console === undefined ? "rcon" : "console"],
                message:
                  "can't be set beside game.agent with console: rcon, which holds RCON's settings itself; remove it, and keep console and rcon in game.agent",
              });
            }
          } else if (
            (agentConsole !== undefined && agentConsole !== "linuxgsm") ||
            (game.console !== undefined && game.console !== "linuxgsm")
          ) {
            ctx.addIssue({
              code: "custom",
              path:
                agentConsole && agentConsole !== "linuxgsm" ? ["agent", "console"] : ["console"],
              message:
                'the native action agent uses tmux. Set the console to "linuxgsm" and remove RCON settings.',
            });
          }
          if ("allowedActions" in game.agent) {
            if (game.runtime === "linuxgsm") {
              checkLinuxGsmRconGrants({ linuxgsm: game.linuxgsm, agent: game.agent }, ctx);
            }
            // Design gives a declared native agent the linuxgsm console.
            const effective =
              agentConsole ??
              game.console ??
              (game.runtime === "linuxgsm" ? "linuxgsm" : undefined);
            checkGameRconRuntime(
              {
                runtime: game.runtime,
                linuxgsm: game.linuxgsm,
                console: effective,
                rcon: game.agent.rcon,
              },
              ctx,
              ["agent", "rcon"],
            );
            checkGameControlRequires(
              {
                runtime: game.runtime ?? "docker",
                console: effective,
                dialect: game.agent.rcon?.dialect,
                controls: game.agent.controls,
              },
              ctx,
            );
          }
        }
        if (game.runtime !== "linuxgsm" && game.console === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["console"],
            message:
              'is required unless runtime is "linuxgsm": set console to "attach", "linuxgsm", or "rcon"',
          });
        }
      })
      .optional()
      .describe(
        "The game server's runtime, native action agent and console settings, copied into opscrew/plan.yaml's gameServer during design.",
      ),
    mailServer: MailServerSchema.optional().describe(
      "The app is a mail server (mailcow) on a server of its own; nothing else is declared beside it.",
    ),
    security: z
      .strictObject({
        probeRule: ProbeRuleSchema.optional().describe(
          "Set to root for an app whose own paths hold a name bots probe for, such as /files/site/.env or /user/phpmyadmin: the probe rule of the edge in front of it then blocks /.env, /.git, /wp-admin, /wp-login.php, /xmlrpc.php and /phpmyadmin only at the start of the path. Not for a WordPress site.",
        ),
        ...byDesign(
          "sshAllowedCidrs",
          "httpAllowedFrom",
          "wafCustomRules",
          "wordpressXmlrpc",
          "imageScan",
          "basicAuth",
          "cloudflareAccess",
        ),
      })
      .optional()
      .describe("Where the probe rule of the edge in front of the app looks."),
    ...byDesign(
      "createdAt",
      "updatedAt",
      "environment",
      "target",
      "designOption",
      "servers",
      "scaling",
      "deploy",
      "snapshots",
      "externalServices",
      "cost",
      "codeChanges",
      "infra",
      "dns",
      "cicd",
      "network",
      "supplyChain",
      "portainer",
      "gitea",
      "headscale",
      "gameServer",
      "observability",
      "credentials",
      "approvals",
      "deployment",
      "retarget",
      "cloudflareMove",
      "move",
      "dataEncryption",
      "tuning",
      "adminPorts",
    ),
  })
  .superRefine((declared, ctx) => {
    if (declared.mailServer !== undefined) {
      const { schemaVersion: _version, mailServer: _mail, ...beside } = declared;
      for (const [field, value] of Object.entries(beside)) {
        if (value === undefined) continue;
        ctx.addIssue({
          code: "custom",
          path: [field],
          message:
            "can't go with mailServer: mailcow brings everything it runs, and OpsCrew neither builds nor runs anything beside it; remove it",
        });
      }
      return;
    }
    checkDeclaredStorageOverlap(declared.storage, ctx);
    checkDeclaredCompanions(declared, ctx);
    if (declared.services !== undefined) {
      for (const [i, service] of declared.services.entries()) {
        checkServiceEntryVariables(service.kind, service.variables, ctx, [
          "services",
          i,
          "variables",
        ]);
      }
      checkServiceVariablesUnique(declared.services, ctx);
    }
  });
export type DeclaredApp = z.output<typeof DeclaredAppSchema>;
