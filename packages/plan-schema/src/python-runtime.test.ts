// Feature 084's Python runtime build fields (T8402).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  PYTHON_RUNTIMES,
  parseArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const validPlan = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");

const build = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "A FastAPI app: OpsCrew writes its Dockerfile.",
  runtime: { language: "python", version: "3.13" },
  probe: "python",
} as const;

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

/** Every field, valid together. */
const every = {
  pythonRuntime: "gunicorn-uvicorn",
  pythonInterface: "asgi",
  pythonWorkers: 4,
  pythonWorkerMemoryMb: 96,
  pythonMaxRequests: 1000,
} as const;

describe("PYTHON_RUNTIMES", () => {
  it("names the six servers, each taken in the plan's build", () => {
    expect(PYTHON_RUNTIMES).toEqual([
      "gunicorn",
      "gunicorn-uvicorn",
      "uvicorn",
      "granian",
      "hypercorn",
      "daphne",
    ]);
    for (const pythonRuntime of PYTHON_RUNTIMES) {
      expect(AppBuildSchema.parse({ ...build, pythonRuntime }).pythonRuntime).toBe(pythonRuntime);
    }
  });

  it("refuses an unknown runtime with the ones it can be", () => {
    const [issue, ...rest] = issuesOf(
      AppBuildSchema.safeParse({ ...build, pythonRuntime: "waitress" }),
    );
    expect(rest).toEqual([]);
    expect(issue).toEqual({
      path: "pythonRuntime",
      message:
        'must be one of "gunicorn", "gunicorn-uvicorn", "uvicorn", "granian", "hypercorn", "daphne"',
    });
  });

  it("publishes the runtimes and interfaces in the JSON schemas", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toContain('"pythonRuntime"');
      expect(text, file).toContain('"enum": ["wsgi", "asgi", "rsgi"]');
      expect(text, file).toContain('"const": "auto"');
    }
  });
});

describe("Python runtime build fields", () => {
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
    expect(Object.keys(parsed).filter((key) => key.startsWith("python"))).toEqual([]);
  });

  it("refuses values outside each field's range", () => {
    const bad: [string, unknown][] = [
      ["pythonInterface", "http"],
      ["pythonWorkers", 0],
      ["pythonWorkers", 65],
      ["pythonWorkers", 1.5],
      ["pythonWorkers", "max"],
      ["pythonWorkers", "4"],
      ["pythonWorkerMemoryMb", 31],
      ["pythonWorkerMemoryMb", 16_385],
      ["pythonMaxRequests", -1],
      ["pythonMaxRequests", 100_001],
      ["pythonMaxRequests", 10.5],
    ];
    for (const [field, value] of bad) {
      const issues = issuesOf(
        AppBuildSchema.safeParse({ ...build, pythonRuntime: "gunicorn-uvicorn", [field]: value }),
      );
      expect([...new Set(issues.map((i) => i.path))], `${field}: ${String(value)}`).toEqual([
        field,
      ]);
    }
  });

  it("accepts each field's bounds and auto workers", () => {
    const good: [string, unknown][] = [
      ["pythonInterface", "asgi"],
      ["pythonWorkers", 1],
      ["pythonWorkers", 64],
      ["pythonWorkers", "auto"],
      ["pythonWorkerMemoryMb", 32],
      ["pythonWorkerMemoryMb", 16_384],
      ["pythonMaxRequests", 0],
      ["pythonMaxRequests", 100_000],
    ];
    for (const [field, value] of good) {
      const result = AppBuildSchema.safeParse({
        ...build,
        pythonRuntime: "gunicorn-uvicorn",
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
    expect(issuesOf(declared({ pythonRuntime: "waitress" })).map((i) => i.path)).toEqual([
      "app.build.pythonRuntime",
    ]);
    expect(issuesOf(declared({ pythonWorkers: 0 })).map((i) => i.path)).toEqual([
      "app.build.pythonWorkers",
    ]);
  });
});
