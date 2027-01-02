import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Finding, SEVERITIES } from "@opscrew/contracts";
import { inFolders, inToolFolder, plural, readOpenedFiles } from "@opscrew/core";
import {
  DJANGO_SETTINGS,
  detectTrustedProxy,
  isAppCodeFile,
  isInDir,
  isRootDir,
  listProjectFiles,
  MAX_SOURCE_FILES,
  pathDepth,
  storageCode,
  TEST_FILE,
  type TrustedProxyFinding,
} from "@opscrew/detect";
import {
  type CodeChangeKind,
  type DeployPlan,
  type ImageBuilder,
  onOneServer,
  type ProjectFacts,
  RepoPathSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { readValidJson } from "../shared/files";
import { runtimeLanguageOf } from "./builder";
import {
  analyzeDockerignore,
  analyzeOpenedFiles,
  filesInBuildContext,
  missingEnvExampleNames,
  type OpenedContextFiles,
  openedFilesError,
} from "./dockerignore";

/** One entry of `plan.codeChanges`. */
export type CodeChange = DeployPlan["codeChanges"][number];

/**
 * Whether two plans mean one change. The number of a secret's or a port's change is only its place
 * in the list, which moves when another file's goes, so the file alone tells those apart.
 */
export function isSameChange(a: CodeChange, b: CodeChange): boolean {
  const numbered = a.kind === "secret-removal" || a.kind === "port-config";
  return a.kind === b.kind && a.path === b.path && (numbered || a.id === b.id);
}

/**
 * Repository details that are not part of `ProjectFacts` but decide which code changes are
 * needed. Collected by {@link collectCodeChangeSignals}; every field is optional and a missing
 * field falls back to a conservative default.
 */
export interface CodeChangeSignals {
  /** Repo-relative POSIX paths of the project's files. */
  files?: readonly string[];
  /** The folders that aren't the app's (`listProjectFiles`): no finding there is a change to make. */
  foreignFolders?: readonly string[];
  /**
   * The Next.js config file and whether it sets `output: "standalone"`. `tracingRoot` (whether it
   * sets `outputFileTracingRoot`) is only checked for an app in a monorepo folder.
   */
  nextConfig?: { path: string; standalone: boolean; tracingRoot?: boolean };
  /** App source files that pass a literal port number to `listen(...)` / `run(port=...)`. */
  hardcodedPortFiles?: readonly string[];
  /** The app's own Dockerfile (`facts.docker.dockerfile`) sets its port with `EXPOSE`. */
  dockerfileExposesPort?: boolean;
  /** What the app's code does with its S3 client. */
  storage?: StorageCode;
  /** File where the server app is created; the health endpoint is added there. */
  serverEntry?: string;
  /**
   * Django settings: the main settings file and whether any settings file sets `STATIC_ROOT`
   * (the generated image runs `collectstatic`, which needs it).
   */
  djangoSettings?: { path: string; staticRoot: boolean };
  /** Trusted-proxy detection findings across Express, Laravel, Django, and uvicorn. */
  trustedProxy?: readonly TrustedProxyFinding[];
  /** Existing `.dockerignore` and `<Dockerfile>.dockerignore` contents keyed by repo-relative path (#374). */
  dockerignores?: Readonly<Record<string, string>>;
  /**
   * The files that git-crypt or git-secret opened on this computer, by the folder an image can be
   * built from (the repository's root or the app's own); absent when there are none.
   */
  openedFiles?: Readonly<Record<string, OpenedContextFiles>>;
  /**
   * Files that hold a package registry's token, which `.dockerignore` keeps out of the image of
   * OpsCrew's Dockerfile (`imageNpmTokens`); design sets them.
   */
  npmTokenFiles?: readonly string[];
  /** Existing `.env.example` (or sample/template) path and content for names-only drift checks (#374). */
  envExample?: { path: string; content: string };
}

/** What a bucket that the app signs in to without keys asks of its code (feature 109). */
export interface StorageCode {
  /** The files that give the S3 client keys of the app's own. */
  passesKeys: readonly string[];
  /** The files that use MinIO's own client. */
  minio?: readonly string[];
  /** The app signs links to its files. */
  signsLinks: boolean;
  /** The files that give Google's own storage client a key. */
  googleKeys?: readonly string[];
}

/** The subset of a scan report that code-change derivation reads. */
export interface ScanFindings {
  findings: readonly Pick<Finding, "ruleId" | "file" | "title">[];
}

/** What design and adapt read from `.opscrew/scan.json`. */
const ScanReportSchema = z.looseObject({
  counts: z.partialRecord(z.enum(SEVERITIES), z.number().int().nonnegative()),
  findings: z.array(
    z.looseObject({ ruleId: z.string(), title: z.string(), file: z.string().optional() }),
  ),
});

/** The finding counts and findings of the last `opscrew scan`. */
export type ScanReportSummary = z.infer<typeof ScanReportSchema>;

/** The last `opscrew scan` report (`.opscrew/scan.json`); undefined when missing or damaged. */
export async function readScanReport(file: string): Promise<ScanReportSummary | undefined> {
  return readValidJson(file, ScanReportSchema);
}

/** Health check path and, when one must be added, where the endpoint lives. */
export interface HealthRoute {
  path: string;
  /** Repo-relative file the endpoint is added to (absent for static sites and existing routes). */
  file?: string;
}

/** The Next.js config file names, in the order Next.js loads them. */
export const NEXT_CONFIG_NAMES = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "next.config.cjs",
];
const STANDALONE = /\boutput\s*:\s*["'`]standalone["'`]/;
const TRACING_ROOT = /\boutputFileTracingRoot\b/;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
const JS_LITERAL_LISTEN = /\.listen\(\s*\d{2,5}\s*[,)]/;
const PY_LITERAL_RUN = /\.run\([^)\n]*\bport\s*=\s*\d{2,5}\b/;
const SERVER_ENTRY = [
  /\bexpress\(\s*\)/,
  /\bfastify\(/,
  /\bnew\s+Hono\b/,
  /\bnew\s+Koa\(/,
  /\bNestFactory\.create\b/,
  /\bFastAPI\(/,
  /\bFlask\(__name__/,
  /\bcreateServer\(/,
];
/** Scan rules whose findings are hard-coded secrets (built-in, gitleaks and Supabase keys). */
const SECRET_RULE_PREFIXES = [
  "secrets/",
  "gitleaks/",
  "supabase/service-role-",
  "supabase/secret-key-",
];

/** `<dir>/<path>` for a repo-relative folder, or `path` for the repository root. */
export function under(dir: string, path: string): string {
  return isRootDir(dir) ? path : `${dir.replace(/\/+$/, "")}/${path}`;
}

/** Repo-relative folder of the app the facts describe (`.` for the repository root). */
export function appDirOf(facts: ProjectFacts): string {
  const dir = facts.appDir.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return isRootDir(dir) ? "." : dir;
}

/**
 * True when `provider` runs the app container behind OpsCrew's own shared edge reverse proxy on
 * private Docker bridge networks (cloud VPS providers, `own`, `portainer`, `localhost`). False for
 * managed clouds (`aws`, `azure`, `gcp`), serverless sites (`cloudflare-workers`, `github-pages`),
 * and shared hosting (`hosting`), where platform proxies use different address spaces.
 */
function usesOpsCrewEdge(provider: DeployPlan["target"]["provider"]): boolean {
  return onOneServer(provider) || provider === "portainer" || provider === "localhost";
}

/**
 * The folder the image is built from (`app.buildContext`). Buildpacks and Railpack build the app's
 * folder, unless the app is a JavaScript workspace member, whose dependencies the workspace root
 * installs. A Dockerfile is built from the repository root, so it can copy the app's folder and the
 * code it shares.
 */
export function buildContextFor(facts: ProjectFacts, builder: ImageBuilder): string {
  const fromCode = builder === "buildpacks" || builder === "railpack";
  const workspaceMember = facts.monorepo && runtimeLanguageOf(facts) === "node";
  return fromCode && !workspaceMember ? appDirOf(facts) : ".";
}

/**
 * The Dockerfile the deployment builds and whether it exists. At the repository root that is
 * `Dockerfile` (present when detection found any Dockerfile). For an app in a subfolder it is a
 * Dockerfile detected inside that folder, otherwise `<appDir>/Dockerfile`, which adapt creates;
 * either is built from the repository root ({@link buildContextFor}).
 */
export function appDockerfile(facts: ProjectFacts): { path: string; exists: boolean } {
  const dir = appDirOf(facts);
  const found = facts.docker.dockerfile;
  if (dir === ".") return { path: "Dockerfile", exists: found !== undefined };
  if (found !== undefined && isInDir(dir, found)) return { path: found, exists: true };
  return { path: under(dir, "Dockerfile"), exists: false };
}

function nextDir(facts: ProjectFacts): string | undefined {
  return facts.frameworks.find((framework) => framework.name === "next")?.path;
}

function usesDjango(facts: ProjectFacts): boolean {
  return facts.frameworks.some((framework) => framework.name === "django");
}

const STATIC_ROOT = /^\s*STATIC_ROOT\s*=/m;

/**
 * Reads the repository for {@link CodeChangeSignals}: the Next.js config, literal ports in app
 * source files and the server entry file. Uses the same gitignore-aware file walk as detection.
 */
export async function collectCodeChangeSignals(
  root: string,
  facts: ProjectFacts,
): Promise<CodeChangeSignals> {
  const { files, foreignFolders } = await listProjectFiles(root);
  const read = (file: string) => readFile(join(root, ...file.split("/")), "utf8").catch(() => "");
  const signals: CodeChangeSignals = { files, foreignFolders };

  const next = nextDir(facts);
  if (next !== undefined) {
    const fileSet = new Set(files);
    const config = NEXT_CONFIG_NAMES.map((name) => under(next, name)).find((f) => fileSet.has(f));
    if (config !== undefined) {
      const text = await read(config);
      signals.nextConfig = {
        path: config,
        standalone: STANDALONE.test(text),
        ...(isRootDir(next) ? {} : { tracingRoot: TRACING_ROOT.test(text) }),
      };
    }
  }

  // Only the chosen app's folder counts in a repository with several apps.
  const appDir = appDirOf(facts);
  const sources = files
    .filter((file) => isInDir(appDir, file))
    .filter((file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file) && !/\.d\.ts$/.test(file))
    .filter((file) => !/(?:^|\/)(?:next|vite|vitest|jest|webpack|tailwind)\.config\./.test(file))
    .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : 1))
    .slice(0, MAX_SOURCE_FILES);
  const hardcoded: string[] = [];
  const passesKeys: string[] = [];
  const googleKeys: string[] = [];
  const minio: string[] = [];
  let signsLinks = false;
  for (const file of sources) {
    const text = await read(file);
    const literalPort = file.endsWith(".py")
      ? PY_LITERAL_RUN.test(text)
      : JS_LITERAL_LISTEN.test(text);
    if (literalPort) hardcoded.push(file);
    const s3 = storageCode(file, text);
    if (s3.passesKeys && isAppCodeFile(file)) passesKeys.push(file);
    if (s3.googleKeys && isAppCodeFile(file)) googleKeys.push(file);
    if (s3.minio && isAppCodeFile(file)) minio.push(file);
    signsLinks ||= s3.signsLinks && isAppCodeFile(file);
    if (signals.serverEntry === undefined && SERVER_ENTRY.some((pattern) => pattern.test(text))) {
      signals.serverEntry = file;
    }
  }
  signals.hardcodedPortFiles = hardcoded.sort();
  signals.storage = {
    passesKeys: passesKeys.sort(),
    minio: minio.sort(),
    signsLinks,
    googleKeys: googleKeys.sort(),
  };
  const dockerfile = facts.docker.dockerfile;
  if (dockerfile !== undefined) {
    signals.dockerfileExposesPort = /^\s*EXPOSE\s+\d/im.test(await read(dockerfile));
  }

  if (usesDjango(facts)) {
    const settings = files
      .filter((file) => isInDir(appDir, file))
      .filter((file) => DJANGO_SETTINGS.test(file) && !TEST_FILE.test(file))
      .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : 1));
    const main = settings.find((file) => file.endsWith("/settings.py") || file === "settings.py");
    if (settings.length > 0) {
      let staticRoot = false;
      for (const file of settings) if (STATIC_ROOT.test(await read(file))) staticRoot = true;
      signals.djangoSettings = { path: main ?? (settings[0] as string), staticRoot };
    }
  }
  signals.trustedProxy = await detectTrustedProxy(root, facts, files, {
    ...(signals.djangoSettings ? { djangoSettingsPath: signals.djangoSettings.path } : {}),
  });
  // Read only the context-root `.dockerignore` (repo root or app folder) and BuildKit's
  // `<Dockerfile>.dockerignore` beside the app's Dockerfile (N1).
  const candidateIgnores = new Set<string>([".dockerignore"]);
  if (!isRootDir(appDir)) candidateIgnores.add(under(appDir, ".dockerignore"));
  if (facts.docker.dockerfile !== undefined) {
    candidateIgnores.add(`${facts.docker.dockerfile}.dockerignore`);
  }
  const ignoreFiles = files.filter((file) => candidateIgnores.has(file)).sort();
  if (ignoreFiles.length > 0) {
    const dockerignores: Record<string, string> = {};
    for (const file of ignoreFiles) {
      dockerignores[file] = await read(file);
    }
    signals.dockerignores = dockerignores;
  }
  const opened = [...new Set([".", appDir])]
    .map((folder) => [folder, readOpenedFiles(join(root, folder))] as const)
    .filter(([, { ignorePatterns }]) => ignorePatterns.length > 0);
  if (opened.length > 0) signals.openedFiles = Object.fromEntries(opened);
  // Look for `.env.example` (or sample/template) in the app's own folder first, then the
  // repository root; never pick a sibling app's file in a multi-app repository.
  const examplePath =
    files.find((file) => file === under(appDir, ".env.example")) ??
    files.find((file) => isEnvExampleInDir(file, appDir)) ??
    files.find((file) => file === ".env.example") ??
    files.find((file) => isEnvExampleInDir(file, "."));
  if (examplePath !== undefined) {
    signals.envExample = { path: examplePath, content: await read(examplePath) };
  }
  return signals;
}

/**
 * Health check path for the app, and the file to add the endpoint to when the app has none:
 * an existing detected endpoint wins; static sites use `/`; Next.js uses `/api/health`
 * (`app/api/health/route.ts` with the app router, `pages/api/health.ts` with the pages router);
 * everything else uses `/health` in the server entry file.
 */
export function healthRouteFor(facts: ProjectFacts, signals: CodeChangeSignals = {}): HealthRoute {
  if (facts.healthEndpoint !== undefined) return { path: facts.healthEndpoint };
  if (facts.appKind === "static-spa") return { path: "/" };
  const ext = facts.languages.includes("typescript") ? "ts" : "js";
  const next = nextDir(facts);
  if (next !== undefined) {
    const files = signals.files ?? [];
    const has = (prefix: string) => files.some((f) => f.startsWith(under(next, prefix)));
    const router = (["app/", "src/app/", "pages/", "src/pages/"] as const).find(has) ?? "app/";
    const file = router.endsWith("pages/")
      ? under(next, `${router}api/health.${ext}`)
      : under(next, `${router}api/health/route.${ext}`);
    return { path: "/api/health", file };
  }
  const entry = signals.serverEntry ?? facts.frameworks[0]?.path ?? ".";
  return { path: "/health", file: entry };
}

function isDotenvFile(file: string): boolean {
  return /^\.env(?:\..*)?$/.test(file.split("/").at(-1) ?? "");
}

function isEnvExampleInDir(file: string, expectedDir: string): boolean {
  const slash = file.lastIndexOf("/");
  const dir = slash === -1 ? "." : file.slice(0, slash);
  const base = slash === -1 ? file : file.slice(slash + 1);
  return dir === expectedDir && /^\.env\.(?:example|sample|template)$/.test(base);
}

function hasEnvExample(facts: ProjectFacts, signals: CodeChangeSignals): boolean {
  const appDir = appDirOf(facts);
  const matches = (file: string) => isEnvExampleInDir(file, appDir) || isEnvExampleInDir(file, ".");
  if (signals.files !== undefined) {
    return signals.files.some(matches);
  }
  return facts.envVars.some((variable) => variable.files.some(matches));
}

/**
 * Code changes the app needs before it can be deployed (plan.md): Dockerfile, `.dockerignore`
 * (created when missing, or updated with missing protective exclusions when an existing ignore
 * file is incomplete for Docker/Railpack builds), health endpoint, port from the environment,
 * `.env.example` (created when missing, or updated with missing detected variable names — never
 * values — when incomplete), Next.js standalone output (plus `outputFileTracingRoot` for an app
 * in a monorepo folder), and one `secret-removal` per source file with a hard-coded secret found
 * by the scan (`secrets/*`, `gitleaks/*`, `supabase/service-role-*`; `.env` files are excluded, and
 * files that aren't the app's: a checkout of its own, an editor's or a coding agent's folder).
 * Ids are stable: the kind, plus a number for kinds that can repeat (`port-config-1`,
 * `secret-removal-2`). All start `pending`. The Dockerfile change is derived only when OpsCrew's
 * Dockerfile builds the image (`builder` `generated-dockerfile`): Buildpacks, Railpack and the
 * user's own Dockerfile need none. The `.dockerignore` goes to the root of the build context
 * ({@link buildContextFor}). With no image (`builder` undefined, a server-less target) only
 * `.env.example` and the secret removals apply.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the user's ignore file lets a file into the image
 * that Git keeps encrypted and this computer has as plain text (feature 116).
 */
export function deriveCodeChanges(
  facts: ProjectFacts,
  builder: ImageBuilder | undefined,
  scan?: ScanFindings,
  signals: CodeChangeSignals = {},
  targetProvider?: DeployPlan["target"]["provider"],
  noWeb?: boolean,
): CodeChange[] {
  const withoutWeb = noWeb ?? facts.appKind === "worker";
  const changes: CodeChange[] = [];
  const add = (id: string, kind: CodeChangeKind, path: string, reason: string) => {
    changes.push({ id, kind, path, reason, status: "pending" });
  };

  const dockerfile = appDockerfile(facts);
  if (builder === "generated-dockerfile" && !dockerfile.exists) {
    add(
      "dockerfile",
      "dockerfile",
      dockerfile.path,
      "The app has no Dockerfile; OpsCrew adds a production Dockerfile for the detected stack that runs as a non-root user.",
    );
  }
  // Only the `.dockerignore` at the root of the build context applies to the build, or BuildKit's
  // `<Dockerfile>.dockerignore` beside the user's own Dockerfile, which replaces it.
  const dockerignore =
    builder === undefined ? undefined : under(buildContextFor(facts, builder), ".dockerignore");
  const besideDockerfile =
    builder === "own-dockerfile" && facts.docker.dockerfile !== undefined
      ? `${facts.docker.dockerfile}.dockerignore`
      : undefined;
  const ignoreBeside =
    besideDockerfile !== undefined && (signals.files ?? []).includes(besideDockerfile);
  if (dockerignore !== undefined) {
    const effectiveIgnore =
      ignoreBeside && besideDockerfile !== undefined ? besideDockerfile : dockerignore;
    const effectiveExists = ignoreBeside || facts.docker.dockerignore === dockerignore;
    if (!effectiveExists) {
      add(
        "dockerignore",
        "dockerignore",
        dockerignore,
        "Keeps .env files, git data and local build output out of the container image.",
      );
    } else if (builder !== undefined && builder !== "buildpacks") {
      const existingContent = signals.dockerignores?.[effectiveIgnore];
      if (existingContent !== undefined) {
        const contextFiles =
          signals.files === undefined
            ? undefined
            : filesInBuildContext(signals.files, buildContextFor(facts, builder));
        const { missing, conflicts } = analyzeDockerignore(
          existingContent,
          contextFiles,
          signals.npmTokenFiles,
        );
        const opened = signals.openedFiles?.[buildContextFor(facts, builder)];
        if (opened !== undefined) {
          const kept = analyzeOpenedFiles(existingContent, opened);
          if (kept.letThrough.length > 0) throw openedFilesError(effectiveIgnore, kept.letThrough);
          missing.push(...kept.missing);
        }
        if (missing.length > 0) {
          const preview = missing.slice(0, 4).join(", ");
          const more = missing.length > 4 ? `, +${missing.length - 4} more` : "";
          const conflictNote =
            conflicts.length > 0
              ? ` Custom negation conflicts (${conflicts.join(", ")}) will be kept and reported.`
              : "";
          add(
            "dockerignore",
            "dockerignore",
            effectiveIgnore,
            `Update ${effectiveIgnore} to add missing protective exclusions (${preview}${more}) while keeping your existing rules.${conflictNote}`,
          );
        }
      }
    }
  }

  const health = healthRouteFor(facts, signals);
  if (builder !== undefined && !withoutWeb && health.file !== undefined) {
    add(
      "health-endpoint",
      "health-endpoint",
      health.file,
      `Add a ${health.path} endpoint that answers 200 OK without touching the database, so deploys can check the app started and roll back if not.`,
    );
  }

  if (builder !== undefined && !withoutWeb && facts.appKind !== "static-spa") {
    // When the app's own Dockerfile sets the port, only the app's own code must read it, not a
    // helper script or a test (`isAppCodeFile`).
    const appDir = appDirOf(facts);
    const portSet = builder === "own-dockerfile" && signals.dockerfileExposesPort === true;
    const portFiles = (signals.hardcodedPortFiles ?? []).filter(
      (file) => !portSet || isAppCodeFile(isRootDir(appDir) ? file : file.slice(appDir.length + 1)),
    );
    portFiles.forEach((file, i) => {
      add(
        `port-config-${i + 1}`,
        "port-config",
        file,
        `The listening port is hard-coded; read it from the PORT environment variable (keep ${facts.port ?? "the current port"} as the default).`,
      );
    });
  }

  if (facts.envVars.length > 0) {
    if (!hasEnvExample(facts, signals)) {
      add(
        "env-example",
        "env-example",
        ".env.example",
        `The app reads ${plural(facts.envVars.length, "environment variable")} but has no .env.example; OpsCrew lists their names (never values).`,
      );
    } else if (signals.envExample !== undefined) {
      const missingVars = missingEnvExampleNames(
        signals.envExample.content,
        facts.envVars.map((v) => v.name),
      );
      if (missingVars.length > 0) {
        const preview = missingVars.slice(0, 4).join(", ");
        const more = missingVars.length > 4 ? `, +${missingVars.length - 4} more` : "";
        add(
          "env-example",
          "env-example",
          signals.envExample.path,
          `Update ${signals.envExample.path} to list ${plural(missingVars.length, "missing environment variable name")} (${preview}${more}); names only, never values, keeping existing lines.`,
        );
      }
    }
  }

  const next = nextDir(facts);
  if (builder !== undefined && next !== undefined && facts.appKind !== "static-spa") {
    const config = signals.nextConfig;
    const inFolder = !isRootDir(next);
    if (!config?.standalone || (inFolder && config.tracingRoot === false)) {
      const toRoot = `${"../".repeat(next.replace(/\/+$/, "").split("/").length)}`;
      add(
        "build-config",
        "build-config",
        config?.path ?? under(next, "next.config.mjs"),
        inFolder
          ? `Set output: "standalone" and outputFileTracingRoot (the repository root, for example path.join(__dirname, "${toRoot}")) in the Next.js config, so the container image only ships the files the server needs, including workspace packages.`
          : 'Set output: "standalone" in the Next.js config so the container image only ships the files the server needs.',
      );
    }
  }

  const django = signals.djangoSettings;
  if (builder !== undefined && django !== undefined && !django.staticRoot) {
    add(
      "build-config",
      "build-config",
      django.path,
      'Set STATIC_ROOT (for example BASE_DIR / "staticfiles") so `collectstatic` works when the container image is built, and read SECRET_KEY, DEBUG and ALLOWED_HOSTS from the environment.',
    );
  }

  if (
    builder !== undefined &&
    !withoutWeb &&
    facts.appKind !== "static-spa" &&
    targetProvider !== undefined &&
    usesOpsCrewEdge(targetProvider)
  ) {
    // OpsCrew's generated FastAPI/uvicorn Dockerfile always runs uvicorn via CLI with
    // `ENV FORWARDED_ALLOW_IPS=...` (stripping any wildcard flag from CMD), so skip `.py` and
    // `Procfile` uvicorn findings under `generated-dockerfile` (keep them for Railpack/Buildpacks).
    const proxyChanges = (signals.trustedProxy ?? []).filter(
      (f) =>
        f.state !== "safe" &&
        !(
          builder === "generated-dockerfile" &&
          f.framework === "uvicorn" &&
          (f.path.endsWith(".py") || f.path === "Procfile" || f.path.endsWith("/Procfile"))
        ),
    );
    proxyChanges.forEach((finding, i) => {
      const id = proxyChanges.length === 1 ? "trusted-proxy" : `trusted-proxy-${i + 1}`;
      const reason =
        finding.state === "unsafe-wildcard"
          ? `${finding.detail}. Trust only private/Docker proxy ranges (never wildcard "*") so external clients cannot spoof X-Forwarded-For or X-Forwarded-Proto.`
          : `${finding.detail}. Configure trusted proxy handling for private/Docker proxy ranges only (never wildcard "*") so HTTPS redirects, cookies and client IPs work behind OpsCrew's reverse proxy.`;
      add(id, "trusted-proxy", finding.path, reason);
    });
  }

  const secretFiles = new Map<string, Set<string>>();
  for (const finding of scan?.findings ?? []) {
    const isSecret = SECRET_RULE_PREFIXES.some((prefix) => finding.ruleId.startsWith(prefix));
    if (!isSecret || finding.file === undefined || isDotenvFile(finding.file)) continue;
    if (!RepoPathSchema.safeParse(finding.file).success) continue;
    if (inToolFolder(finding.file) || inFolders(signals.foreignFolders ?? [], finding.file))
      continue;
    const titles = secretFiles.get(finding.file) ?? new Set<string>();
    titles.add(finding.title);
    secretFiles.set(finding.file, titles);
  }
  [...secretFiles.keys()].sort().forEach((file, i) => {
    const titles = [...(secretFiles.get(file) ?? [])].sort().join("; ");
    add(
      `secret-removal-${i + 1}`,
      "secret-removal",
      file,
      `Hard-coded secret found by the scan (${titles}); read it from an environment variable instead and rotate the exposed value.`,
    );
  });

  return changes;
}
