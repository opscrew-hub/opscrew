// Feature 085's Ruby runtime build fields and the release gate on `rubyRuntime` (T8502). The
// matrix's rules, with every runtime let through the gate, are in ruby-runtime-matrix.test.ts.
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  ENABLED_RUBY_RUNTIMES,
  parseArtifact,
  RUBY_RUNTIMES,
  RUBY_VERSIONS,
  serializeArtifact,
} from "./index";
import { RUBY_BUILD_FIELDS } from "./ruby-runtime";
import { setEnabledRubyRuntimesForTests } from "./ruby-runtime-gate";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixtureText = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixtureText(), "fixture");

const build = {
  builder: "railpack",
  chosen: "auto",
  reason: "A Rails app: Railpack builds it.",
  runtime: { language: "ruby", version: "3.4.2" },
  probe: "ruby",
} as const;

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

const NONE_ENABLED =
  "can't be set yet: no Ruby runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove rubyRuntime, and the app builds as it does today";

describe("ENABLED_RUBY_RUNTIMES", () => {
  it("names the three runtimes OpsCrew knows, and lets every one through, in that order", () => {
    expect(RUBY_RUNTIMES).toEqual(["puma", "puma-thruster", "falcon"]);
    expect(ENABLED_RUBY_RUNTIMES).toEqual([...RUBY_RUNTIMES]);
  });

  it("takes every runtime in the plan's build, and names them all for another value", async () => {
    const plan = await validPlan();
    const withRuntime = (rubyRuntime: string) =>
      DeployPlanSchema.safeParse({
        ...plan,
        app: { ...plan.app, build: { ...build, builder: "generated-dockerfile", rubyRuntime } },
      });
    for (const rubyRuntime of RUBY_RUNTIMES) {
      const result = withRuntime(rubyRuntime);
      expect(result.error?.issues, rubyRuntime).toBeUndefined();
      expect(result.data?.app.build?.rubyRuntime).toBe(rubyRuntime);
    }
    expect(issuesOf(withRuntime("unicorn"))).toEqual([
      {
        path: "app.build.rubyRuntime",
        message: 'must be one of "puma", "puma-thruster", "falcon"',
      },
    ]);
  });

  it("takes every runtime in opscrew/declared.yaml too", () => {
    for (const rubyRuntime of RUBY_RUNTIMES) {
      const parsed = DeclaredAppSchema.parse({
        schemaVersion: 1,
        app: { build: { rubyRuntime } },
      });
      expect(parsed.app?.build?.rubyRuntime).toBe(rubyRuntime);
    }
  });

  it("publishes the runtimes in the JSON schemas, and the Ruby versions", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toMatch(
        /"rubyRuntime": \{[^}]*"enum": \["puma", "puma-thruster", "falcon"\]/,
      );
      expect(text, file).toContain('"enum": ["3.3", "3.4", "4.0"]');
      for (const field of Object.keys(RUBY_BUILD_FIELDS)) {
        expect(text, `${field} in ${file}`).toContain(`"${field}"`);
      }
    }
  });
});

