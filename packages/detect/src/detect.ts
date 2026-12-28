import { readFile } from "node:fs/promises";
import { basename, posix, resolve } from "node:path";
import { exists, stripBom, zodIssues } from "@opscrew/core";
import {
  type AppKind,
  type EnvUrlScheme,
  type Language,
  type ProjectFacts,
  ProjectFactsSchema,
} from "@opscrew/plan-schema";
import { normalizeAppDir, unknownAppDirError } from "./app-dir";
import {
  type ComposeRedisEngine,
  composeRedisEngines,
  composeUsesRedis,
  type EnvUrl,
  encryptedEnvText,
  envFileSchemes,
  envFileUrls,
  envFileValue,
  hostedService,
  isCommittedEnvFile,
  isComposeFile,
  isDotenvName,
  prefixedConfigNames,
} from "./connections";
import {
  type EnvRead,
  extractPhpEnvReads,
  extractViteEnvReads,
  isClientExposed,
  isEnvExampleFile,
  isSecretLikely,
  parseEnvExampleKeys,
} from "./env";
import { listProjectFiles } from "./files";
import {
  type AppKindHints,
  appKindOf,
  type DetectedFramework,
  defaultPort,
  detectFrameworks,
  effectiveRoles,
  type FrameworkRole,
  hasAstroAdapter,
  isServerUnit,
} from "./frameworks";
import { readGitInfo } from "./git";
import { LARAVEL_CONFIG_DEFAULTS } from "./laravel-config";
import {
  type DependencyEcosystem,
  findDependency,
  matchesWorkspace,
  parseJson,
  type ReadText,
  readUnits,
  type Unit,
  workspaceDependencies,
  workspacePatterns,
} from "./manifests";
import {
  basenameRel,
  depthOf,
  dirnameRel,
  isWithin,
  joinRel,
  relativeTo,
  sortStrings,
  toFsPath,
  uniqueSorted,
} from "./paths";
import { detectPlatform } from "./platform";
import { detectWorkers, inProcessSchedulerNote, vercelCronJobs } from "./processes";
import { detectRelease } from "./release";
import { byDepth, inFolder } from "./release/context";
import { runtimeEvidence } from "./runtime-evidence";
import { declaredRuntimeVersions, firstLine } from "./runtime-versions";
import { detectSeed } from "./seed";
import {
  addComposeRedisEngines,
  addDependencyServices,
  addDjangoServices,
  addEnvServices,
  addLaravelRedis,
  addPrismaServices,
  LARAVEL_REDIS_SETTINGS,
  laravelConfigDefault,
  REDIS_MODULE_CALLERS,
  ServiceCollector,
  withLaravelDbUrl,
  withUrlVariables,
} from "./services";
import { manifestlessSiteDirs } from "./site";
import {
  type AppSources,
  BUILT_IN_HEALTH_FILES,
  builtInHealthEndpoint,
  callsRedisModules,
  healthRouteFromPath,
  isAppCodeFile,
  isEnvSourceFile,
  isNonAppEnvDir,
  isRuntimeCodeFile,
  isSourceFile,
  LARAVEL_ROUTE_FILE,
  nestRoutePath,
  nextBasePathLiteral,
  portsInCommand,
  pythonModule,
  type SourceSignals,
  scanSource,
} from "./sources";
import { detectStatelessIssues } from "./stateless";
import {
  detectGoogleStorage,
  detectObjectStorage,
  detectSqlite,
  googleStorageMarkers,
  usesGoogleClient,
} from "./storage";
import { vercelRouting } from "./vercel-routing";
import { dockerfileStorage, dockerfileWorkdir, fileCapabilityNote } from "./workdir";

/** Options for {@link detectProject}. */
export interface DetectOptions {
  /** Maximum number of files to inspect (default 20,000). */
  maxFiles?: number;
  /**
   * Repo-relative directory of the app to describe (a workspace member, a detected subdirectory
   * app, or `.` for the root). Trailing slashes, `./` prefixes and backslashes are accepted. When
   * set, `appCandidates` is empty and other deployable apps are left out of the facts. An unknown
   * directory throws an `OpsCrewError` (`INVALID_INPUT`) listing the candidates.
   */
  appDir?: string;
  /**
   * The paths outside `appDir` that are the app's too (its plan's `app.sharedPaths`). An app in a
   * folder takes its variables, services and frameworks from its folder, its workspace packages
   * and these paths only.
   */
  sharedPaths?: string[];
  /**
   * Whether what lies at the repository root outside every app and package folder is the app's
   * too when it sits in a folder: the root `package.json`'s dependencies, the root's committed env
   * files (`.env.example`), compose files and Prisma schemas. Default true (the repository's first
   * app); false for a further app.
   */
  rootFiles?: boolean;
}

/** Full detection result: the facts plus context the caller may turn into warnings or risks. */
export interface ProjectDetection {
  facts: ProjectFacts;
  /** Repo-relative directory of the app the facts describe (`.` for the root). */
  appDir: string;
  /**
   * Directories of deployable apps when several qualify (monorepos); the facts then describe the
   * repository root and the interview should ask which one to deploy. Empty otherwise.
   */
  appCandidates: string[];
  /** True when the file walk stopped at `maxFiles`; detection may be incomplete. */
  truncated: boolean;
}

interface UnitInfo {
  unit: Unit;
  frameworks: DetectedFramework[];
  hints: AppKindHints;
  roles: Set<FrameworkRole>;
  appKind: AppKind;
  /** The unit's `next.config.*` text, read when it uses Next.js. */
  nextConfig: string | undefined;
  /** The unit's `astro.config.*` text, read when it uses Astro. */
  astroConfig: string | undefined;
}

const NEXT_CONFIG = /^next\.config\.[cm]?[jt]s$/;
const ASTRO_CONFIG = /^astro\.config\.[cm]?[jt]s$/;
const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/;
/** Dockerfiles for development, tests or local runs: `Dockerfile.dev`, `test.Dockerfile`. */
const DEV_DOCKERFILE =
  /^(?:dockerfile\.(?:dev|development|test|local)|(?:dev|development|test|local)\.dockerfile)$/i;
/** Where `sail:publish` puts Laravel Sail's runtime Dockerfile, relative to the app. */
const SAIL_DOCKERFILE = /^docker\/[^/]+\/Dockerfile$/;
/** Laravel Sail's settings for its development container. */
const SAIL_SETTINGS = new Set(["WWWUSER", "WWWGROUP"]);

/** The package managers of a JavaScript project. */
export type JsPackageManager = "npm" | "pnpm" | "yarn" | "bun";
type PyPackageManager = "pip" | "poetry" | "uv" | "pipenv";

const LANGUAGE_BY_EXTENSION: Record<string, Language> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  go: "go",
  rb: "ruby",
  php: "php",
  java: "java",
  rs: "rust",
  cs: "other",
  kt: "other",
  swift: "other",
  scala: "other",
  ex: "elixir",
  exs: "elixir",
  dart: "other",
};

const PYTHON_SERVER_FRAMEWORKS = new Set(["fastapi", "flask", "django"]);

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

