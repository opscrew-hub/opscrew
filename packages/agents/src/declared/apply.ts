import { OpsCrewError, resolveProjectPaths, toPosixRelative } from "@opscrew/core";
import { isSecretLikely } from "@opscrew/detect";
import { releaseCommandInImage, serviceSpec } from "@opscrew/iac-templates";
import {
  CronJobSchema,
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  isHostingTarget,
  isManagedCloudTarget,
  type LinuxGsmPort,
  linuxGsmOf,
  type PlanService,
  PlanServiceSchema,
  type ProjectFacts,
  REDIS_PROTOCOL_KINDS,
  WorkerSchema,
} from "@opscrew/plan-schema";
import type { z } from "zod";
import { cloudFacts } from "../clouds/facts";
import { BUILDER_NAMES, runtimeLanguageOf } from "../design/builder";
import { workerName } from "../design/components";
import { behindProbeRule } from "../design/php-runtime";
import { NO_WEB_RECREATE_NOTE } from "../design/plan";
import { newPostgresOptions } from "../design/postgres-logins";
import { migrationsInImage } from "../design/release";
import {
  PUBLIC_PORTS_RECREATE_NOTE,
  SQLITE_RECREATE_NOTE,
  singleWebDeploy,
} from "../design/strategy";
import { declaredKinds, detectedKind } from "./facts";

type Worker = DeployPlan["processes"]["workers"][number];
type CronJob = DeployPlan["processes"]["cron"][number];
type Variable = DeployPlan["app"]["env"][number];
type CodeChange = DeployPlan["codeChanges"][number];
type DeclaredWeb = NonNullable<DeclaredApp["app"]>;
type DeclaredService = NonNullable<DeclaredApp["services"]>[number];
type DeclaredProcesses = NonNullable<DeclaredApp["processes"]>;

/**
 * The parts of a plan, or of what design plans next to the web process (`Components`), that the
 * fragment's components merge into.
 */
export interface DeclaredParts {
  app: { memoryMb: number };
  processes: DeployPlan["processes"];
  services: PlanService[];
  storage?: DeployPlan["storage"];
}

/** The fragment's file in the repository: `opscrew/declared.yaml`, or a further app's. */
export function declaredFile(key: string | undefined): string {
  // Only the layout is needed, so any root does: the path is shown relative to it.
  const paths = resolveProjectPaths(".", { env: {}, app: key });
  return toPosixRelative(paths.root, paths.files.declared);
}

/** `value` with its undefined fields left out. */
function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as Partial<T>;
}

/** `value` checked with the plan's `schema`, or the plain error that names `where` and `file`. */
function checked<S extends z.ZodType>(
  schema: S,
  value: unknown,
  where: string,
  file: string,
): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const path = [where, ...issue.path.map(String)].filter((part) => part !== "").join(".");
    return `  - ${path || "(root)"}: ${issue.message}`;
  });
  throw new OpsCrewError(
    "INVALID_INPUT",
    [`${file} declares what the plan cannot take:`, ...issues, "plan.yaml was not changed."].join(
      "\n",
    ),
    { hint: `Change it in ${file}, then run \`opscrew design\` again.` },
  );
}

/** The workers with the declared ones merged in by name; a new one is the user's. */
function workersWith(
  planned: readonly Worker[],
  declared: DeclaredProcesses["workers"],
  file: string,
): Worker[] {
  if (declared === undefined) return [...planned];
  const where = (name: string) => `processes.workers.${name}`;
  const workers = planned.map((worker) => {
    const own = declared.find((entry) => entry.name === worker.name);
    return own === undefined
      ? worker
      : checked(WorkerSchema, { ...worker, ...defined(own) }, where(worker.name), file);
  });
  for (const own of declared) {
    if (planned.some((worker) => worker.name === own.name)) continue;
    workers.push(checked(WorkerSchema, { ...defined(own), source: "user" }, where(own.name), file));
  }
  return workers;
}

/** The cron jobs with the declared ones merged in by name, each with its own command or route. */
function cronWith(
  planned: readonly CronJob[],
  declared: DeclaredProcesses["cron"],
  file: string,
): CronJob[] {
  if (declared === undefined) return [...planned];
  const job = (own: NonNullable<typeof declared>[number], was: CronJob | undefined) =>
    checked(
      CronJobSchema,
      { ...defined(own), enabled: own.enabled ?? was?.enabled ?? true },
      `processes.cron.${own.name}`,
      file,
    );
  const jobs = planned.map((was) => {
    const own = declared.find((entry) => entry.name === was.name);
    return own === undefined ? was : job(own, was);
  });
  for (const own of declared) {
    if (!planned.some((was) => was.name === own.name)) jobs.push(job(own, undefined));
  }
  return jobs;
}

