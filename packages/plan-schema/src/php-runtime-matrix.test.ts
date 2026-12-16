// Feature 083's `phpRuntime × builder × framework` matrix, the own-dockerfile field table and the
// plan-hash binding of the PHP build fields (T8302b).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  type ImageBuilder,
  PHP_BUILD_FIELD_KINDS,
  PHP_RUNTIME_MATRIX,
  PHP_RUNTIMES,
  parseArtifact,
  serializeArtifact,
} from "./index";
import { PHP_BUILD_FIELDS, phpBuildIssues } from "./php-runtime";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const validPlan = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");

const php = { language: "php", version: "8.4" } as const;
const buildFor = (builder: ImageBuilder, fields: object = {}) => ({
  builder,
  chosen: "auto",
  reason: "A Laravel app.",
  runtime: php,
  probe: builder === "own-dockerfile" ? "none" : "php",
  ...fields,
});

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

const BUILDERS: ImageBuilder[] = [
  "generated-dockerfile",
  "own-dockerfile",
  "buildpacks",
  "railpack",
];
const DOCKERFILES = ["generated-dockerfile", "own-dockerfile"];

/** One value of every field but `phpRuntime`, each valid on its own. */
const SETTINGS = {
  phpVersion: "8.4",
  phpSwooleExtension: "openswoole",
  phpAuthoritativeAutoload: true,
  phpSkipPostAutoloadScripts: false,
  phpSymfonyBuildWarmup: false,
  phpWorkers: 4,
  phpTaskWorkers: 0,
  phpMaxRequests: 500,
  phpWorkerMemoryMb: 96,
  phpMemoryLimitMb: 256,
  phpRequestTimeoutSeconds: 60,
  phpConfigCache: true,
} as const;

const BUILD_TIME = [
  "phpVersion",
  "phpSwooleExtension",
  "phpAuthoritativeAutoload",
  "phpSkipPostAutoloadScripts",
  "phpSymfonyBuildWarmup",
];
const RUNTIME_ENV = [
  "phpWorkers",
  "phpTaskWorkers",
  "phpMaxRequests",
  "phpWorkerMemoryMb",
  "phpMemoryLimitMb",
  "phpRequestTimeoutSeconds",
  "phpConfigCache",
];

describe("PHP_RUNTIME_MATRIX", () => {
  it("has a row for every runtime, the gated ones included", () => {
    expect(Object.keys(PHP_RUNTIME_MATRIX)).toEqual([...PHP_RUNTIMES]);
  });

  it("keeps standard FrankenPHP on Railpack and a Dockerfile, and the others on a Dockerfile", () => {
    expect(PHP_RUNTIME_MATRIX.frankenphp.builders).toEqual(["railpack", ...DOCKERFILES]);
    for (const runtime of ["frankenphp-octane", "php-fpm", "swoole", "roadrunner"] as const) {
      expect(PHP_RUNTIME_MATRIX[runtime].builders, runtime).toEqual(DOCKERFILES);
    }
  });

  it("names the frameworks each runtime serves, for design to check against detection", () => {
    expect(PHP_RUNTIME_MATRIX.frankenphp.frameworks).toEqual([
      "laravel",
      "symfony",
      "wordpress",
      "php",
    ]);
    expect(PHP_RUNTIME_MATRIX["frankenphp-octane"].frameworks).toEqual(["laravel"]);
    expect(PHP_RUNTIME_MATRIX.swoole.frameworks).toEqual(["laravel"]);
    expect(PHP_RUNTIME_MATRIX.roadrunner.frameworks).toEqual(["laravel", "php"]);
    expect(PHP_RUNTIME_MATRIX["php-fpm"].frameworks).toEqual([
      "laravel",
      "symfony",
      "wordpress",
      "php",
    ]);
  });
});

describe("PHP_BUILD_FIELD_KINDS", () => {
  it("sorts every PHP build field into the spec's three columns", () => {
    expect(Object.keys(PHP_BUILD_FIELD_KINDS).sort()).toEqual(Object.keys(PHP_BUILD_FIELDS).sort());
    const of = (kind: string) =>
      Object.entries(PHP_BUILD_FIELD_KINDS)
        .filter(([, k]) => k === kind)
        .map(([field]) => field)
        .sort();
    expect(of("runtime")).toEqual(["phpRuntime"]);
    expect(of("build-time")).toEqual([...BUILD_TIME].sort());
    expect(of("runtime-env")).toEqual([...RUNTIME_ENV].sort());
  });
});