describe("a release that takes no Ruby runtime", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setEnabledRubyRuntimesForTests([]);
  });
  afterEach(() => restore());

  it("refuses every runtime in the plan's build, saying none is in this release", async () => {
    const plan = await validPlan();
    for (const builder of ["railpack", "generated-dockerfile"]) {
      for (const rubyRuntime of [...RUBY_RUNTIMES, "unicorn"]) {
        const result = DeployPlanSchema.safeParse({
          ...plan,
          app: { ...plan.app, build: { ...build, builder, rubyRuntime } },
        });
        expect(issuesOf(result), `${rubyRuntime} on ${builder}`).toEqual([
          { path: "app.build.rubyRuntime", message: NONE_ENABLED },
        ]);
      }
    }
  });

  it("gives a runtime it leaves out only that one message, whatever else the build says", () => {
    const python = { ...build, runtime: { language: "python", version: "3.13" } };
    for (const builder of ["railpack", "own-dockerfile"]) {
      expect(
        issuesOf(AppBuildSchema.safeParse({ ...python, builder, rubyRuntime: "puma-thruster" })),
        builder,
      ).toEqual([{ path: "rubyRuntime", message: NONE_ENABLED }]);
    }
  });

  it("refuses every runtime in opscrew/declared.yaml too", () => {
    for (const rubyRuntime of RUBY_RUNTIMES) {
      const result = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        app: { build: { rubyRuntime } },
      });
      expect(issuesOf(result), rubyRuntime).toEqual([
        { path: "app.build.rubyRuntime", message: NONE_ENABLED },
      ]);
    }
  });

  it("refuses the other fields in the plan too, which need a runtime", () => {
    const [issue, ...rest] = issuesOf(
      AppBuildSchema.safeParse({ ...build, builder: "generated-dockerfile", rubyWorkers: 2 }),
    );
    expect(rest).toEqual([]);
    expect(issue).toEqual({
      path: "rubyWorkers",
      message:
        "needs app.build.rubyRuntime, which no runtime can be in this release yet; remove this field, and the app builds as it does today",
    });
  });
});

describe("a plan without the Ruby fields (SC-8501)", () => {
  it("parses and is written back byte for byte as before", async () => {
    const text = await fixtureText();
    const plan = await validPlan();
    expect(serializeArtifact("plan", plan)).toBe(text);
    const withBuild = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, build } });
    expect(withBuild.app.build).toEqual(build);
    expect(serializeArtifact("plan", withBuild)).not.toMatch(/^\s*ruby[A-Z]\w*:/m);
  });

  it("gets none of the fields added, on Railpack or the Dockerfile OpsCrew writes", () => {
    for (const builder of ["railpack", "generated-dockerfile"] as const) {
      const parsed = AppBuildSchema.parse({ ...build, builder });
      expect(Object.keys(parsed).filter((key) => key.startsWith("ruby"))).toEqual([]);
    }
  });
});

describe("Ruby runtime build fields", () => {
  it("names the Ruby minors OpsCrew builds images with", () => {
    expect(RUBY_VERSIONS).toEqual(["3.3", "3.4", "4.0"]);
  });

  it("refuses values outside each field's range", () => {
    const bad: [string, unknown][] = [
      ["rubyVersion", "3.1"],
      ["rubyVersion", "3.2"],
      ["rubyVersion", "4.0.1"],
      ["rubyVersion", "4.1"],
      ["rubyVersion", 3.3],
      ["rubyWorkers", 0],
      ["rubyWorkers", 33],
      ["rubyWorkers", 1.5],
      ["rubyWorkers", "max"],
      ["rubyWorkers", "4"],
      ["rubyThreads", 0],
      ["rubyThreads", 17],
      ["rubyThreads", 2.5],
      ["rubyThreads", "auto"],
      ["rubyYjit", "true"],
      ["rubyJemalloc", 1],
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
    const good: [keyof typeof RUBY_BUILD_FIELDS, unknown][] = [
      ["rubyVersion", "3.3"],
      ["rubyVersion", "4.0"],
      ["rubyWorkers", 1],
      ["rubyWorkers", 32],
      ["rubyWorkers", "auto"],
      ["rubyThreads", 1],
      ["rubyThreads", 16],
      ["rubyYjit", false],
      ["rubyJemalloc", true],
    ];
    for (const [field, value] of good) {
      expect(RUBY_BUILD_FIELDS[field].safeParse(value).success, `${field}: ${value}`).toBe(true);
    }
  });

  it("lets the user declare the fields but rubyRuntime in opscrew/declared.yaml, for design", () => {
    const fields = {
      rubyVersion: "3.3",
      rubyWorkers: "auto",
      rubyThreads: 5,
      rubyYjit: true,
      rubyJemalloc: false,
    } as const;
    const parsed = DeclaredAppSchema.parse({ schemaVersion: 1, app: { build: fields } });
    expect(parsed.app?.build).toEqual(fields);
  });
});