/** A service's name when none is given, as the plan names it: `db` for Postgres, else mode or kind. */
function defaultName(service: { kind: string; options?: object | undefined }): string {
  if (service.kind === "postgres") return "db";
  const mode = (service.options as { mode?: string } | undefined)?.mode;
  return mode ?? service.kind;
}

/** The name the plan gives a service the fragment declares: its own, else the default. */
export function declaredServiceName(service: DeclaredService): string {
  return service.name ?? defaultName(service);
}

const onRedisProtocol = (kind: string) =>
  (REDIS_PROTOCOL_KINDS as readonly string[]).includes(kind);

/**
 * The declared service `own` named `name`, over the planned service of that name when it has the
 * same kind; otherwise from the catalog, with a new Postgres's logins (`newPostgresOptions`) and,
 * between engines on Redis's protocol, the planned mode.
 */
function serviceWith(
  own: DeclaredService,
  name: string,
  was: PlanService | undefined,
  facts: ProjectFacts,
  file: string,
): PlanService {
  const spec = serviceSpec(own.kind);
  const base =
    was?.kind === own.kind
      ? was
      : {
          kind: own.kind,
          version: spec.defaultVersion,
          memoryMb: spec.memory.defaultMb,
          enabled: true,
          options:
            own.kind === "postgres"
              ? newPostgresOptions(spec.defaultVersion, runtimeLanguageOf(facts))
              : was !== undefined && onRedisProtocol(own.kind) && "mode" in was.options
                ? { mode: was.options.mode }
                : {},
          reason: `${file} declares it.`,
          licence: spec.licence.id,
        };
  return checked(
    PlanServiceSchema,
    {
      ...base,
      name,
      options: { ...base.options, ...own.options },
      ...defined({
        enabled: own.enabled,
        memoryMb: own.memoryMb,
        server: own.server,
        variables: own.variables,
      }),
    },
    `services.${name}`,
    file,
  );
}

/**
 * The services with the declared ones merged in by name (a declared service without one takes the
 * plan's default for its kind). A planned service of a kind detection does not find, under its
 * default name the fragment does not take, was planned only because the fragment declares its
 * kind (`withDeclaredFacts`): it is left out, so the fragment's own entries of that kind stand.
 */
function servicesWith(
  planned: readonly PlanService[],
  declared: DeclaredApp,
  facts: ProjectFacts,
  file: string,
): PlanService[] {
  const own = declared.services;
  if (own === undefined) return [...planned];
  const names = own.map((service) => declaredServiceName(service));
  const detected = new Set(facts.services.map((service) => service.kind));
  const introduced = new Set(declaredKinds(declared).filter((kind) => !detected.has(kind)));
  const kept = planned.filter((service) => {
    const kind = detectedKind(service.kind);
    const echo =
      kind !== undefined &&
      introduced.has(kind) &&
      service.name === defaultName(service) &&
      !names.includes(service.name);
    return !echo;
  });
  const services = kept.map((service) => {
    const i = names.indexOf(service.name);
    const entry = own[i];
    return entry === undefined ? service : serviceWith(entry, service.name, service, facts, file);
  });
  own.forEach((entry, i) => {
    const name = names[i] as string;
    if (!kept.some((service) => service.name === name)) {
      services.push(serviceWith(entry, name, undefined, facts, file));
    }
  });
  return services;
}

/**
 * `parts` with the fragment's components merged in (FR-6604): the web process's memory, and the
 * workers, cron jobs and services by name, a declared entry replacing the planned one of its name
 * field by field (`enabled: false` turns it off) and an undeclared one staying; and the SQLite and
 * kept folders. For design to call on what it plans next to the web process before it sizes the
 * server, and {@link applyDeclared} calls it on the plan. `facts` are what analyze detected, not
 * `withDeclaredFacts`'. `key` is a further app's key, whose own file a new service names.
 * Undefined `declared` returns `parts` itself.
 * @throws OpsCrewError when a merged entry is not one the plan takes.
 */
