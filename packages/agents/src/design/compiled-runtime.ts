/**
 * Feature 088's compiled & JVM/CLR runtime wiring in `design` (T8807):
 * - parses `--set build.jvmMaxRamPercentage`, `build.javaNativeImage`, `build.goCgoEnabled`,
 *   and `build.dotnetNativeAot` (plus `app.build.<field>`);
 * - keeps existing `railpack` / `buildpacks` / `own-dockerfile` plans byte-identical (SC-8801)
 *   while proposing OpsCrew's hardened multi-stage distroless / chiseled Dockerfiles;
 * - switches `builder` to `"generated-dockerfile"` (probe `"none"`) when the user passes a
 *   language-matching compiled build `--set` flag on an auto-chosen plan, while refusing
 *   build-time fields on `own-dockerfile` (Constitution I) or user-chosen `railpack`/`buildpacks`;
 * - pre-verifies offline Dockerfile rendering + static SecOps validation before writing
 *   `plan.yaml`;
 * - runs `checkCompiledRuntimeConfig` fail-closed on `high`/`critical` findings over repo
 *   configs (`application*.properties`/`yml`, `appsettings*.json`, start scripts, and
 *   `own-dockerfile`).
 */
import { join, posix } from "node:path";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import type { CompiledRuntimeSignals } from "@opscrew/detect";
import { type CompiledRuntimeLanguage, goMemLimit } from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  COMPILED_BUILD_FIELD_LANGUAGES,
  COMPILED_BUILD_FIELDS,
  type CompiledBuildField,
  type DeployPlan,
  type ImageBuilder,
  JVM_MAX_RAM_PERCENTAGE_RANGE,
  type ProjectFacts,
  type RuntimeLanguage,
  webProcessOf,
} from "@opscrew/plan-schema";
import { type CompiledRuntimeFile, checkCompiledRuntimeConfig } from "@opscrew/secops";
import { repoRelativeDotnetProject } from "../analyze/compiled";
import { appDirOf, under } from "./code-changes";

/** The compiled-runtime fields of `app.build`, any of them set. */
export type CompiledSettings = Partial<Pick<AppBuild, CompiledBuildField>>;

/** Every compiled-runtime build field, in schema order. */
const COMPILED_FIELDS = Object.keys(COMPILED_BUILD_FIELDS) as CompiledBuildField[];

/** True when `language` is one of feature 088's four compiled / JVM / CLR runtimes. */
export function isCompiledLanguage(language: RuntimeLanguage): language is CompiledRuntimeLanguage {
  return language === "java" || language === "go" || language === "rust" || language === "dotnet";
}

