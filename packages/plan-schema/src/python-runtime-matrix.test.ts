// Feature 084's `pythonRuntime × builder × framework` matrix, the own-dockerfile field table and
// the plan-hash binding of the Python build fields (T8402), with every runtime let through the
// release gate, so the rules are checked as they will run once a runtime is enabled. The gate
// itself is tested in python-runtime.test.ts.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonicalJson } from "@opscrew/core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  type ImageBuilder,
  PYTHON_BUILD_FIELD_KINDS,
  PYTHON_RUNTIME_MATRIX,
  PYTHON_RUNTIMES,
  PythonRuntimeSchema,
  parseArtifact,
  serializeArtifact,
} from "./index";
import { PYTHON_BUILD_FIELDS, pythonBuildIssues } from "./python-runtime";
import { ENABLED_PYTHON_RUNTIMES } from "./python-runtime-gate";

vi.mock("./python-runtime-gate", () => ({
  ENABLED_PYTHON_RUNTIMES: [
    "gunicorn",
    "gunicorn-uvicorn",
    "uvicorn",
    "granian",
    "hypercorn",
    "daphne",
  ],
}));

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const validPlan = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");

const python = { language: "python", version: "3.13" } as const;
const buildFor = (builder: ImageBuilder, fields: object = {}) => ({
  builder,
  chosen: "auto",
  reason: "A Django app.",
  runtime: python,
  probe: builder === "own-dockerfile" ? "none" : "python",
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

/** One value of every field but `pythonRuntime`, valid together with `gunicorn-uvicorn`. */
const SETTINGS = {
  pythonInterface: "asgi",
  pythonWorkers: 4,
  pythonWorkerMemoryMb: 96,
  pythonMaxRequests: 1000,
} as const;
const BUILD_TIME = ["pythonInterface"];
const RUNTIME_ENV = ["pythonWorkers", "pythonWorkerMemoryMb", "pythonMaxRequests"];

describe("PYTHON_RUNTIME_MATRIX", () => {
  it("is tested with the gate open to every runtime", () => {
    expect(ENABLED_PYTHON_RUNTIMES).toEqual([...PYTHON_RUNTIMES]);
  });

  it("publishes the enabled runtimes in the JSON schema", () => {
    expect(z.toJSONSchema(PythonRuntimeSchema)).toMatchObject({
      type: "string",
      enum: [...ENABLED_PYTHON_RUNTIMES],
    });
  });

  it("has a row for every runtime", () => {
    expect(Object.keys(PYTHON_RUNTIME_MATRIX)).toEqual([...PYTHON_RUNTIMES]);
  });

  it("keeps gunicorn and uvicorn on Railpack and a Dockerfile, and the others on a Dockerfile", () => {
    for (const runtime of ["gunicorn", "uvicorn"] as const) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].builders, runtime).toEqual([
        "railpack",
        ...DOCKERFILES,
      ]);
    }
    for (const runtime of ["gunicorn-uvicorn", "granian", "hypercorn", "daphne"] as const) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].builders, runtime).toEqual(DOCKERFILES);
    }
  });

  it("names the interfaces each runtime serves", () => {
    expect(PYTHON_RUNTIME_MATRIX.gunicorn.interfaces).toEqual(["wsgi"]);
    expect(PYTHON_RUNTIME_MATRIX.granian.interfaces).toEqual(["asgi", "wsgi", "rsgi"]);
    // Hypercorn serves WSGI apps itself since 0.14.0.
    expect(PYTHON_RUNTIME_MATRIX.hypercorn.interfaces).toEqual(["asgi", "wsgi"]);
    for (const runtime of ["gunicorn-uvicorn", "uvicorn", "daphne"] as const) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].interfaces, runtime).toEqual(["asgi"]);
    }
  });

  it("names the frameworks each runtime serves, for design to check against detection", () => {
    expect(PYTHON_RUNTIME_MATRIX.gunicorn.frameworks).toEqual(["django", "flask", "python"]);
    for (const runtime of ["granian", "hypercorn"] as const) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].frameworks, runtime).toEqual([
        "django",
        "fastapi",
        "flask",
        "python",
      ]);
    }
    for (const runtime of ["gunicorn-uvicorn", "uvicorn"] as const) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].frameworks, runtime).toEqual([
        "django",
        "fastapi",
        "python",
      ]);
    }
    expect(PYTHON_RUNTIME_MATRIX.daphne.frameworks).toEqual(["django"]);
  });

  it("runs Daphne as one process, and gives max requests to the servers that have it", () => {
    for (const runtime of PYTHON_RUNTIMES) {
      expect(PYTHON_RUNTIME_MATRIX[runtime].workers, runtime).toBe(runtime !== "daphne");
      expect(PYTHON_RUNTIME_MATRIX[runtime].maxRequests, runtime).toBe(
        runtime !== "daphne" && runtime !== "granian",
      );
    }
  });
});

