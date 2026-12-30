import { type DeclaredApp, PHP_BUILD_FIELD_KINDS } from "@opscrew/plan-schema";

/** Target categories that use only a subset of `opscrew/declared.yaml` (FR-6607, spec Edge Cases). */
export type DeclaredTargetKind = "serverless" | "serverless-static" | "hosting" | "managed-cloud";

type DeclaredWeb = NonNullable<DeclaredApp["app"]>;

// `healthCheck` is never stripped on any target (feature 068, research Q6): a non-web app on a
// refused target stops design with FR-6803's reason rather than reporting `healthCheck` not used.
// Nor is `single` (#623): a promise that can't be kept is refused, never dropped.
const MANAGED_CLOUD_APP_FIELDS = new Set<keyof DeclaredWeb>([
  "port",
  "healthPath",
  "healthCheck",
  "single",
  "streaming",
  "releaseCommand",
  "env",
]);
const SERVERLESS_APP_FIELDS = new Set<keyof DeclaredWeb>([
  "port",
  "healthPath",
  "healthCheck",
  "single",
  "buildContext",
  "env",
]);
const SERVERLESS_STATIC_APP_FIELDS = new Set<keyof DeclaredWeb>([
  "healthCheck",
  "single",
  "buildContext",
  "env",
]);
const HOSTING_APP_FIELDS = new Set<keyof DeclaredWeb>([
  "port",
  "healthPath",
  "healthCheck",
  "single",
  "streaming",
  "buildContext",
  "releaseCommand",
  "releaseTimeoutMinutes",
  "env",
]);

const APP_FIELD_ORDER: readonly (keyof DeclaredWeb)[] = [
  "port",
  "healthPath",
  "healthCheck",
  "healthTimeoutSeconds",
  "releaseTimeoutMinutes",
  "single",
  "streaming",
  "buildContext",
  "dockerfile",
  "releaseCommand",
  "dependsOn",
  "memoryMb",
  "maxBodyMb",
  "capAdd",
  "env",
  "build",
];

/**
 * Strips the parts of `declared` that `kind` cannot use (FR-6607, research Q8) and returns one
 * plain sentence per stripped part ("<field> from <file> is not used on <targetLabel>.").
 * `app.healthCheck` is kept on every target (never stripped or reported as "not used") so design
 * refuses unsupported targets plainly with the no-web reason (FR-6803), and `app.single` likewise.
 * - `managed-cloud` (AWS, Azure, Google Cloud): keeps only `app.port`, `app.healthPath`,
 *   `app.healthCheck`, `app.streaming`, `app.releaseCommand`, `app.env` and the PHP fields of
 *   `app.build` (083: the managed design builds the PHP runtime's image from them); the rest of `app.build` is reported per field.
 * - Every kind strips `app.capAdd`: none runs a container of the app to add capabilities to.
 * - `serverless` (server-rendered Cloudflare hosting): strips `processes`, `services`, `storage`,
 *   and image/server-only `app` fields (`streaming`, `healthTimeoutSeconds`,
 *   `releaseTimeoutMinutes`, `dockerfile`, `releaseCommand`, `memoryMb`, `maxBodyMb`, `build`).
 * - `serverless-static` (static Cloudflare hosting, GitHub Pages): also strips `app.port` and `app.healthPath`.
 * - `hosting` (a hosting account): strips `processes`, `services`, and image-only `app` fields
 *   (`healthTimeoutSeconds`, `dockerfile`, `memoryMb`, `maxBodyMb`, `build`).
 * - `runs` keeps `processes.workers` and `processes.cron`, for a managed cloud's compute that runs
 *   them; `runs.routes` keeps of the jobs those that call a route.
 * Every kind strips `companions`, `app.dependsOn` that names them, and `game` (the game-server action agent runs only on a server).
 * `security` is kept on every target.
 * Undefined `declared` returns `{ declared: undefined, notUsed: [] }`.
 */
