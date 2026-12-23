/**
 * Safe, deterministic `.dockerignore` and `.env.example` drift analysis and minimal patching (#374).
 *
 * Compares an existing `.dockerignore` (or `<Dockerfile>.dockerignore`) against OpsCrew's
 * protective exclusions ({@link DOCKERIGNORE_PROTECTIVE_RULES}) using BuildKit's own
 * {@link dockerIgnoreRules} semantics, without replacing custom rules, disturbing negation order,
 * adding `!` exceptions, or appending exclusions that would silently undo existing `!` negations.
 *
 * For an existing `.env.example`, reports missing detected variable names and appends only
 * `NAME=` lines (names only, never values) without overwriting existing lines.
 */
import {
  DOCKERIGNORE_PROTECTIVE_RULES,
  dockerIgnoreRules,
  ignorePattern,
  SECRET_FILE_PATTERNS,
} from "@opscrew/iac-templates";

/** OpsCrew's own `!` exception targets from {@link SECRET_FILE_PATTERNS} (always files, never folders). */
const STARTER_EXCEPTION_TARGETS = new Set(
  SECRET_FILE_PATTERNS.filter((pattern) => pattern.startsWith("!")).map((pattern) =>
    pattern.slice(1),
  ),
);

export interface DockerignoreAnalysis {
  /** Protective rules missing from the existing file and not in conflict with custom negations. */
  missing: string[];
  /** Protective rules that would match and undo an existing `!` negation (left untouched). */
  conflicts: string[];
}

export interface DockerignorePatch extends DockerignoreAnalysis {
  changed: boolean;
  content: string;
}

/** Normalises a single `!` target path (strips leading `!`, `/`, `./`, and trailing `/`). */
function cleanNegatedTarget(rawLine: string): string {
  return rawLine
    .trim()
    .slice(1)
    .trim()
    .replace(/^(?:\/+|\.\/)+/, "")
    .replace(/\/+$/, "");
}

/** Representative sample paths used to check whether an existing `.dockerignore` already excludes each protective rule. */
export const PROTECTIVE_SAMPLE_PATHS: Readonly<Record<string, string>> = {
  ".git": ".git/config",
  ".env": ".env",
  ".env.*": ".env.local",
  "**/.env": "sub/.env",
  "**/.env.*": "sub/.env.local",
  "*.pem": "secret.pem",
  "*.key": "secret.key",
  "**/*.pem": "sub/secret.pem",
  "**/*.key": "sub/secret.key",
  opscrew: "opscrew/plan.yaml",
  ".opscrew": ".opscrew/state.json",
  ".terraform": ".terraform/terraform.tfstate",
};

/** Evaluates BuildKit ignore rules in order (last-match-wins) for a single repo-relative path. */
function isExcludedByRules(
  rules: readonly { re: string; exclude: boolean }[],
  samplePath: string,
): boolean {
  let excluded = false;
  for (const rule of rules) {
    if (new RegExp(rule.re).test(samplePath)) {
      excluded = rule.exclude;
    }
  }
  return excluded;
}

/** Filters repo-relative file paths to those inside `context` and strips the `context/` prefix. */
export function filesInBuildContext(repoFiles: readonly string[], context: string): string[] {
  const clean = context.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (clean === "" || clean === ".") return [...repoFiles];
  const prefix = `${clean}/`;
  return repoFiles
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length));
}

/**
 * True only when a `!` negation line names an exact known file in the build context.
 * Everything else (trailing `/`, directories, gitignored/unlisted folders, or when no file list is
 * provided) is treated as a folder so secret protections fail safe.
 */
function isNegatedKnownFile(
  rawLine: string,
  target: string,
  contextFiles?: readonly string[],
): boolean {
  if (rawLine.trim().endsWith("/")) return false;
  if (STARTER_EXCEPTION_TARGETS.has(target)) return true;
  if (contextFiles === undefined) return false;
  return contextFiles.includes(target);
}

/**
 * Compares `existingContent` against {@link DOCKERIGNORE_PROTECTIVE_RULES}:
 * - Uses BuildKit's {@link dockerIgnoreRules} so leading `/` and `./`, broader wildcard patterns
 *   (such as `.env*`), and allow-list files (`*` with `!` inclusions) are recognised as already
 *   covering matching protective rules.
 * - Preserves custom rules and negation order, and never appends `!` exceptions.
 * - Flags any protective exclusion whose compiled pattern matches an existing `!` target path as a
 *   conflict so callers leave it out and warn the user instead of silently undoing their negation.
 *
 * `keepOut` names further files of the context to keep out, each by its path.
 */