/** The compiled-runtime build fields `build` sets. */
export function compiledSettingsOf(
  build: Partial<Record<CompiledBuildField, unknown>> | undefined,
): CompiledSettings {
  const settings: Record<string, unknown> = {};
  for (const field of COMPILED_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as CompiledSettings;
}

/** The compiled-runtime `app.build` fields `opscrew design --set build.<field>=<value>` takes. */
export const COMPILED_SET_FIELDS = [
  "jvmMaxRamPercentage",
  "javaNativeImage",
  "goCgoEnabled",
  "dotnetNativeAot",
] as const satisfies readonly CompiledBuildField[];

const SET_FIELDS: ReadonlySet<string> = new Set(COMPILED_SET_FIELDS);
const FIELD_BY_LOWER_NAME = new Map(COMPILED_FIELDS.map((field) => [field.toLowerCase(), field]));

const LANGUAGE_LABELS: Readonly<Record<CompiledRuntimeLanguage, string>> = {
  java: "Java/Kotlin",
  go: "Go",
  rust: "Rust",
  dotnet: ".NET",
};

/** {@link compiledSetFlags}'s result. */
export interface CompiledSetFlags {
  /** Compiled-runtime settings parsed from `build.<field>=<value>` flags. */
  settings: CompiledSettings;
  /** Non-compiled flags, untouched. */
  rest: string[];
}

function parseBooleanFlag(raw: string): boolean | undefined {
  const lower = raw.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return undefined;
}

/**
 * Splits `opscrew design --set` flags into feature 088's compiled-runtime settings
 * (`build.jvmMaxRamPercentage`, `build.javaNativeImage`, `build.goCgoEnabled`,
 * `build.dotnetNativeAot`, or `app.build.<field>`) and the rest.
 * @throws OpsCrewError `INVALID_INPUT` for malformed or out-of-range compiled build flags.
 */
export function compiledSetFlags(flags: readonly string[] | undefined): CompiledSetFlags {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  const takes = `${listText(COMPILED_SET_FIELDS.map((f) => `build.${f}`))}, as --set build.<setting>=<value>`;
  for (const flag of flags ?? []) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    const written = /^(?:app\.)?build\.((?:jvm|java|go|dotnet)\w*)$/.exec(name)?.[1];
    const meant = FIELD_BY_LOWER_NAME.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
    if (written === undefined && meant === undefined) {
      rest.push(flag);
      continue;
    }
    const field = written ?? "";
    if (!SET_FIELDS.has(field)) {
      const settable = meant !== undefined && SET_FIELDS.has(meant);
      throw new OpsCrewError(
        "INVALID_INPUT",
        settable
          ? `--set ${flag} is not how opscrew design takes a compiled-runtime setting.`
          : `--set ${flag} names no compiled-runtime setting opscrew design takes.`,
        {
          hint: settable ? `Write it as --set build.${meant}=<value>.` : `Use ${takes}.`,
        },
      );
    }
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", `--set build.${field} has no value.`, {
        hint: `Give it one, as --set build.${field}=<value>.`,
      });
    }
    const compiledField = field as CompiledBuildField;
    const coerced =
      compiledField === "jvmMaxRamPercentage"
        ? /^\d+(?:\.\d+)?$/.test(raw)
          ? Number(raw)
          : raw
        : (parseBooleanFlag(raw) ?? raw);
    const parsed = AppBuildSchema.shape[compiledField].safeParse(coerced);
    if (!parsed.success) {
      const expected =
        compiledField === "jvmMaxRamPercentage"
          ? `a number from ${JVM_MAX_RAM_PERCENTAGE_RANGE.min} to ${JVM_MAX_RAM_PERCENTAGE_RANGE.max}`
          : `"true" or "false"`;
      throw new OpsCrewError("INVALID_INPUT", `--set ${flag}: build.${field} takes ${expected}.`, {
        hint: `Change the value of --set build.${field}, then run opscrew design again.`,
      });
    }
    settings[compiledField] = parsed.data;
  }
  return { settings: settings as CompiledSettings, rest };
}

/** Input to {@link designCompiledBuild}. */
export interface CompiledBuildInput {
  language: CompiledRuntimeLanguage;
  facts: ProjectFacts;
  signals: CompiledRuntimeSignals;
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** Planned app memory budget in MiB (used when calling `designCompiledBuild` standalone). */
  memoryMb: number;
  /** Planned drain duration in seconds (used when calling `designCompiledBuild` standalone). */
  drainSeconds: number;
  /** The previous plan's build (`plan.app.build`). */
  recorded?: AppBuild;
  /** Compiled settings declared in `opscrew/declared.yaml`, if any. */
  declared?: { settings: CompiledSettings; file: string };
  /** Compiled settings passed via `opscrew design --set build.*`. */
  set?: CompiledSettings;
  command: string;
}

/** Result of {@link designCompiledBuild}. */
export interface CompiledBuildDesign {
  builder: ImageBuilder;
  /** Plain-English reason when this step switched `builder` to `"generated-dockerfile"`. */
  reason?: string;
  settings: CompiledSettings;
  lines: string[];
  warnings: string[];
}

