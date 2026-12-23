// Feature 083's PHP runtime build fields and the release gate on `phpRuntime` (T8302a).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  ENABLED_PHP_RUNTIMES,
  PHP_RUNTIMES,
  parseArtifact,
  serializeArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const validPlan = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");

const build = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "A Laravel app: OpsCrew writes its Dockerfile.",
  runtime: { language: "php", version: "8.4" },
  probe: "php",
} as const;

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

/**
 * Every field a build on any runtime takes: `phpSwooleExtension` and `phpTaskWorkers` are only for
 * the `swoole` runtime (T8302b).
 */
const every = {
  phpRuntime: "frankenphp-octane",
  phpVersion: "8.4",
  phpWorkers: 4,
  phpMaxRequests: 500,
  phpWorkerMemoryMb: 96,
  phpMemoryLimitMb: 256,
  phpRequestTimeoutSeconds: 60,
  phpConfigCache: true,
  phpSkipPostAutoloadScripts: false,
  phpAuthoritativeAutoload: true,
  phpSymfonyBuildWarmup: false,
} as const;

describe("ENABLED_PHP_RUNTIMES", () => {
  it("lets this release take every runtime OpsCrew knows, Swoole and RoadRunner too", () => {
    expect(PHP_RUNTIMES).toEqual([
      "frankenphp",
      "frankenphp-octane",
      "php-fpm",
      "swoole",
      "roadrunner",
    ]);
    expect(ENABLED_PHP_RUNTIMES).toEqual(PHP_RUNTIMES);
  });

  it("accepts every enabled runtime in the plan's build", () => {
    for (const phpRuntime of ENABLED_PHP_RUNTIMES) {
      expect(AppBuildSchema.parse({ ...build, phpRuntime }).phpRuntime).toBe(phpRuntime);
    }
  });

  it("keeps the bytes of a plan that leaves phpRuntime out", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, build } });
    const text = serializeArtifact("plan", parsed);
    expect(text).not.toContain("phpRuntime");
    expect(serializeArtifact("plan", parseArtifact("plan", text, "plan.yaml"))).toBe(text);
  });

  it("refuses an unknown runtime with the ones it can be", () => {
    const [issue] = issuesOf(AppBuildSchema.safeParse({ ...build, phpRuntime: "mod_php" }));
    expect(issue).toEqual({
      path: "phpRuntime",
      message:
        'must be one of "frankenphp", "frankenphp-octane", "php-fpm", "swoole", "roadrunner"',
    });
  });

  it("publishes the enabled runtimes in the JSON schemas", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toContain(
        '"enum": ["frankenphp", "frankenphp-octane", "php-fpm", "swoole", "roadrunner"]',
      );
      expect(text, file).not.toContain('"enum": ["frankenphp", "frankenphp-octane", "php-fpm"]');
    }
  });
});

describe("PHP runtime build fields", () => {
  it("keeps every field in the plan's build", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, build: { ...build, ...every } },
    });
    expect(parsed.app.build).toEqual({ ...build, ...every });
  });

  it("adds none of them to a build that leaves them out", () => {
    const parsed = AppBuildSchema.parse(build);
    expect(Object.keys(parsed).filter((key) => key.startsWith("php"))).toEqual([]);
  });

  it("refuses values outside each field's range", () => {
    const bad: [string, unknown][] = [
      ["phpSwooleExtension", "swow"],
      ["phpVersion", "8.1"],
      ["phpVersion", "8.6"],
      ["phpVersion", 8.4],
      ["phpWorkers", 0],
      ["phpWorkers", 257],
      ["phpWorkers", 1.5],
      ["phpTaskWorkers", -1],
      ["phpTaskWorkers", 257],
      ["phpMaxRequests", 0],
      ["phpMaxRequests", 1_000_001],
      ["phpWorkerMemoryMb", 31],
      ["phpWorkerMemoryMb", 16_385],
      ["phpMemoryLimitMb", 31],
      ["phpMemoryLimitMb", 16_385],
      ["phpRequestTimeoutSeconds", 0],
      ["phpRequestTimeoutSeconds", 3601],
      ["phpConfigCache", "yes"],
      ["phpSkipPostAutoloadScripts", 1],
      ["phpAuthoritativeAutoload", "true"],
      ["phpSymfonyBuildWarmup", null],
    ];
    for (const [field, value] of bad) {
      const issues = issuesOf(AppBuildSchema.safeParse({ ...build, [field]: value }));
      // A swoole-only field also gets the matrix's issue on the same path (T8302b).
      expect([...new Set(issues.map((i) => i.path))], `${field}: ${String(value)}`).toEqual([
        field,
      ]);
    }
  });

  it("accepts each field's bounds", () => {
    const good: [string, unknown][] = [
      ["phpSwooleExtension", "openswoole"],
      ["phpVersion", "8.2"],
      ["phpVersion", "8.5"],
      ["phpWorkers", 1],
      ["phpWorkers", 256],
      ["phpTaskWorkers", 0],
      ["phpTaskWorkers", 256],
      ["phpMaxRequests", 1],
      ["phpMaxRequests", 1_000_000],
      ["phpWorkerMemoryMb", 32],
      ["phpWorkerMemoryMb", 16_384],
      ["phpMemoryLimitMb", 32],
      ["phpMemoryLimitMb", 16_384],
      ["phpRequestTimeoutSeconds", 1],
      ["phpRequestTimeoutSeconds", 3600],
    ];
    for (const [field, value] of good) {
      const swooleOnly = field === "phpSwooleExtension" || field === "phpTaskWorkers";
      const result = AppBuildSchema.safeParse({
        ...build,
        ...(swooleOnly ? { phpRuntime: "swoole" } : {}),
        [field]: value,
      });
      expect(result.success, `${field}: ${String(value)}`).toBe(true);
    }
  });

  it("lets the user declare them in opscrew/declared.yaml", () => {
    const declared = (fields: object) =>
      DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { build: fields } });
    const parsed = DeclaredAppSchema.parse({ schemaVersion: 1, app: { build: every } });
    expect(parsed.app?.build).toEqual(every);
    for (const phpRuntime of ["swoole", "roadrunner"]) {
      expect(declared({ phpRuntime }).success, phpRuntime).toBe(true);
    }
    expect(issuesOf(declared({ phpRuntime: "mod_php" })).map((i) => i.path)).toEqual([
      "app.build.phpRuntime",
    ]);
    expect(issuesOf(declared({ phpVersion: "7.4" })).map((i) => i.path)).toEqual([
      "app.build.phpVersion",
    ]);
  });
});