describe("PYTHON_BUILD_FIELD_KINDS", () => {
  it("sorts every Python build field into the three columns", () => {
    expect(Object.keys(PYTHON_BUILD_FIELD_KINDS).sort()).toEqual(
      Object.keys(PYTHON_BUILD_FIELDS).sort(),
    );
    const of = (kind: string) =>
      Object.entries(PYTHON_BUILD_FIELD_KINDS)
        .filter(([, k]) => k === kind)
        .map(([field]) => field)
        .sort();
    expect(of("runtime")).toEqual(["pythonRuntime"]);
    expect(of("build-time")).toEqual(BUILD_TIME);
    expect(of("runtime-env")).toEqual([...RUNTIME_ENV].sort());
  });
});

describe("pythonRuntime × builder", () => {
  it("accepts each runtime with each builder its row names, and refuses the others", () => {
    for (const pythonRuntime of PYTHON_RUNTIMES) {
      for (const builder of BUILDERS) {
        const result = AppBuildSchema.safeParse(buildFor(builder, { pythonRuntime }));
        const allowed = (
          PYTHON_RUNTIME_MATRIX[pythonRuntime].builders as readonly string[]
        ).includes(builder);
        if (allowed) expect(result.success, `${pythonRuntime} on ${builder}`).toBe(true);
        else
          expect(
            issuesOf(result).map((i) => i.path),
            `${pythonRuntime} on ${builder}`,
          ).toEqual(["pythonRuntime"]);
      }
    }
  });

  it("names the builders a refused runtime needs", () => {
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("railpack", { pythonRuntime: "granian" }))),
    ).toEqual([
      {
        path: "pythonRuntime",
        message:
          'can\'t be "granian" with builder "railpack": it runs only in an image built by builder "generated-dockerfile" or "own-dockerfile"; set app.build.builder to one of them, or choose another pythonRuntime',
      },
    ]);
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("buildpacks", { pythonRuntime: "gunicorn" }))),
    ).toEqual([
      {
        path: "pythonRuntime",
        message:
          'can\'t be "gunicorn" with builder "buildpacks": it runs only in an image built by builder "railpack", "generated-dockerfile" or "own-dockerfile"; set app.build.builder to one of them, or choose another pythonRuntime',
      },
    ]);
  });

  it("leaves a build without pythonRuntime as it was, on every builder", () => {
    for (const builder of BUILDERS) {
      expect(AppBuildSchema.safeParse(buildFor(builder)).success, builder).toBe(true);
    }
  });
});

describe("pythonInterface × pythonRuntime", () => {
  it("accepts each interface its runtime serves and refuses the others, naming them", () => {
    for (const pythonRuntime of PYTHON_RUNTIMES) {
      for (const pythonInterface of ["wsgi", "asgi", "rsgi"]) {
        const result = AppBuildSchema.safeParse(
          buildFor("generated-dockerfile", { pythonRuntime, pythonInterface }),
        );
        const interfaces: readonly string[] = PYTHON_RUNTIME_MATRIX[pythonRuntime].interfaces;
        if (interfaces.includes(pythonInterface)) {
          expect(result.success, `${pythonInterface} on ${pythonRuntime}`).toBe(true);
        } else {
          expect(issuesOf(result), `${pythonInterface} on ${pythonRuntime}`).toEqual([
            {
              path: "pythonInterface",
              message: expect.stringContaining(
                `can't be "${pythonInterface}" with pythonRuntime "${pythonRuntime}"`,
              ),
            },
          ]);
        }
      }
    }
    expect(
      issuesOf(
        AppBuildSchema.safeParse(
          buildFor("generated-dockerfile", { pythonRuntime: "gunicorn", pythonInterface: "asgi" }),
        ),
      ),
    ).toEqual([
      {
        path: "pythonInterface",
        message:
          'can\'t be "asgi" with pythonRuntime "gunicorn", which serves only "wsgi"; set pythonInterface to it, or choose another pythonRuntime',
      },
    ]);
  });
});

