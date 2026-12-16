// Feature 084's Python runtime build fields and the release gate on `pythonRuntime` (T8402). The
// matrix's rules, with every runtime let through the gate, are in python-runtime-matrix.test.ts.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  ENABLED_PYTHON_RUNTIMES,
  PYTHON_RUNTIMES,
  parseArtifact,
  serializeArtifact,
} from "./index";
import { PYTHON_BUILD_FIELDS } from "./python-runtime";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixtureText = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixtureText(), "fixture");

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

const NONE_ENABLED =
  "can't be set yet: no Python runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove pythonRuntime, and the app builds as it does today";

describe("ENABLED_PYTHON_RUNTIMES", () => {
  it("names the six runtimes OpsCrew knows, and lets none through yet", () => {
    expect(PYTHON_RUNTIMES).toEqual([
      "gunicorn",
      "gunicorn-uvicorn",
      "uvicorn",
      "granian",
      "hypercorn",
      "daphne",
    ]);
    expect(ENABLED_PYTHON_RUNTIMES).toEqual([]);
  });

  it("refuses every runtime in the plan's build, saying none is in this release", async () => {
    const plan = await validPlan();
    for (const pythonRuntime of [...PYTHON_RUNTIMES, "waitress"]) {
      const result = DeployPlanSchema.safeParse({
        ...plan,
        app: { ...plan.app, build: { ...build, pythonRuntime } },
      });
      expect(issuesOf(result), pythonRuntime).toEqual([
        { path: "app.build.pythonRuntime", message: NONE_ENABLED },
      ]);
    }
  });

  it("refuses every runtime in opscrew/declared.yaml too", () => {
    for (const pythonRuntime of PYTHON_RUNTIMES) {
      const result = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        app: { build: { pythonRuntime } },
      });
      expect(issuesOf(result), pythonRuntime).toEqual([
        { path: "app.build.pythonRuntime", message: NONE_ENABLED },
      ]);
    }
  });

  it("refuses the other fields in the plan too, which need a runtime", () => {
    const [issue, ...rest] = issuesOf(AppBuildSchema.safeParse({ ...build, pythonWorkers: 2 }));
    expect(rest).toEqual([]);
    expect(issue).toEqual({
      path: "pythonWorkers",
      message:
        "needs app.build.pythonRuntime, which no runtime can be in this release yet; remove this field, and the app builds as it does today",
    });
  });

  it("publishes no runtime in the JSON schemas", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toMatch(/"pythonRuntime": \{[^}]*"enum": \[\]/);
      expect(text, file).not.toContain('"granian"');
      expect(text, file).toContain('"enum": ["wsgi", "asgi", "rsgi"]');
      expect(text, file).toContain('"const": "auto"');
    }
  });
});

describe("a plan without the Python fields (SC-8401)", () => {
  it("parses and is written back byte for byte as before", async () => {
    const text = await fixtureText();
    const plan = await validPlan();
    expect(serializeArtifact("plan", plan)).toBe(text);
    const withBuild = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, build } });
    expect(withBuild.app.build).toEqual(build);
    expect(serializeArtifact("plan", withBuild)).not.toMatch(/^\s*python[A-Z]\w*:/m);
  });

  it("gets none of the fields added", () => {
    const parsed = AppBuildSchema.parse(build);
    expect(Object.keys(parsed).filter((key) => key.startsWith("python"))).toEqual([]);
  });
});

describe("Python runtime build fields", () => {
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
        DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { build: { [field]: value } } }),
      );
      expect(
        issues.map((i) => i.path),
        `${field}: ${String(value)}`,
      ).toEqual([`app.build.${field}`]);
    }
  });

  it("accepts each field's bounds and auto workers", () => {
    const good: [keyof typeof PYTHON_BUILD_FIELDS, unknown][] = [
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
      expect(PYTHON_BUILD_FIELDS[field].safeParse(value).success, `${field}: ${value}`).toBe(true);
    }
  });

  it("lets the user declare the fields but pythonRuntime in opscrew/declared.yaml, for design", () => {
    const fields = {
      pythonInterface: "asgi",
      pythonWorkers: "auto",
      pythonWorkerMemoryMb: 96,
      pythonMaxRequests: 1000,
    } as const;
    const parsed = DeclaredAppSchema.parse({ schemaVersion: 1, app: { build: fields } });
    expect(parsed.app?.build).toEqual(fields);
  });
});