function validateLanguageMatch(
  language: CompiledRuntimeLanguage,
  fields: readonly CompiledBuildField[],
  sourceLabel: string,
  command: string,
): void {
  for (const field of fields) {
    const expected = COMPILED_BUILD_FIELD_LANGUAGES[field];
    if (expected !== language) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${sourceLabel} sets app.build.${field}, which is only for a ${LANGUAGE_LABELS[expected]} app, and OpsCrew reads this app as ${LANGUAGE_LABELS[language]}. Nothing was written.`,
        { hint: `Remove ${field} and run \`${command}\` again.` },
      );
    }
  }
}

function hardenedProposalLine(
  language: CompiledRuntimeLanguage,
  signals: CompiledRuntimeSignals,
  memoryMb: number,
): string {
  switch (language) {
    case "java": {
      const fw =
        signals.java.framework === "spring-boot"
          ? `Spring Boot${signals.java.springServer ? ` (${signals.java.springServer})` : ""}`
          : signals.java.framework
            ? signals.java.framework
            : "Java/Kotlin";
      return `Hardened ${fw} Dockerfile available: set \`app.build.builder: generated-dockerfile\` in opscrew/declared.yaml (or pass \`--set build.jvmMaxRamPercentage=75\`) to build a zero-shell distroless JRE image with cgroup-aware JVM memory limits, read-only rootfs, and graceful SIGTERM drain.`;
    }
    case "dotnet": {
      const aotNote = signals.dotnet.publishAot
        ? " (detected `<PublishAot>true</PublishAot>` — pass `--set build.dotnetNativeAot=true` for Native AOT on `runtime-deps-chiseled`)"
        : "";
      return `Hardened .NET chiseled Dockerfile available: set \`app.build.builder: generated-dockerfile\` in opscrew/declared.yaml to build a non-root \`noble-chiseled\` image with \`DOTNET_GCHeapHardLimitPercent=0x4B\`, forwarded headers, and read-only rootfs${aotNote}.`;
    }
    case "go": {
      const cgoNote = signals.go.cgoNeeded
        ? " (CGO detected — pass `--set build.goCgoEnabled=true` for glibc `distroless/base`)"
        : "";
      return `Hardened Go distroless Dockerfile available: set \`app.build.builder: generated-dockerfile\` in opscrew/declared.yaml to build a zero-shell distroless image with \`GOMEMLIMIT=${goMemLimit(memoryMb)}\`, read-only rootfs, and PID 1 SIGTERM drain${cgoNote}.`;
    }
    case "rust": {
      const fw =
        signals.rust.frameworks.length > 0 ? ` (${signals.rust.frameworks.join(", ")})` : "";
      return `Hardened Rust distroless Dockerfile available: set \`app.build.builder: generated-dockerfile\` in opscrew/declared.yaml to build a \`cargo-chef\` cached release onto \`gcr.io/distroless/cc-debian12:nonroot\`${fw} with read-only rootfs and PID 1 SIGTERM drain.`;
    }
  }
}