describe("daphne runs a single process", () => {
  it("refuses pythonWorkers, auto included, and pythonWorkerMemoryMb with daphne", () => {
    for (const [field, value] of [
      ["pythonWorkers", 1],
      ["pythonWorkers", "auto"],
      ["pythonWorkerMemoryMb", 128],
    ] as const) {
      expect(
        issuesOf(
          AppBuildSchema.safeParse(
            buildFor("generated-dockerfile", { pythonRuntime: "daphne", [field]: value }),
          ),
        ),
        `${field}: ${value}`,
      ).toEqual([
        {
          path: field,
          message:
            'is not for pythonRuntime "daphne": Daphne runs a single process, with no workers; remove it, or choose a runtime with workers such as "gunicorn-uvicorn" or "uvicorn"',
        },
      ]);
    }
  });

  it("refuses it in opscrew/declared.yaml too", () => {
    const result = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: { build: { pythonRuntime: "daphne", pythonWorkers: 2 } },
    });
    expect(issuesOf(result).map((i) => i.path)).toEqual(["app.build.pythonWorkers"]);
  });
});

describe("pythonMaxRequests", () => {
  it("is refused with a server that has no such setting", () => {
    for (const pythonRuntime of ["granian", "daphne"] as const) {
      expect(
        issuesOf(
          AppBuildSchema.safeParse(
            buildFor("generated-dockerfile", { pythonRuntime, pythonMaxRequests: 0 }),
          ),
        ),
        pythonRuntime,
      ).toEqual([
        {
          path: "pythonMaxRequests",
          message: `is not for pythonRuntime "${pythonRuntime}", which has no maximum requests per worker; remove it`,
        },
      ]);
    }
  });
});

describe("the Python fields need pythonRuntime in the plan", () => {
  it("refuses each of them without it, since a plan without it keeps today's server", () => {
    for (const [field, value] of Object.entries(SETTINGS)) {
      expect(
        issuesOf(AppBuildSchema.safeParse(buildFor("generated-dockerfile", { [field]: value }))),
        field,
      ).toEqual([
        {
          path: field,
          message:
            "needs app.build.pythonRuntime, the server that runs the app; set it, or remove this field",
        },
      ]);
    }
  });
});

describe("Python build fields on a build that isn't Python", () => {
  it("refuses every Python field on another language's build", () => {
    const php = {
      ...buildFor("generated-dockerfile"),
      runtime: { language: "php", version: "8.4" },
    };
    expect(
      issuesOf(AppBuildSchema.safeParse({ ...php, pythonRuntime: "uvicorn", pythonWorkers: 2 })),
    ).toEqual([
      {
        path: "pythonRuntime",
        message: 'is only for a Python app (app.build.runtime.language "python"); remove it',
      },
      {
        path: "pythonWorkers",
        message: 'is only for a Python app (app.build.runtime.language "python"); remove it',
      },
    ]);
  });
});

