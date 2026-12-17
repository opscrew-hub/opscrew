/**
 * Feature 084's Python runtimes: which server runs a Python app built from a Dockerfile OpsCrew
 * writes, and its tuning. The fields go into `app.build` (and `opscrew/declared.yaml`), so the
 * plan's hash covers them. A plan without `pythonRuntime` keeps the server OpsCrew already starts
 * for the app's framework.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";
import { ENABLED_PYTHON_RUNTIMES } from "./python-runtime-gate";

/**
 * Every Python server OpsCrew runs: Gunicorn with its WSGI workers (`gunicorn`), Gunicorn with
 * Uvicorn's ASGI workers (`gunicorn-uvicorn`), Uvicorn (`uvicorn`), Granian (`granian`), Hypercorn
 * (`hypercorn`) and Daphne, Django Channels' single-process server (`daphne`).
 */
export const PYTHON_RUNTIMES = [
  "gunicorn",
  "gunicorn-uvicorn",
  "uvicorn",
  "granian",
  "hypercorn",
  "daphne",
] as const;
export type PythonRuntime = (typeof PYTHON_RUNTIMES)[number];

/** How a server calls the app: WSGI, ASGI, or Granian's own RSGI. */
export const PYTHON_INTERFACES = ["wsgi", "asgi", "rsgi"] as const;
export type PythonInterface = (typeof PYTHON_INTERFACES)[number];

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/** The message for a `pythonRuntime` while the gate has no runtime in it. */
const NONE_ENABLED =
  "can't be set yet: no Python runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove pythonRuntime, and the app builds as it does today";

/**
 * `app.build.pythonRuntime`: one of {@link ENABLED_PYTHON_RUNTIMES}, the release gate, out of
 * {@link PYTHON_RUNTIMES}. The JSON schemas publish only the enabled ones.
 */
export const PythonRuntimeSchema = z
  .enum(PYTHON_RUNTIMES, {
    error: () =>
      ENABLED_PYTHON_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `must be one of ${quoted(ENABLED_PYTHON_RUNTIMES)}`,
  })
  .refine((runtime) => ENABLED_PYTHON_RUNTIMES.includes(runtime), {
    error: (issue) =>
      ENABLED_PYTHON_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `"${String(issue.input)}" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of ${quoted(ENABLED_PYTHON_RUNTIMES)}`,
  })
  .meta({ enum: [...ENABLED_PYTHON_RUNTIMES] });

/**
 * The Python runtime fields of `app.build`, all optional and without defaults, so a plan that
 * leaves them out stays as it was. The defaults named here are the ones the renderers apply.
 */
export const PYTHON_BUILD_FIELDS = {
  /** The server that runs the app; absent means the one OpsCrew starts for the app's framework. */
  pythonRuntime: PythonRuntimeSchema.optional(),
  /** How the server calls the app; absent means the interface detection found. */
  pythonInterface: z.enum(PYTHON_INTERFACES).optional(),
  /** Worker processes; `auto` or absent means sized from the container's CPU and memory. */
  pythonWorkers: z.union([z.int().min(1).max(64), z.literal("auto")]).optional(),
  /** The memory, in MB, the worker sizer budgets per worker; absent means the runtime's default. */
  pythonWorkerMemoryMb: z.int().min(32).max(16_384).optional(),
  /** Requests a worker serves before it is replaced, with jitter; 0 or absent means never. */
  pythonMaxRequests: z.int().min(0).max(100_000).optional(),
};

/** A field of {@link PYTHON_BUILD_FIELDS}. */
export type PythonBuildField = keyof typeof PYTHON_BUILD_FIELDS;

/**
 * The three columns for the user's own Dockerfile (builder `own-dockerfile`), which OpsCrew never
 * rewrites (Constitution I): `runtime` (`pythonRuntime`, allowed: it sets the runtime's
 * environment and SecOps checks), `build-time` (written into the Dockerfile's start command) and
 * `runtime-env` (applied by OpsCrew's entrypoint). The last two are refused there; design strips
 * them with a plan diff.
 */
export const PYTHON_BUILD_FIELD_KINDS = {
  pythonRuntime: "runtime",
  pythonInterface: "build-time",
  pythonWorkers: "runtime-env",
  pythonWorkerMemoryMb: "runtime-env",
  pythonMaxRequests: "runtime-env",
} as const satisfies Record<PythonBuildField, "runtime" | "build-time" | "runtime-env">;

/**
 * A framework a Python runtime serves, as detection names it, and `python` for another one or
 * none (Starlette, Litestar, Quart, a plain ASGI or WSGI callable).
 */
export type PythonFramework = "django" | "fastapi" | "flask" | "python";

const DOCKERFILES = ["generated-dockerfile", "own-dockerfile"] as const;
const ASGI_FRAMEWORKS = ["django", "fastapi", "python"] as const;

/**
 * Each runtime's builders, interfaces and frameworks, whether it has worker processes (`workers`,
 * Daphne runs one) and a maximum of requests per worker (`maxRequests`). The schema checks the
 * builders, interfaces, workers and maximum requests; the plan has no framework, so design checks
 * the frameworks against detection, and on Railpack that the runtime is the one Railpack starts
 * for the framework (gunicorn for Django and Flask, uvicorn for FastAPI).
 */