function hardenedSummaryLine(
  language: CompiledRuntimeLanguage,
  signals: CompiledRuntimeSignals,
  settings: CompiledSettings,
  memoryMb: number,
  drainSeconds: number,
): string {
  switch (language) {
    case "java": {
      const mode =
        settings.javaNativeImage === true
          ? "GraalVM Native Image on `distroless/base-debian12:nonroot`"
          : `distroless JRE (\`-XX:MaxRAMPercentage=${settings.jvmMaxRamPercentage ?? 75}\`)`;
      const fw = signals.java.framework ? ` (${signals.java.framework})` : "";
      return `Hardened Java/Kotlin image${fw}: ${mode}, non-root uid 65532, read-only rootfs, \`kamal-proxy --forward-headers\`, and ${drainSeconds}s graceful SIGTERM drain.`;
    }
    case "dotnet": {
      const mode =
        settings.dotnetNativeAot === true
          ? "Native AOT on `runtime-deps:*-noble-chiseled`"
          : "`aspnet:*-noble-chiseled` (`DOTNET_GCHeapHardLimitPercent=0x4B`, `DOTNET_EnableDiagnostics=0`)";
      return `Hardened .NET image: ${mode}, non-root uid 1654, read-only rootfs, \`kamal-proxy --forward-headers\`, and ${drainSeconds}s graceful SIGTERM drain.`;
    }
    case "go": {
      const mode =
        settings.goCgoEnabled === true
          ? "CGO (`CGO_ENABLED=1`) on `distroless/base-debian12:nonroot`"
          : "static (`CGO_ENABLED=0`) on `distroless/static-debian12:nonroot`";
      return `Hardened Go image: ${mode}, \`GOMEMLIMIT=${goMemLimit(memoryMb)}\`, non-root uid 65532, read-only rootfs, \`kamal-proxy --forward-headers\`, and ${drainSeconds}s graceful SIGTERM drain.`;
    }
    case "rust": {
      const fw =
        signals.rust.frameworks.length > 0 ? ` (${signals.rust.frameworks.join(", ")})` : "";
      return `Hardened Rust image${fw}: \`cargo-chef\` cached release on \`distroless/cc-debian12:nonroot\`, non-root uid 65532, read-only rootfs, \`kamal-proxy --forward-headers\`, and ${drainSeconds}s graceful SIGTERM drain.`;
    }
  }
}

/**
 * Resolves feature 088's compiled-runtime build settings and hardened Dockerfile proposals.
 * Keeps `railpack` / `buildpacks` / `own-dockerfile` plans byte-identical (SC-8801) unless the
 * user explicitly opts into `generated-dockerfile` or passes a matching `--set build.<field>` flag.
 */
