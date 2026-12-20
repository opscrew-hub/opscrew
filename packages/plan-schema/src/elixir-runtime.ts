/**
 * Feature 087's Elixir runtime build fields: the Elixir minor and Erlang/OTP major versions that
 * select the pinned `hexpm/elixir` builder image. The fields go into `app.build` (and
 * `opscrew/declared.yaml`), so the plan's hash covers them. A plan without them stays as it was.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";

/** The Elixir minors OpsCrew builds Mix Release images with. */
export const ELIXIR_VERSIONS = ["1.17", "1.18", "1.19"] as const;
export type ElixirVersion = (typeof ELIXIR_VERSIONS)[number];

/** The Erlang/OTP majors OpsCrew builds Mix Release images with. */
export const OTP_VERSIONS = ["26", "27", "28"] as const;
export type OtpVersion = (typeof OTP_VERSIONS)[number];

/** Compatible Erlang/OTP major versions for each supported Elixir minor version. */
export const ELIXIR_OTP_COMPAT: Readonly<Record<ElixirVersion, readonly OtpVersion[]>> = {
  "1.17": ["26", "27"],
  "1.18": ["26", "27", "28"],
  "1.19": ["26", "27", "28"],
};

/**
 * The Elixir runtime fields of `app.build`, all optional and without defaults, so a plan that
 * leaves them out stays as it was.
 */
export const ELIXIR_BUILD_FIELDS = {
  /** The Elixir minor version of the Mix Release builder image. */
  elixirVersion: z.enum(ELIXIR_VERSIONS).optional(),
  /** The Erlang/OTP major version of the Mix Release builder image. */
  otpVersion: z.enum(OTP_VERSIONS).optional(),
};

/** A field of {@link ELIXIR_BUILD_FIELDS}. */
export type ElixirBuildField = keyof typeof ELIXIR_BUILD_FIELDS;

const ELIXIR_BUILD_FIELD_NAMES = Object.keys(ELIXIR_BUILD_FIELDS) as ElixirBuildField[];

/** The fields of a build the Elixir rules inspect; any left out is not known yet. */
export type ElixirBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
} & { [K in ElixirBuildField]?: unknown };

/**
 * Cross-field issues with a build's Elixir fields, at most one per field: an Elixir field on
 * another language's build, on an image OpsCrew doesn't write the Dockerfile of, or an
 * incompatible `elixirVersion` + `otpVersion` pairing.
 */
export function elixirBuildIssues(
  build: ElixirBuildView,
): { path: ElixirBuildField; message: string }[] {
  const issues: { path: ElixirBuildField; message: string }[] = [];
  for (const field of ELIXIR_BUILD_FIELD_NAMES) {
    if (build[field] === undefined) continue;
    const message = fieldIssue(build);
    if (message !== undefined) issues.push({ path: field, message });
  }
  if (issues.length === 0 && build.elixirVersion !== undefined && build.otpVersion !== undefined) {
    const elixir = build.elixirVersion as ElixirVersion;
    const otp = build.otpVersion as OtpVersion;
    const supported = ELIXIR_OTP_COMPAT[elixir];
    if (supported !== undefined && !supported.includes(otp)) {
      issues.push({
        path: "otpVersion",
        message: `is not compatible with elixirVersion "${elixir}" (supported OTP versions: ${supported.map((v) => `"${v}"`).join(", ")}); choose a compatible otpVersion or upgrade elixirVersion`,
      });
    }
  }
  return issues;
}

function fieldIssue(build: ElixirBuildView): string | undefined {
  const { builder, runtime } = build;
  if (runtime !== undefined && runtime.language !== "elixir") {
    return 'is only for an Elixir app (app.build.runtime.language "elixir"); remove it';
  }
  if (builder === "own-dockerfile") {
    return 'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile';
  }
  if (builder === "railpack" || builder === "buildpacks") {
    return `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`;
  }
  return undefined;
}