export const PYTHON_RUNTIME_MATRIX = {
  gunicorn: {
    builders: ["railpack", ...DOCKERFILES],
    interfaces: ["wsgi"],
    frameworks: ["django", "flask", "python"],
    workers: true,
    maxRequests: true,
  },
  "gunicorn-uvicorn": {
    builders: DOCKERFILES,
    interfaces: ["asgi"],
    frameworks: ASGI_FRAMEWORKS,
    workers: true,
    maxRequests: true,
  },
  uvicorn: {
    builders: ["railpack", ...DOCKERFILES],
    interfaces: ["asgi"],
    frameworks: ASGI_FRAMEWORKS,
    workers: true,
    maxRequests: true,
  },
  granian: {
    builders: DOCKERFILES,
    interfaces: ["asgi", "wsgi", "rsgi"],
    frameworks: ["django", "fastapi", "flask", "python"],
    workers: true,
    maxRequests: false,
  },
  hypercorn: {
    builders: DOCKERFILES,
    interfaces: ["asgi", "wsgi"],
    frameworks: ["django", "fastapi", "flask", "python"],
    workers: true,
    maxRequests: true,
  },
  daphne: {
    builders: DOCKERFILES,
    interfaces: ["asgi"],
    frameworks: ["django"],
    workers: false,
    maxRequests: false,
  },
} as const satisfies Record<
  PythonRuntime,
  {
    builders: readonly ImageBuilder[];
    interfaces: readonly PythonInterface[];
    frameworks: readonly PythonFramework[];
    workers: boolean;
    maxRequests: boolean;
  }
>;

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const either = (values: readonly string[]) =>
  values.length === 1
    ? `"${values[0]}"`
    : `${quoted(values.slice(0, -1))} or "${values[values.length - 1]}"`;

/** The fields of a build the matrix reads; any left out is not known yet. */
export type PythonBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
  pythonRuntime?: PythonRuntime;
} & { [K in Exclude<PythonBuildField, "pythonRuntime">]?: unknown };

/**
 * The matrix's issues with a build's Python fields, at most one per field: a Python field on
 * another language's build, `pythonRuntime` with a builder its {@link PYTHON_RUNTIME_MATRIX} row
 * leaves out, a `build-time` or `runtime-env` field (see {@link PYTHON_BUILD_FIELD_KINDS}) on an
 * image OpsCrew doesn't write the Dockerfile of, an interface the runtime doesn't serve, workers
 * or their memory with Daphne, and maximum requests with a server without them. In the `plan`,
 * every field but `pythonRuntime` needs it; in the `declared` build, design fills it in, and a
 * rule on a field not known is skipped.
 */
export function pythonBuildIssues(
  build: PythonBuildView,
  stage: "declared" | "plan",
): { path: PythonBuildField; message: string }[] {
  const issues: { path: PythonBuildField; message: string }[] = [];
  for (const field of Object.keys(PYTHON_BUILD_FIELD_KINDS) as PythonBuildField[]) {
    if (build[field] === undefined) continue;
    const message = fieldIssue(field, build, stage);
    if (message !== undefined) issues.push({ path: field, message });
  }
  return issues;
}

function fieldIssue(
  field: PythonBuildField,
  build: PythonBuildView,
  stage: "declared" | "plan",
): string | undefined {
  const { builder, runtime, pythonRuntime } = build;
  if (runtime !== undefined && runtime.language !== "python") {
    return 'is only for a Python app (app.build.runtime.language "python"); remove it';
  }
  const kind = PYTHON_BUILD_FIELD_KINDS[field];
  const row = pythonRuntime === undefined ? undefined : PYTHON_RUNTIME_MATRIX[pythonRuntime];
  if (builder !== undefined && kind === "runtime" && row !== undefined) {
    const builders: readonly ImageBuilder[] = row.builders;
    if (!builders.includes(builder)) {
      return `can't be "${pythonRuntime}" with builder "${builder}": it runs only in an image built by builder ${either(builders)}; set app.build.builder to one of them, or choose another pythonRuntime`;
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
    return ENABLED_PYTHON_RUNTIMES.length === 0
      ? "needs app.build.pythonRuntime, which no runtime can be in this release yet; remove this field, and the app builds as it does today"
      : "needs app.build.pythonRuntime, the server that runs the app; set it, or remove this field";
  }
  const interfaces: readonly unknown[] = row.interfaces;
  if (field === "pythonInterface" && !interfaces.includes(build.pythonInterface)) {
    return `can't be "${String(build.pythonInterface)}" with pythonRuntime "${pythonRuntime}", which serves only ${either(row.interfaces)}; set pythonInterface to ${row.interfaces.length === 1 ? "it" : "one of them"}, or choose another pythonRuntime`;
  }
  if ((field === "pythonWorkers" || field === "pythonWorkerMemoryMb") && !row.workers) {
    return `is not for pythonRuntime "${pythonRuntime}": Daphne runs a single process, with no workers; remove it, or choose a runtime with workers such as "gunicorn-uvicorn" or "uvicorn"`;
  }
  if (field === "pythonMaxRequests" && !row.maxRequests) {
    return `is not for pythonRuntime "${pythonRuntime}", which has no maximum requests per worker; remove it`;
  }
  return undefined;
}