export function designCompiledBuild(input: CompiledBuildInput): CompiledBuildDesign {
  const {
    language,
    signals,
    builder,
    chosen,
    memoryMb,
    drainSeconds,
    recorded,
    declared,
    command,
  } = input;
  const set = input.set ?? {};
  const setKeys = Object.keys(set) as CompiledBuildField[];
  const declaredKeys = Object.keys(declared?.settings ?? {}) as CompiledBuildField[];

  validateLanguageMatch(language, setKeys, "--set", command);
  if (declared !== undefined) {
    validateLanguageMatch(language, declaredKeys, declared.file, command);
  }

  const explicitKeys = [...new Set([...setKeys, ...declaredKeys])];
  const warnings: string[] = [];
  const lines: string[] = [];

  // Constitution I & FR-8802: build-time fields are refused on own-dockerfile and on
  // user-chosen railpack/buildpacks.
  if (explicitKeys.length > 0 && builder === "own-dockerfile") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(explicitKeys.map((k) => `app.build.${k}`))} cannot be used with your own Dockerfile (builder "own-dockerfile"), which OpsCrew never rewrites. Nothing was written.`,
      {
        hint: "Remove those build settings and make the change in your Dockerfile, or switch app.build.builder to generated-dockerfile.",
      },
    );
  }
  if (
    explicitKeys.length > 0 &&
    chosen === "user" &&
    (builder === "railpack" || builder === "buildpacks")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(explicitKeys.map((k) => `app.build.${k}`))} applies only to OpsCrew's generated Dockerfile (builder "generated-dockerfile"), not user-chosen "${builder}". Nothing was written.`,
      {
        hint: 'Remove those build settings, or set app.build.builder to "generated-dockerfile".',
      },
    );
  }

  let effectiveBuilder: ImageBuilder = builder;
  let switchReason: string | undefined;
  const recordedCompiledKeys = (
    Object.keys(compiledSettingsOf(recorded)) as CompiledBuildField[]
  ).filter((field) => COMPILED_BUILD_FIELD_LANGUAGES[field] === language);
  const stickyGeneratedOptIn =
    chosen === "auto" &&
    (builder === "railpack" || builder === "buildpacks") &&
    recorded?.builder === "generated-dockerfile" &&
    recordedCompiledKeys.length > 0;

  if (
    explicitKeys.length > 0 &&
    chosen === "auto" &&
    (builder === "railpack" || builder === "buildpacks")
  ) {
    effectiveBuilder = "generated-dockerfile";
    switchReason = `OpsCrew builds a hardened multi-stage ${LANGUAGE_LABELS[language]} Dockerfile because you set ${listText(explicitKeys.map((k) => `app.build.${k}`))}.`;
  } else if (stickyGeneratedOptIn) {
    effectiveBuilder = "generated-dockerfile";
    switchReason =
      recorded?.reason ??
      `OpsCrew builds a hardened multi-stage ${LANGUAGE_LABELS[language]} Dockerfile because opscrew/plan.yaml sets ${listText(recordedCompiledKeys.map((k) => `app.build.${k}`))}.`;
  }

  if (effectiveBuilder !== "generated-dockerfile") {
    const recordedFields = Object.keys(compiledSettingsOf(recorded)) as CompiledBuildField[];
    if (recordedFields.length > 0) {
      warnings.push(
        `Left out ${listText(recordedFields.map((f) => `app.build.${f}`))} because builder "${effectiveBuilder}" does not use OpsCrew's hardened ${LANGUAGE_LABELS[language]} Dockerfile.`,
      );
    }
    if (effectiveBuilder === "railpack" || effectiveBuilder === "buildpacks") {
      lines.push(hardenedProposalLine(language, signals, memoryMb));
    }
    return { builder: effectiveBuilder, settings: {}, lines, warnings };
  }

  // Merge recorded (only language-matching) < declared < --set.
  const recordedSettings = compiledSettingsOf(recorded);
  const merged: Record<string, unknown> = {};
  for (const field of COMPILED_FIELDS) {
    if (COMPILED_BUILD_FIELD_LANGUAGES[field] !== language) continue;
    const val = set[field] ?? declared?.settings[field] ?? recordedSettings[field];
    if (val !== undefined) merged[field] = val;
  }
  const settings = merged as CompiledSettings;

  if (language === "go" && signals.go.cgoNeeded && settings.goCgoEnabled !== true) {
    const why = signals.go.cgoEvidence.length > 0 ? ` (${signals.go.cgoEvidence.join(", ")})` : "";
    warnings.push(
      `CGO usage was detected in this Go module${why}, while the hardened Dockerfile defaults to CGO_ENABLED=0. Pass \`--set build.goCgoEnabled=true\` (or set \`app.build.goCgoEnabled: true\` in opscrew/declared.yaml) to build with glibc and distroless/base.`,
    );
  }
  if (language === "dotnet" && signals.dotnet.publishAot && settings.dotnetNativeAot !== true) {
    lines.push(
      "Detected `<PublishAot>true</PublishAot>`: pass `--set build.dotnetNativeAot=true` to publish a Native AOT binary on `runtime-deps:*-noble-chiseled`.",
    );
  }
  if (language === "java" && signals.java.nativeImage && settings.javaNativeImage !== true) {
    lines.push(
      "Detected GraalVM Native Image configuration: pass `--set build.javaNativeImage=true` to compile a native binary on `distroless/base-debian12:nonroot`.",
    );
  }

  lines.push(hardenedSummaryLine(language, signals, settings, memoryMb, drainSeconds));

  return {
    builder: effectiveBuilder,
    ...(switchReason === undefined ? {} : { reason: switchReason }),
    settings,
    lines,
    warnings,
  };
}

/**
 * Builds the proposal or hardened-runtime summary lines from the final assembled `plan`, so
 * reported `GOMEMLIMIT` (`plan.app.memoryMb`) and drain duration (`plan.deploy.drainSeconds`)
 * never drift from what `adapt` renders.
 */
