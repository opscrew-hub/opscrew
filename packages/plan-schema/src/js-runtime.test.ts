// Feature 086's `jsRuntime` and `denoPermissions` (T8602): the release gate as this release ships
// it, then a release that takes no runtime, and the rules with every runtime let through.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AppBuildSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  ENABLED_JS_RUNTIMES,
  type ImageBuilder,
  JS_RUNTIME_MATRIX,
  JS_RUNTIMES,
  JsRuntimeSchema,
  parseArtifact,
  serializeArtifact,
} from "./index";
import { setEnabledJsRuntimesForTests } from "./testing";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixtureText = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixtureText(), "fixture");

const buildFor = (builder: ImageBuilder, fields: object = {}) => ({
  builder,
  chosen: "auto",
  reason: "A Hono app.",
  runtime: { language: "node", version: "24" },
  probe: builder === "own-dockerfile" ? "none" : "node",
  ...fields,
});
const generated = (fields: object) =>
  AppBuildSchema.safeParse(buildFor("generated-dockerfile", fields));
const declared = (build: object) =>
  DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { build } });

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

const NONE_ENABLED =
  "can't be set yet: no JavaScript runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove jsRuntime, and the app builds as it does today";
const NOT_OURS =
  'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile';

describe("the release gate, as shipped", () => {
  it("knows three runtimes and lets every one through, in that order", () => {
    expect(JS_RUNTIMES).toEqual(["node", "bun", "deno"]);
    expect(ENABLED_JS_RUNTIMES).toEqual([...JS_RUNTIMES]);
  });

  it("takes each in the plan and the declared app, and names them all for another value", () => {
    for (const jsRuntime of JS_RUNTIMES) {
      expect(generated({ jsRuntime }).data?.jsRuntime).toBe(jsRuntime);
      expect(declared({ jsRuntime }).data?.app?.build?.jsRuntime).toBe(jsRuntime);
    }
    expect(issuesOf(generated({ jsRuntime: "workerd" }))).toEqual([
      { path: "jsRuntime", message: 'must be one of "node", "bun", "deno"' },
    ]);
  });

  it("publishes the runtimes in the JSON schemas, and the permissions' grammar", async () => {
    for (const file of ["plan.schema.json", "declared.schema.json"]) {
      const text = await readFile(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(text, file).toMatch(/"jsRuntime": \{[^}]*"enum": \["node", "bun", "deno"\]/);
      expect(text, file).toMatch(
        /"denoPermissions": \{[^}]*"pattern": "\^\(net\|env\|read\|write\)/,
      );
    }
  });

  it("has its test seam on the testing subpath, never on the package root", async () => {
    expect(await import("./index")).not.toHaveProperty("setEnabledJsRuntimesForTests");
    const restore = setEnabledJsRuntimesForTests(["bun"]);
    expect(JsRuntimeSchema.safeParse("bun").success).toBe(true);
    expect(JsRuntimeSchema.safeParse("deno").error?.issues[0]?.message).toBe(
      '"deno" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of "bun"',
    );
    expect(JsRuntimeSchema.safeParse("workerd").error?.issues[0]?.message).toBe(
      'must be one of "bun"',
    );
    restore();
    expect(ENABLED_JS_RUNTIMES).toEqual([...JS_RUNTIMES]);
  });
});

describe("a release that takes no JavaScript runtime", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setEnabledJsRuntimesForTests([]);
  });
  afterEach(() => restore());

  it("refuses every one, node included, with one message whatever else the build says", () => {
    for (const jsRuntime of [...JS_RUNTIMES, "workerd"]) {
      for (const builder of ["generated-dockerfile", "own-dockerfile", "railpack"] as const) {
        const python = { language: "python", version: "3.13" };
        for (const fields of [{ jsRuntime }, { jsRuntime, runtime: python }]) {
          expect(
            issuesOf(AppBuildSchema.safeParse(buildFor(builder, fields))),
            `${jsRuntime} on ${builder}`,
          ).toEqual([{ path: "jsRuntime", message: NONE_ENABLED }]);
        }
      }
      expect(issuesOf(declared({ jsRuntime })), jsRuntime).toEqual([
        { path: "app.build.jsRuntime", message: NONE_ENABLED },
      ]);
    }
  });

  it("refuses denoPermissions, which need Deno, in the plan and the declared app", () => {
    const message =
      'needs app.build.jsRuntime "deno", which is not available in this release yet; remove this field, and the app builds as it does today';
    const fields = { denoPermissions: ["net"] };
    expect(issuesOf(generated(fields))).toEqual([{ path: "denoPermissions", message }]);
    expect(issuesOf(declared(fields))).toEqual([{ path: "app.build.denoPermissions", message }]);
    restore();
    restore = setEnabledJsRuntimesForTests(["node", "bun"]);
    expect(issuesOf(declared(fields))).toEqual([{ path: "app.build.denoPermissions", message }]);
  });
});

