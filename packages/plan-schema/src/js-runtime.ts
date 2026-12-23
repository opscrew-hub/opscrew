/**
 * Feature 086's JavaScript runtimes: which program runs a JavaScript or TypeScript app built from
 * the Dockerfile OpsCrew writes, and what Deno lets it do. The fields go into `app.build` (and
 * `opscrew/declared.yaml`), so the plan's hash covers them. A plan without `jsRuntime` builds the
 * app as it did before feature 086.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";
import { ENABLED_JS_RUNTIMES } from "./js-runtime-gate";

/** Every runtime OpsCrew builds a JavaScript image for: Node.js (hardened), Bun and Deno. */
export const JS_RUNTIMES = ["node", "bun", "deno"] as const;
export type JsRuntime = (typeof JS_RUNTIMES)[number];

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/** The message for a `jsRuntime` while the gate has no runtime in it. */
const NONE_ENABLED =
  "can't be set yet: no JavaScript runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove jsRuntime, and the app builds as it does today";

/**
 * `app.build.jsRuntime`: one of {@link ENABLED_JS_RUNTIMES}, the release gate, out of
 * {@link JS_RUNTIMES}. The JSON schemas publish only the enabled ones.
 */
export const JsRuntimeSchema = z
  .enum(JS_RUNTIMES, {
    error: () =>
      ENABLED_JS_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `must be one of ${quoted(ENABLED_JS_RUNTIMES)}`,
  })
  .refine((runtime) => ENABLED_JS_RUNTIMES.includes(runtime), {
    error: (issue) =>
      ENABLED_JS_RUNTIMES.length === 0
        ? NONE_ENABLED
        : `"${String(issue.input)}" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of ${quoted(ENABLED_JS_RUNTIMES)}`,
  })
  .meta({ enum: [...ENABLED_JS_RUNTIMES] });

/** Deno's permissions that reach past its sandbox, or all of them at once. */
const FORBIDDEN_PERMISSION = /^(all|ffi|run|sys)(?:=|$)/;

/**
 * One Deno permission, which the renderer writes as `--allow-<entry>`. The grammar leaves no room
 * for a space, a quote or another flag, so an entry can't add an argument to the command.
 */
const DenoPermissionSchema = z
  .string()
  .regex(/^(net|env|read|write)(=[A-Za-z0-9_.:/-]+(?:,[A-Za-z0-9_.:/-]+)*)?$/, {
    error: (issue) => {
      const forbidden = FORBIDDEN_PERMISSION.exec(String(issue.input))?.[1];
      return forbidden === undefined
        ? 'must be "net", "env", "read" or "write", alone or with "=" and a comma-separated list, such as "net=0.0.0.0:3000" or "env=PORT,DATABASE_URL"'
        : `can't grant "${forbidden}", which lets the app out of Deno's sandbox; list only what it needs of "net", "env", "read" and "write"`;
    },
  })
  .refine((entry) => !/^(?:read|write)=.*\.\./.test(entry), {
    error: 'can\'t have ".." in a path; write the folder\'s own path, such as "read=/app/data"',
  });

/** The permissions of a Deno app, each at most once. */
const DenoPermissionsSchema = z.array(DenoPermissionSchema).superRefine((entries, ctx) => {
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const name = entry.split("=")[0] ?? entry;
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: `repeats the permission "${name}"; put its values in one entry, separated by commas`,
      });
    }
    seen.add(name);
  }
});

/**
 * The JavaScript runtime fields of `app.build`, all optional and without defaults, so a plan that
 * leaves them out stays as it was. Both only shape the Dockerfile OpsCrew writes, so they are
 * refused with every other builder, the user's own Dockerfile included (Constitution I); design
 * strips them with a plan diff.
 */
export const JS_BUILD_FIELDS = {
  /** The runtime of the image; absent means the app builds as it did before feature 086. */
  jsRuntime: JsRuntimeSchema.optional(),
  /** What Deno allows the app (`--allow-*`); only with `jsRuntime` `deno`. Empty allows nothing. */
  denoPermissions: DenoPermissionsSchema.optional(),
};

