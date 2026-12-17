// Feature 085's `rubyRuntime × builder × framework` matrix, the own-dockerfile field table and the
// plan-hash binding of the Ruby build fields (T8502), with every runtime let through the release
// gate, so the rules are checked whatever the release's own gate holds. The gate itself is
// tested in ruby-runtime.test.ts and ruby-runtime-gate.test.ts.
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
  parseArtifact,
  RUBY_BUILD_FIELD_KINDS,
  RUBY_RUNTIME_MATRIX,
  RUBY_RUNTIMES,
  RubyRuntimeSchema,
  serializeArtifact,
} from "./index";
import { RUBY_BUILD_FIELDS, rubyBuildIssues } from "./ruby-runtime";
import { ENABLED_RUBY_RUNTIMES } from "./ruby-runtime-gate";

vi.mock("./ruby-runtime-gate", () => ({
  ENABLED_RUBY_RUNTIMES: ["puma", "puma-thruster", "falcon"],
}));

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const validPlan = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");

const ruby = { language: "ruby", version: "3.4.2" } as const;
const buildFor = (builder: ImageBuilder, fields: object = {}) => ({
  builder,
  chosen: "auto",
  reason: "A Rails app.",
  runtime: ruby,
  probe: builder === "own-dockerfile" ? "none" : "ruby",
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

/** One value of every field but `rubyRuntime`, valid together with `puma`. */
const SETTINGS = {
  rubyVersion: "3.3",
  rubyWorkers: 4,
  rubyThreads: 5,
  rubyYjit: true,
  rubyJemalloc: true,
} as const;
const BUILD_TIME = ["rubyJemalloc", "rubyVersion", "rubyYjit"];
const RUNTIME_ENV = ["rubyThreads", "rubyWorkers"];

describe("RUBY_RUNTIME_MATRIX", () => {
  it("is tested with the gate open to every runtime", () => {
    expect(ENABLED_RUBY_RUNTIMES).toEqual([...RUBY_RUNTIMES]);
  });

  it("publishes the enabled runtimes in the JSON schema", () => {
    expect(z.toJSONSchema(RubyRuntimeSchema)).toMatchObject({
      type: "string",
      enum: [...ENABLED_RUBY_RUNTIMES],
    });
  });

  it("has a row for every runtime", () => {
    expect(Object.keys(RUBY_RUNTIME_MATRIX)).toEqual([...RUBY_RUNTIMES]);
  });

  it("runs every runtime only in an image built from a Dockerfile, never Railpack's", () => {
    for (const runtime of RUBY_RUNTIMES) {
      expect(RUBY_RUNTIME_MATRIX[runtime].builders, runtime).toEqual(DOCKERFILES);
    }
  });

  it("names the frameworks each runtime serves, for design to check against detection", () => {
    expect(RUBY_RUNTIME_MATRIX.puma.frameworks).toEqual(["rails", "ruby"]);
    expect(RUBY_RUNTIME_MATRIX["puma-thruster"].frameworks).toEqual(["rails"]);
    expect(RUBY_RUNTIME_MATRIX.falcon.frameworks).toEqual(["rails", "ruby"]);
  });

  it("gives threads to Puma, with or without Thruster, and none to Falcon", () => {
    for (const runtime of RUBY_RUNTIMES) {
      expect(RUBY_RUNTIME_MATRIX[runtime].threads, runtime).toBe(runtime !== "falcon");
    }
  });
});

describe("RUBY_BUILD_FIELD_KINDS", () => {
  it("sorts every Ruby build field into the three columns", () => {
    expect(Object.keys(RUBY_BUILD_FIELD_KINDS).sort()).toEqual(
      Object.keys(RUBY_BUILD_FIELDS).sort(),
    );
    const of = (kind: string) =>
      Object.entries(RUBY_BUILD_FIELD_KINDS)
        .filter(([, k]) => k === kind)
        .map(([field]) => field)
        .sort();
    expect(of("runtime")).toEqual(["rubyRuntime"]);
    expect(of("build-time")).toEqual(BUILD_TIME);
    expect(of("runtime-env")).toEqual(RUNTIME_ENV);
  });
});

describe("rubyRuntime × builder", () => {
  it("accepts each runtime with each builder its row names, and refuses the others", () => {
    for (const rubyRuntime of RUBY_RUNTIMES) {
      for (const builder of BUILDERS) {
        const result = AppBuildSchema.safeParse(buildFor(builder, { rubyRuntime }));
        const allowed = (RUBY_RUNTIME_MATRIX[rubyRuntime].builders as readonly string[]).includes(
          builder,
        );
        if (allowed) expect(result.success, `${rubyRuntime} on ${builder}`).toBe(true);
        else
          expect(
            issuesOf(result).map((i) => i.path),
            `${rubyRuntime} on ${builder}`,
          ).toEqual(["rubyRuntime"]);
      }
    }
  });

  it("refuses an explicit runtime on Railpack, proposing the Dockerfile OpsCrew writes", () => {
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("railpack", { rubyRuntime: "puma" }))),
    ).toEqual([
      {
        path: "rubyRuntime",
        message:
          'can\'t be "puma" with builder "railpack", which starts a Ruby app its own way: it runs only in an image built by builder "generated-dockerfile" or "own-dockerfile"; set app.build.builder to "generated-dockerfile" for the image OpsCrew writes, or remove rubyRuntime',
      },
    ]);
    expect(
      issuesOf(AppBuildSchema.safeParse(buildFor("buildpacks", { rubyRuntime: "falcon" }))),
    ).toEqual([
      {
        path: "rubyRuntime",
        message: expect.stringContaining('can\'t be "falcon" with builder "buildpacks"'),
      },
    ]);
  });

  it("leaves a build without rubyRuntime as it was, on every builder", () => {
    for (const builder of BUILDERS) {
      expect(AppBuildSchema.safeParse(buildFor(builder)).success, builder).toBe(true);
    }
  });
});