describe("phpRuntime × builder", () => {
  it("accepts each enabled runtime with each builder its row names", () => {
    for (const phpRuntime of ["frankenphp", "frankenphp-octane", "php-fpm"] as const) {
      for (const builder of PHP_RUNTIME_MATRIX[phpRuntime].builders) {
        const result = AppBuildSchema.safeParse(buildFor(builder, { phpRuntime }));
        expect(result.success, `${phpRuntime} on ${builder}`).toBe(true);
      }
    }
  });

  it("refuses a runtime with a builder its row leaves out, naming the builders it needs", () => {
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("railpack", { phpRuntime: "php-fpm" }))),
    ).toEqual([
      {
        path: "phpRuntime",
        message:
          'can\'t be "php-fpm" with builder "railpack": it runs only in an image built by builder "generated-dockerfile" or "own-dockerfile"; set app.build.builder to one of them, or choose another phpRuntime',
      },
    ]);
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("buildpacks", { phpRuntime: "frankenphp" }))),
    ).toEqual([
      {
        path: "phpRuntime",
        message:
          'can\'t be "frankenphp" with builder "buildpacks": it runs only in an image built by builder "railpack", "generated-dockerfile" or "own-dockerfile"; set app.build.builder to one of them, or choose another phpRuntime',
      },
    ]);
  });

  it("checks the gated runtimes' rows too, so enabling one is only a gate change", () => {
    for (const runtime of PHP_RUNTIMES) {
      for (const builder of BUILDERS) {
        const issues = phpBuildIssues({ builder, runtime: php, phpRuntime: runtime }, runtime);
        const allowed = (PHP_RUNTIME_MATRIX[runtime].builders as readonly string[]).includes(
          builder,
        );
        expect(
          issues.map((i) => i.path),
          `${runtime} on ${builder}`,
        ).toEqual(allowed ? [] : ["phpRuntime"]);
      }
    }
  });

  it("leaves a build without phpRuntime as it was, on every builder", () => {
    for (const builder of BUILDERS) {
      expect(AppBuildSchema.safeParse(buildFor(builder)).success, builder).toBe(true);
    }
  });
});

describe("PHP build fields on a build that isn't PHP", () => {
  it("refuses every PHP field on another language's build", () => {
    const node = {
      ...buildFor("generated-dockerfile"),
      runtime: { language: "node", version: "24" },
    };
    const issues = issuesOf(
      AppBuildSchema.safeParse({ ...node, phpRuntime: "php-fpm", phpWorkers: 2 }),
    );
    expect(issues).toEqual([
      {
        path: "phpRuntime",
        message: 'is only for a PHP app (app.build.runtime.language "php"); remove it',
      },
      {
        path: "phpWorkers",
        message: 'is only for a PHP app (app.build.runtime.language "php"); remove it',
      },
    ]);
  });
});

describe("own-dockerfile: the user's Dockerfile is never rewritten (Constitution I)", () => {
  it("allows phpRuntime, for the runtime's environment and SecOps checks", () => {
    for (const phpRuntime of ["frankenphp", "frankenphp-octane", "php-fpm"] as const) {
      expect(
        AppBuildSchema.safeParse(buildFor("own-dockerfile", { phpRuntime })).success,
        phpRuntime,
      ).toBe(true);
    }
  });

  it("refuses every build-time field, saying OpsCrew never rewrites the Dockerfile", () => {
    for (const field of BUILD_TIME) {
      const value = SETTINGS[field as keyof typeof SETTINGS];
      const issues = issuesOf(
        AppBuildSchema.safeParse(buildFor("own-dockerfile", { [field]: value })),
      );
      expect(issues, field).toEqual([
        {
          path: field,
          message:
            'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile',
        },
      ]);
    }
  });

  it("refuses every runtime-env field, saying OpsCrew doesn't control the entrypoint", () => {
    for (const field of RUNTIME_ENV) {
      const value = SETTINGS[field as keyof typeof SETTINGS];
      const issues = issuesOf(
        AppBuildSchema.safeParse(buildFor("own-dockerfile", { [field]: value })),
      );
      expect(issues, field).toEqual([
        {
          path: field,
          message:
            'is a runtime setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"): it never rewrites your Dockerfile or its entrypoint; remove it, or set it in your image',
        },
      ]);
    }
  });

  it("refuses them with phpRuntime set too, one issue per field", () => {
    const issues = issuesOf(
      AppBuildSchema.safeParse(buildFor("own-dockerfile", { phpRuntime: "php-fpm", ...SETTINGS })),
    );
    expect(issues.map((i) => i.path).sort()).toEqual([...BUILD_TIME, ...RUNTIME_ENV].sort());
  });
});

describe("PHP settings on Railpack or Buildpacks", () => {
  it("refuses them: those builders don't use the Dockerfile OpsCrew writes", () => {
    for (const builder of ["railpack", "buildpacks"] as const) {
      for (const field of [...BUILD_TIME, ...RUNTIME_ENV]) {
        if (field === "phpSwooleExtension" || field === "phpTaskWorkers") continue;
        const value = SETTINGS[field as keyof typeof SETTINGS];
        const issues = issuesOf(AppBuildSchema.safeParse(buildFor(builder, { [field]: value })));
        expect(issues, `${field} on ${builder}`).toEqual([
          {
            path: field,
            message: `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`,
          },
        ]);
      }
    }
  });

  it("accepts them with OpsCrew's Dockerfile", () => {
    const { phpSwooleExtension: _e, phpTaskWorkers: _t, ...rest } = SETTINGS;
    for (const phpRuntime of [undefined, "frankenphp", "frankenphp-octane", "php-fpm"]) {
      const result = AppBuildSchema.safeParse(
        buildFor("generated-dockerfile", { ...rest, ...(phpRuntime ? { phpRuntime } : {}) }),
      );
      expect(result.success, String(phpRuntime)).toBe(true);
    }
  });
});

