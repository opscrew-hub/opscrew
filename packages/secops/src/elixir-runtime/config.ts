/**
 * Feature 087's static SecOps check of an Elixir / Phoenix Mix Release runtime configuration
 * (T8705): checks Dockerfiles, `rel/vm.args*`, `rel/env.sh*`, start scripts, and Phoenix
 * production configs (`config/prod.exs`, `config/runtime.exs`, `config/config.exs`) for:
 *
 * - `elixir-runtime/baked-cookie` (high): `mix release` without removing `releases/COOKIE`,
 *   `COPY` of `COOKIE`, `ENV RELEASE_COOKIE` in the final stage chain (even via `$VAR`),
 *   `ARG RELEASE_COOKIE` with a literal default or a subsequent `RUN` (build-history leak),
 *   baked `RELEASE_COOKIE` in scripts/env, or literal `-setcookie` in `rel/vm.args*`;
 * - `elixir-runtime/erlang-distribution` (high): `RELEASE_DISTRIBUTION` not `none` without
 *   explicit clustering opt-in (`clustering: true`), or opt-in clustering without
 *   `inet_dist_use_interface` (non-wildcard) and pinned `inet_dist_listen_min`/`max`;
 * - `elixir-runtime/epmd-exposed` (high): `ERL_EPMD_ADDRESS` bound to a wildcard or non-loopback
 *   interface, or `EXPOSE 4369` in a Dockerfile;
 * - `elixir-runtime/baked-secret-key-base` (high; medium for legacy `config/config.exs` when a
 *   prod/runtime config safely overrides from the environment): `SECRET_KEY_BASE` baked in a
 *   Dockerfile (`ENV` in final stage chain including `$VAR`, `ARG` with literal or subsequent
 *   `RUN`), environment, script, or Elixir production config (including single- and multi-line
 *   literal fallback values);
 * - `elixir-runtime/check-origin-disabled` (high): `check_origin: false` in Phoenix production
 *   config (`config/prod.exs`, `config/runtime.exs`);
 * - `elixir-runtime/force-ssl-missing` (medium): Phoenix production config over HTTPS without
 *   `force_ssl`.
 *
 * Never includes secret values in findings (Constitution IV).
 */

import type { Finding, FindingCategory } from "@opscrew/contracts";
import { envPairs, shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import {
  finalChain,
  isDockerfile,
  isScript,
  type Stage,
  type StartFile,
  scriptLines,
  stagesOf,
  type Where,
  whereOf,
} from "../scan/start-commands";
import { lineLocator, splitLines } from "../scan/text";

/** A file the Elixir runtime checks read: its path relative to the app's folder, and its text. */
export interface ElixirRuntimeFile extends StartFile {
  /**
   * `dockerfile`: read as a Dockerfile whatever its name, for the Dockerfile a plan builds
   * (`docker/prod`, `Dockerfile-prod`). Findings name the file's own path.
   */
  kind?: "dockerfile";
}

/** What {@link checkElixirRuntimeConfig} checks. */
export interface ElixirRuntimeConfigInput {
  /**
   * True when the app is a Phoenix app (enables Phoenix-specific checks like `force_ssl` when
   * production configs are supplied). When omitted, inferred if any config file configures an
   * `Endpoint`.
   */
  phoenix?: boolean;
  /**
   * True when Erlang distribution clustering was explicitly opted in. Defaults to `false`
   * (`RELEASE_DISTRIBUTION=none` required).
   */
  clustering?: boolean;
  /** True when the app is served over HTTPS (default `true` for the `force_ssl` warning). */
  https?: boolean;
  /**
   * Rendered or repository files to check: Dockerfiles, `rel/vm.args*`, `rel/env.sh*`, `*.sh`
   * start scripts, and Elixir config files (`config/prod.exs`, `config/runtime.exs`,
   * `config/config.exs`, `config/prod.secret.exs`, `config/releases.exs`).
   */
  files: readonly ElixirRuntimeFile[];
  /** Container environment besides the Dockerfile's `ENV` (non-secret values only). */
  env?: Readonly<Record<string, string>>;
}

const SOURCE = "opscrew-elixir-runtime";

interface Hit extends Where {
  rule: string;
  severity: "high" | "medium";
  category?: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** Fixed non-secret label hashed into the finding id; never raw secret text. */
  match: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `elixir-runtime/${hit.rule}`,
    title: hit.title,
    severity: hit.severity,
    category: hit.category ?? "config",
    file: hit.file,
    line: hit.line,
    description: hit.description,
    remediation: hit.remediation,
    source: SOURCE,
    rawMatch: hit.match,
  });
}