describe("a plan without the JavaScript fields (SC-8601)", () => {
  it("parses and is written back byte for byte, with neither field added", async () => {
    const plan = await validPlan();
    expect(serializeArtifact("plan", plan)).toBe(await fixtureText());
    for (const builder of ["generated-dockerfile", "own-dockerfile", "railpack"] as const) {
      const build = buildFor(builder);
      expect(AppBuildSchema.parse(build), builder).toEqual(build);
    }
  });
});

describe("with every runtime let through the gate", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setEnabledJsRuntimesForTests(JS_RUNTIMES);
  });
  afterEach(() => restore());

  it("takes each runtime from the Dockerfile OpsCrew writes", () => {
    for (const jsRuntime of JS_RUNTIMES) {
      expect(generated({ jsRuntime }).success, jsRuntime).toBe(true);
      expect(declared({ jsRuntime }).success, jsRuntime).toBe(true);
    }
  });

  it("refuses both fields on the user's own Dockerfile, which is never rewritten", () => {
    const fields = { jsRuntime: "deno", denoPermissions: ["net"] };
    const messages = [
      { path: "jsRuntime", message: NOT_OURS },
      { path: "denoPermissions", message: NOT_OURS },
    ];
    expect(issuesOf(AppBuildSchema.safeParse(buildFor("own-dockerfile", fields)))).toEqual(
      messages,
    );
    expect(issuesOf(declared({ builder: "own-dockerfile", ...fields }))).toEqual(
      messages.map((m) => ({ ...m, path: `app.build.${m.path}` })),
    );
  });

  it("refuses both on Railpack and Buildpacks, proposing the Dockerfile OpsCrew writes", () => {
    for (const builder of ["railpack", "buildpacks"] as const) {
      const message = `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`;
      for (const jsRuntime of JS_RUNTIMES) {
        expect(
          issuesOf(AppBuildSchema.safeParse(buildFor(builder, { jsRuntime }))),
          `${jsRuntime} on ${builder}`,
        ).toEqual([{ path: "jsRuntime", message }]);
      }
      expect(issuesOf(declared({ builder, denoPermissions: [] }))).toEqual([
        { path: "app.build.denoPermissions", message },
      ]);
    }
  });

  it("refuses both on another language's build", () => {
    const runtime = { language: "python", version: "3.13" };
    const issues = issuesOf(generated({ runtime, jsRuntime: "deno", denoPermissions: ["net"] }));
    expect(issues.map((i) => i.path)).toEqual(["jsRuntime", "denoPermissions"]);
    expect(issues[0]?.message).toBe(
      'is only for a JavaScript or TypeScript app (app.build.runtime.language "node"); remove it',
    );
  });

  it("takes denoPermissions only with Deno", () => {
    for (const jsRuntime of ["node", "bun"]) {
      const issue = {
        path: "denoPermissions",
        message: `is only for jsRuntime "deno", not "${jsRuntime}", which has no such permissions; remove it`,
      };
      const fields = { jsRuntime, denoPermissions: ["net"] };
      expect(issuesOf(generated(fields)), jsRuntime).toEqual([issue]);
      expect(issuesOf(declared(fields)), jsRuntime).toEqual([
        { ...issue, path: "app.build.denoPermissions" },
      ]);
    }
    expect(issuesOf(generated({ denoPermissions: ["net"] }))).toEqual([
      {
        path: "denoPermissions",
        message: 'needs app.build.jsRuntime "deno"; set it, or remove this field',
      },
    ]);
    // Design fills in the runtime.
    expect(declared({ denoPermissions: ["net"] }).success).toBe(true);
  });

  const permissions = (denoPermissions: unknown) =>
    generated({ jsRuntime: "deno", denoPermissions });

  it("takes each permission alone or with a list", () => {
    for (const entries of [
      [],
      ["net", "env", "read", "write"],
      ["net=0.0.0.0:3000,api.example.com:443", "env=PORT,DATABASE_URL"],
      ["read=/app,./static", "write=/app/data-1"],
    ]) {
      expect(permissions(entries).success, entries.join(" ")).toBe(true);
    }
  });

  it("refuses anything outside the grammar, so an entry can't add an argument", () => {
    for (const entry of [
      "",
      "net=",
      "net=,",
      "net=a,",
      "read=/a,,/b",
      "env=,A",
      "Net",
      "hrtime",
      "import",
      "--allow-all",
      "-A",
      "--allow-net",
      "net --allow-run",
      "net=a --allow-run",
      "net=a\t-A",
      "net\n",
      "net=a\n--allow-run",
      " net",
      "read=/app;id",
      "read=$(id)",
      "read=`id`",
      'env="A"',
      "read=C:\\app",
      "net=*",
    ]) {
      expect(issuesOf(permissions([entry])), JSON.stringify(entry)).toEqual([
        {
          path: "denoPermissions.0",
          message: expect.stringContaining('must be "net", "env", "read" or "write"'),
        },
      ]);
    }
    expect(permissions("net").success).toBe(false);
    expect(permissions([1]).success).toBe(false);
  });

  it("says why all, run, ffi and sys are refused, with or without a list", () => {
    for (const name of ["all", "run", "ffi", "sys"]) {
      for (const entry of [name, `${name}=x`]) {
        expect(issuesOf(permissions([entry])), entry).toEqual([
          {
            path: "denoPermissions.0",
            message: `can't grant "${name}", which lets the app out of Deno's sandbox; list only what it needs of "net", "env", "read" and "write"`,
          },
        ]);
      }
    }
  });

  it("refuses .. in a path", () => {
    for (const entry of ["read=..", "read=/app/../etc", "write=/app,../data"]) {
      expect(issuesOf(permissions([entry])), entry).toEqual([
        {
          path: "denoPermissions.0",
          message:
            'can\'t have ".." in a path; write the folder\'s own path, such as "read=/app/data"',
        },
      ]);
    }
  });

  it("refuses a permission given twice", () => {
    for (const second of ["read", "read=/b"]) {
      expect(issuesOf(permissions(["read=/a", "net", second])), second).toEqual([
        {
          path: "denoPermissions.2",
          message:
            'repeats the permission "read"; put its values in one entry, separated by commas',
        },
      ]);
    }
  });

  it("names the frameworks each runtime serves, for design to check against detection", () => {
    const servers = ["express", "fastify", "hono", "koa", "nestjs", "server"];
    expect(JS_RUNTIME_MATRIX.bun.frameworks).toEqual([...servers, "elysia"]);
    expect(JS_RUNTIME_MATRIX.deno.frameworks).toEqual([...servers, "fresh", "oak"]);
    expect(JS_RUNTIME_MATRIX.node.frameworks).toEqual(
      expect.arrayContaining([...servers, "next", "nuxt", "remix", "react-router", "sveltekit"]),
    );
  });

  it("writes both fields into the plan, so a change to either changes its hash", async () => {
    const plan = await validPlan();
    const textOf = (fields: object) =>
      serializeArtifact(
        "plan",
        DeployPlanSchema.parse({
          ...plan,
          app: { ...plan.app, build: buildFor("generated-dockerfile", fields) },
        }),
      );
    const texts = [
      textOf({}),
      textOf({ jsRuntime: "bun" }),
      textOf({ jsRuntime: "deno" }),
      textOf({ jsRuntime: "deno", denoPermissions: ["net"] }),
      textOf({ jsRuntime: "deno", denoPermissions: ["net", "env"] }),
    ];
    const hashes = texts.map((text) => createHash("sha256").update(text).digest("hex"));
    expect(new Set(hashes).size).toBe(texts.length);
    expect(parseArtifact("plan", texts[3] as string, "plan.yaml").app.build).toMatchObject({
      jsRuntime: "deno",
      denoPermissions: ["net"],
    });
  });
});
