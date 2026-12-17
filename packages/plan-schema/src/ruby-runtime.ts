/**
 * Feature 085's Ruby runtimes: which server runs a Ruby app built from a Dockerfile OpsCrew writes,
 * and its tuning. The fields go into `app.build` (and `opscrew/declared.yaml`), so the plan's hash
 * covers them. A plan without `rubyRuntime` builds the app as it did before feature 085.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";
import { ENABLED_RUBY_RUNTIMES } from "./ruby-runtime-gate";

/**
 * Every Ruby server OpsCrew runs: Puma (`puma`), Puma behind Rails 8's Thruster proxy
 * (`puma-thruster`) and Falcon, the fiber-based server (`falcon`).
 */
export const RUBY_RUNTIMES = ["puma", "puma-thruster", "falcon"] as const;
export type RubyRuntime = (typeof RUBY_RUNTIMES)[number];

/**
 * The Ruby minors OpsCrew builds images with. The renderer builds each from the `ruby:<minor>-slim`
 * image digest it pins.
 */
export const RUBY_VERSIONS = ["3.3", "3.4", "4.0"] as const;
export type RubyVersion = (typeof RUBY_VERSIONS)[number];

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/** The message for a `rubyRuntime` while the gate has no runtime in it. */
const NONE_ENABLED =
  "can't be set yet: no Ruby runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove rubyRuntime, and the app builds as it does today";

/**
 * `app.build.rubyRuntime`: one of {@link ENABLED_RUBY_RUNTIMES}, the release gate, out of
 * {@link RUBY_RUNTIMES}. The JSON schemas publish only the enabled ones.
 */
export const RubyRuntimeSchema = z
  .enum(RUBY_RUNTIMES, {
    error: () =>
      ENABLED_RUBY_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `must be one of ${quoted(ENABLED_RUBY_RUNTIMES)}`,
  })
  .refine((runtime) => ENABLED_RUBY_RUNTIMES.includes(runtime), {
    error: (issue) =>
      ENABLED_RUBY_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `"${String(issue.input)}" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of ${quoted(ENABLED_RUBY_RUNTIMES)}`,
  })
  .meta({ enum: [...ENABLED_RUBY_RUNTIMES] });

/**
 * The Ruby runtime fields of `app.build`, all optional and without defaults, so a plan that leaves
 * them out stays as it was. The defaults named here are the ones the renderers apply.
 */
export const RUBY_BUILD_FIELDS = {
  /** The server that runs the app; absent means the app builds as it did before feature 085. */
  rubyRuntime: RubyRuntimeSchema.optional(),
  /** The Ruby minor of the image; absent, the renderer takes it from the version the app declares. */
  rubyVersion: z.enum(RUBY_VERSIONS).optional(),
  /** Worker processes (`WEB_CONCURRENCY`); `auto` or absent means sized from the container's CPU and memory. */
  rubyWorkers: z.union([z.int().min(1).max(32), z.literal("auto")]).optional(),
  /** Puma's threads per worker (`RAILS_MAX_THREADS`); never with Falcon. */
  rubyThreads: z.int().min(1).max(16).optional(),
  /** YJIT (`RUBY_YJIT_ENABLE`); absent means on with Ruby 3.3 and later. */
  rubyYjit: z.boolean().optional(),
  /** jemalloc as Ruby's memory allocator (`LD_PRELOAD`); absent means on. */
  rubyJemalloc: z.boolean().optional(),
};

/** A field of {@link RUBY_BUILD_FIELDS}. */
export type RubyBuildField = keyof typeof RUBY_BUILD_FIELDS;

/**
 * The three columns for the user's own Dockerfile (builder `own-dockerfile`), which OpsCrew never
 * rewrites (Constitution I): `runtime` (`rubyRuntime`, allowed: it sets the runtime's environment
 * and SecOps checks), `build-time` (written into the Dockerfile: its base image, the jemalloc it
 * installs and preloads, and YJIT) and `runtime-env` (applied by OpsCrew's entrypoint). The last
 * two are refused there; design strips them with a plan diff.
 */
export const RUBY_BUILD_FIELD_KINDS = {
  rubyRuntime: "runtime",
  rubyVersion: "build-time",
  rubyYjit: "build-time",
  rubyJemalloc: "build-time",
  rubyWorkers: "runtime-env",
  rubyThreads: "runtime-env",
} as const satisfies Record<RubyBuildField, "runtime" | "build-time" | "runtime-env">;

/** A framework a Ruby runtime serves, as detection names it, and `ruby` for another Rack app. */
export type RubyFramework = "rails" | "ruby";

const DOCKERFILES = ["generated-dockerfile", "own-dockerfile"] as const;