export function analyzeDockerignore(
  existingContent: string,
  contextFiles?: readonly string[],
  keepOut: readonly string[] = [],
): DockerignoreAnalysis {
  const existingExcludeRegexes = new Set<string>();
  const existingNegatedTargets: string[] = [];
  const existingNegatedFolders: string[] = [];

  for (const rawLine of existingContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("!")) {
      const target = cleanNegatedTarget(trimmed);
      if (target !== "") {
        existingNegatedTargets.push(target);
        if (!isNegatedKnownFile(trimmed, target, contextFiles)) {
          existingNegatedFolders.push(target);
        }
      }
      continue;
    }
    const compiled = dockerIgnoreRules(trimmed, ".");
    if (compiled !== undefined && compiled[0]?.exclude === true) {
      existingExcludeRegexes.add(compiled[0].re);
    }
  }

  const fullRules = dockerIgnoreRules(existingContent, ".");
  const missing: string[] = [];
  const conflicts: string[] = [];

  const paths = new Map(keepOut.map((path) => [ignorePattern(path), path]));
  for (const rule of [...DOCKERIGNORE_PROTECTIVE_RULES, ...paths.keys()]) {
    const compiled = dockerIgnoreRules(rule, ".");
    const compiledRule = compiled?.[0];
    if (compiledRule === undefined || !compiledRule.exclude) continue;
    if (fullRules === undefined && existingExcludeRegexes.has(compiledRule.re)) continue;

    const samplePath = PROTECTIVE_SAMPLE_PATHS[rule] ?? paths.get(rule);
    if (fullRules !== undefined && samplePath !== undefined) {
      const sampleFile = samplePath.split("/").at(-1) ?? samplePath;
      const samples = rule.startsWith("**/")
        ? [samplePath, ...existingNegatedFolders.map((folder) => `${folder}/${sampleFile}`)]
        : [samplePath];
      if (samples.every((sample) => isExcludedByRules(fullRules, sample))) {
        continue;
      }
    }

    const matcher = new RegExp(compiledRule.re);
    if (existingNegatedTargets.some((target) => matcher.test(target))) {
      conflicts.push(rule);
      continue;
    }

    missing.push(rule);
  }

  return { missing, conflicts };
}

/**
 * Produces a minimal, reviewable patch appending only non-conflicting missing protective rules
 * while keeping the existing `.dockerignore` content byte-for-byte intact. Idempotent on reruns.
 */
export function patchDockerignore(
  existingContent: string,
  contextFiles?: readonly string[],
  keepOut?: readonly string[],
): DockerignorePatch {
  const { missing, conflicts } = analyzeDockerignore(existingContent, contextFiles, keepOut);
  if (missing.length === 0) {
    return { changed: false, content: existingContent, missing: [], conflicts };
  }
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existingContent.length === 0
      ? ""
      : existingContent.endsWith("\n")
        ? `${existingContent}${eol}`
        : `${existingContent}${eol}${eol}`;
  const block = ["# Added by OpsCrew (protective exclusions):", ...missing, ""].join(eol);
  return {
    changed: true,
    content: `${prefix}${block}`,
    missing,
    conflicts,
  };
}

/** Pattern matching a variable declaration line in `.env.example` (names only). */
const ENV_EXAMPLE_NAME = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/**
 * Returns detected variable names absent from `existingContent`, preserving order and deduping.
 * Never reads or returns values.
 */
export function missingEnvExampleNames(
  existingContent: string,
  expectedNames: readonly string[],
): string[] {
  const present = new Set<string>();
  for (const line of existingContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = ENV_EXAMPLE_NAME.exec(trimmed);
    if (match?.[1] !== undefined) present.add(match[1]);
  }
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const name of expectedNames) {
    if (present.has(name) || seen.has(name)) continue;
    seen.add(name);
    missing.push(name);
  }
  return missing;
}

export interface EnvExamplePatch {
  changed: boolean;
  content: string;
  missing: string[];
}

/**
 * Appends only missing `NAME=` lines (never values) to an existing `.env.example`, keeping all
 * existing lines byte-for-byte intact. Idempotent on reruns.
 */
export function patchEnvExample(
  existingContent: string,
  expectedNames: readonly string[],
): EnvExamplePatch {
  const missing = missingEnvExampleNames(existingContent, expectedNames);
  if (missing.length === 0) {
    return { changed: false, content: existingContent, missing: [] };
  }
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existingContent.length === 0
      ? ""
      : existingContent.endsWith("\n")
        ? `${existingContent}${eol}`
        : `${existingContent}${eol}${eol}`;
  const block = [
    "# Added by OpsCrew (names only, never values):",
    ...missing.map((name) => `${name}=`),
    "",
  ].join(eol);
  return {
    changed: true,
    content: `${prefix}${block}`,
    missing,
  };
}