// ---------------------------------------------------------------------------------------------
// File classifiers & text helpers

const isVmArgs = (path: string) => /(?:^|\/)vm\.args(?:\.eex)?$/i.test(path);
const isRelEnvScript = (path: string) => /(?:^|\/)env\.sh(?:\.eex)?$/i.test(path);
const isElixirConfig = (path: string) => /(?:^|\/)config\/[^/]+\.exs$/i.test(path);
const isDevOrTestConfig = (path: string) =>
  /(?:^|\/)config\/(?:dev|test)(?:\.[^/]+)?\.exs$/i.test(path);
const isBaseConfig = (path: string) => /(?:^|\/)config\/config\.exs$/i.test(path);
const isProdRuntimeConfig = (path: string) =>
  /(?:^|\/)config\/(?:prod|runtime|releases|prod\.secret)\.exs$/i.test(path);

/** Strips unquoted `# ...` comments from a single line of Elixir, vm.args, or shell text. */
function stripLineComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote !== undefined) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** True when a value is non-empty after trimming quotes. */
function isNonEmptyValue(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return raw.trim().replace(/^["']|["']$/g, "") !== "";
}

/** True when a value is a non-empty literal (not empty and not solely a variable reference). */
function isBakedLiteral(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (trimmed === "") return false;
  // Pure env reference (`$RELEASE_COOKIE`, `${RELEASE_COOKIE}`) or EEx template (`<%= ... %>`)
  if (/^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)$/.test(trimmed)) return false;
  if (/^<%=[\s\S]*%>$/.test(trimmed)) return false;
  // Shell parameter expansion with non-empty default fallback: `${VAR:-fallback}`
  const fallback = /^\$\{[A-Za-z_]\w*:?-([^}]+)\}$/.exec(trimmed);
  if (fallback !== null) return fallback[1] !== undefined && fallback[1].trim() !== "";
  // Shell expansion without fallback (`${VAR:+...}`) is dynamic
  if (/^\$\{[A-Za-z_]\w*(?::?\+[^}]*|\?[^}]*)\}$/.test(trimmed)) return false;
  return true;
}

const isLoopback = (host: string) =>
  /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());

const isWildcardAddress = (host: string) => /^(?:0\.0\.0\.0|::|\[::\]|\*)$/.test(host.trim());