export function withDeclaredComponents<T extends DeclaredParts>(
  parts: T,
  declared: DeclaredApp | undefined,
  facts: ProjectFacts,
  key?: string,
): T {
  if (declared === undefined) return parts;
  const file = declaredFile(key);
  const storage = declared.storage;
  const stored = {
    ...parts.storage,
    ...defined({ sqlite: storage?.sqlite, files: storage?.files, volumes: storage?.volumes }),
  };
  return {
    ...parts,
    app: { ...parts.app, memoryMb: declared.app?.memoryMb ?? parts.app.memoryMb },
    processes: {
      workers: workersWith(parts.processes.workers, declared.processes?.workers, file),
      cron: cronWith(parts.processes.cron, declared.processes?.cron, file),
    },
    services: servicesWith(parts.services, declared, facts, file),
    ...(Object.keys(stored).length === 0 ? {} : { storage: stored }),
  } as T;
}

/** Name order, as design sorts the variables. */
const byName = (a: Variable, b: Variable) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The plan's variables with the declared ones merged in by name: `optional`, `buildArg` and
 * `buildSecret` as declared, and secret when the plan or the fragment says so (for a variable the
 * plan lacks, detection or a name that looks secret count as the plan), so a declaration never
 * unmarks a secret. A new one is the user's; `PORT` is left out, as design leaves it: it comes
 * from `app.port`.
 */
function envWith(
  env: readonly Variable[],
  declared: DeclaredWeb["env"],
  facts: ProjectFacts,
): Variable[] {
  if (declared === undefined) return [...env];
  const vars = new Map(env.map((variable) => [variable.name, variable]));
  let added = false;
  for (const own of declared) {
    const was = vars.get(own.name);
    if (was === undefined && own.name === "PORT") continue;
    const found = facts.envVars.find((variable) => variable.name === own.name);
    const secret =
      (was?.secret ?? found?.secretLikely ?? isSecretLikely(own.name)) || own.secret === true;
    const base: Variable = was ?? { name: own.name, secret, source: "user" };
    const { optional: _optional, buildArg: _buildArg, buildSecret: _buildSecret, ...rest } = base;
    const optional = own.optional ?? was?.optional ?? (found?.hasDefault === true && !secret);
    const buildArg = own.buildArg ?? was?.buildArg;
    const buildSecret = own.buildSecret ?? was?.buildSecret;
    vars.set(own.name, {
      ...rest,
      secret,
      ...(optional === true ? { optional } : {}),
      ...(buildArg === true ? { buildArg } : {}),
      ...(buildSecret === true ? { buildSecret } : {}),
    });
    added ||= was === undefined;
  }
  const merged = [...vars.values()];
  return added ? merged.sort(byName) : merged;
}

/**
 * The plan's build with the declared builder, the user's choice that names `file`, and the
 * declared runtime and probe.
 */
function buildWith(
  build: DeployPlan["app"]["build"],
  declared: DeclaredWeb["build"],
  file: string,
): DeployPlan["app"]["build"] {
  if (build === undefined || declared === undefined) return build;
  const { builder, runtime, probe } = declared;
  return {
    ...build,
    ...(builder === undefined
      ? {}
      : {
          builder,
          chosen: "user",
          reason: `You chose ${BUILDER_NAMES[builder]} in ${file} (app.build.builder).`,
        }),
    ...defined({ runtime, probe }),
  };
}

/**
 * Where a native game's `port` goes when its `portOffset` changes from `from` to `to` (feature
 * 094, spec FR-9413): a port of `ports` moved by `from` (of `protocol`, when given) moves by `to`
 * instead; any other port stays where it is.
 */
export function movedGamePort(
  port: number,
  ports: readonly LinuxGsmPort[],
  from: number,
  to: number,
  protocol?: string,
): number {
  const entry = ports.find(
    (one) => one.default + from === port && (protocol === undefined || one.protocol === protocol),
  );
  return entry === undefined ? port : entry.default + to;
}

/**
 * One line per declared value that differs from what analyze's facts give that field, in the
 * fragment's order: the port, health route, Dockerfile and release command; a variable's secret
 * (only raised) and optional; a detected worker's command, `single` and `enabled: false`; and the
 * SQLite and kept folders. Services and cron jobs have no line: analyze names neither.
 */