describe("rubyThreads × rubyRuntime", () => {
  it("takes threads with Puma, with or without Thruster", () => {
    for (const rubyRuntime of ["puma", "puma-thruster"] as const) {
      expect(
        AppBuildSchema.safeParse(buildFor("generated-dockerfile", { rubyRuntime, rubyThreads: 5 }))
          .success,
        rubyRuntime,
      ).toBe(true);
    }
  });

  it("refuses threads with Falcon, which runs each request on a fiber", () => {
    expect(
      issuesOf(
        AppBuildSchema.safeParse(
          buildFor("generated-dockerfile", { rubyRuntime: "falcon", rubyThreads: 1 }),
        ),
      ),
    ).toEqual([
      {
        path: "rubyThreads",
        message:
          'is not for rubyRuntime "falcon": Falcon runs each request on a fiber, with no thread pool; remove it, or choose "puma" or "puma-thruster"',
      },
    ]);
  });

  it("refuses it in opscrew/declared.yaml too", () => {
    const result = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: { build: { rubyRuntime: "falcon", rubyThreads: 3 } },
    });
    expect(issuesOf(result).map((i) => i.path)).toEqual(["app.build.rubyThreads"]);
  });

  it("takes workers with every runtime", () => {
    for (const rubyRuntime of RUBY_RUNTIMES) {
      expect(
        AppBuildSchema.safeParse(
          buildFor("generated-dockerfile", { rubyRuntime, rubyWorkers: "auto" }),
        ).success,
        rubyRuntime,
      ).toBe(true);
    }
  });
});

describe("the Ruby fields need rubyRuntime in the plan", () => {
  it("refuses each of them without it, since a plan without it keeps today's build", () => {
    for (const [field, value] of Object.entries(SETTINGS)) {
      expect(
        issuesOf(AppBuildSchema.safeParse(buildFor("generated-dockerfile", { [field]: value }))),
        field,
      ).toEqual([
        {
          path: field,
          message:
            "needs app.build.rubyRuntime, the server that runs the app; set it, or remove this field",
        },
      ]);
    }
  });
});