function detectLanguages(files: readonly string[], units: readonly Unit[]): Language[] {
  const languages = new Set<Language>();
  for (const file of files) {
    const name = basenameRel(file);
    // Tool configuration (vite.config.js, .eslintrc.cjs) does not define the app's language, nor
    // do the scripts of tools in hidden folders (.github/, a spec tool's .specify/scripts/*.py).
    if (/\.config\.[cm]?[jt]s$/.test(name) || /^\.[\w-]+rc\.[cm]?js$/.test(name)) continue;
    if (/(?:^|\/)\.[^/]+\//.test(file)) continue;
    const dot = name.lastIndexOf(".");
    const language = dot > 0 ? LANGUAGE_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] : undefined;
    if (language) languages.add(language);
  }
  for (const unit of units) {
    const names = new Set(unit.manifests.map(basenameRel));
    if (unit.packageJson && !languages.has("typescript")) languages.add("javascript");
    if (unit.python) languages.add("python");
    if (names.has("Gemfile")) languages.add("ruby");
    if (names.has("composer.json")) languages.add("php");
    if (names.has("go.mod")) languages.add("go");
    if (names.has("Cargo.toml")) languages.add("rust");
    if (names.has("mix.exs")) languages.add("elixir");
  }
  return sortStrings(languages) as Language[];
}

function jsInstallCommand(pm: JsPackageManager, locked: boolean, berry: boolean): string {
  switch (pm) {
    case "npm":
      return locked ? "npm ci" : "npm install";
    case "pnpm":
      return locked ? "pnpm install --frozen-lockfile" : "pnpm install";
    case "yarn":
      if (berry) return locked ? "yarn install --immutable" : "yarn install";
      return locked ? "yarn install --frozen-lockfile" : "yarn install";
    case "bun":
      return locked ? "bun install --frozen-lockfile" : "bun install";
  }
}