describe("own-dockerfile: the user's Dockerfile is never rewritten (Constitution I)", () => {
  it("allows pythonRuntime, for the runtime's environment and SecOps checks", () => {
    for (const pythonRuntime of PYTHON_RUNTIMES) {
      expect(
        AppBuildSchema.safeParse(buildFor("own-dockerfile", { pythonRuntime })).success,
        pythonRuntime,
      ).toBe(true);
    }
  });

  it("refuses every build-time and runtime field, saying OpsCrew never rewrites the Dockerfile", () => {
    for (const [field, value] of Object.entries(SETTINGS)) {
      const issues = issuesOf(
        AppBuildSchema.safeParse(
          buildFor("own-dockerfile", { pythonRuntime: "gunicorn-uvicorn", [field]: value }),
        ),
      );
      expect(issues, field).toEqual([
        {
          path: field,
          message: BUILD_TIME.includes(field)
            ? 'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile'
            : 'is a runtime setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"): it never rewrites your Dockerfile or its entrypoint; remove it, or set it in your image',
        },
      ]);
    }
  });

  it("refuses them in opscrew/declared.yaml once the builder is declared", () => {
    const result = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: { build: { builder: "own-dockerfile", ...SETTINGS } },
    });
    expect(
      issuesOf(result)
        .map((i) => i.path)
        .sort(),
    ).toEqual([...BUILD_TIME, ...RUNTIME_ENV].map((f) => `app.build.${f}`).sort());
  });
});

describe("Python settings on Railpack or Buildpacks", () => {
  it("refuses them: those builders don't use the Dockerfile OpsCrew writes", () => {
    for (const builder of ["railpack", "buildpacks"] as const) {
      for (const [field, value] of Object.entries(SETTINGS)) {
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
});

describe("the declared build", () => {
  const declared = (build: object) =>
    DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { build } });

  it("leaves pythonRuntime to design when the other fields are declared without it", () => {
    expect(declared({ pythonWorkers: "auto", pythonMaxRequests: 500 }).success).toBe(true);
    expect(declared({ pythonInterface: "rsgi" }).success).toBe(true);
  });

  it("applies the rules once the fields they depend on are declared", () => {
    expect(
      issuesOf(declared({ pythonRuntime: "uvicorn", pythonInterface: "wsgi" })).map((i) => i.path),
    ).toEqual(["app.build.pythonInterface"]);
    expect(
      issuesOf(declared({ builder: "railpack", pythonRuntime: "daphne" })).map((i) => i.path),
    ).toEqual(["app.build.pythonRuntime"]);
    expect(
      issuesOf(declared({ runtime: { language: "node", version: "24" }, pythonWorkers: 2 })).map(
        (i) => i.path,
      ),
    ).toEqual(["app.build.pythonWorkers"]);
  });
});

describe("pythonBuildIssues", () => {
  it("skips a rule on a field not known yet", () => {
    expect(pythonBuildIssues({ pythonWorkers: 2 }, "declared")).toEqual([]);
    expect(pythonBuildIssues({ pythonWorkers: 2 }, "plan")).toEqual([
      {
        path: "pythonWorkers",
        message:
          "needs app.build.pythonRuntime, the server that runs the app; set it, or remove this field",
      },
    ]);
  });
});

describe("plan-hash binding", () => {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  it("writes every Python field into opscrew/plan.yaml, so a change to any of them changes its bytes", async () => {
    const plan = await validPlan();
    const fields = { pythonRuntime: "gunicorn-uvicorn", ...SETTINGS };
    const withBuild = (extra: object) =>
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, build: buildFor("generated-dockerfile", { ...fields, ...extra }) },
      });
    const text = serializeArtifact("plan", withBuild({}));
    const canonical = canonicalJson(withBuild({}));
    expect(parseArtifact("plan", text, "plan.yaml").app.build).toEqual(withBuild({}).app.build);
    const changes: Record<string, unknown> = {
      pythonRuntime: "uvicorn",
      pythonInterface: undefined,
      pythonWorkers: "auto",
      pythonWorkerMemoryMb: 97,
      pythonMaxRequests: 1001,
    };
    expect(Object.keys(changes).sort()).toEqual(Object.keys(fields).sort());
    for (const [field, value] of Object.entries(changes)) {
      const changed = withBuild({ [field]: value });
      expect(sha256(serializeArtifact("plan", changed)), field).not.toBe(sha256(text));
      expect(canonicalJson(changed), field).not.toBe(canonical);
    }
  });

  it("refuses a misspelt Python field instead of dropping it from the plan", () => {
    const [issue] = issuesOf(
      AppBuildSchema.safeParse(
        buildFor("generated-dockerfile", { pythonRuntime: "uvicorn", pythonWorker: 4 }),
      ),
    );
    expect(issue?.message).toContain("pythonWorker");
  });
});