describe("phpSwooleExtension and phpTaskWorkers", () => {
  const message = (runtime: string) =>
    `is only for phpRuntime "swoole", and this build's is "${runtime}"; remove it`;

  it("refuses each, even at 0 task workers, when phpRuntime is not swoole", () => {
    for (const phpRuntime of [undefined, "frankenphp", "frankenphp-octane", "php-fpm"]) {
      for (const [field, value] of [
        ["phpSwooleExtension", "swoole"],
        ["phpTaskWorkers", 0],
        ["phpTaskWorkers", 4],
      ] as const) {
        const issues = issuesOf(
          AppBuildSchema.safeParse(
            buildFor("generated-dockerfile", {
              ...(phpRuntime ? { phpRuntime } : {}),
              [field]: value,
            }),
          ),
        );
        expect(issues, `${field} with ${phpRuntime}`).toEqual([
          { path: field, message: message(phpRuntime ?? "frankenphp") },
        ]);
      }
    }
  });

  it("allows both with the gated swoole runtime's row", () => {
    expect(
      phpBuildIssues(
        {
          builder: "generated-dockerfile",
          runtime: php,
          phpRuntime: "swoole",
          phpSwooleExtension: "openswoole",
          phpTaskWorkers: 4,
        },
        "swoole",
      ),
    ).toEqual([]);
    expect(
      phpBuildIssues(
        {
          builder: "generated-dockerfile",
          runtime: php,
          phpRuntime: "roadrunner",
          phpTaskWorkers: 4,
        },
        "roadrunner",
      ),
    ).toEqual([{ path: "phpTaskWorkers", message: message("roadrunner") }]);
  });
});

describe("the declared build", () => {
  const declared = (build: object) =>
    DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { build } });

  it("applies the rules once the fields they depend on are declared", () => {
    expect(
      issuesOf(declared({ builder: "own-dockerfile", phpWorkers: 4 })).map((i) => i.path),
    ).toEqual(["app.build.phpWorkers"]);
    expect(
      issuesOf(declared({ builder: "railpack", phpRuntime: "php-fpm" })).map((i) => i.path),
    ).toEqual(["app.build.phpRuntime"]);
    expect(
      issuesOf(declared({ phpRuntime: "php-fpm", phpTaskWorkers: 2 })).map((i) => i.path),
    ).toEqual(["app.build.phpTaskWorkers"]);
    expect(
      issuesOf(
        declared({ runtime: { language: "python", version: "3.13" }, phpVersion: "8.4" }),
      ).map((i) => i.path),
    ).toEqual(["app.build.phpVersion"]);
  });

  it("leaves the rules on fields not declared to design, which fills them in", () => {
    expect(declared({ phpSwooleExtension: "openswoole", phpTaskWorkers: 2 }).success).toBe(true);
    expect(declared({ phpRuntime: "php-fpm", phpWorkers: 4, phpVersion: "8.3" }).success).toBe(
      true,
    );
  });
});

describe("plan-hash binding", () => {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  it("writes every PHP field into opscrew/plan.yaml, so a change to any of them changes its bytes", async () => {
    const plan = await validPlan();
    const fields = {
      phpRuntime: "php-fpm",
      ...Object.fromEntries(
        Object.entries(SETTINGS).filter(
          ([field]) => field !== "phpSwooleExtension" && field !== "phpTaskWorkers",
        ),
      ),
    };
    const withBuild = (extra: object) =>
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, build: buildFor("generated-dockerfile", { ...fields, ...extra }) },
      });
    const text = serializeArtifact("plan", withBuild({}));
    expect(parseArtifact("plan", text, "plan.yaml").app.build).toEqual(withBuild({}).app.build);
    const changes: Record<string, unknown> = {
      phpRuntime: "frankenphp-octane",
      phpVersion: "8.3",
      phpAuthoritativeAutoload: false,
      phpSkipPostAutoloadScripts: true,
      phpSymfonyBuildWarmup: true,
      phpWorkers: 5,
      phpMaxRequests: 501,
      phpWorkerMemoryMb: 97,
      phpMemoryLimitMb: 257,
      phpRequestTimeoutSeconds: 61,
      phpConfigCache: false,
    };
    expect(Object.keys(changes).sort()).toEqual(Object.keys(fields).sort());
    for (const [field, value] of Object.entries(changes)) {
      const changed = serializeArtifact("plan", withBuild({ [field]: value }));
      expect(sha256(changed), field).not.toBe(sha256(text));
    }
  });

  it("refuses a misspelt PHP field instead of dropping it from the plan", () => {
    const [issue] = issuesOf(
      AppBuildSchema.safeParse(buildFor("generated-dockerfile", { phpWorker: 4 })),
    );
    expect(issue?.message).toContain("phpWorker");
  });
});