export function declaredForTarget(
  declared: DeclaredApp | undefined,
  kind: DeclaredTargetKind,
  targetLabel: string,
  file: string,
  runs: { readonly workers?: boolean; readonly cron?: boolean; readonly routes?: boolean } = {},
): { declared: DeclaredApp | undefined; notUsed: string[] } {
  if (declared === undefined) return { declared: undefined, notUsed: [] };
  const allowedApp =
    kind === "managed-cloud"
      ? MANAGED_CLOUD_APP_FIELDS
      : kind === "serverless-static"
        ? SERVERLESS_STATIC_APP_FIELDS
        : kind === "serverless"
          ? SERVERLESS_APP_FIELDS
          : HOSTING_APP_FIELDS;
  const notUsed: string[] = [];
  const unused = (field: string) =>
    notUsed.push(`${field} from ${file} is not used on ${targetLabel}.`);

  const keptApp: Record<string, unknown> = {};
  if (declared.app !== undefined) {
    for (const key of APP_FIELD_ORDER) {
      const value = declared.app[key];
      if (value === undefined) continue;
      if (allowedApp.has(key)) keptApp[key] = value;
      else if (key === "build" && kind === "managed-cloud") {
        const build = declared.app.build ?? {};
        const php = Object.keys(build).filter((field) =>
          Object.hasOwn(PHP_BUILD_FIELD_KINDS, field),
        );
        if (php.length === 0) {
          unused("app.build");
          continue;
        }
        keptApp.build = Object.fromEntries(
          php.map((field) => [field, build[field as keyof typeof build]]),
        );
        for (const field of Object.keys(build)) {
          if (!php.includes(field)) unused(`app.build.${field}`);
        }
      } else unused(`app.${key}`);
    }
  }

  const { workers, cron: jobs } = declared.processes ?? {};
  const cron = runs.routes === true ? jobs?.filter((job) => job.route !== undefined) : jobs;
  const runsCron = runs.cron === true || (cron !== undefined && cron.length > 0 && runs.routes);
  const processes = {
    ...(runs.workers === true && workers !== undefined ? { workers } : {}),
    ...(runsCron && cron !== undefined ? { cron } : {}),
  };
  if (runs.workers !== true && !runsCron) {
    if (declared.processes !== undefined) unused("processes");
  } else {
    if (runs.workers !== true && workers !== undefined) unused("processes.workers");
    if (!runsCron && cron !== undefined) unused("processes.cron");
    else if (jobs !== undefined && cron !== jobs) {
      for (const { name, route } of jobs) {
        if (route === undefined) unused(`processes.cron (${name}, a command)`);
      }
    }
  }
  if (declared.services !== undefined) unused("services");
  if (declared.companions !== undefined) unused("companions");
  if (declared.game !== undefined) unused("game");
  const keepStorage = kind === "hosting";
  let keptStorage: DeclaredApp["storage"];
  if (!keepStorage && declared.storage !== undefined) {
    unused("storage");
  } else if (keepStorage && declared.storage !== undefined) {
    const { volumes, ...restStorage } = declared.storage;
    if (volumes !== undefined) unused("storage.volumes");
    if (Object.keys(restStorage).length > 0) keptStorage = restStorage;
  }

  // Whether an edge's probe rule is there to use it is the plan's to say (`applyDeclared`).
  const { security } = declared;
  const hasApp = Object.keys(keptApp).length > 0;
  const hasStorage = keptStorage !== undefined;
  if (!hasApp && !hasStorage && security === undefined && Object.keys(processes).length === 0) {
    return { declared: undefined, notUsed };
  }
  return {
    declared: {
      schemaVersion: declared.schemaVersion,
      ...(hasApp ? { app: keptApp as DeclaredWeb } : {}),
      ...(Object.keys(processes).length === 0 ? {} : { processes }),
      ...(hasStorage ? { storage: keptStorage } : {}),
      ...(security === undefined ? {} : { security }),
    },
    notUsed,
  };
}