describe("Ruby build fields on a build that isn't Ruby", () => {
  it("refuses every Ruby field on another language's build", () => {
    const python = {
      ...buildFor("generated-dockerfile"),
      runtime: { language: "python", version: "3.13" },
    };
    expect(
      issuesOf(AppBuildSchema.safeParse({ ...python, rubyRuntime: "puma", rubyThreads: 2 })),
    ).toEqual([
      {
        path: "rubyRuntime",
        message: 'is only for a Ruby app (app.build.runtime.language "ruby"); remove it',
      },
      {
        path: "rubyThreads",
        message: 'is only for a Ruby app (app.build.runtime.language "ruby"); remove it',
      },
    ]);
  });
});

describe("own-dockerfile: the user's Dockerfile is never rewritten (Constitution I)", () => {
  it("allows rubyRuntime, for the runtime's environment and SecOps checks", () => {
    for (const rubyRuntime of RUBY_RUNTIMES) {
      expect(
        AppBuildSchema.safeParse(buildFor("own-dockerfile", { rubyRuntime })).success,
        rubyRuntime,
      ).toBe(true);
    }
  });

  it("refuses every build-time and runtime field, saying OpsCrew never rewrites the Dockerfile", () => {
    for (const [field, value] of Object.entries(SETTINGS)) {
      const issues = issuesOf(
        AppBuildSchema.safeParse(
          buildFor("own-dockerfile", { rubyRuntime: "puma", [field]: value }),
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

describe("Ruby settings on Railpack or Buildpacks", () => {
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

  it("leaves rubyRuntime to design when the other fields are declared without it", () => {
    expect(declared({ rubyWorkers: "auto", rubyThreads: 3 }).success).toBe(true);
    expect(declared({ rubyVersion: "4.0", rubyYjit: false }).success).toBe(true);
  });

  it("applies the rules once the fields they depend on are declared", () => {
    expect(
      issuesOf(declared({ builder: "railpack", rubyRuntime: "puma" })).map((i) => i.path),
    ).toEqual(["app.build.rubyRuntime"]);
    expect(
      issuesOf(declared({ runtime: { language: "node", version: "24" }, rubyWorkers: 2 })).map(
        (i) => i.path,
      ),
    ).toEqual(["app.build.rubyWorkers"]);
  });
});

describe("rubyBuildIssues", () => {
  it("skips a rule on a field not known yet", () => {
    expect(rubyBuildIssues({ rubyThreads: 2 }, "declared")).toEqual([]);
    expect(rubyBuildIssues({ rubyThreads: 2 }, "plan")).toEqual([
      {
        path: "rubyThreads",
        message:
          "needs app.build.rubyRuntime, the server that runs the app; set it, or remove this field",
      },
    ]);
  });
});

describe("plan-hash binding", () => {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  it("writes every Ruby field into opscrew/plan.yaml, so a change to any of them changes its bytes", async () => {
    const plan = await validPlan();
    const fields = { rubyRuntime: "puma", ...SETTINGS };
    const withBuild = (extra: object) =>
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, build: buildFor("generated-dockerfile", { ...fields, ...extra }) },
      });
    const text = serializeArtifact("plan", withBuild({}));
    const canonical = canonicalJson(withBuild({}));
    expect(parseArtifact("plan", text, "plan.yaml").app.build).toEqual(withBuild({}).app.build);
    const changes: Record<string, unknown> = {
      rubyRuntime: "puma-thruster",
      rubyVersion: "3.4",
      rubyWorkers: "auto",
      rubyThreads: 4,
      rubyYjit: false,
      rubyJemalloc: undefined,
    };
    expect(Object.keys(changes).sort()).toEqual(Object.keys(fields).sort());
    for (const [field, value] of Object.entries(changes)) {
      const changed = withBuild({ [field]: value });
      expect(sha256(serializeArtifact("plan", changed)), field).not.toBe(sha256(text));
      expect(canonicalJson(changed), field).not.toBe(canonical);
    }
  });

  it("refuses a misspelt Ruby field instead of dropping it from the plan", () => {
    const [issue] = issuesOf(
      AppBuildSchema.safeParse(
        buildFor("generated-dockerfile", { rubyRuntime: "puma", rubyThread: 4 }),
      ),
    );
    expect(issue?.message).toContain("rubyThread");
  });
});