export function compiledSummaryLines(
  language: CompiledRuntimeLanguage,
  signals: CompiledRuntimeSignals,
  plan: DeployPlan,
): string[] {
  const builder = plan.app.build?.builder;
  const memoryMb = plan.app.memoryMb;
  const drainSeconds = plan.deploy.drainSeconds;
  if (builder === "railpack" || builder === "buildpacks") {
    return [hardenedProposalLine(language, signals, memoryMb)];
  }
  if (builder !== "generated-dockerfile") return [];

  const settings = compiledSettingsOf(plan.app.build);
  const lines: string[] = [];
  if (language === "dotnet" && signals.dotnet.publishAot && settings.dotnetNativeAot !== true) {
    lines.push(
      "Detected `<PublishAot>true</PublishAot>`: pass `--set build.dotnetNativeAot=true` to publish a Native AOT binary on `runtime-deps:*-noble-chiseled`.",
    );
  }
  if (language === "java" && signals.java.nativeImage && settings.javaNativeImage !== true) {
    lines.push(
      "Detected GraalVM Native Image configuration: pass `--set build.javaNativeImage=true` to compile a native binary on `distroless/base-debian12:nonroot`.",
    );
  }
  lines.push(hardenedSummaryLine(language, signals, settings, memoryMb, drainSeconds));
  return lines;
}

const JAVA_CONFIG_CANDIDATES = [
  "src/main/resources/application.properties",
  "src/main/resources/application-prod.properties",
  "src/main/resources/application-production.properties",
  "src/main/resources/application.yml",
  "src/main/resources/application.yaml",
  "src/main/resources/application-prod.yml",
  "src/main/resources/application-prod.yaml",
  "src/main/resources/application-production.yml",
  "src/main/resources/application-production.yaml",
  "application.properties",
  "application-prod.properties",
  "application.yml",
  "application.yaml",
  "application-prod.yml",
  "application-prod.yaml",
] as const;

const DOTNET_CONFIG_CANDIDATES = ["appsettings.json", "appsettings.Production.json"] as const;

const START_SCRIPT_CANDIDATES = [
  "start.sh",
  "entrypoint.sh",
  "docker-entrypoint.sh",
  "run.sh",
] as const;

/** Result of {@link checkCompiledApp}. */
export interface CompiledCheckResult {
  /** High/critical findings that block writing the plan (fail-closed). */
  refused: string[];
  /** Medium findings surfaced as warnings. */
  warnings: string[];
}

/** Extra context passed to {@link checkCompiledApp} from `design`. */
export interface CompiledCheckOptions {
  /** OpsCrew's rendered Dockerfile when `builder === "generated-dockerfile"`. */
  generatedDockerfile?: string;
  /** Effective container port (from `compiledDockerAssetOptions` or `webProcessOf(plan)`). */
  appPort?: number;
}

/**
 * Runs static compiled & JVM/CLR SecOps checks (`checkCompiledRuntimeConfig`) over repository
 * config files (`application*.properties`/`yml`, `appsettings*.json`, `Procfile`, start scripts,
 * and the user's own Dockerfile when `builder: "own-dockerfile"`).
 */
