/**
 * Shared candidate discovery for built-in SecOps rules (#372): classifies `context.files` once per
 * {@link ScanContext} via a WeakMap so inapplicable rule scanners skip without extra walks or
 * duplicate file reads.
 */
import type { ScanContext } from "@opscrew/contracts";
import { basename, dirname, extension, readText } from "./text";

/** Prefix used on `ScannerStatus.reason` when a built-in rule scanner does not apply to a repo. */
export const NOT_APPLICABLE_PREFIX = "Not applicable: ";

/** True when a skipped scanner's reason marks it as not applicable (as opposed to an unavailable tool). */
export function isNotApplicableReason(reason: string | undefined): boolean {
  return reason?.startsWith(NOT_APPLICABLE_PREFIX) === true;
}

/** Strips {@link NOT_APPLICABLE_PREFIX} for display in "Not applicable" sections. */
export function notApplicableDetail(reason: string): string {
  return reason.startsWith(NOT_APPLICABLE_PREFIX)
    ? reason.slice(NOT_APPLICABLE_PREFIX.length)
    : reason;
}

export interface FirebaseCandidates {
  applicable: boolean;
  available: Set<string>;
  configFiles: string[];
  rulesFiles: string[];
  databaseFiles: string[];
}

export interface SupabaseCandidates {
  applicable: boolean;
  /** Directories ("" = root) containing a package.json, mapped to "is a frontend app". */
  packages: Map<string, boolean>;
  /** Package directories that depend on Next.js (route handlers and API routes run on the server). */
  nextPackages: Set<string>;
  usesSupabase: boolean;
  /** Migration files already read once during discovery, keyed by repo-relative path. */
  migrationTexts: Map<string, string>;
  /** Migration files that belong to Supabase (under `supabase/`, Supabase project, or Supabase SQL signals). */
  supabaseMigrationFiles: Set<string>;
}

interface IndexedFiles {
  firebase: FirebaseCandidates;
  supabaseHasDir: boolean;
  packageJsonFiles: string[];
  pythonManifestFiles: string[];
  migrationFiles: string[];
}

const FRONTEND_DEPENDENCIES = new Set([
  "react",
  "react-dom",
  "vue",
  "svelte",
  "@sveltejs/kit",
  "next",
  "nuxt",
  "vite",
  "@angular/core",
  "solid-js",
  "preact",
  "astro",
  "@remix-run/react",
  "react-native",
  "expo",
  "gatsby",
]);

/** SQL patterns that identify a Supabase migration even without a `supabase/` folder or manifest. */
export const SUPABASE_SQL_SIGNAL =
  /\bauth\s*\.\s*(?:uid\s*\(|users\b)|\bstorage\s*\.\s*buckets\b|\bto\s+(?:anon|authenticated)\b/i;

export function isMigrationFile(file: string): boolean {
  if (extension(file) !== "sql") return false;
  return file.startsWith("supabase/migrations/") || /(^|\/)migrations\//i.test(file);
}

const indexedCache = new WeakMap<ScanContext, IndexedFiles>();
const supabaseCache = new WeakMap<ScanContext, Promise<SupabaseCandidates>>();

function indexFiles(context: ScanContext): IndexedFiles {
  const cached = indexedCache.get(context);
  if (cached !== undefined) return cached;

  const available = new Set<string>();
  const configFiles: string[] = [];
  const rulesFiles: string[] = [];
  const databaseFiles: string[] = [];
  const packageJsonFiles: string[] = [];
  const pythonManifestFiles: string[] = [];
  const migrationFiles: string[] = [];
  let supabaseHasDir = false;

  for (const file of context.files) {
    available.add(file);
    const name = basename(file);
    if (name === "firebase.json") configFiles.push(file);
    else if (name.endsWith(".rules.json")) databaseFiles.push(file);
    else if (name.endsWith(".rules")) rulesFiles.push(file);

    if (file.startsWith("supabase/") || file.includes("/supabase/")) {
      supabaseHasDir = true;
    }
    if (name === "package.json") {
      packageJsonFiles.push(file);
    } else if (/^requirements[^/]*\.txt$/.test(name) || name === "pyproject.toml") {
      pythonManifestFiles.push(file);
    }
    if (isMigrationFile(file)) {
      migrationFiles.push(file);
    }
  }
  migrationFiles.sort();

  const indexed: IndexedFiles = {
    firebase: {
      applicable: configFiles.length > 0 || rulesFiles.length > 0 || databaseFiles.length > 0,
      available,
      configFiles,
      rulesFiles,
      databaseFiles,
    },
    supabaseHasDir,
    packageJsonFiles,
    pythonManifestFiles,
    migrationFiles,
  };
  indexedCache.set(context, indexed);
  return indexed;
}

/** Firebase candidate files discovered from `context.files` (cached per `ScanContext`). */
export function discoverFirebaseCandidates(context: ScanContext): FirebaseCandidates {
  return indexFiles(context).firebase;
}

/**
 * Supabase applicability and pre-read manifests/migrations (cached per `ScanContext` so
 * `isAvailable` and `scan` never read manifests or migrations twice).
 */
export function discoverSupabaseCandidates(context: ScanContext): Promise<SupabaseCandidates> {
  const cached = supabaseCache.get(context);
  if (cached !== undefined) return cached;

  const promise = (async (): Promise<SupabaseCandidates> => {
    const indexed = indexFiles(context);
    const packages = new Map<string, boolean>();
    const nextPackages = new Set<string>();
    let usesSupabase = indexed.supabaseHasDir;

    for (const file of indexed.packageJsonFiles) {
      const text = await readText(context, file);
      let deps: Record<string, unknown> = {};
      try {
        const json = JSON.parse(text ?? "{}") as Record<string, unknown>;
        for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
          const value = json[key];
          if (value && typeof value === "object") deps = { ...deps, ...value };
        }
      } catch {
        // Unparseable manifest: treat as a non-frontend package.
      }
      const names = Object.keys(deps);
      packages.set(
        dirname(file),
        names.some((dep) => FRONTEND_DEPENDENCIES.has(dep)),
      );
      if (names.includes("next")) nextPackages.add(dirname(file));
      if (names.some((dep) => dep.startsWith("@supabase/") || dep === "supabase")) {
        usesSupabase = true;
      }
    }

    if (!usesSupabase) {
      for (const file of indexed.pythonManifestFiles) {
        const text = await readText(context, file);
        if (text && /(?:^\s*|["'])supabase\b/im.test(text)) {
          usesSupabase = true;
          break;
        }
      }
    }

    const migrationTexts = new Map<string, string>();
    const supabaseMigrationFiles = new Set<string>();
    for (const file of indexed.migrationFiles) {
      const text = await readText(context, file);
      if (text === undefined) continue;
      migrationTexts.set(file, text);
      if (file.startsWith("supabase/") || usesSupabase || SUPABASE_SQL_SIGNAL.test(text)) {
        supabaseMigrationFiles.add(file);
      }
    }

    return {
      applicable: usesSupabase || supabaseMigrationFiles.size > 0,
      packages,
      nextPackages,
      usesSupabase,
      migrationTexts,
      supabaseMigrationFiles,
    };
  })();

  supabaseCache.set(context, promise);
  return promise;
}