function overrideLines(declared: DeclaredApp, facts: ProjectFacts, file: string): string[] {
  const lines: string[] = [];
  const used = (field: string, value: unknown, found: unknown) => {
    if (found !== undefined && value !== undefined && value !== found) {
      lines.push(`Used ${field} ${value} from ${file}; analyze found ${found}.`);
    }
  };
  const command = (text: string | undefined) => (text === undefined ? undefined : `\`${text}\``);
  const app = declared.app;
  used("app.port", app?.port, facts.port);
  used("app.healthPath", app?.healthPath, facts.healthEndpoint);
  if (app?.healthCheck !== undefined && facts.port !== undefined) {
    lines.push(`Used app.healthCheck from ${file}; analyze found port ${facts.port}.`);
  }
  used("app.dockerfile", app?.dockerfile, facts.docker.dockerfile);
  used("app.releaseCommand", command(app?.releaseCommand), command(facts.build.releaseCommand));
  for (const own of app?.env ?? []) {
    const found = facts.envVars.find((variable) => variable.name === own.name);
    if (found === undefined) continue;
    if (own.secret === true) used(`app.env.${own.name}.secret`, true, found.secretLikely);
    used(
      `app.env.${own.name}.optional`,
      own.optional,
      found.hasDefault === true && !found.secretLikely,
    );
  }
  for (const own of declared.processes?.workers ?? []) {
    const found = facts.workers?.find((worker) => workerName(worker.name) === own.name);
    if (found === undefined) continue;
    const field = `processes.workers.${own.name}`;
    used(`${field}.command`, command(own.command), command(found.command));
    used(`${field}.single`, own.single, found.single);
    used(`${field}.enabled`, own.enabled === false ? false : undefined, true);
  }
  used("storage.sqlite.dir", declared.storage?.sqlite?.dir, facts.sqlite?.dir);
  used("storage.files.dir", declared.storage?.files?.dir, facts.files?.dir);
  if (declared.storage?.volumes !== undefined && declared.storage.volumes.length > 0) {
    const listed = declared.storage.volumes.map((v) => `${v.name} (${v.dir})`).join(", ");
    lines.push(`Used storage.volumes (${listed}) from ${file}.`);
  }
  if (declared.companions !== undefined && declared.companions.length > 0) {
    const listed = declared.companions.map((c) => c.name).join(", ");
    lines.push(`Used companions (${listed}) from ${file}.`);
  }
  return lines;
}

/** What runs instead of a container of the app that a deploy waits for, or `undefined`. */
function noHealthWait(plan: DeployPlan): string | undefined {
  if (plan.mailServer !== undefined) {
    return "a mail server, which OpsCrew starts with mailcow's own files";
  }
  return linuxGsmOf(plan) === undefined
    ? undefined
    : "a game server on bare metal, which has no container to wait for";
}

/** Whether OpsCrew has a probe rule for the plan's target, once an edge is in front of the app. */
function hasProbeRule(plan: DeployPlan): boolean {
  const { target } = plan;
  if (isManagedCloudTarget(target)) {
    return cloudFacts(target.provider).probeRule(target) !== undefined;
  }
  switch (target.provider) {
    case "github-pages":
      return false;
    case "cloudflare-workers":
      return plan.dns.provider === "cloudflare";
    default:
      return !isHostingTarget(target);
  }
}

/** Whether an edge with OpsCrew's probe rule is in front of the plan's app now. */
const guarded = (plan: DeployPlan): boolean =>
  isManagedCloudTarget(plan.target)
    ? cloudFacts(plan.target.provider).probeRule(plan.target) === true
    : behindProbeRule(plan);

/**
 * `plan` with `declared` applied over it (FR-6604, FR-6605): run after design's keep rules, so a
 * declared value wins over detection and over a value kept from the previous plan. It sets the
 * web process's port, health route, build folder, Dockerfile, release command, memory and body
 * size, the time a new version gets to answer, that it never runs twice, where the edge's probe rule
 * looks (`security.probeRule`), and the public ports (a native game's where the plan's `portOffset`
 * moves them, {@link movedGamePort}); merges the variables by name ({@link envWith}); makes a declared builder
 * the user's choice (`app.build.chosen: user`; design passes it to `chooseBuilder` first, so its
 * refusal applies) with the declared runtime and probe; and merges the components
 * ({@link withDeclaredComponents}). As
 * design does, an enabled route job gets the generated `CRON_SECRET` and SQLite a `recreate`
 * deploy. Nothing records the fragment in the plan: each design applies it again. `lines` say
 * each declared value that overrode what analyze found ("Used app.port 8080 from
 * opscrew/declared.yaml; analyze found 3000."). `facts` are what analyze detected, not
 * `withDeclaredFacts`'. Undefined `declared` returns `plan` itself.
 * @throws OpsCrewError when the result is not a valid plan, naming the file and each field.
 */
