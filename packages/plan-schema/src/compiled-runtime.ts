/**
 * Feature 088's compiled & JVM/CLR runtime build options: language-scoped build settings for
 * Java/Kotlin (`jvmMaxRamPercentage`, `javaNativeImage`), Go (`goCgoEnabled`), and .NET
 * (`dotnetNativeAot`). All fields are optional without defaults so existing plans remain
 * byte-identical (SC-8801), and all are refused on `own-dockerfile` (Constitution I) and
 * `railpack`/`buildpacks`.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";

/** Allowed range for `-XX:MaxRAMPercentage` (percent of container memory limit). */
export const JVM_MAX_RAM_PERCENTAGE_RANGE = { min: 10, max: 95 } as const;

const JVM_MAX_RAM_MESSAGE = `must be a percentage from ${JVM_MAX_RAM_PERCENTAGE_RANGE.min} to ${JVM_MAX_RAM_PERCENTAGE_RANGE.max} (75 when absent)`;

/**
 * The compiled & JVM/CLR runtime fields of `app.build`, all optional and without defaults, so a
 * plan that leaves them out stays byte-identical (SC-8801).
 */
export const COMPILED_BUILD_FIELDS = {
  /** JVM `-XX:MaxRAMPercentage` percentage (10–95); absent defaults to 75.0 in the hardened image. */
  jvmMaxRamPercentage: z
    .number({ error: JVM_MAX_RAM_MESSAGE })
    .min(JVM_MAX_RAM_PERCENTAGE_RANGE.min, { error: JVM_MAX_RAM_MESSAGE })
    .max(JVM_MAX_RAM_PERCENTAGE_RANGE.max, { error: JVM_MAX_RAM_MESSAGE })
    .optional(),
  /** Build a GraalVM Native Image instead of a JVM JAR; absent means standard JVM. */
  javaNativeImage: z.boolean().optional(),
  /** Enable CGO (`CGO_ENABLED=1`) in the Go build; absent means `CGO_ENABLED=0` static build. */
  goCgoEnabled: z.boolean().optional(),
  /** Publish a .NET Native AOT binary on `runtime-deps-chiseled`; absent means standard ASP.NET Core. */
  dotnetNativeAot: z.boolean().optional(),
};

/** A field of {@link COMPILED_BUILD_FIELDS}. */
export type CompiledBuildField = keyof typeof COMPILED_BUILD_FIELDS;

/** The runtime language each compiled build field belongs to. */
export const COMPILED_BUILD_FIELD_LANGUAGES = {
  jvmMaxRamPercentage: "java",
  javaNativeImage: "java",
  goCgoEnabled: "go",
  dotnetNativeAot: "dotnet",
} as const satisfies Record<CompiledBuildField, RuntimeLanguage>;

/**
 * Every compiled build field is `build-time` (baked into OpsCrew's generated multi-stage
 * Dockerfile), so `own-dockerfile` (Constitution I) and `railpack`/`buildpacks` (SC-8801)
 * refuse them with a hard schema error.
 */
export const COMPILED_BUILD_FIELD_KINDS = {
  jvmMaxRamPercentage: "build-time",
  javaNativeImage: "build-time",
  goCgoEnabled: "build-time",
  dotnetNativeAot: "build-time",
} as const satisfies Record<CompiledBuildField, "build-time">;

const LANGUAGE_LABELS: Record<"java" | "go" | "dotnet", string> = {
  java: "Java/Kotlin",
  go: "Go",
  dotnet: ".NET",
};

/** The fields of a build that {@link compiledBuildIssues} inspects. */
export type CompiledBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
} & { [K in CompiledBuildField]?: unknown };

/**
 * Validates language-scoped compiled build fields, returning at most one issue per set field:
 * - language mismatch (`app.build.runtime.language`),
 * - `own-dockerfile` hard error (Constitution I: OpsCrew never rewrites the user's Dockerfile),
 * - `railpack`/`buildpacks` hard error (SC-8801: only for `generated-dockerfile`).
 */
export function compiledBuildIssues(
  build: CompiledBuildView,
): { path: CompiledBuildField; message: string }[] {
  const issues: { path: CompiledBuildField; message: string }[] = [];
  for (const field of Object.keys(COMPILED_BUILD_FIELD_LANGUAGES) as CompiledBuildField[]) {
    if (build[field] === undefined) continue;
    const expectedLanguage = COMPILED_BUILD_FIELD_LANGUAGES[field];
    if (build.runtime !== undefined && build.runtime.language !== expectedLanguage) {
      issues.push({
        path: field,
        message: `is only for a ${LANGUAGE_LABELS[expectedLanguage]} app (app.build.runtime.language "${expectedLanguage}"); remove it`,
      });
      continue;
    }
    if (build.builder === "own-dockerfile") {
      issues.push({
        path: field,
        message:
          'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile',
      });
      continue;
    }
    if (build.builder === "railpack" || build.builder === "buildpacks") {
      issues.push({
        path: field,
        message: `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${build.builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`,
      });
    }
  }
  return issues;
}