/** True when a shell `RUN` command removes `releases/COOKIE` or `COOKIE`. */
function deletesCookie(command: string): boolean {
  return (
    /\brm\b[^;|&]*\bCOOKIE\b/.test(command) ||
    /\bfind\b[^;|&]*-name\s+["']?COOKIE["']?[^;|&]*(?:-delete|-exec\s+rm\b)/.test(command) ||
    /\bunlink\b[^;|&]*\bCOOKIE\b/.test(command)
  );
}

/** True when a Dockerfile invokes `mix release` or starts a Mix Release binary. */
function isMixReleaseDockerfile(stages: readonly Stage[]): boolean {
  for (const stage of stages) {
    for (const { keyword, args } of stage.instructions) {
      if (keyword === "RUN" && /\bmix\s+release\b/.test(args)) return true;
      if (
        (keyword === "CMD" || keyword === "ENTRYPOINT") &&
        /(?:^|\/)bin\/[a-z][a-z0-9_]*["'\s,\]]+["']?(?:start|start_iex|daemon)\b/.test(args)
      ) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Dockerfile checks

function dockerfileHits(path: string, stages: Stage[]): { hits: Hit[]; hasMixRelease: boolean } {
  const hits: Hit[] = [];
  const finalStage = stages.at(-1);
  const inFinalChain = new Set(finalChain(stages));
  const hasMixRelease = isMixReleaseDockerfile(stages);

  for (const stage of stages) {
    const isFinal = stage === finalStage;
    const persistsInFinal = inFinalChain.has(stage);
    let mixReleaseLine: number | undefined;
    let cookieRemovedInStage = false;
    let sameRunRemoved = false;

    for (let idx = 0; idx < stage.instructions.length; idx++) {
      const { keyword, args, line } = stage.instructions[idx] as Stage["instructions"][number];
      const hasSubsequentRun = stage.instructions
        .slice(idx + 1)
        .some((later) => later.keyword === "RUN");

      if (keyword === "RUN" && /\bmix\s+release\b/.test(args)) {
        mixReleaseLine = line;
        if (deletesCookie(args)) {
          cookieRemovedInStage = true;
          sameRunRemoved = true;
        }
      } else if (keyword === "RUN" && mixReleaseLine !== undefined && deletesCookie(args)) {
        cookieRemovedInStage = true;
      }

      if (keyword === "ENV" || keyword === "ARG") {
        for (const [name, value] of envPairs(keyword, args)) {
          const isFinalEnvPersist = keyword === "ENV" && persistsInFinal && isNonEmptyValue(value);
          const isArgLiteral = keyword === "ARG" && isBakedLiteral(value);
          const isArgHistoryLeak = keyword === "ARG" && !isArgLiteral && hasSubsequentRun;
          const isOtherBakedEnv = keyword === "ENV" && !persistsInFinal && isBakedLiteral(value);
          const argHistorySeverity = persistsInFinal ? "high" : "medium";

          if (
            name === "RELEASE_COOKIE" &&
            (isFinalEnvPersist || isArgLiteral || isArgHistoryLeak || isOtherBakedEnv)
          ) {
            hits.push({
              rule: "baked-cookie",
              severity: isArgHistoryLeak ? argHistorySeverity : "high",
              category: "secret",
              title: `RELEASE_COOKIE is baked into ${path}`,
              description: isArgHistoryLeak
                ? `${path} declares ARG RELEASE_COOKIE before a RUN step, which records the build-arg value in the ${persistsInFinal ? "image build history" : "build-stage cache/history"} where it can leak.`
                : keyword === "ENV" && persistsInFinal && !isBakedLiteral(value)
                  ? `${path} persists RELEASE_COOKIE into the final image's ENV (even via $VAR expansion from ARG), storing the Erlang distribution cookie in image metadata.`
                  : `${path} sets ${keyword} RELEASE_COOKIE to a literal value. Anyone who can pull the image can read the Erlang distribution cookie and execute arbitrary code on connected BEAM nodes.`,
              remediation:
                "Remove RELEASE_COOKIE from the Dockerfile. Keep RELEASE_DISTRIBUTION=none (the default for single-node Mix Releases), or inject RELEASE_COOKIE only at runtime from OpsCrew's secret store.",
              file: path,
              line,
              match: `dockerfile-${keyword}-RELEASE_COOKIE`,
            });
          } else if (
            name === "SECRET_KEY_BASE" &&
            (isFinalEnvPersist || isArgLiteral || isArgHistoryLeak || isOtherBakedEnv)
          ) {
            hits.push({
              rule: "baked-secret-key-base",
              severity: isArgHistoryLeak ? argHistorySeverity : "high",
              category: "secret",
              title: `SECRET_KEY_BASE is baked into ${path}`,
              description: isArgHistoryLeak
                ? `${path} declares ARG SECRET_KEY_BASE before a RUN step, which records the build-arg value in the ${persistsInFinal ? "image build history" : "build-stage cache/history"} where it can leak.`
                : keyword === "ENV" && persistsInFinal && !isBakedLiteral(value)
                  ? `${path} persists SECRET_KEY_BASE into the final image's ENV (even via $VAR expansion from ARG), storing the signing key in image metadata.`
                  : `${path} sets ${keyword} SECRET_KEY_BASE to a literal value. Anyone who can pull the image can forge Phoenix session cookies, signed tokens, and LiveView state.`,
              remediation:
                'Remove SECRET_KEY_BASE from the Dockerfile and read it at runtime in config/runtime.exs via System.fetch_env!("SECRET_KEY_BASE"). Rotate the exposed secret if the image was pushed.',
              file: path,
              line,
              match: `dockerfile-${keyword}-SECRET_KEY_BASE`,
            });
          }
        }
      }

      if (isFinal && keyword === "COPY" && /(?:^|[\s/])COOKIE(?:\s|$)/.test(args)) {
        hits.push({
          rule: "baked-cookie",
          severity: "high",
          category: "secret",
          title: `releases/COOKIE is copied into the final image in ${path}`,
          description: `${path} copies a COOKIE file into the runtime stage, baking a static Erlang distribution secret into the container image layers.`,
          remediation:
            "Never copy COOKIE into the runtime image; delete releases/COOKIE in the build stage and supply RELEASE_COOKIE at runtime only if clustering is enabled.",
          file: path,
          line,
          match: "dockerfile-COPY-COOKIE",
        });
      }

      if (isFinal && keyword === "EXPOSE") {
        const ports = shellWords(args).map((w) => w.split("/")[0]);
        if (ports.includes("4369")) {
          hits.push({
            rule: "epmd-exposed",
            severity: "high",
            category: "exposure",
            title: "EPMD port 4369 is exposed in the Dockerfile",
            description: `${path} exposes TCP port 4369 (Erlang Port Mapper Daemon). Exposing EPMD lets external callers discover BEAM node names and distribution ports.`,
            remediation:
              "Remove 4369 from EXPOSE, set ERL_EPMD_ADDRESS=127.0.0.1, and keep RELEASE_DISTRIBUTION=none.",
            file: path,
            line,
            match: "dockerfile-EXPOSE-4369",
          });
        }
      }
    }

    if (mixReleaseLine !== undefined) {
      if (isFinal && !sameRunRemoved) {
        hits.push({
          rule: "baked-cookie",
          severity: "high",
          category: "secret",
          title: "mix release leaves releases/COOKIE in an image layer",
          description: `${path} runs mix release in the final stage without removing releases/COOKIE in the same RUN layer. Even a later RUN rm leaves COOKIE readable in the earlier image layer.`,
          remediation:
            "Build the release in a separate build stage and delete releases/COOKIE in the same RUN step: `RUN mix release && rm -f _build/prod/rel/<app>/releases/COOKIE && find _build/prod/rel -name COOKIE -delete`.",
          file: path,
          line: mixReleaseLine,
          match: "dockerfile-mix-release-cookie-layer",
        });
      } else if (!isFinal && !cookieRemovedInStage) {
        hits.push({
          rule: "baked-cookie",
          severity: "high",
          category: "secret",
          title: "mix release does not delete releases/COOKIE before copying the release",
          description: `${path} runs mix release without deleting releases/COOKIE. mix release generates a static cookie file by default, which is then copied into the runtime image layers.`,
          remediation:
            "Delete releases/COOKIE right after mix release in the build stage: `RUN mix release && rm -f _build/prod/rel/<app>/releases/COOKIE && find _build/prod/rel -name COOKIE -delete`.",
          file: path,
          line: mixReleaseLine,
          match: "dockerfile-mix-release-cookie",
        });
      }
    }
  }

  return { hits, hasMixRelease };
}

// ---------------------------------------------------------------------------------------------
// Shell scripts (`rel/env.sh*`, `*.sh`) & `rel/vm.args*`

interface EnvAssignment {
  name: string;
  value: string;
  where: Where;
}

/** Extracts `EXPORT? NAME=value` assignments from `rel/env.sh*` and `*.sh` scripts. */
function scriptEnvAssignments(file: ElixirRuntimeFile): EnvAssignment[] {
  const found: EnvAssignment[] = [];
  for (const { text, line } of scriptLines(file.content)) {
    const clean = stripLineComment(text).trim();
    if (clean === "") continue;
    for (const part of clean.split(/(?:&&|\|\||;)/)) {
      const match = /^(?:export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/.exec(part.trim());
      if (match === null) continue;
      const name = match[1] as string;
      const raw = (match[2] as string).trim();
      const unquoted = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw;
      found.push({ name, value: unquoted, where: { file: file.path, line } });
    }
  }
  return found;
}

function vmArgsHits(file: ElixirRuntimeFile): Hit[] {
  const hits: Hit[] = [];
  for (const [index, raw] of splitLines(file.content).entries()) {
    const line = stripLineComment(raw).trim();
    if (line === "") continue;
    const match = /(?:^|\s)-setcookie\s+(\S+)/.exec(line);
    if (match !== null && isBakedLiteral(match[1])) {
      hits.push({
        rule: "baked-cookie",
        severity: "high",
        category: "secret",
        title: `Static Erlang cookie baked in ${file.path}`,
        description: `${file.path} sets -setcookie to a literal value. Anyone who can read the repository or image can connect to the BEAM node and execute arbitrary code.`,
        remediation:
          "Remove -setcookie from vm.args and keep RELEASE_DISTRIBUTION=none (or inject RELEASE_COOKIE at runtime from OpsCrew's secret store).",
        file: file.path,
        line: index + 1,
        match: "vm-args-setcookie",
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Elixir config files (`config/prod.exs`, `config/runtime.exs`, `config/config.exs`)

interface ElixirConfigResult {
  hits: Hit[];
  hasEndpoint: boolean;
  hasForceSsl: boolean;
  safelyOverridesSecretKeyBase: boolean;
}

/** True when a prod/runtime config safely reads `SECRET_KEY_BASE` from env without a literal fallback. */
function hasSafeSecretKeyBaseOverride(strippedText: string): boolean {
  if (/\bSystem\.fetch_env!\(\s*["']SECRET_KEY_BASE["']\s*\)/.test(strippedText)) return true;
  if (/\bSystem\.get_env\(\s*["']SECRET_KEY_BASE["']\s*\)\s*\|\|\s*raise\b/.test(strippedText)) {
    return true;
  }
  return false;
}

/**
 * Inspects an Elixir config file (`config/*.exs`) for baked `secret_key_base` (including
 * multi-line literal fallbacks), `check_origin: false`, `Endpoint`, and `force_ssl`.
 */
function elixirConfigHits(file: ElixirRuntimeFile): ElixirConfigResult {
  const hits: Hit[] = [];
  if (isDevOrTestConfig(file.path)) {
    return {
      hits,
      hasEndpoint: false,
      hasForceSsl: false,
      safelyOverridesSecretKeyBase: false,
    };
  }

  const lines = splitLines(file.content);
  const stripped = lines.map((line) => stripLineComment(line));
  const joined = stripped.join("\n");
  const lineAt = lineLocator(joined);

  const hasEndpoint = /\bconfig\s+:\w+\s*,\s*[\w.]*Endpoint\b/.test(joined);
  const hasForceSsl = /\bforce_ssl\s*:/.test(joined);
  const safelyOverridesSecretKeyBase =
    isProdRuntimeConfig(file.path) && hasSafeSecretKeyBaseOverride(joined);

  const secretHitLines = new Set<number>();
  const addSecretHit = (offset: number, match: string) => {
    const line = lineAt(offset);
    if (secretHitLines.has(line)) return;
    secretHitLines.add(line);
    hits.push(bakedSecretKeyBaseHit(file.path, line, match));
  };

  // Multi-line aware secret_key_base checks on comment-stripped text:
  // 1. Direct literal `secret_key_base: "..."` or `secret_key_base:\n  "..."`
  for (const m of joined.matchAll(/\bsecret_key_base\s*:\s*(?:"[^"\n]+"|'[^'\n]+')/g)) {
    addSecretHit(m.index, "elixir-config-literal");
  }
  // 2. `System.get_env("SECRET_KEY_BASE", "literal")`
  for (const m of joined.matchAll(
    /\bSystem\.get_env\(\s*["']SECRET_KEY_BASE["']\s*,\s*(?:"[^"\n]+"|'[^'\n]+')\s*\)/g,
  )) {
    addSecretHit(m.index, "elixir-config-default-arg");
  }
  // 3. `System.get_env("SECRET_KEY_BASE") || "literal"` (including multi-line, NOT `|| raise`)
  for (const m of joined.matchAll(
    /\bSystem\.get_env\(\s*["']SECRET_KEY_BASE["']\s*\)\s*\|\|\s*(?!raise\b)(?:"[^"\n]+"|'[^'\n]+')/g,
  )) {
    addSecretHit(m.index, "elixir-config-fallback");
  }
  // 4. Local assignment `secret_key_base = "literal"` (single- or multi-line)
  for (const m of joined.matchAll(
    /(?:^|\n)[ \t]*secret_key_base\s*=\s*(?:"[^"\n]+"|'[^'\n]+')[ \t]*(?=\n|$)/g,
  )) {
    addSecretHit(m.index + (m[0].startsWith("\n") ? 1 : 0), "elixir-config-var-literal");
  }

  // 5. `check_origin: false` in production config
  for (const [index, line] of stripped.entries()) {
    if (/\bcheck_origin\s*:\s*false\b/.test(line)) {
      hits.push({
        rule: "check-origin-disabled",
        severity: "high",
        category: "exposure",
        title: "Phoenix check_origin is disabled in production",
        description: `${file.path} sets check_origin: false, turning off Cross-Site WebSocket Hijacking protection for Phoenix Channels and LiveView so any third-party website can open authenticated WebSocket connections.`,
        remediation:
          'Remove check_origin: false (Phoenix defaults to checking the endpoint host) or list the exact allowed origins, for example check_origin: ["https://app.example.com"].',
        file: file.path,
        line: index + 1,
        match: "check-origin-false",
      });
    }
  }

  return { hits, hasEndpoint, hasForceSsl, safelyOverridesSecretKeyBase };
}

function bakedSecretKeyBaseHit(
  file: string | undefined,
  line: number | undefined,
  match: string,
  severity: "high" | "medium" = "high",
): Hit {
  const place = file ?? "The container environment";
  return {
    rule: "baked-secret-key-base",
    severity,
    category: "secret",
    title: "Phoenix SECRET_KEY_BASE is hardcoded or has a literal fallback",
    description: `${place} assigns a literal value or literal fallback to SECRET_KEY_BASE. Anyone who can read the repository or container image can forge signed cookies, tokens, and LiveView sessions.`,
    remediation:
      'Read SECRET_KEY_BASE from the runtime environment with no fallback (for example `System.fetch_env!("SECRET_KEY_BASE")` or `System.get_env("SECRET_KEY_BASE") || raise "SECRET_KEY_BASE is missing"` in config/runtime.exs), and rotate the exposed key.',
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    match,
  };
}

// ---------------------------------------------------------------------------------------------
// Opt-in clustering pinning checks

interface DistributionPins {
  hasInterface: boolean;
  wildcardInterface: boolean;
  interfaceWhere?: Where;
  hasMinPort: boolean;
  hasMaxPort: boolean;
}

/**
 * Inspects `rel/vm.args*`, `config/*.exs`, and Erlang flag environment variables for
 * `inet_dist_use_interface`, `inet_dist_listen_min`, and `inet_dist_listen_max`.
 */
function inspectDistributionPins(
  files: readonly ElixirRuntimeFile[],
  erlFlags: readonly { value: string; where: Where }[],
): DistributionPins {
  const pins: DistributionPins = {
    hasInterface: false,
    wildcardInterface: false,
    hasMinPort: false,
    hasMaxPort: false,
  };

  const scanText = (text: string, file?: string) => {
    for (const [index, raw] of splitLines(text).entries()) {
      const line = stripLineComment(raw);
      const where: Where = file !== undefined ? { file, line: index + 1 } : {};
      const iface =
        /\binet_dist_use_interface(?:\s*:\s*|\s+)(?:'([^']+)'|"([^"]+)"|(\{[^}]+\})|([^\s,]+))/.exec(
          line,
        );
      if (iface !== null) {
        const val = (iface[1] ?? iface[2] ?? iface[3] ?? iface[4] ?? "").replace(/\s+/g, "");
        pins.hasInterface = true;
        if (
          val === "{0,0,0,0}" ||
          val === "{0,0,0,0,0,0,0,0}" ||
          val === "0.0.0.0" ||
          val === "::"
        ) {
          pins.wildcardInterface = true;
          pins.interfaceWhere = where;
        }
      }
      if (/\binet_dist_listen_min(?:\s*:\s*|\s+)\d+/.test(line)) pins.hasMinPort = true;
      if (/\binet_dist_listen_max(?:\s*:\s*|\s+)\d+/.test(line)) pins.hasMaxPort = true;
    }
  };

  for (const file of files) {
    if (isVmArgs(file.path) || (isElixirConfig(file.path) && !isDevOrTestConfig(file.path))) {
      scanText(file.content, file.path);
    }
  }
  for (const entry of erlFlags) {
    scanText(entry.value, entry.where.file);
  }
  return pins;
}

// ---------------------------------------------------------------------------------------------

/**
 * Runs feature 087's static Elixir / BEAM runtime security checks across Dockerfiles, release
 * scripts (`rel/vm.args*`, `rel/env.sh*`), start scripts, Phoenix production configs
 * (`config/prod.exs`, `config/runtime.exs`), and container environment variables.
 *
 * Returns findings sorted by severity, then file and line. High findings fail closed; medium
 * findings are warnings to show the user. Never includes secret values in findings.
 */
export function checkElixirRuntimeConfig(input: ElixirRuntimeConfigInput): Finding[] {
  const clustering = input.clustering === true;
  const hits: Hit[] = [];

  const dockerfileEntries: { path: string; stages: Stage[] }[] = [];

  for (const file of input.files) {
    if (file.kind === "dockerfile" || isDockerfile(file.path)) {
      dockerfileEntries.push({ path: file.path, stages: stagesOf(file.content) });
    }
  }

  // Build final-stage ENV map with accurate file paths.
  const env = new Map<string, { value: string; where: Where }>();
  let anyMixReleaseDockerfile = false;

  for (const { path, stages } of dockerfileEntries) {
    const df = dockerfileHits(path, stages);
    hits.push(...df.hits);
    if (df.hasMixRelease) anyMixReleaseDockerfile = true;
    for (const stage of finalChain(stages)) {
      for (const { keyword, args, line } of stage.instructions) {
        if (keyword === "ENV") {
          for (const [name, value] of envPairs(keyword, args)) {
            env.set(name, { value: value ?? "", where: { file: path, line } });
          }
        }
      }
    }
  }

  // Check scripts (`rel/env.sh*`, `*.sh`) and `rel/vm.args*`.
  for (const file of input.files) {
    if (isVmArgs(file.path)) {
      hits.push(...vmArgsHits(file));
    }
    if (isRelEnvScript(file.path) || isScript(file.path)) {
      for (const { name, value, where } of scriptEnvAssignments(file)) {
        if (name === "RELEASE_COOKIE" && isBakedLiteral(value)) {
          hits.push({
            rule: "baked-cookie",
            severity: "high",
            category: "secret",
            title: `RELEASE_COOKIE is hardcoded in ${file.path}`,
            description: `${file.path} sets RELEASE_COOKIE to a literal value (or literal fallback). Anyone who can read the repository or image can connect to the BEAM node.`,
            remediation:
              "Remove the hardcoded cookie from the script and keep RELEASE_DISTRIBUTION=none (or inject RELEASE_COOKIE at runtime from OpsCrew's secret store).",
            ...where,
            match: "script-RELEASE_COOKIE",
          });
        } else if (name === "SECRET_KEY_BASE" && isBakedLiteral(value)) {
          hits.push(bakedSecretKeyBaseHit(where.file, where.line, "script-SECRET_KEY_BASE"));
        } else {
          // Resolve `${VAR:-default}` to its effective default value for distribution/EPMD checks.
          const fallback = /^\$\{[A-Za-z_]\w*:-([^}]+)\}$/.exec(value)?.[1];
          env.set(name, { value: fallback ?? value, where });
        }
      }
    }
  }

  // Merge container env overrides (`input.env`).
  for (const [name, value] of Object.entries(input.env ?? {})) {
    if (name === "RELEASE_COOKIE" && isBakedLiteral(value)) {
      hits.push({
        rule: "baked-cookie",
        severity: "high",
        category: "secret",
        title: "RELEASE_COOKIE is set directly in static container config",
        description:
          "RELEASE_COOKIE is present as a literal value in the static environment configuration instead of being injected from OpsCrew's secret store at runtime.",
        remediation:
          "Keep RELEASE_DISTRIBUTION=none (the default for single-node deploys), or supply RELEASE_COOKIE only through OpsCrew's secret store at runtime.",
        match: "env-RELEASE_COOKIE",
      });
    } else if (name === "SECRET_KEY_BASE" && isBakedLiteral(value)) {
      hits.push(bakedSecretKeyBaseHit(undefined, undefined, "env-SECRET_KEY_BASE"));
    } else {
      env.set(name, { value, where: {} });
    }
  }

  // Check RELEASE_DISTRIBUTION & clustering pins.
  const dist = env.get("RELEASE_DISTRIBUTION");
  const distValue = dist?.value.trim().toLowerCase();
  if (!clustering) {
    if (dist !== undefined && distValue !== "none") {
      hits.push({
        rule: "erlang-distribution",
        severity: "high",
        category: "exposure",
        title: "Erlang distribution is enabled without clustering opt-in",
        description:
          "RELEASE_DISTRIBUTION is not set to none. Leaving Erlang distribution enabled opens a BEAM distribution listener that allows remote code execution to anyone who obtains the cookie.",
        remediation:
          "Set RELEASE_DISTRIBUTION=none in the runtime environment (the default for single-node Mix Releases; remove any RELEASE_DISTRIBUTION=name/sname override in rel/env.sh or the Dockerfile).",
        ...whereOf({ value: dist.value, ...dist.where }),
        match: "release-distribution-enabled",
      });
    } else if (dist === undefined && anyMixReleaseDockerfile) {
      const dfPath = dockerfileEntries[0]?.path;
      hits.push({
        rule: "erlang-distribution",
        severity: "high",
        category: "exposure",
        title: "RELEASE_DISTRIBUTION is not set to none",
        description:
          "Mix Releases default to RELEASE_DISTRIBUTION=sname when RELEASE_DISTRIBUTION is unset, starting EPMD and opening an unpinned Erlang distribution listener. Setting ERL_EPMD_ADDRESS=127.0.0.1 alone does not close the distribution listener.",
        remediation: 'Set ENV RELEASE_DISTRIBUTION="none" in the Dockerfile runtime stage.',
        ...(dfPath !== undefined ? { file: dfPath } : {}),
        match: "release-distribution-unset",
      });
    }
  } else {
    const erlFlags = (["ERL_FLAGS", "ELIXIR_ERL_OPTIONS", "ERL_AFLAGS", "ERL_ZFLAGS"] as const)
      .map((name) => env.get(name))
      .filter((entry): entry is { value: string; where: Where } => entry !== undefined);
    const pins = inspectDistributionPins(input.files, erlFlags);
    if (!pins.hasInterface || pins.wildcardInterface) {
      hits.push({
        rule: "erlang-distribution",
        severity: "high",
        category: "exposure",
        title: pins.wildcardInterface
          ? "Erlang distribution binds to all interfaces (0.0.0.0)"
          : "Erlang distribution is enabled without inet_dist_use_interface",
        description: pins.wildcardInterface
          ? "inet_dist_use_interface is set to a wildcard address (0.0.0.0 / ::), exposing BEAM node distribution on every network interface."
          : "Erlang distribution clustering is enabled without binding inet_dist_use_interface to a private mesh or loopback interface.",
        remediation:
          "Bind Erlang distribution to your private interface in rel/vm.args.eex (`-kernel inet_dist_use_interface '{10, 0, 0, 2}'`) or config/runtime.exs (`config :kernel, inet_dist_use_interface: ...`).",
        ...(pins.interfaceWhere ?? {}),
        match: "clustering-missing-interface",
      });
    }
    if (!pins.hasMinPort || !pins.hasMaxPort) {
      const missing = [
        ...(!pins.hasMinPort ? ["inet_dist_listen_min"] : []),
        ...(!pins.hasMaxPort ? ["inet_dist_listen_max"] : []),
      ].join(" and ");
      hits.push({
        rule: "erlang-distribution",
        severity: "high",
        category: "exposure",
        title: "Erlang distribution port range is not pinned",
        description: `Erlang distribution clustering is enabled without setting ${missing}. Without a pinned port range, BEAM opens an ephemeral port that cannot be constrained by firewall rules.`,
        remediation:
          "Pin both inet_dist_listen_min and inet_dist_listen_max in rel/vm.args.eex or config/runtime.exs (for example 9100..9155).",
        match: "clustering-missing-ports",
      });
    }
  }

  // Check ERL_EPMD_ADDRESS exposure.
  const epmd = env.get("ERL_EPMD_ADDRESS");
  if (epmd !== undefined && epmd.value.trim() !== "") {
    const addr = epmd.value.trim();
    if (isWildcardAddress(addr) || (!clustering && !isLoopback(addr))) {
      hits.push({
        rule: "epmd-exposed",
        severity: "high",
        category: "exposure",
        title: "EPMD listens beyond loopback",
        description: `ERL_EPMD_ADDRESS is set to a ${isWildcardAddress(addr) ? "wildcard address (every interface)" : "non-loopback address"}, exposing the Erlang Port Mapper Daemon outside the container.`,
        remediation:
          'Set ERL_EPMD_ADDRESS="127.0.0.1" (and RELEASE_DISTRIBUTION="none" for single-node deploys).',
        ...epmd.where,
        match: "epmd-address-exposed",
      });
    }
  }

  // Check Elixir config files (`config/*.exs`).
  let sawProdConfig = false;
  let sawEndpoint = false;
  let sawForceSsl = false;
  let hasSafeProdSecretOverride = false;
  let firstProdConfigFile: string | undefined;
  const configHits: { file: string; hits: Hit[] }[] = [];

  for (const file of input.files) {
    if (!isElixirConfig(file.path)) continue;
    const result = elixirConfigHits(file);
    configHits.push({ file: file.path, hits: result.hits });
    if (result.hasEndpoint) sawEndpoint = true;
    if (result.hasForceSsl) sawForceSsl = true;
    if (result.safelyOverridesSecretKeyBase) hasSafeProdSecretOverride = true;
    if (isProdRuntimeConfig(file.path)) {
      sawProdConfig = true;
      firstProdConfigFile ??= file.path;
    }
  }

  // Legacy Phoenix generators put a compile-time `secret_key_base` in `config/config.exs` and
  // override it in `config/runtime.exs` or `config/prod.exs` from env. Downgrade `config/config.exs`
  // literal findings to `medium` when a prod/runtime config safely overrides from env.
  for (const entry of configHits) {
    for (const hit of entry.hits) {
      if (
        hasSafeProdSecretOverride &&
        hit.rule === "baked-secret-key-base" &&
        isBaseConfig(entry.file)
      ) {
        hits.push({
          ...hit,
          severity: "medium",
          description: `${entry.file} contains a legacy literal secret_key_base, though production config overrides it from SECRET_KEY_BASE. Remove the literal from ${entry.file} so no fallback key remains in the repository.`,
        });
      } else {
        hits.push(hit);
      }
    }
  }

  // Warn (medium) when Phoenix production config omits `force_ssl` over HTTPS.
  const isPhoenix = input.phoenix ?? sawEndpoint;
  if (isPhoenix && input.https !== false && sawProdConfig && !sawForceSsl) {
    hits.push({
      rule: "force-ssl-missing",
      severity: "medium",
      category: "config",
      title: "Phoenix production config does not configure force_ssl",
      description:
        "No force_ssl setting was found in config/prod.exs or config/runtime.exs. Behind OpsCrew's TLS-terminating reverse proxy, configuring force_ssl ensures Phoenix emits HSTS headers and marks session cookies secure.",
      remediation:
        "Add `force_ssl: [rewrite_on: [:x_forwarded_proto]]` to your Endpoint configuration in config/prod.exs (or config/runtime.exs).",
      ...(firstProdConfigFile !== undefined ? { file: firstProdConfigFile } : {}),
      match: "force-ssl-missing",
    });
  }

  return sortFindings(hits.map(toFinding));
}