export function applyDeclared(
  plan: DeployPlan,
  declared: DeclaredApp | undefined,
  facts: ProjectFacts,
  previousApp?: DeployPlan["app"],
): { plan: DeployPlan; lines: string[] } {
  if (declared === undefined) return { plan, lines: [] };
  const file = declaredFile(plan.app.key);
  const own = declared.app ?? {};
  const { healthTimeoutSeconds, releaseTimeoutMinutes } = own;
  const times = {
    ...(healthTimeoutSeconds === undefined ? {} : { healthTimeoutSeconds }),
    ...(releaseTimeoutMinutes === undefined ? {} : { releaseTimeoutMinutes }),
  };
  const timed = Object.keys(times);
  const components = withDeclaredComponents(plan, declared, facts, plan.app.key);
  const notWaited = timed.length === 0 ? undefined : noHealthWait(components);
  const merged =
    timed.length === 0 || notWaited !== undefined
      ? components
      : { ...components, deploy: { ...components.deploy, ...times } };
  const env = envWith(merged.app.env, own.env, facts);
  const routeJob = merged.processes.cron.some((job) => job.enabled && job.route !== undefined);
  if (routeJob && !env.some((variable) => variable.name === "CRON_SECRET")) {
    env.push({ name: "CRON_SECRET", secret: true, source: "generated" });
    env.sort(byName);
  }
  const nextBuildBase = buildWith(merged.app.build, own.build, file);
  const nextBuild =
    nextBuildBase !== undefined && own.healthCheck !== undefined && own.build?.probe === undefined
      ? { ...nextBuildBase, probe: "none" as const }
      : nextBuildBase;
  let nextMigrations = merged.app.migrations;
  if (own.releaseCommand !== undefined) {
    const detectedInImage = releaseCommandInImage(facts, nextBuild);
    const matchesDetected =
      own.releaseCommand === detectedInImage || own.releaseCommand === facts.build.releaseCommand;
    if (
      previousApp?.releaseCommand === own.releaseCommand &&
      previousApp.migrations !== undefined
    ) {
      nextMigrations = previousApp.migrations;
    } else if (matchesDetected) {
      nextMigrations = migrationsInImage(facts, own.releaseCommand, nextBuild);
    } else {
      nextMigrations = undefined;
    }
  }
  const {
    migrations: _prevMigrations,
    port: prevPort,
    healthPath: prevHealthPath,
    healthCheck: prevHealthCheck,
    single: prevSingle,
    publicPorts: prevPublicPorts,
    dependsOn: prevDependsOn,
    ...restApp
  } = merged.app;
  const noWeb = own.healthCheck !== undefined;
  const port = noWeb ? undefined : (own.port ?? prevPort);
  const healthPath = noWeb ? undefined : (own.healthPath ?? prevHealthPath);
  const rawHealthCheck = own.port !== undefined ? undefined : (own.healthCheck ?? prevHealthCheck);
  // A native game's declared ports are its own: they go where its `portOffset` moves them.
  const linuxgsm = linuxGsmOf(merged);
  const coercedLinuxGsmHealthCheck = linuxgsm !== undefined && rawHealthCheck?.kind === "linuxgsm";
  const healthCheck = coercedLinuxGsmHealthCheck ? ({ kind: "process" } as const) : rawHealthCheck;
  const ports = linuxgsm?.ports ?? [];
  const offset = linuxgsm?.portOffset ?? 0;
  const publicPorts =
    own.publicPorts?.map((entry) => ({
      ...entry,
      port: movedGamePort(entry.port, ports, 0, offset, entry.protocol),
    })) ?? prevPublicPorts;
  const companions = declared.companions ?? merged.companions;
  // Those the plan had stay while their companions do, as the file's own list replaces them.
  const enabled = new Set((companions ?? []).filter((c) => c.enabled).map((c) => c.name));
  const stillThere = prevDependsOn?.filter((name) => enabled.has(name)) ?? [];
  const dependsOn = own.dependsOn ?? (stillThere.length === 0 ? undefined : stillThere);
  const gone =
    own.dependsOn === undefined ? (prevDependsOn ?? []).filter((name) => !enabled.has(name)) : [];
  const hasCompanionPorts = (companions ?? []).some(
    (c) => c.enabled && (c.publicPorts?.length ?? 0) > 0,
  );
  const hasPublicPorts = (publicPorts !== undefined && publicPorts.length > 0) || hasCompanionPorts;
  const sqlite = merged.storage?.sqlite !== undefined && merged.deploy.strategy !== "recreate";
  // The one security setting an app declares (#629).
  const probeRule = declared.security?.probeRule;
  const usesProbeRule = probeRule !== undefined && hasProbeRule(merged);
  const single = noWeb ? own.single : (own.single ?? prevSingle);
  const applied = checked(
    DeployPlanSchema,
    {
      ...merged,
      ...(usesProbeRule ? { security: { ...merged.security, probeRule } } : {}),
      ...(companions === undefined ? {} : { companions }),
      app: {
        ...restApp,
        ...defined({
          port,
          healthPath,
          healthCheck,
          single,
          publicPorts,
          publicPortsIpv6: own.publicPortsIpv6,
          buildContext: own.buildContext,
          dockerfile: own.dockerfile,
          releaseCommand: own.releaseCommand,
          dependsOn,
          maxBodyMb: own.maxBodyMb,
          capAdd: own.capAdd,
          streaming: own.streaming,
        }),
        ...(nextMigrations === undefined ? {} : { migrations: nextMigrations }),
        env,
        ...defined({ build: nextBuild }),
      },
      ...(noWeb ? { dns: { provider: "none", proxied: false } } : {}),
      // Over every other reason to recreate: it is the one that also keeps later changes out.
      ...(single
        ? { deploy: singleWebDeploy(merged.target, merged.deploy) }
        : noWeb && merged.deploy.strategy !== "recreate"
          ? { deploy: { ...merged.deploy, strategy: "recreate", reason: NO_WEB_RECREATE_NOTE } }
          : hasPublicPorts && merged.deploy.strategy !== "recreate"
            ? {
                deploy: {
                  ...merged.deploy,
                  strategy: "recreate",
                  reason: PUBLIC_PORTS_RECREATE_NOTE,
                },
              }
            : sqlite
              ? { deploy: { ...merged.deploy, strategy: "recreate", reason: SQLITE_RECREATE_NOTE } }
              : {}),
    },
    "",
    file,
  );
  const lines = overrideLines(declared, facts, file);
  if (gone.length > 0) {
    lines.push(
      `Took ${gone.join(", ")} out of app.dependsOn: ${file} has no such companion any more.`,
    );
  }
  if (notWaited !== undefined) {
    lines.push(...timed.map((name) => `app.${name} from ${file} is not used for ${notWaited}.`));
  }
  if (coercedLinuxGsmHealthCheck) {
    lines.push(
      `app.healthCheck: linuxgsm from ${file} is not used for a game server on bare metal (OpsCrew checks its systemd service); used kind: process instead.`,
    );
  }
  const unused =
    probeRule === undefined || (usesProbeRule && guarded(applied))
      ? []
      : [
          usesProbeRule
            ? `security.probeRule from ${file} changes nothing yet: no edge with OpsCrew's probe rule is in front of this app. It counts once Cloudflare's proxy, another edge or, on AWS, CloudFront is.`
            : `security.probeRule from ${file} is not used: OpsCrew puts no probe rule in front of this app.`,
        ];
  return { plan: applied, lines: [...lines, ...unused] };
}

/**
 * `changes` without the code changes a declaration makes unneeded: the `health-endpoint` change
 * when the fragment declares the health route or `healthCheck`, and the `port-config` changes when
 * it declares the port or `healthCheck`. Design calls it on `deriveCodeChanges`' result. `changes`
 * itself without any of them.
 */
export function withoutDeclaredChanges<C extends Pick<CodeChange, "kind">>(
  changes: C[],
  declared: DeclaredApp | undefined,
): C[] {
  const noWeb = declared?.app?.healthCheck !== undefined;
  const health = noWeb || declared?.app?.healthPath !== undefined;
  const port = noWeb || declared?.app?.port !== undefined;
  if (!health && !port) return changes;
  return changes.filter(
    (change) =>
      !(health && change.kind === "health-endpoint") && !(port && change.kind === "port-config"),
  );
}