/** How the package manager runs a package's binary: `npx`, `pnpm exec`, `yarn`, `bunx`. */
export function jsExec(pm: JsPackageManager): string {
  return { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" }[pm];
}

/** Scripts that start the built app for production, preferred over `start`. */
const PRODUCTION_SCRIPTS = ["start:prod", "start:production"] as const;

/**
 * A `start` script that compiles, watches or runs TypeScript at boot. Such a script fails in the
 * image (the non-root user cannot rewrite the build output) or needs dev dependencies.
 */
const DEV_RUNNER = /(?:^|[\s;&|])(?:nest\s+start|ts-node(?:-dev)?|tsx|nodemon)\b|--watch\b/;

/**
 * The built entry point to run instead of a dev-runner `start`: `node dist/main` for `nest start`
 * with a build script (Nest's default output), else `node <main>` when `main` names a JavaScript
 * file outside `src/`. Undefined when neither can be inferred.
 */
function builtEntryPoint(
  scripts: Record<string, string>,
  main: string | undefined,
): string | undefined {
  if (/\bnest\s+start\b/.test(scripts.start ?? "") && scripts.build) return "node dist/main";
  const entry = main?.replace(/^\.\//, "");
  if (entry && /\.[cm]?js$/.test(entry) && !entry.startsWith("src/")) return `node ${entry}`;
  return undefined;
}

/** `pm run <script>` (or the workspace-filtered form for a monorepo member). */
export function jsRun(
  pm: JsPackageManager,
  script: string,
  member?: { name: string; dir: string },
) {
  const start = script === "start";
  if (member) {
    switch (pm) {
      case "pnpm":
        return `pnpm --filter ${member.name} ${start ? "start" : `run ${script}`}`;
      case "npm":
        return `npm ${start ? "start" : `run ${script}`} --workspace=${member.dir}`;
      case "yarn":
        return `yarn workspace ${member.name} ${start ? "start" : `run ${script}`}`;
      case "bun":
        return `bun run --filter ${member.name} ${script}`;
    }
  }
  if (start) return pm === "bun" ? "bun run start" : `${pm} start`;
  return `${pm} run ${script}`;
}

/**
 * True for the files OpsCrew writes into the repository: the root `opscrew/` folder and its own
 * `.github/workflows/opscrew-*.yml`. A folder named `opscrew` below the root stays the app's.
 */
function isOpsCrewFile(file: string): boolean {
  return file.startsWith("opscrew/") || /^\.github\/workflows\/opscrew-[^/]*\.ya?ml$/.test(file);
}

/** The first port the Dockerfile text (or one stage of it) names with `EXPOSE`. */
function exposedPortOf(text: string | undefined): number | undefined {
  const port = Number(/^[ \t]*EXPOSE[ \t]+(\d{1,5})\b/im.exec(text ?? "")?.[1]);
  return port > 0 && port <= 65535 ? port : undefined;
}

/** Detects repository facts and returns them with the app directory and monorepo candidates. */
export async function detectProjectDetails(
  root: string,
  options: DetectOptions = {},
): Promise<ProjectDetection> {
  const absRoot = resolve(root);
  const listing = await listProjectFiles(
    absRoot,
    options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles },
  );
  const files = listing.files.filter((file) => !isOpsCrewFile(file));
  const fileSet = new Set(files);
  // Only files that survived the walk (ignore rules, size limit) are ever read.
  const read: ReadText = async (path) => {
    if (!fileSet.has(path)) return undefined;
    try {
      return stripBom(await readFile(toFsPath(absRoot, path), "utf8"));
    } catch {
      return undefined;
    }
  };
  const filesIn = (dir: string, test: (name: string) => boolean) =>
    files.filter((file) => dirnameRel(file) === dir && test(basenameRel(file)));

  const [git, units] = await Promise.all([readGitInfo(absRoot), readUnits(files, read)]);

  // Per-unit frameworks and app kind.
  const infos: UnitInfo[] = [];
  for (const unit of units) {
    const frameworks = detectFrameworks(unit);
    const names = new Set(frameworks.map((f) => f.name));
    const nextConfig = names.has("next")
      ? await read(filesIn(unit.dir, (n) => NEXT_CONFIG.test(n))[0] ?? "")
      : undefined;
    const astroConfig = names.has("astro")
      ? await read(filesIn(unit.dir, (n) => ASTRO_CONFIG.test(n))[0] ?? "")
      : undefined;
    const hints: AppKindHints = {
      nextStaticExport: /\boutput\s*:\s*["'`]export["'`]/.test(nextConfig ?? ""),
      astroServer:
        hasAstroAdapter(unit) ||
        /\badapter\s*:|\boutput\s*:\s*["'`](?:server|hybrid)["'`]/.test(astroConfig ?? ""),
      djangoTemplates: files.some(
        (file) =>
          isWithin(unit.dir, file) &&
          /(?:^|\/)templates\/.+\.html?$/i.test(relativeTo(unit.dir, file)),
      ),
      // Symfony, and WordPress installed with Composer into `public/`, are served like a plain PHP
      // app from that folder (Bedrock serves `web/`, so it has no `public/index.php`).
      plainPhp:
        frameworks.every((f) => f.name === "symfony" || f.name === "wordpress") &&
        unit.manifests.includes(joinRel(unit.dir, "composer.json")) &&
        fileSet.has(joinRel(unit.dir, "public/index.php")),
    };
    infos.push({
      unit,
      frameworks,
      hints,
      roles: effectiveRoles(unit, frameworks, hints),
      appKind: appKindOf(unit, frameworks, hints),
      nextConfig,
      astroConfig,
    });
  }
  const rootInfo = infos.find((info) => info.unit.dir === ".");
  const rootPackage = rootInfo?.unit.packageJson;

  // Monorepo layout and the deployable app.
  const monorepo =
    rootPackage?.workspaces !== undefined ||
    ["pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json"].some((f) => fileSet.has(f));
  let patterns = workspacePatterns(
    rootPackage,
    await read("pnpm-workspace.yaml"),
    await read("lerna.json"),
  );
  if (monorepo && patterns.length === 0) patterns = ["apps/*", "packages/*"];
  const nested = infos.filter((info) => info.unit.dir !== ".");
  // A site with no manifest (a Hugo site) is an app folder too, unless it lies in an app's folder.
  const appDirs = (monorepo ? nested : infos).map((info) => info.unit.dir);
  const sites: UnitInfo[] = (await manifestlessSiteDirs(files))
    .filter((dir) => !appDirs.some((app) => isWithin(app, dir)))
    .map((dir) => ({
      unit: { dir, manifests: [], dependencies: [] },
      frameworks: [],
      hints: {
        nextStaticExport: false,
        astroServer: false,
        djangoTemplates: false,
        plainPhp: false,
      },
      roles: new Set(),
      appKind: "unknown",
      nextConfig: undefined,
      astroConfig: undefined,
    }));
  const members = [
    ...(monorepo ? nested.filter((info) => matchesWorkspace(info.unit.dir, patterns)) : nested),
    ...sites,
  ];
  let deployable = members.filter((info) => isServerUnit(info.unit, info.roles));
  if (deployable.length === 0) {
    deployable = members.filter((info) => info.appKind !== "unknown" || sites.includes(info));
  }
  const deployableDirs = sortStrings(deployable.map((info) => info.unit.dir));

  let primary: UnitInfo | undefined;
  let appCandidates: string[] = [];
  // Other apps left out of the facts when the caller chose one app explicitly.
  let otherApps: string[] = [];
  if (options.appDir !== undefined) {
    const wanted = normalizeAppDir(options.appDir);
    if (wanted === ".") {
      primary = rootInfo;
    } else {
      primary = members.find((info) => info.unit.dir === wanted);
      if (!primary) throw unknownAppDirError(options.appDir, deployableDirs);
      otherApps = deployableDirs.filter((dir) => dir !== wanted && !isWithin(dir, wanted));
    }
  } else if (!monorepo && rootInfo) {
    primary = rootInfo;
  } else if (deployable.length === 1) {
    primary = deployable[0];
  } else {
    primary = rootInfo;
    appCandidates = deployableDirs;
  }
  // The local packages the build uses, from every member (also those left out of the facts).
  const workspacePackages =
    monorepo && primary
      ? workspaceDependencies(
          primary.unit,
          members.map((info) => info.unit),
        )
      : [];
  // A workspace package the app uses is part of it, never another app (it may look deployable).
  otherApps = otherApps.filter((dir) => !workspacePackages.includes(dir));
  const inScope = (path: string) => !otherApps.some((dir) => isWithin(dir, path));
  const scopedFiles = otherApps.length > 0 ? files.filter(inScope) : files;
  const scopedMembers = members.filter((info) => inScope(info.unit.dir));
  const appDir = primary?.unit.dir ?? ".";
  // An app in a folder is its folder, its workspace packages and its shared paths: its variables,
  // services and frameworks come from there only, never from the repository's other folders (its
  // scripts, other apps). The first app also has the root's own files (`rootFiles`). The app at
  // the root reads the whole repository.
  const ownPaths = [
    appDir,
    ...workspacePackages,
    ...(options.sharedPaths ?? []).map(normalizeAppDir),
  ];
  const isOwn = (path: string) => ownPaths.some((dir) => isWithin(dir, path));
  const ownFiles = scopedFiles.filter(isOwn);
  const rootFiles = options.rootFiles !== false;
  /** The app's file, or one of the root's own files outside every member's folder. */
  const isOwnOrRoot = (file: string) =>
    isOwn(file) || (rootFiles && !members.some((info) => isWithin(info.unit.dir, file)));
  const relevant = (rootInfo ? [rootInfo, ...scopedMembers] : scopedMembers).filter(
    (info) => isOwn(info.unit.dir) || (rootFiles && info === rootInfo),
  );
  const appPackage = primary?.unit.packageJson;
  const appKind: AppKind = primary?.appKind ?? "unknown";
  const plainPhp = primary?.hints.plainPhp === true;
  const appFrameworkNames = new Set(primary?.frameworks.map((f) => f.name) ?? []);
  const searchDirs = uniqueSorted([appDir, "."]).sort((a, b) => depthOf(b) - depthOf(a));
  const findIn = (name: string) =>
    searchDirs.map((dir) => joinRel(dir, name)).find((p) => fileSet.has(p));

  // Source signals (env names, ports, health routes, Python app objects, URL schemes).
  const signals = new Map<string, SourceSignals>();
  await mapLimit(scopedFiles.filter(isSourceFile), 16, async (file) => {
    const text = await read(file);
    if (text !== undefined) signals.set(file, scanSource(text));
  });

  const ownRootsByDepth = [...ownPaths].sort((a, b) => depthOf(b) - depthOf(a));
  const relToOwn = (file: string): string => {
    const owner = ownRootsByDepth.find((dir) => isWithin(dir, file));
    return owner ? relativeTo(owner, file) : file;
  };
  const envFiles: { path: string; text: string }[] = [];
  const encryptedEnvFiles = new Set<string>();
  for (const path of scopedFiles.filter(
    (file) =>
      (isCommittedEnvFile(file) || isDotenvName(file)) &&
      !isNonAppEnvDir(relToOwn(file)) &&
      (isOwn(file) || (rootFiles && dirnameRel(file) === ".")),
  )) {
    const text = (await read(path)) ?? "";
    const readable = encryptedEnvText(path, text);
    if (readable !== undefined) encryptedEnvFiles.add(path);
    else if (!isCommittedEnvFile(path)) continue;
    envFiles.push({ path, text: readable ?? text });
  }
  const envTexts = envFiles.map((file) => file.text);
  const ownSignals = new Map([...signals].filter(([file]) => isOwn(file)));
  const envSignals = new Map([...ownSignals].filter(([file]) => isEnvSourceFile(relToOwn(file))));
  // PHP code's reads of the app's variables (`vendor/` is never walked).
  const phpReads: EnvRead[] = [];
  const phpFiles = ownFiles.filter(
    (file) => file.endsWith(".php") && isEnvSourceFile(relToOwn(file)),
  );
  await mapLimit(phpFiles, 16, async (file) => {
    phpReads.push(...extractPhpEnvReads((await read(file)) ?? ""));
  });
  // The defaults of Laravel's own config files that the app does not publish.
  if (appFrameworkNames.has("laravel")) {
    for (const [file, names] of Object.entries(LARAVEL_CONFIG_DEFAULTS)) {
      if (fileSet.has(joinRel(appDir, `config/${file}`))) continue;
      for (const name of names) phpReads.push({ name, hasDefault: true });
    }
  }
  const viteReads = await viteConfigReads(appDir, filesIn, fileSet, read);
  const collected = collectEnvVars(envSignals, viteReads, envFiles, encryptedEnvFiles, phpReads);
  const { configUrlSchemes, envUrls } = collected;
  // Laravel Sail's development settings (the container user's ids) are never asked.
  const sail =
    primary !== undefined && findDependency(primary.unit, "composer", "laravel/sail") !== undefined;
  const envVars = sail
    ? collected.envVars.map((envVar) =>
        SAIL_SETTINGS.has(envVar.name) ? { ...envVar, hasDefault: true } : envVar,
      )
    : collected.envVars;
  const envNames = envVars.map((envVar) => envVar.name);
  let composeRedis = false;
  const composeEngines = new Set<ComposeRedisEngine>();
  for (const file of scopedFiles.filter((f) => isComposeFile(f) && isOwnOrRoot(f))) {
    const text = (await read(file)) ?? "";
    if (composeUsesRedis(text)) composeRedis = true;
    for (const engine of composeRedisEngines(text)) composeEngines.add(engine);
  }
  const redisModuleCalls = await redisModuleCallers(relevant, ownFiles, read);

  // Services. Celery's broker is the `*BROKER*` variable's URL.
  const pythonUrlSchemes = new Set<string>();
  let pythonS3 = false;
  // Python's own sqlite3 module and SQLAlchemy need no dependency for SQLite: the code shows it.
  let sqliteConnect = false;
  let sqliteUrl = false;
  for (const [file, found] of ownSignals) {
    if (!file.endsWith(".py")) continue;
    for (const scheme of found.urlSchemes) pythonUrlSchemes.add(scheme);
    if (!isRuntimeCodeFile(file)) continue;
    if (found.markers.some((m) => m === "s3-client" || m === "presigned-upload")) pythonS3 = true;
    if (found.sqliteConnects.length > 0 || found.usesSqlite) sqliteConnect = true;
    if (found.sqliteUrls.length > 0) sqliteUrl = true;
  }
  const brokerScheme = envVars.find(
    (envVar) => /(?:^|_)BROKER(?:_|$)/.test(envVar.name) && envVar.urlScheme !== undefined,
  )?.urlScheme;
  const services = new ServiceCollector();
  for (const info of relevant) {
    addDependencyServices(services, info.unit, {
      pythonUrlSchemes,
      configUrlSchemes,
      composeRedis,
      ...(brokerScheme ? { brokerScheme } : {}),
      pythonS3,
      redisModuleCalls,
    });
  }
  for (const file of scopedFiles.filter((f) => f.endsWith(".prisma") && isOwnOrRoot(f))) {
    addPrismaServices(
      services,
      (await read(file)) ?? "",
      relevant.map((info) => info.unit),
    );
  }
  const settingsFiles = ownFiles.filter((f) => /(?:^|\/)settings(?:\.py|\/[^/]+\.py)$/.test(f));
  const settingsTexts = new Map<string, string>();
  for (const file of settingsFiles) {
    const text = (await read(file)) ?? "";
    settingsTexts.set(file, text);
    addDjangoServices(services, text);
  }
  // A SQLite URL in code next to a server database's driver or config is a fallback, such as a
  // local default, not the app's database.
  const serverDatabase = (["postgres", "mysql", "mariadb"] as const).some((kind) =>
    services.has(kind),
  );
  if (sqliteConnect || (sqliteUrl && !serverDatabase)) services.add("sqlite", "code:sqlite");
  const dbConnection = envTexts
    .map((text) => envFileValue(text, "DB_CONNECTION"))
    .find((value) => value !== undefined);
  addEnvServices(services, envVars, envUrls, dbConnection);
  // Laravel's queue, cache and session stores: the env example's value, else the config default.
  const laravelSettings: string[] = [];
  for (const [name, configFile] of LARAVEL_REDIS_SETTINGS) {
    const value = envTexts.map((text) => envFileValue(text, name)).find((v) => v !== undefined);
    const fallback = laravelConfigDefault((await read(joinRel(appDir, configFile))) ?? "", name);
    if (value !== undefined) laravelSettings.push(`env:${name}=${value}`);
    else if (fallback !== undefined) laravelSettings.push(`config:${name}=${fallback}`);
  }
  addLaravelRedis(services, laravelSettings);
  addComposeRedisEngines(services, composeEngines);
  const urlServices = withUrlVariables(services.toList(), envNames, envUrls);
  const serviceList = appFrameworkNames.has("laravel")
    ? withLaravelDbUrl(urlServices, envNames, dbConnection)
    : urlServices;
  // An app on Supabase's client already has its `supabase` service.
  const supabase = serviceList.some((service) => service.kind === "supabase");
  const hostedServices = [...envUrls]
    .flatMap(([variable, url]) => {
      const hosted = hostedService(url);
      if (!hosted || (supabase && hosted.provider === "Supabase")) return [];
      return [{ kind: hosted.kind, variable, provider: hosted.provider }];
    })
    .sort((a, b) => (a.variable < b.variable ? -1 : 1));
  const runtimeDependencies = relevant.flatMap((info) =>
    info.unit.dependencies.filter((dep) => !dep.dev),
  );

  // Platform fingerprints.
  const platformUnits = [...new Set([rootInfo?.unit, primary?.unit])].filter(
    (unit): unit is Unit => unit !== undefined,
  );
  const readmePath = searchDirs
    .slice()
    .reverse()
    .map((dir) => filesIn(dir, (n) => /^readme(?:\.md|\.markdown|\.txt)?$/i.test(n))[0])
    .find(Boolean);
  const indexHtmlPath = findIn("index.html");
  const markers = new Set<string>();
  for (const marker of [".bolt", ".replit", "replit.nix"]) {
    if (await exists(toFsPath(absRoot, marker))) markers.add(marker);
  }
  if (findIn("components.json")) markers.add("components.json");
  const readmeText = readmePath ? await read(readmePath) : undefined;
  const indexHtmlText = indexHtmlPath ? await read(indexHtmlPath) : undefined;
  const platform = detectPlatform({
    dependencies: platformUnits.flatMap((unit) => unit.dependencies),
    packageNames: platformUnits.flatMap((unit) =>
      unit.packageJson?.name ? [unit.packageJson.name] : [],
    ),
    ...(readmePath && readmeText !== undefined
      ? { readme: { path: readmePath, text: readmeText } }
      : {}),
    ...(indexHtmlPath && indexHtmlText !== undefined
      ? { indexHtml: { path: indexHtmlPath, text: indexHtmlText } }
      : {}),
    markers,
  });

  // Docker files.
  const pickFile = (exact: string[], loose?: (path: string) => boolean): string | undefined => {
    for (const dir of searchDirs) {
      for (const name of exact) if (fileSet.has(joinRel(dir, name))) return joinRel(dir, name);
    }
    if (!loose) return undefined;
    return scopedFiles.filter(loose).sort(byDepth)[0];
  };
  // Laravel Sail's runtime Dockerfile (`docker/<version>/Dockerfile`, from `sail:publish`) is
  // for development too.
  const sailDockerfiles = new Set<string>();
  if (sail) {
    for (const file of scopedFiles) {
      if (!isWithin(appDir, file) || !SAIL_DOCKERFILE.test(relativeTo(appDir, file))) continue;
      const text = (await read(file)) ?? "";
      if (/^[ \t]*COPY[ \t]+start-container\s/m.test(text) && /\bsupervisord\b/.test(text)) {
        sailDockerfiles.add(file);
      }
    }
  }
  // Only a production Dockerfile is the app's own: never a dev container's, Sail's, or one for
  // development, tests or local runs.
  const dockerfile = pickFile(["Dockerfile"], (path) => {
    const name = basenameRel(path);
    return (
      (/^dockerfile(?:\.[\w-]+)?$/i.test(name) || /\.dockerfile$/i.test(name)) &&
      !DEV_DOCKERFILE.test(name) &&
      !sailDockerfiles.has(path) &&
      !path.split("/").includes(".devcontainer")
    );
  });
  const composeNames = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
  const compose = pickFile(composeNames, (path) => composeNames.includes(basenameRel(path)));
  const dockerignore = pickFile([".dockerignore"]);

  // Package manager and install command.
  const usePython =
    [...appFrameworkNames].some((name) => PYTHON_SERVER_FRAMEWORKS.has(name)) ||
    (Boolean(primary?.unit.python) && !appPackage) ||
    (!primary && !rootPackage && infos.some((info) => info.unit.python));
  const hasJs = Boolean(appPackage ?? rootPackage);
  const ecosystem: "js" | "python" | "none" = usePython
    ? "python"
    : hasJs
      ? "js"
      : infos.some((info) => info.unit.python)
        ? "python"
        : "none";
  const cdPrefix = (command: string) => inFolder(appDir, command);

  let packageManager: ProjectFacts["packageManager"] = "none";
  const build: ProjectFacts["build"] = {};
  let jsPm: JsPackageManager | undefined;
  let member: { name: string; dir: string } | undefined;
  if (ecosystem === "js") {
    const declared = [appPackage?.packageManager, rootPackage?.packageManager]
      .map((value) => /^(npm|pnpm|yarn|bun)@(\d+)?/.exec(value ?? ""))
      .find(Boolean);
    const lockOf: Record<JsPackageManager, string[]> = {
      pnpm: ["pnpm-lock.yaml"],
      yarn: ["yarn.lock"],
      bun: ["bun.lock", "bun.lockb"],
      npm: ["package-lock.json", "npm-shrinkwrap.json"],
    };
    const hasLock = (pm: JsPackageManager) => lockOf[pm].some((name) => findIn(name));
    jsPm =
      (declared?.[1] as JsPackageManager | undefined) ??
      (["pnpm", "yarn", "bun", "npm"] as const).find(hasLock) ??
      "npm";
    const berry =
      jsPm === "yarn" && (Boolean(findIn(".yarnrc.yml")) || Number(declared?.[2] ?? 1) >= 2);
    packageManager = jsPm;
    const install = jsInstallCommand(jsPm, hasLock(jsPm), berry);
    if (monorepo && appDir !== ".") {
      member = { name: appPackage?.name ?? appDir, dir: appDir };
      build.installCommand = install;
    } else {
      build.installCommand = cdPrefix(install);
    }
  } else if (ecosystem === "python") {
    const python = primary?.unit.python ?? rootInfo?.unit.python;
    const pm: PyPackageManager = findIn("uv.lock")
      ? "uv"
      : findIn("poetry.lock") || python?.usesPoetry
        ? "poetry"
        : findIn("Pipfile")
          ? "pipenv"
          : "pip";
    packageManager = pm;
    const requirements = fileSet.has(joinRel(appDir, "requirements.txt"));
    const install = {
      uv: "uv sync --frozen",
      poetry: "poetry install --no-root",
      pipenv: findIn("Pipfile.lock") ? "pipenv install --deploy" : "pipenv install",
      pip: requirements
        ? "pip install -r requirements.txt"
        : fileSet.has(joinRel(appDir, "pyproject.toml"))
          ? "pip install ."
          : undefined,
    }[pm];
    if (install) build.installCommand = cdPrefix(install);
  }

  // Build command, start command and port.
  const scripts = appPackage?.scripts ?? {};
  if (jsPm && scripts.build) {
    const command = jsRun(jsPm, "build", member);
    build.buildCommand = member ? command : cdPrefix(command);
  }
  const procfile = await read(joinRel(appDir, "Procfile"));
  const procfileWeb = /^web:\s*(.+)$/m.exec(procfile ?? "")?.[1]?.trim();
  const appCode = scopedFiles.filter(
    (f) => isWithin(appDir, f) && isAppCodeFile(relativeTo(appDir, f)),
  );
  const dockerText = dockerfile ? await read(dockerfile) : undefined;
  const workdir = dockerText === undefined ? undefined : dockerfileWorkdir(dockerText);
  if (workdir !== undefined) build.workdir = workdir;
  const explicitPort = [
    scripts["start:prod"],
    scripts["start:production"],
    scripts.start,
    procfileWeb,
  ]
    .flatMap((command) => (command ? portsInCommand(command) : []))
    .at(0);
  const sourcePort = appCode.flatMap((f) => signals.get(f)?.ports ?? []).at(0);
  const servesHttp = appKind !== "static-spa" && appKind !== "worker";
  // A static site has a port only where its own Dockerfile serves it, from the last stage.
  const lastStage = dockerText?.split(/^[ \t]*FROM[ \t]/im).at(-1);
  const port = servesHttp
    ? (explicitPort ??
      exposedPortOf(dockerText) ??
      sourcePort ??
      defaultPort(primary?.frameworks ?? [], plainPhp))
    : appKind === "static-spa"
      ? exposedPortOf(lastStage)
      : undefined;

  const notes: string[] = [];
  // A base image whose server binary cannot start in OpsCrew's hardened container.
  const capability =
    dockerfile && dockerText !== undefined ? fileCapabilityNote(dockerText, dockerfile) : undefined;
  if (capability) notes.push(capability);
  // Processes besides the web one, and the app's storage.
  const sources: AppSources = {
    appDir,
    files: scopedFiles,
    read,
    signals,
    settingsTexts,
    dependencies: runtimeDependencies,
    frameworks: appFrameworkNames,
  };
  const processContext = {
    ...sources,
    procfile,
    redisVariable: serviceList.find((service) => service.kind === "redis")?.variable,
  };
  const workers = await detectWorkers(processContext);
  const schedulerNote = await inProcessSchedulerNote(processContext);
  if (schedulerNote) notes.push(schedulerNote);
  const vercelJson = findIn("vercel.json");
  const vercelText = vercelJson ? await read(vercelJson) : undefined;
  const cronJobs = vercelCronJobs(vercelText);
  // A plain PHP app's `cron.php`, which its host runs every minute.
  if (plainPhp) {
    for (const file of ["cron.php", "bin/cron.php"]) {
      if (!fileSet.has(joinRel(appDir, file))) continue;
      cronJobs.push({
        schedule: "* * * * *",
        command: cdPrefix(`php ${file}`),
        source: "cron.php",
      });
    }
  }
  // The folder the app writes to and keeps: a plain PHP app's `storage`, Laravel's local disk,
  // or a `VOLUME`/`ENV` data folder from the last stage of the app's own Dockerfile.
  const dockerStorage = dockerText === undefined ? undefined : dockerfileStorage(dockerText);
  const resolveDir = (dir: string) =>
    dir.startsWith("/") ? dir : workdir === undefined ? undefined : posix.join(workdir, dir);
  const sameAs = (candidate: string, chosen: string) => {
    if (candidate === chosen) return true;
    const rc = resolveDir(candidate);
    const rh = resolveDir(chosen);
    return rc !== undefined && rc === rh;
  };
  const overlapsDir = (a: string, b: string) => {
    const ra = resolveDir(a);
    const rb = resolveDir(b);
    if (ra !== undefined && rb !== undefined) {
      return ra === rb || ra.startsWith(`${rb}/`) || rb.startsWith(`${ra}/`);
    }
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  };
  const codeSqlite = await detectSqlite({ ...sources, envTexts, dbConnection, serverDatabase });
  const dockerSqliteDirs = services.has("sqlite") ? (dockerStorage?.sqliteDirs ?? []) : [];
  let sqlite: ProjectFacts["sqlite"];
  if (codeSqlite !== undefined) {
    const extraDirs = dockerSqliteDirs.filter((dir) => !sameAs(dir, codeSqlite.dir));
    sqlite = extraDirs.length > 0 ? { ...codeSqlite, extraDirs } : codeSqlite;
  } else if (dockerSqliteDirs.length > 0) {
    const [first, ...rest] = dockerSqliteDirs;
    sqlite = {
      paths: [],
      dir: first as string,
      ...(rest.length > 0 ? { extraDirs: rest } : {}),
    };
  }
  const codeKeptFiles = appFrameworkNames.has("laravel")
    ? "storage/app"
    : plainPhp && scopedFiles.some((file) => isWithin(joinRel(appDir, "storage"), file))
      ? "storage"
      : undefined;
  const dockerFilesDirs = (dockerStorage?.filesDirs ?? []).filter(
    (dir) => sqlite === undefined || !overlapsDir(dir, sqlite.dir),
  );
  let filesFact: ProjectFacts["files"];
  if (codeKeptFiles !== undefined) {
    const extraDirs = dockerFilesDirs.filter((dir) => !sameAs(dir, codeKeptFiles));
    filesFact = { dir: codeKeptFiles, ...(extraDirs.length > 0 ? { extraDirs } : {}) };
  } else if (dockerFilesDirs.length > 0) {
    const [first, ...rest] = dockerFilesDirs;
    filesFact = {
      dir: first as string,
      ...(rest.length > 0 ? { extraDirs: rest } : {}),
    };
  }
  const platformRouting = vercelRouting(vercelText);
  const objectStorage = detectObjectStorage(serviceList, runtimeDependencies, signals, envNames);
  const googleStorage = detectGoogleStorage(
    runtimeDependencies,
    signals,
    envNames,
    usesGoogleClient(runtimeDependencies)
      ? await googleStorageMarkers(appDir, ownFiles, read)
      : undefined,
  );
  const statelessIssues = await detectStatelessIssues({
    appDir,
    files: ownFiles,
    envFiles,
    settingsTexts,
    dependencies: runtimeDependencies,
    frameworks: appFrameworkNames,
    read,
  });
  if (appKind !== "static-spa") {
    let start: string | undefined;
    const hasNpmDependency = (name: string) =>
      Boolean(primary && findDependency(primary.unit, "npm", name));
    const prodScript = PRODUCTION_SCRIPTS.find((name) => scripts[name]);
    const builtEntry =
      scripts.start && DEV_RUNNER.test(scripts.start)
        ? builtEntryPoint(scripts, appPackage?.main)
        : undefined;
    if (jsPm && prodScript) {
      start = member ? jsRun(jsPm, prodScript, member) : cdPrefix(jsRun(jsPm, prodScript));
    } else if (jsPm && builtEntry) {
      start = cdPrefix(builtEntry);
    } else if (jsPm && scripts.start) {
      start = member ? jsRun(jsPm, "start", member) : cdPrefix(jsRun(jsPm, "start"));
    } else if (procfileWeb) {
      start = cdPrefix(procfileWeb);
    } else if (ecosystem === "python" && port) {
      start = pythonStartCommand(appFrameworkNames, appDir, appCode, signals, settingsTexts, port);
      if (start) start = cdPrefix(start);
    } else if (jsPm && appFrameworkNames.has("next")) {
      start = cdPrefix(`${jsExec(jsPm)} next start`);
    } else if (jsPm && appFrameworkNames.has("nuxt")) {
      start = cdPrefix("node .output/server/index.mjs");
    } else if (
      jsPm &&
      appFrameworkNames.has("sveltekit") &&
      hasNpmDependency("@sveltejs/adapter-node")
    ) {
      start = cdPrefix("node build");
    } else if (
      jsPm &&
      appFrameworkNames.has("astro") &&
      hasNpmDependency("@astrojs/node") &&
      !/\bmode\s*:\s*["'`]middleware["'`]/.test(primary?.astroConfig ?? "")
    ) {
      start = cdPrefix("node ./dist/server/entry.mjs");
    } else if (appPackage?.main && primary?.roles.has("server")) {
      start = cdPrefix(`node ${appPackage.main}`);
    }
    // Redwood: the api side is built and served with the Redwood CLI from the project root.
    const redwoodToml = appFrameworkNames.has("redwood")
      ? scopedFiles
          .filter((f) => basenameRel(f) === "redwood.toml" && isWithin(dirnameRel(f), appDir))
          .sort((a, b) => depthOf(b) - depthOf(a))[0]
      : undefined;
    if (redwoodToml) {
      const root = dirnameRel(redwoodToml);
      build.buildCommand ??= inFolder(root, "yarn rw build api");
      start ??= inFolder(root, `yarn rw serve api${port ? ` --port ${port}` : ""}`);
      // Redwood's own Docker setup serves the web side from a second server that proxies API
      // requests to this one; OpsCrew runs one app for now.
      notes.push(
        `This is a Redwood project: OpsCrew deploys only its api side (${appDir}) for now. The web side is not served yet, so the deployed app answers API requests only. Serving both sides arrives with support for apps made of several parts; meanwhile, host the web side's static build (\`yarn rw build web\`, in web/dist) elsewhere and point it at the deployed API.`,
      );
    }
    if (start) build.startCommand = start;
    const pm = jsPm;
    const runScript = pm
      ? (script: string) => (member ? jsRun(pm, script, member) : cdPrefix(jsRun(pm, script)))
      : undefined;
    const release = await detectRelease({
      appDir,
      files: scopedFiles,
      procfile,
      flaskenv: await read(joinRel(appDir, ".flaskenv")),
      startCommand: start,
      unit: primary?.unit,
      frameworks: appFrameworkNames,
      ecosystem,
      read,
      ...(runScript ? { runScript } : {}),
    });
    if (release.command) build.releaseCommand = release.command;
    if (release.migrations) build.migrations = release.migrations;
    if (release.note) build.releaseNote = release.note;
    const seed = await detectSeed({
      appDir,
      files: scopedFiles,
      unit: primary?.unit,
      frameworks: appFrameworkNames,
      read,
      ...(runScript ? { runScript } : {}),
    });
    if (seed.command) build.seedCommand = seed.command;
    if (seed.note) build.seedNote = seed.note;
  } else {
    const output = await staticOutputDir(primary, read, filesIn);
    if (output) build.outputDir = joinRel(appDir, output);
  }

  // Health endpoint: file-system routes and literal route registrations in app code. NestJS
  // controllers answer under the app's global prefix and Next.js routes under its basePath.
  const nestPrefix = appCode
    .map((file) => signals.get(file)?.nestPrefix)
    .find((prefix) => prefix !== undefined);
  const nextBase = nextBasePathLiteral(primary?.nextConfig);
  let healthEndpoint: string | undefined;
  for (const file of appCode) {
    const found = signals.get(file);
    const fromPath = healthRouteFromPath(relativeTo(appDir, file));
    const route = fromPath ?? found?.healthPaths[0];
    if (!route) continue;
    if (fromPath !== undefined) healthEndpoint = `${nextBase ?? ""}${route}`;
    else if (found?.decoratorHealthPaths.includes(route)) {
      healthEndpoint = nestRoutePath(route, nestPrefix) ?? route;
    } else healthEndpoint = route;
    break;
  }
  // Endpoints the framework answers by itself (Rails /up, Laravel /up, Spring Boot Actuator).
  if (healthEndpoint === undefined) {
    const texts: Record<string, string> = {};
    const routeFiles = scopedFiles
      .filter((file) => isWithin(appDir, file))
      .map((file) => relativeTo(appDir, file))
      .filter((file) => LARAVEL_ROUTE_FILE.test(file));
    for (const name of [...BUILT_IN_HEALTH_FILES, ...routeFiles]) {
      const text = await read(joinRel(appDir, name));
      if (text !== undefined) texts[name] = text;
    }
    healthEndpoint = builtInHealthEndpoint(texts);
  }
  // A plain PHP app answers its front page.
  if (healthEndpoint === undefined && plainPhp) healthEndpoint = "/";

  // Runtime versions. A .NET project file may sit below the app folder (`src/Api/Api.csproj`).
  const dotnetProjects = scopedFiles.filter((f) => f.endsWith(".csproj") && isWithin(appDir, f));
  const runtimeVersions: ProjectFacts["runtimeVersions"] = {};
  const nodeVersion =
    firstLine(await read(findIn(".nvmrc") ?? "")) ??
    firstLine(await read(findIn(".node-version") ?? "")) ??
    appPackage?.voltaNode ??
    appPackage?.engineNode ??
    rootPackage?.voltaNode ??
    rootPackage?.engineNode;
  if (nodeVersion) runtimeVersions.node = nodeVersion;
  const python = primary?.unit.python ?? rootInfo?.unit.python;
  const pythonVersion =
    firstLine(await read(findIn(".python-version") ?? "")) ??
    /python-(\S+)/.exec((await read(findIn("runtime.txt") ?? "")) ?? "")?.[1] ??
    python?.requiresPython ??
    python?.pipfilePython;
  if (pythonVersion) runtimeVersions.python = pythonVersion;
  Object.assign(runtimeVersions, await declaredRuntimeVersions(findIn, read, dotnetProjects));
  const evidence = await runtimeEvidence({
    files: scopedFiles,
    find: findIn,
    read,
    dockerfile,
    units: [...new Set([primary?.unit, rootInfo?.unit])].filter((unit) => unit !== undefined),
  });

  // Frameworks of every relevant unit, sorted by directory then name.
  const frameworks = relevant
    .flatMap((info) =>
      info.frameworks.map((f) => ({
        name: f.name,
        ...(f.version ? { version: f.version } : {}),
        path: info.unit.dir,
      })),
    )
    .sort((a, b) => (a.path === b.path ? (a.name < b.name ? -1 : 1) : a.path < b.path ? -1 : 1));

  const name = (
    rootPackage?.name ??
    rootInfo?.unit.python?.name ??
    appPackage?.name ??
    primary?.unit.python?.name ??
    basename(absRoot)
  ).slice(0, 100);

  const facts: ProjectFacts = {
    name: name || "project",
    languages: detectLanguages(
      scopedFiles,
      units.filter((unit) => inScope(unit.dir)),
    ),
    packageManager,
    frameworks,
    appKind,
    platformExport: platform,
    build,
    ...(port ? { port } : {}),
    runtimeVersions,
    ...(evidence ? { runtimeEvidence: evidence } : {}),
    envVars,
    services: serviceList,
    ...(workers.length > 0 ? { workers } : {}),
    ...(cronJobs.length > 0 ? { cronJobs } : {}),
    ...(platformRouting ? { platformRouting } : {}),
    ...(hostedServices.length > 0 ? { hostedServices } : {}),
    ...(sqlite ? { sqlite } : {}),
    ...(filesFact ? { files: filesFact } : {}),
    ...(objectStorage ? { objectStorage } : {}),
    ...(googleStorage ? { googleStorage } : {}),
    ...(statelessIssues ? { statelessIssues } : {}),
    docker: {
      ...(dockerfile ? { dockerfile } : {}),
      ...(compose ? { compose } : {}),
      ...(dockerignore ? { dockerignore } : {}),
    },
    ...(healthEndpoint ? { healthEndpoint } : {}),
    ...(plainPhp ? { webRoot: "public" } : {}),
    monorepo,
    // Always set: `.` when the facts describe the repository root.
    appDir,
    ...(workspacePackages.length > 0 ? { workspacePackages } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    git,
  };

  const parsed = ProjectFactsSchema.safeParse(facts);
  if (!parsed.success) {
    throw new Error(
      `Repository detection produced invalid project facts: ${zodIssues(parsed.error, Number.POSITIVE_INFINITY)}`,
    );
  }
  return { facts: parsed.data, appDir, appCandidates, truncated: listing.truncated };
}

/**
 * Detects deterministic facts about the repository at `root` (frameworks, app kind, build/start
 * commands, port, environment variables, services, builder platform, Docker files, git). The
 * result is validated with `ProjectFactsSchema` before it is returned.
 */
export async function detectProject(
  root: string,
  options: DetectOptions = {},
): Promise<ProjectFacts> {
  return (await detectProjectDetails(root, options)).facts;
}

/**
 * The ecosystems whose general Redis client (redis-py, Jedis: `REDIS_MODULE_CALLERS`) the app's
 * runtime code uses for Redis's own data types (`callsRedisModules`). Files are read only for an
 * ecosystem whose client is a runtime dependency.
 */
async function redisModuleCallers(
  units: readonly UnitInfo[],
  files: readonly string[],
  read: ReadText,
): Promise<Set<DependencyEcosystem>> {
  const code = [
    { ecosystem: "pypi", language: "python", path: /\.py$/ },
    { ecosystem: "maven", language: "java", path: /\.(?:java|kt)$/ },
  ] as const;
  const found = new Set<DependencyEcosystem>();
  for (const { ecosystem, language, path } of code) {
    const client = REDIS_MODULE_CALLERS[ecosystem];
    const used = units.some((info) =>
      info.unit.dependencies.some((d) => !d.dev && d.ecosystem === ecosystem && d.name === client),
    );
    if (!used) continue;
    for (const file of files) {
      if (!path.test(file) || !isRuntimeCodeFile(file)) continue;
      if (callsRedisModules(language, (await read(file)) ?? "")) {
        found.add(ecosystem);
        break;
      }
    }
  }
  return found;
}

/** A relative import's path: `from "./x"`, `import "./x"`, `import("./x")`, `require("./x")`. */
const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
/** What a relative import may leave out of the file's name, a folder's `index` file included. */
const IMPORT_EXTENSIONS = ["", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].flatMap(
  (extension) => [extension, `/index${extension}`],
);
/** The JavaScript extension a TypeScript import names for its `.ts` file (`./env.js`). */
const JS_EXTENSION = /\.[cm]?js$/;

/**
 * The settings Vite's `loadEnv` gives the `vite.config.*` in `dir` and the files it imports
 * (`extractViteEnvReads`), per file that reads any.
 */
async function viteConfigReads(
  dir: string,
  filesIn: (dir: string, test: (name: string) => boolean) => string[],
  fileSet: ReadonlySet<string>,
  read: ReadText,
): Promise<Map<string, EnvRead[]>> {
  const reads = new Map<string, EnvRead[]>();
  for (const config of filesIn(dir, (name) => VITE_CONFIG.test(name))) {
    const text = (await read(config)) ?? "";
    const imported = [...text.matchAll(RELATIVE_IMPORT)].flatMap((match) => {
      const base = posix.join(dirnameRel(config), match[1] as string);
      const file = [base, base.replace(JS_EXTENSION, "")]
        .flatMap((stem) => IMPORT_EXTENSIONS.map((extension) => stem + extension))
        .find((path) => fileSet.has(path));
      return file === undefined ? [] : [file];
    });
    for (const file of [config, ...imported]) {
      const found = extractViteEnvReads(file === config ? text : ((await read(file)) ?? ""));
      if (found.length > 0) reads.set(file, found);
    }
  }
  return reads;
}

/**
 * The app's environment variables: the names the code reads, every name of an example env file and
 * of an encrypted one (`encryptedEnvFiles`, which hold the app's real settings), and the names
 * Flask loads by prefix (`app.config.from_prefixed_env()`) from the other committed env files.
 * Values are only looked at for their URL scheme and host (`configUrlSchemes`, each
 * variable's `urlScheme`, and `envUrls`, the first file's URL per variable), never kept. The
 * `loadEnv` settings of the Vite config (`viteReads`, per file) count as reads in the code. PHP
 * code's reads (`phpReads`) add no name: they only give a default to a name found otherwise.
 */
function collectEnvVars(
  signals: ReadonlyMap<string, SourceSignals>,
  viteReads: ReadonlyMap<string, readonly EnvRead[]>,
  committedEnvFiles: readonly { path: string; text: string }[],
  encryptedEnvFiles: ReadonlySet<string>,
  phpReads: readonly EnvRead[],
): {
  envVars: ProjectFacts["envVars"];
  configUrlSchemes: Set<string>;
  envUrls: Map<string, EnvUrl>;
} {
  const envFiles = new Map<string, Set<string>>();
  const addEnv = (name: string, file: string) => {
    const set = envFiles.get(name) ?? new Set<string>();
    set.add(file);
    envFiles.set(name, set);
  };
  // A variable has a default only when every read in the code has one; names found only in
  // example env files stay required.
  const envDefaults = new Map<string, boolean>();
  const addRead = (envRead: EnvRead) =>
    envDefaults.set(envRead.name, (envDefaults.get(envRead.name) ?? true) && envRead.hasDefault);
  const codeReads = [
    ...[...signals].map(([file, found]) => [file, found.envReads] as const),
    ...viteReads,
  ];
  for (const [file, reads] of codeReads) {
    for (const envRead of reads) {
      addEnv(envRead.name, file);
      addRead(envRead);
    }
  }
  const configPrefixes = new Set<string>();
  for (const found of signals.values()) for (const p of found.configPrefixes) configPrefixes.add(p);
  const configUrlSchemes = new Set<string>();
  // URL kinds per variable; files that disagree make it `other` (the plan then leaves it alone).
  const envSchemes = new Map<string, EnvUrlScheme>();
  const envUrls = new Map<string, EnvUrl>();
  for (const { path: file, text } of committedEnvFiles) {
    for (const [name, url] of envFileUrls(text)) if (!envUrls.has(name)) envUrls.set(name, url);
    for (const [name, scheme] of envFileSchemes(text)) {
      configUrlSchemes.add(scheme);
      const known = envSchemes.get(name);
      envSchemes.set(name, known === undefined || known === scheme ? scheme : "other");
    }
    const names = parseEnvExampleKeys(text);
    const wanted =
      isEnvExampleFile(file) || encryptedEnvFiles.has(file)
        ? names
        : prefixedConfigNames(names, configPrefixes);
    for (const name of wanted) addEnv(name, file);
  }
  for (const envRead of phpReads) if (envFiles.has(envRead.name)) addRead(envRead);
  const envVars = sortStrings(envFiles.keys()).map((name) => ({
    name,
    files: sortStrings(envFiles.get(name) ?? []),
    clientExposed: isClientExposed(name),
    secretLikely: isSecretLikely(name),
    ...(envDefaults.get(name) === true ? { hasDefault: true } : {}),
    ...(envSchemes.has(name) ? { urlScheme: envSchemes.get(name) } : {}),
  }));
  return { envVars, configUrlSchemes, envUrls };
}

function pythonStartCommand(
  frameworks: ReadonlySet<string>,
  appDir: string,
  appCode: readonly string[],
  signals: ReadonlyMap<string, SourceSignals>,
  settingsTexts: ReadonlyMap<string, string>,
  port: number,
): string | undefined {
  if (frameworks.has("django")) {
    let wsgi: string | undefined;
    for (const [file, text] of settingsTexts) {
      if (!isWithin(appDir, file)) continue;
      wsgi = /WSGI_APPLICATION\s*=\s*["']([\w.]+)\.application["']/.exec(text)?.[1];
      if (wsgi) break;
    }
    wsgi ??= appCode
      .filter((f) => basenameRel(f) === "wsgi.py")
      .sort(byDepth)
      .map((f) => pythonModule(relativeTo(appDir, f)))[0];
    return wsgi ? `gunicorn ${wsgi}:application --bind 0.0.0.0:${port}` : undefined;
  }
  for (const framework of ["fastapi", "flask"] as const) {
    if (!frameworks.has(framework)) continue;
    const file = appCode
      .filter(
        (f) =>
          f.endsWith(".py") && signals.get(f)?.appObjects.some((o) => o.framework === framework),
      )
      .sort(byDepth)[0];
    const variable = file
      ? signals.get(file)?.appObjects.find((o) => o.framework === framework)?.variable
      : undefined;
    if (!file || !variable) continue;
    const target = `${pythonModule(relativeTo(appDir, file))}:${variable}`;
    return framework === "fastapi"
      ? `uvicorn ${target} --host 0.0.0.0 --port ${port}`
      : `gunicorn ${target} --bind 0.0.0.0:${port}`;
  }
  return undefined;
}

async function staticOutputDir(
  info: UnitInfo | undefined,
  read: ReadText,
  filesIn: (dir: string, test: (name: string) => boolean) => string[],
): Promise<string | undefined> {
  if (!info) return undefined;
  const names = new Set(info.frameworks.map((f) => f.name));
  const dir = info.unit.dir;
  if (names.has("next") && info.hints.nextStaticExport) return "out";
  if (names.has("astro")) return "dist";
  if (names.has("angular")) return angularOutputDir(await read(joinRel(dir, "angular.json")));
  if (names.has("vite")) {
    const config = await read(filesIn(dir, (n) => VITE_CONFIG.test(n))[0] ?? "");
    return (
      /\boutDir\s*:\s*["'`]([^"'`]+)["'`]/.exec(config ?? "")?.[1]?.replace(/^\.\//, "") ?? "dist"
    );
  }
  if (names.has("create-react-app")) return "build";
  return undefined;
}

function angularOutputDir(text: string | undefined): string {
  const data = parseJson(text) as
    | { defaultProject?: unknown; projects?: Record<string, unknown> }
    | undefined;
  const projects = data?.projects && typeof data.projects === "object" ? data.projects : {};
  const project =
    typeof data?.defaultProject === "string" ? data.defaultProject : Object.keys(projects)[0];
  if (!project) return "dist";
  const config = projects[project] as
    | { architect?: Record<string, unknown>; targets?: Record<string, unknown> }
    | undefined;
  const target = (config?.architect?.build ?? config?.targets?.build) as
    | { builder?: unknown; options?: { outputPath?: unknown } }
    | undefined;
  const outputPath = target?.options?.outputPath;
  const base =
    typeof outputPath === "string"
      ? outputPath
      : typeof outputPath === "object" && outputPath && "base" in outputPath
        ? String((outputPath as { base: unknown }).base)
        : `dist/${project}`;
  const builder = typeof target?.builder === "string" ? target.builder : "";
  return /:browser(?:-esbuild)?$/.test(builder) ? base : `${base.replace(/\/+$/, "")}/browser`;
}