export async function checkCompiledApp(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  language: CompiledRuntimeLanguage,
  signals?: CompiledRuntimeSignals,
  options: CompiledCheckOptions = {},
): Promise<CompiledCheckResult> {
  const dir = appDirOf(facts);
  const files: CompiledRuntimeFile[] = [];
  const seen = new Set<string>();
  const addIfExists = async (repoPath: string, kind?: "dockerfile") => {
    const normalized = repoPath.replace(/^\.\//, "");
    if (seen.has(normalized)) return false;
    const content = await readTextIfExists(join(root, ...normalized.split("/")));
    if (content === undefined) return false;
    seen.add(normalized);
    files.push({ path: normalized, content, ...(kind === undefined ? {} : { kind }) });
    return true;
  };

  if (language === "java") {
    for (const rel of JAVA_CONFIG_CANDIDATES) {
      const foundInApp = await addIfExists(under(dir, rel));
      if (!foundInApp && dir !== ".") await addIfExists(rel);
    }
  } else if (language === "dotnet") {
    const repoWebProject =
      signals?.dotnet.webProject === undefined
        ? undefined
        : repoRelativeDotnetProject(dir, signals.dotnet.webProject);
    const webDir = repoWebProject === undefined ? undefined : posix.dirname(repoWebProject);
    for (const rel of DOTNET_CONFIG_CANDIDATES) {
      if (webDir !== undefined && webDir !== "." && webDir !== "") {
        await addIfExists(`${webDir}/${rel}`);
      }
      const foundInApp = await addIfExists(under(dir, rel));
      if (!foundInApp && dir !== ".") await addIfExists(rel);
    }
  }

  let ownDockerfileContent: string | undefined;
  if (plan.app.build?.builder === "own-dockerfile") {
    const normalizedDf = plan.app.dockerfile.replace(/^\.\//, "");
    ownDockerfileContent = await readTextIfExists(join(root, ...normalizedDf.split("/")));
    if (ownDockerfileContent !== undefined && !seen.has(normalizedDf)) {
      seen.add(normalizedDf);
      files.push({ path: normalizedDf, content: ownDockerfileContent, kind: "dockerfile" });
    }
  }

  // Scan Procfile itself for JDWP/JMX/.NET Development flags and include it in referenceText.
  let procfileContent: string | undefined;
  for (const procfilePath of dir === "." ? ["Procfile"] : [under(dir, "Procfile"), "Procfile"]) {
    const normalizedPf = procfilePath.replace(/^\.\//, "");
    const text = await readTextIfExists(join(root, ...normalizedPf.split("/")));
    if (text !== undefined) {
      procfileContent = text;
      if (!seen.has(normalizedPf)) {
        seen.add(normalizedPf);
        files.push({ path: normalizedPf, content: text });
      }
      break;
    }
  }

  const planCommands = [
    facts.build.startCommand,
    plan.app.releaseCommand,
    plan.app.healthCheck?.kind === "command" ? plan.app.healthCheck.command : undefined,
    ...plan.processes.workers.map((w) => w.command),
    ...plan.processes.cron.map((c) => c.command),
  ].filter((cmd): cmd is string => typeof cmd === "string" && cmd.trim() !== "");

  const referenceText = [
    ownDockerfileContent ?? "",
    options.generatedDockerfile ?? "",
    procfileContent ?? "",
    ...planCommands,
  ].join("\n");
  const unreferencedScripts = new Set<string>();

  for (const script of START_SCRIPT_CANDIDATES) {
    const repoPath = under(dir, script).replace(/^\.\//, "");
    if (await addIfExists(repoPath)) {
      const escaped = script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const referenced = new RegExp(`(?:^|[\\s/"'\\\\&;|])${escaped}(?=$|[\\s"'\\]&;|])`, "m").test(
        referenceText,
      );
      if (!referenced) {
        unreferencedScripts.add(repoPath);
      }
    }
  }

  if (files.length === 0) return { refused: [], warnings: [] };

  const appPort = options.appPort ?? webProcessOf(plan)?.port;
  const findings = checkCompiledRuntimeConfig({
    language,
    ...(appPort === undefined ? {} : { appPort }),
    files,
  });
  const format = (f: (typeof findings)[number]) => {
    const where =
      f.file === undefined ? "" : f.line === undefined ? ` (${f.file})` : ` (${f.file}:${f.line})`;
    return `${f.title}${where}: ${f.remediation}`;
  };

  // Downgrade findings from scripts not referenced by the Dockerfile, Procfile, or plan commands
  // to warnings so local dev helper scripts (e.g. a local `run.sh`) do not fail-closed design.
  const effectiveSeverity = (f: (typeof findings)[number]) =>
    f.file !== undefined &&
    unreferencedScripts.has(f.file) &&
    (f.severity === "high" || f.severity === "critical")
      ? "medium"
      : f.severity;

  return {
    refused: findings
      .filter((f) => {
        const sev = effectiveSeverity(f);
        return sev === "high" || sev === "critical";
      })
      .map(format),
    warnings: findings.filter((f) => effectiveSeverity(f) === "medium").map(format),
  };
}