/** A field of {@link JS_BUILD_FIELDS}. */
export type JsBuildField = keyof typeof JS_BUILD_FIELDS;

/**
 * A framework a JavaScript runtime serves, as detection names it (Elysia, Oak and Fresh as
 * `detectJsRuntime` does), and `server` for an app that runs a server of its own without one.
 */
export type JsFramework =
  | "astro"
  | "elysia"
  | "express"
  | "fastify"
  | "fresh"
  | "hono"
  | "koa"
  | "nestjs"
  | "next"
  | "nuxt"
  | "oak"
  | "react-router"
  | "redwood"
  | "remix"
  | "server"
  | "sveltekit";

const SERVERS = ["express", "fastify", "hono", "koa", "nestjs", "server"] as const;

/**
 * The frameworks each runtime serves. The plan has no framework, so design checks them against
 * detection. Bun and Deno take only apps that run a server of their own. `node` takes whatever the
 * generated Dockerfile starts with Node.js: server-rendered frameworks too, but never a static
 * site, which Caddy serves.
 */
export const JS_RUNTIME_MATRIX = {
  node: {
    frameworks: [
      ...SERVERS,
      "astro",
      "elysia",
      "next",
      "nuxt",
      "react-router",
      "redwood",
      "remix",
      "sveltekit",
    ],
  },
  bun: { frameworks: [...SERVERS, "elysia"] },
  deno: { frameworks: [...SERVERS, "fresh", "oak"] },
} as const satisfies Record<JsRuntime, { frameworks: readonly JsFramework[] }>;

/** The fields of a build the rules read; any left out is not known yet. */
export type JsBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
  jsRuntime?: JsRuntime;
  denoPermissions?: unknown;
};

/**
 * The issues with a build's JavaScript fields, at most one per field: a field on another language's
 * build or on an image OpsCrew doesn't write the Dockerfile of, and `denoPermissions` with another
 * runtime than Deno. In the `plan`, `denoPermissions` needs `jsRuntime`; in the `declared` build,
 * design fills it in once the release takes Deno, and a rule on a field not known is skipped.
 */
export function jsBuildIssues(
  build: JsBuildView,
  stage: "declared" | "plan",
): { path: JsBuildField; message: string }[] {
  const issues: { path: JsBuildField; message: string }[] = [];
  for (const field of Object.keys(JS_BUILD_FIELDS) as JsBuildField[]) {
    if (build[field] === undefined) continue;
    const message = fieldIssue(field, build, stage);
    if (message !== undefined) issues.push({ path: field, message });
  }
  return issues;
}

function fieldIssue(
  field: JsBuildField,
  build: JsBuildView,
  stage: "declared" | "plan",
): string | undefined {
  const { builder, runtime, jsRuntime } = build;
  // JsRuntimeSchema already refuses a runtime the release gate leaves out: one message is enough.
  if (
    field === "jsRuntime" &&
    jsRuntime !== undefined &&
    !ENABLED_JS_RUNTIMES.includes(jsRuntime)
  ) {
    return undefined;
  }
  if (runtime !== undefined && runtime.language !== "node") {
    return 'is only for a JavaScript or TypeScript app (app.build.runtime.language "node"); remove it';
  }
  if (builder === "own-dockerfile") {
    return 'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile';
  }
  if (builder === "railpack" || builder === "buildpacks") {
    return `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`;
  }
  if (field !== "denoPermissions" || jsRuntime === "deno") return undefined;
  if (jsRuntime !== undefined) {
    return `is only for jsRuntime "deno", not "${jsRuntime}", which has no such permissions; remove it`;
  }
  if (ENABLED_JS_RUNTIMES.includes("deno")) {
    // Design may still choose Deno for a declared app.
    return stage === "declared"
      ? undefined
      : 'needs app.build.jsRuntime "deno"; set it, or remove this field';
  }
  return 'needs app.build.jsRuntime "deno", which is not available in this release yet; remove this field, and the app builds as it does today';
}
