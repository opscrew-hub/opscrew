import { isSecretLikely } from "@opscrew/detect";
import {
  type DeclaredApp,
  type ProjectFacts,
  type SelfHostedServiceKind,
  type ServiceKind,
  ServiceKindSchema,
  storageDirsOverlap,
} from "@opscrew/plan-schema";
import { STANDS_FOR, workerName } from "../design/components";
import { mailServerFacts } from "../design/mail-server";

/** The evidence a service or database detection did not find, but the fragment declares, gets. */
const DECLARED_EVIDENCE = "declared.yaml";

/**
 * The kind detection reports (`facts.services[].kind`) for a kind of service OpsCrew runs: the
 * first that design's `STANDS_FOR` gives (Redis for Valkey and Dragonfly, AMQP for RabbitMQ, Kafka
 * for Redpanda), else the kind itself. Garage has none: detection reports object storage from the
 * app's S3 client.
 */
export function detectedKind(kind: SelfHostedServiceKind): ServiceKind | undefined {
  const own = ServiceKindSchema.safeParse(kind);
  return STANDS_FOR[kind]?.[0] ?? (own.success ? own.data : undefined);
}

/** The detected kinds of the services the fragment declares turned on. */
export function declaredKinds(declared: DeclaredApp): ServiceKind[] {
  return (declared.services ?? []).flatMap((service) => {
    const kind = detectedKind(service.kind);
    return kind === undefined || service.enabled === false ? [] : [kind];
  });
}

type EnvVar = ProjectFacts["envVars"][number];
type DeclaredVariable = NonNullable<NonNullable<DeclaredApp["app"]>["env"]>[number];

/**
 * The detected variables with the declared ones laid over them, by name, in name order: a
 * variable is secret when detection or the fragment says so (a declared one detection does not
 * find, also when its name looks secret), and `optional` gives it a default or takes it away.
 */
function envVarsWith(detected: readonly EnvVar[], declared: readonly DeclaredVariable[]): EnvVar[] {
  const vars = new Map(detected.map((variable) => [variable.name, variable]));
  for (const variable of declared) {
    const found: EnvVar = vars.get(variable.name) ?? {
      name: variable.name,
      files: [],
      clientExposed: false,
      secretLikely: isSecretLikely(variable.name),
    };
    const { hasDefault: _default, ...was } = found;
    const hasDefault = variable.optional ?? found.hasDefault;
    vars.set(variable.name, {
      ...was,
      secretLikely: was.secretLikely || variable.secret === true,
      ...(hasDefault === true ? { hasDefault } : {}),
    });
  }
  return [...vars.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * `facts` with what `declared` says about the app laid over them, for the interview and design to
 * read as detection's (research Q4): the port and health route; the variables by name, secret when
 * either says so ({@link envVarsWith}); each declared service's kind, without the hosted service of
 * that kind, so the interview does not ask to keep it and design runs it; a detected worker's
 * command and `single`, matched by its name in the plan (`workerName`); the folder the app keeps;
 * and a declared SQLite database as a database the app uses. What detection cannot hold is merged
 * into the plan instead (`applyDeclared`): workers and cron jobs detection does not find (its
 * jobs have no names), and SQLite's folder. Undefined `declared` returns `facts` itself,
 * and a declared mail server leaves nothing of an app in them ({@link mailServerFacts}).
 */
export function withDeclaredFacts(
  facts: ProjectFacts,
  declared: DeclaredApp | undefined,
): ProjectFacts {
  if (declared === undefined) return facts;
  if (declared.mailServer !== undefined) return mailServerFacts(facts);
  const { app, processes, storage } = declared;
  const kinds = declaredKinds(declared);
  const used = [...kinds, ...(storage?.sqlite === undefined ? [] : ["sqlite" as const])];
  const services = [...facts.services];
  for (const kind of used) {
    if (!services.some((service) => service.kind === kind)) {
      services.push({ kind, evidence: [DECLARED_EVIDENCE] });
    }
  }
  const hosted = facts.hostedServices?.filter((service) => !kinds.includes(service.kind));
  const workers = facts.workers?.map((worker) => {
    const own = processes?.workers?.find((entry) => entry.name === workerName(worker.name));
    return own === undefined
      ? worker
      : { ...worker, command: own.command, single: own.single ?? worker.single };
  });
  // Without a hosted service left, the field goes, as detection leaves it out.
  // A declared `app.healthCheck` turns off the detected web port and health route (research Q6).
  const {
    hostedServices: _hosted,
    port: detectedPort,
    healthEndpoint: detectedHealth,
    files: detectedFiles,
    ...rest
  } = facts;
  const noWeb = app?.healthCheck !== undefined;
  const port = noWeb ? undefined : (app?.port ?? detectedPort);
  const healthEndpoint = noWeb ? undefined : (app?.healthPath ?? detectedHealth);
  // If `declared.storage.volumes` already covers the folder analyze detected as `files` (and
  // `declared.storage.files` is absent), drop the detected `files` so design does not emit an
  // overlapping `storage.files` next to `storage.volumes`.
  const filesOverlappedByVolumes =
    storage?.files === undefined &&
    detectedFiles !== undefined &&
    (storage?.volumes ?? []).some((volume) =>
      storageDirsOverlap(detectedFiles.dir, volume.dir, facts.build.workdir),
    );
  // The folder only: how a snapshot copies it (`snapshot`) is the plan's.
  const files =
    storage?.files === undefined
      ? filesOverlappedByVolumes
        ? undefined
        : detectedFiles
      : { dir: storage.files.dir };
  return {
    ...rest,
    ...(port === undefined ? {} : { port }),
    ...(healthEndpoint === undefined ? {} : { healthEndpoint }),
    ...(app?.env === undefined ? {} : { envVars: envVarsWith(facts.envVars, app.env) }),
    services,
    ...(hosted !== undefined && hosted.length > 0 ? { hostedServices: hosted } : {}),
    ...(workers === undefined ? {} : { workers }),
    ...(files === undefined ? {} : { files }),
  };
}
