// Feature 087's Elixir runtime build fields and RuntimeLanguageSchema "elixir" support (T8702).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  ELIXIR_BUILD_FIELDS,
  ELIXIR_VERSIONS,
  OTP_VERSIONS,
  parseArtifact,
  serializeArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixtureText = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixtureText(), "fixture");

const elixirBuild = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "A Phoenix app: OpsCrew builds a hardened Mix Release image.",
  runtime: { language: "elixir", version: "1.18" },
  probe: "bash",
} as const;

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

describe("Elixir runtime schema (T8702)", () => {
  it("parses older non-Elixir plans without elixirVersion or otpVersion unchanged", async () => {
    const raw = await fixtureText();
    const parsed = parseArtifact("plan", raw, "fixture");
    expect(parsed.app.build?.elixirVersion).toBeUndefined();
    expect(parsed.app.build?.otpVersion).toBeUndefined();
    expect(parseArtifact("plan", serializeArtifact("plan", parsed), "roundtrip")).toEqual(parsed);
  });

  it("round-trips an Elixir plan with and without elixirVersion and otpVersion", async () => {
    const plan = await validPlan();
    const minimal = { ...plan, app: { ...plan.app, build: elixirBuild } };
    const minimalRoundTrip = parseArtifact(
      "plan",
      serializeArtifact("plan", DeployPlanSchema.parse(minimal)),
      "minimal-elixir",
    );
    expect(minimalRoundTrip.app.build?.runtime).toEqual({ language: "elixir", version: "1.18" });
    expect(minimalRoundTrip.app.build?.elixirVersion).toBeUndefined();
    expect(minimalRoundTrip.app.build?.otpVersion).toBeUndefined();

    const pinned = {
      ...plan,
      app: {
        ...plan.app,
        build: { ...elixirBuild, elixirVersion: "1.18" as const, otpVersion: "27" as const },
      },
    };
    const pinnedRoundTrip = parseArtifact(
      "plan",
      serializeArtifact("plan", DeployPlanSchema.parse(pinned)),
      "pinned-elixir",
    );
    expect(pinnedRoundTrip.app.build?.elixirVersion).toBe("1.18");
    expect(pinnedRoundTrip.app.build?.otpVersion).toBe("27");
  });

  it("accepts every pinned Elixir and OTP version and rejects unsupported ones", () => {
    for (const elixirVersion of ELIXIR_VERSIONS) {
      expect(
        AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion }).success,
        elixirVersion,
      ).toBe(true);
    }
    for (const otpVersion of OTP_VERSIONS) {
      expect(AppBuildSchema.safeParse({ ...elixirBuild, otpVersion }).success, otpVersion).toBe(
        true,
      );
    }
    expect(
      issuesOf(AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion: "1.14" })).map(
        (i) => i.path,
      ),
    ).toEqual(["elixirVersion"]);
    expect(
      issuesOf(AppBuildSchema.safeParse({ ...elixirBuild, otpVersion: "24" })).map((i) => i.path),
    ).toEqual(["otpVersion"]);
  });

  it("enforces the Elixir/OTP compatibility matrix (1.17 rejects OTP 28; 1.18/1.19 allow 26-28)", () => {
    expect(
      AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion: "1.17", otpVersion: "26" }).success,
    ).toBe(true);
    expect(
      AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion: "1.17", otpVersion: "27" }).success,
    ).toBe(true);
    expect(
      issuesOf(
        AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion: "1.17", otpVersion: "28" }),
      ),
    ).toEqual([
      {
        path: "otpVersion",
        message:
          'is not compatible with elixirVersion "1.17" (supported OTP versions: "26", "27"); choose a compatible otpVersion or upgrade elixirVersion',
      },
    ]);
    expect(
      issuesOf(
        DeclaredAppSchema.safeParse({
          schemaVersion: 1,
          app: {
            build: {
              builder: "generated-dockerfile",
              runtime: { language: "elixir", version: "1.17" },
              elixirVersion: "1.17",
              otpVersion: "28",
            },
          },
        }),
      ),
    ).toEqual([
      {
        path: "app.build.otpVersion",
        message:
          'is not compatible with elixirVersion "1.17" (supported OTP versions: "26", "27"); choose a compatible otpVersion or upgrade elixirVersion',
      },
    ]);
    for (const elixirVersion of ["1.18", "1.19"] as const) {
      for (const otpVersion of ["26", "27", "28"] as const) {
        expect(
          AppBuildSchema.safeParse({ ...elixirBuild, elixirVersion, otpVersion }).success,
          `${elixirVersion}+${otpVersion}`,
        ).toBe(true);
      }
    }
  });

  it("rejects elixirVersion and otpVersion on non-Elixir builds or non-generated builders", () => {
    const nodeBuild = {
      ...elixirBuild,
      runtime: { language: "node" as const, version: "24" },
    };
    expect(
      issuesOf(AppBuildSchema.safeParse({ ...nodeBuild, elixirVersion: "1.18", otpVersion: "27" })),
    ).toEqual([
      {
        path: "elixirVersion",
        message: 'is only for an Elixir app (app.build.runtime.language "elixir"); remove it',
      },
      {
        path: "otpVersion",
        message: 'is only for an Elixir app (app.build.runtime.language "elixir"); remove it',
      },
    ]);

    expect(
      issuesOf(
        AppBuildSchema.safeParse({
          ...elixirBuild,
          builder: "own-dockerfile",
          probe: "none",
          elixirVersion: "1.18",
        }),
      ),
    ).toEqual([
      {
        path: "elixirVersion",
        message:
          'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile',
      },
    ]);

    expect(
      issuesOf(
        AppBuildSchema.safeParse({
          ...elixirBuild,
          builder: "railpack",
          otpVersion: "27",
        }),
      ),
    ).toEqual([
      {
        path: "otpVersion",
        message:
          'is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "railpack" doesn\'t use; remove it, or set app.build.builder to "generated-dockerfile"',
      },
    ]);
  });

  it("accepts elixirVersion and otpVersion in opscrew/declared.yaml and validates cross-field rules", () => {
    const ok = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: {
        build: {
          builder: "generated-dockerfile",
          runtime: { language: "elixir", version: "1.18" },
          elixirVersion: "1.18",
          otpVersion: "27",
        },
      },
    });
    expect(ok.success).toBe(true);

    const wrongLang = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: {
        build: {
          runtime: { language: "ruby", version: "3.4" },
          elixirVersion: "1.18",
        },
      },
    });
    expect(issuesOf(wrongLang)).toEqual([
      {
        path: "app.build.elixirVersion",
        message: 'is only for an Elixir app (app.build.runtime.language "elixir"); remove it',
      },
    ]);
  });

  it("publishes elixir, elixirVersion, and otpVersion in plan.schema.json and declared.schema.json", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toContain('"elixir"');
      for (const field of Object.keys(ELIXIR_BUILD_FIELDS)) {
        expect(text, `${file} ${field}`).toContain(`"${field}"`);
      }
    }
  });
});
