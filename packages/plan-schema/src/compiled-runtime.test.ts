import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  COMPILED_BUILD_FIELDS,
  DeclaredAppSchema,
  DeployPlanSchema,
  parseArtifact,
  serializeArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixtureText = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixtureText(), "fixture");

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

const javaBuild = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "A Spring Boot app: hardened multi-stage Dockerfile.",
  runtime: { language: "java", version: "21" },
  probe: "none",
} as const;

const goBuild = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "A Go app: hardened multi-stage Dockerfile.",
  runtime: { language: "go", version: "1.24" },
  probe: "none",
} as const;

const dotnetBuild = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "An ASP.NET Core app: hardened chiseled Dockerfile.",
  runtime: { language: "dotnet", version: "9.0" },
  probe: "none",
} as const;

describe("compiled & JVM/CLR build fields (T8802)", () => {
  it("accepts and round-trips valid language-scoped build fields on generated-dockerfile", async () => {
    const plan = await validPlan();

    const javaPlan = DeployPlanSchema.parse({
      ...plan,
      app: {
        ...plan.app,
        build: { ...javaBuild, jvmMaxRamPercentage: 75.0, javaNativeImage: false },
      },
    });
    expect(javaPlan.app.build?.jvmMaxRamPercentage).toBe(75);
    expect(javaPlan.app.build?.javaNativeImage).toBe(false);
    const javaRoundTripped = parseArtifact("plan", serializeArtifact("plan", javaPlan), "test");
    expect(javaRoundTripped).toEqual(javaPlan);

    const goPlan = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, build: { ...goBuild, goCgoEnabled: true } },
    });
    expect(goPlan.app.build?.goCgoEnabled).toBe(true);
    expect(parseArtifact("plan", serializeArtifact("plan", goPlan), "test")).toEqual(goPlan);

    const dotnetPlan = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, build: { ...dotnetBuild, dotnetNativeAot: true } },
    });
    expect(dotnetPlan.app.build?.dotnetNativeAot).toBe(true);
    expect(parseArtifact("plan", serializeArtifact("plan", dotnetPlan), "test")).toEqual(
      dotnetPlan,
    );
  });

  it("keeps older plans without compiled build fields byte-identical (SC-8801)", async () => {
    const text = await fixtureText();
    const plan = await validPlan();
    expect(serializeArtifact("plan", plan)).toBe(text);

    for (const base of [
      { ...javaBuild, builder: "railpack" as const },
      { ...goBuild, builder: "railpack" as const },
      { ...dotnetBuild, builder: "railpack" as const },
    ]) {
      const parsed = AppBuildSchema.parse(base);
      expect(parsed).toEqual(base);
      for (const field of Object.keys(COMPILED_BUILD_FIELDS)) {
        expect(parsed).not.toHaveProperty(field);
      }
    }
  });

  it("rejects language mismatches with a clear schema error", () => {
    expect(issuesOf(AppBuildSchema.safeParse({ ...goBuild, jvmMaxRamPercentage: 75 }))).toEqual([
      {
        path: "jvmMaxRamPercentage",
        message: 'is only for a Java/Kotlin app (app.build.runtime.language "java"); remove it',
      },
    ]);

    expect(issuesOf(AppBuildSchema.safeParse({ ...goBuild, javaNativeImage: true }))).toEqual([
      {
        path: "javaNativeImage",
        message: 'is only for a Java/Kotlin app (app.build.runtime.language "java"); remove it',
      },
    ]);

    expect(issuesOf(AppBuildSchema.safeParse({ ...javaBuild, goCgoEnabled: true }))).toEqual([
      {
        path: "goCgoEnabled",
        message: 'is only for a Go app (app.build.runtime.language "go"); remove it',
      },
    ]);

    expect(issuesOf(AppBuildSchema.safeParse({ ...javaBuild, dotnetNativeAot: true }))).toEqual([
      {
        path: "dotnetNativeAot",
        message: 'is only for a .NET app (app.build.runtime.language "dotnet"); remove it',
      },
    ]);
  });

  it("refuses build-time fields with own-dockerfile in plan and declared.yaml (Constitution I)", () => {
    const cases = [
      { base: javaBuild, field: "jvmMaxRamPercentage", value: 75 },
      { base: javaBuild, field: "javaNativeImage", value: true },
      { base: goBuild, field: "goCgoEnabled", value: true },
      { base: dotnetBuild, field: "dotnetNativeAot", value: true },
    ] as const;

    for (const { base, field, value } of cases) {
      const planResult = AppBuildSchema.safeParse({
        ...base,
        builder: "own-dockerfile",
        [field]: value,
      });
      expect(issuesOf(planResult), `plan ${field}`).toEqual([
        {
          path: field,
          message:
            'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile',
        },
      ]);

      const declaredResult = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        app: { build: { builder: "own-dockerfile", [field]: value } },
      });
      expect(issuesOf(declaredResult), `declared ${field}`).toEqual([
        {
          path: `app.build.${field}`,
          message:
            'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile',
        },
      ]);
    }
  });

  it("refuses compiled build fields with railpack and buildpacks (SC-8801)", () => {
    for (const builder of ["railpack", "buildpacks"] as const) {
      expect(
        issuesOf(AppBuildSchema.safeParse({ ...goBuild, builder, goCgoEnabled: true })),
        builder,
      ).toEqual([
        {
          path: "goCgoEnabled",
          message: `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`,
        },
      ]);
    }
  });

  it("validates jvmMaxRamPercentage bounds (10–95)", () => {
    expect(AppBuildSchema.safeParse({ ...javaBuild, jvmMaxRamPercentage: 10 }).success).toBe(true);
    expect(AppBuildSchema.safeParse({ ...javaBuild, jvmMaxRamPercentage: 95 }).success).toBe(true);
    expect(AppBuildSchema.safeParse({ ...javaBuild, jvmMaxRamPercentage: 5 }).success).toBe(false);
    expect(AppBuildSchema.safeParse({ ...javaBuild, jvmMaxRamPercentage: 99 }).success).toBe(false);
  });

  it("publishes all four compiled build fields in plan.schema.json and declared.schema.json", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      for (const field of Object.keys(COMPILED_BUILD_FIELDS)) {
        expect(text, `${field} in ${file}`).toContain(`"${field}"`);
      }
    }
  });
});