/**
 * Each runtime's builders and frameworks, and whether it has a thread pool (`threads`, Falcon runs
 * requests on fibers). The schema checks the builders and threads; the plan has no framework, so
 * design checks the frameworks against detection. No runtime runs on Railpack, which starts a
 * Ruby app its own way: design proposes `generated-dockerfile` instead.
 */
export const RUBY_RUNTIME_MATRIX = {
  puma: { builders: DOCKERFILES, frameworks: ["rails", "ruby"], threads: true },
  "puma-thruster": { builders: DOCKERFILES, frameworks: ["rails"], threads: true },
  falcon: { builders: DOCKERFILES, frameworks: ["rails", "ruby"], threads: false },
} as const satisfies Record<
  RubyRuntime,
  { builders: readonly ImageBuilder[]; frameworks: readonly RubyFramework[]; threads: boolean }
>;

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const either = (values: readonly string[]) =>
  values.length === 1
    ? `"${values[0]}"`
    : `${quoted(values.slice(0, -1))} or "${values[values.length - 1]}"`;

/** The fields of a build the matrix reads; any left out is not known yet. */
export type RubyBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
  rubyRuntime?: RubyRuntime;
} & { [K in Exclude<RubyBuildField, "rubyRuntime">]?: unknown };

/**
 * The matrix's issues with a build's Ruby fields, at most one per field: a Ruby field on another
 * language's build, `rubyRuntime` with a builder its {@link RUBY_RUNTIME_MATRIX} row leaves out, a
 * `build-time` or `runtime-env` field (see {@link RUBY_BUILD_FIELD_KINDS}) on an image OpsCrew
 * doesn't write the Dockerfile of, and threads with Falcon. In the `plan`, every field but
 * `rubyRuntime` needs it; in the `declared` build, design fills it in, and a rule on a field not
 * known is skipped.
 */
export function rubyBuildIssues(
  build: RubyBuildView,
  stage: "declared" | "plan",
): { path: RubyBuildField; message: string }[] {
  const issues: { path: RubyBuildField; message: string }[] = [];
  for (const field of Object.keys(RUBY_BUILD_FIELD_KINDS) as RubyBuildField[]) {
    if (build[field] === undefined) continue;
    const message = fieldIssue(field, build, stage);
    if (message !== undefined) issues.push({ path: field, message });
  }
  return issues;
}

function fieldIssue(
  field: RubyBuildField,
  build: RubyBuildView,
  stage: "declared" | "plan",
): string | undefined {
  const { builder, runtime, rubyRuntime } = build;
  const kind = RUBY_BUILD_FIELD_KINDS[field];
  // RubyRuntimeSchema already refuses a runtime the release gate leaves out: one message is enough.
  if (
    kind === "runtime" &&
    rubyRuntime !== undefined &&
    !ENABLED_RUBY_RUNTIMES.includes(rubyRuntime)
  ) {
    return undefined;
  }
  if (runtime !== undefined && runtime.language !== "ruby") {
    return 'is only for a Ruby app (app.build.runtime.language "ruby"); remove it';
  }
  const row = rubyRuntime === undefined ? undefined : RUBY_RUNTIME_MATRIX[rubyRuntime];
  if (builder !== undefined && kind === "runtime" && row !== undefined) {
    const builders: readonly ImageBuilder[] = row.builders;
    if (!builders.includes(builder)) {
      return `can't be "${rubyRuntime}" with builder "${builder}", which starts a Ruby app its own way: it runs only in an image built by builder ${either(builders)}; set app.build.builder to "generated-dockerfile" for the image OpsCrew writes, or remove rubyRuntime`;
    }
  }
  if (builder === "own-dockerfile" && kind === "build-time") {
    return 'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile';
  }
  if (builder === "own-dockerfile" && kind === "runtime-env") {
    return 'is a runtime setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"): it never rewrites your Dockerfile or its entrypoint; remove it, or set it in your image';
  }
  if ((builder === "railpack" || builder === "buildpacks") && kind !== "runtime") {
    return `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`;
  }
  if (row === undefined) {
    if (stage !== "plan" || kind === "runtime") return undefined;
    return ENABLED_RUBY_RUNTIMES.length === 0
      ? "needs app.build.rubyRuntime, which no runtime can be in this release yet; remove this field, and the app builds as it does today"
      : "needs app.build.rubyRuntime, the server that runs the app; set it, or remove this field";
  }
  if (field === "rubyThreads" && !row.threads) {
    return `is not for rubyRuntime "${rubyRuntime}": Falcon runs each request on a fiber, with no thread pool; remove it, or choose "puma" or "puma-thruster"`;
  }
  return undefined;
}
