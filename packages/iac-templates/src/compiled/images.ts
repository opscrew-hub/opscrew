/**
 * Base image resolution for feature 088's compiled & JVM/CLR hardened multi-stage Dockerfiles:
 * Java/Kotlin (Temurin/Maven/Gradle/GraalVM -> distroless Java/base), .NET (SDK/AOT -> noble
 * chiseled), Go (golang Alpine/Bookworm -> distroless static/base), and Rust (`cargo-chef` ->
 * distroless cc). Uses OpsCrew's multi-arch digest pins when the requested version matches, else
 * asks `resolveImageDigest` and falls back to a tag-only note.
 */
import { OpsCrewError } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import type { BaseImage, ResolveImageDigest } from "../docker/images";
import {
  DOTNET_RUNTIME_IMAGES,
  type DotnetVersion,
  IMAGES,
  type ImagePin,
  JAVA_RUNTIME_IMAGES,
  type JavaMajor,
  RUNTIME_DEFAULTS,
} from "../pins";

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Default Java LTS major for hardened distroless JRE images (`gcr.io/distroless/java21-debian12:nonroot`). */
export const JAVA_DEFAULT_MAJOR: JavaMajor = "21";

/** Pinned cargo-chef release embedded in `IMAGES.cargoChef`. */
export const CARGO_CHEF_VERSION = "0.1.78";

/**
 * Resolves `tag` against an optional OpsCrew pin, else `resolve`, else tag-only.
 */
function resolveImage(
  tag: string,
  pin: ImagePin | undefined,
  resolve?: ResolveImageDigest,
): BaseImage {
  if (pin?.ref.startsWith(`${tag}@`)) {
    return { ref: pin.ref, tag, tagOnly: false };
  }
  const digest = resolve?.(tag);
  if (digest === undefined) return { ref: tag, tag, tagOnly: true };
  if (!DIGEST.test(digest)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The registry lookup returned "${digest}" as the digest of ${tag}, which is not a sha256 digest.`,
      { hint: "Run the command again; if it keeps failing, report it to OpsCrew." },
    );
  }
  return { ref: `${tag}@${digest}`, tag, tagOnly: false };
}

function pinnedImage(pin: ImagePin): BaseImage {
  const tag = pin.ref.split("@")[0] ?? pin.ref;
  return { ref: pin.ref, tag, tagOnly: false };
}

type BuildWithRuntime = {
  runtime?: { language: string; version?: string | undefined } | undefined;
};

function plannedVersion(
  build: BuildWithRuntime | undefined,
  language: "java" | "dotnet" | "go" | "rust",
): string | undefined {
  return build?.runtime?.language === language ? build.runtime.version : undefined;
}

function parseJavaMajor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const legacy = /^1[_.](\d+)/.exec(raw.trim());
  if (legacy?.[1]) return legacy[1];
  return /^(\d+)/.exec(raw.trim())?.[1];
}

/** Java major version: plan `runtime.version`, else detected `app.javaVersion`, else `facts`, else 21. */
export function javaMajor(
  facts: ProjectFacts,
  build: BuildWithRuntime | undefined,
  declaredVersion?: string,
): string {
  return (
    parseJavaMajor(plannedVersion(build, "java")) ??
    parseJavaMajor(declaredVersion) ??
    parseJavaMajor(facts.runtimeVersions.java) ??
    JAVA_DEFAULT_MAJOR
  );
}

const SUPPORTED_JAVA_MAJORS = Object.keys(JAVA_RUNTIME_IMAGES) as JavaMajor[];
const SUPPORTED_DOTNET_VERSIONS = Object.keys(DOTNET_RUNTIME_IMAGES) as DotnetVersion[];

function requireJavaSet(major: string) {
  if (!(major in JAVA_RUNTIME_IMAGES)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew's hardened Java/Kotlin Dockerfile supports Java LTS ${SUPPORTED_JAVA_MAJORS.join(", ")} (got Java ${major}).`,
      {
        hint: `Upgrade to Java ${SUPPORTED_JAVA_MAJORS.join(", ")}, or set app.build.builder to "own-dockerfile" with your own Dockerfile.`,
      },
    );
  }
  return JAVA_RUNTIME_IMAGES[major as JavaMajor];
}

/** Pinned JDK/Maven/Gradle/GraalVM builder image for supported Java LTS `major` (17, 21, 25). */
export function javaBuilderImage(
  major: string,
  options: {
    buildTool: "maven" | "gradle" | "gradle-kts";
    wrapper: boolean;
    nativeImage: boolean;
  },
): BaseImage {
  const set = requireJavaSet(major);
  if (options.nativeImage) {
    if (set.graalvm === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew's GraalVM Native Image Dockerfile supports Java 21 and 25 (got Java ${major}).`,
        {
          hint: 'Set app.build.runtime.version to "21" or "25", disable app.build.javaNativeImage, or set app.build.builder to "own-dockerfile".',
        },
      );
    }
    return pinnedImage(set.graalvm);
  }
  if (options.wrapper) return pinnedImage(set.jdk);
  if (options.buildTool === "gradle" || options.buildTool === "gradle-kts") {
    return pinnedImage(set.gradle);
  }
  return pinnedImage(set.maven);
}

/** Distroless JRE (or distroless glibc base for GraalVM Native Image) runtime image for Java LTS `major`. */
export function javaRuntimeImage(major: string, nativeImage: boolean): BaseImage {
  const set = requireJavaSet(major);
  if (nativeImage) return pinnedImage(IMAGES.distrolessBase);
  return pinnedImage(set.runtime);
}

function parseMajorMinor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return /(\d+\.\d+)/.exec(raw.trim())?.[1];
}

/** .NET `major.minor` version: plan `runtime.version`, else `targetFramework`, else `facts`, else default. */
export function dotnetVersion(
  facts: ProjectFacts,
  build: BuildWithRuntime | undefined,
  targetFramework?: string,
): string {
  return (
    parseMajorMinor(plannedVersion(build, "dotnet")) ??
    parseMajorMinor(targetFramework) ??
    parseMajorMinor(facts.runtimeVersions.dotnet) ??
    RUNTIME_DEFAULTS.dotnet
  );
}

function requireDotnetSet(version: string) {
  if (!(version in DOTNET_RUNTIME_IMAGES)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew's hardened .NET chiseled Dockerfile supports .NET ${SUPPORTED_DOTNET_VERSIONS.join(", ")} (got .NET ${version}).`,
      {
        hint: `Upgrade to .NET ${SUPPORTED_DOTNET_VERSIONS.join(", ")}, or set app.build.builder to "own-dockerfile" with your own Dockerfile.`,
      },
    );
  }
  return DOTNET_RUNTIME_IMAGES[version as DotnetVersion];
}

/** .NET SDK builder image, indicating whether the build stage needs `clang` + `zlib1g-dev` for AOT. */
export function dotnetSdkImage(
  version: string,
  nativeAot: boolean,
): { image: BaseImage; needsAotToolchain: boolean } {
  const set = requireDotnetSet(version);
  if (nativeAot && set.sdkAot !== undefined) {
    return { image: pinnedImage(set.sdkAot), needsAotToolchain: false };
  }
  return {
    image: pinnedImage(set.sdk),
    needsAotToolchain: nativeAot,
  };
}

/** .NET non-root chiseled runtime image (`aspnet` or `runtime-deps` for Native AOT). */
export function dotnetRuntimeImage(version: string, nativeAot: boolean): BaseImage {
  const set = requireDotnetSet(version);
  return pinnedImage(nativeAot ? set.runtimeDeps : set.aspnet);
}

/** Go `major.minor` version: plan `runtime.version`, else `go.mod` version, else `facts`, else default. */
export function goMinor(
  facts: ProjectFacts,
  build: BuildWithRuntime | undefined,
  declaredVersion?: string,
): string {
  return (
    parseMajorMinor(plannedVersion(build, "go")) ??
    parseMajorMinor(declaredVersion) ??
    parseMajorMinor(facts.runtimeVersions.go) ??
    RUNTIME_DEFAULTS.go
  );
}

/** Go builder image: Alpine for static `CGO_ENABLED=0`, Debian 12 bookworm for glibc `CGO_ENABLED=1`. */
export function goBuilderImage(
  minor: string,
  cgoEnabled: boolean,
  resolve?: ResolveImageDigest,
): BaseImage {
  return cgoEnabled
    ? resolveImage(`golang:${minor}-bookworm`, IMAGES.golangDebian, resolve)
    : resolveImage(`golang:${minor}-alpine`, IMAGES.golangAlpine, resolve);
}

/** Go distroless runtime image: `static-debian12:nonroot` for static builds, `base-debian12:nonroot` for CGO. */
export function goRuntimeImage(cgoEnabled: boolean): BaseImage {
  return pinnedImage(cgoEnabled ? IMAGES.distrolessBase : IMAGES.distrolessStatic);
}

/** Rust `major.minor` version: plan `runtime.version`, else detected version, else `facts`, else default. */
export function rustMinor(
  facts: ProjectFacts,
  build: BuildWithRuntime | undefined,
  declaredVersion?: string,
): string {
  return (
    parseMajorMinor(plannedVersion(build, "rust")) ??
    parseMajorMinor(declaredVersion) ??
    parseMajorMinor(facts.runtimeVersions.rust) ??
    RUNTIME_DEFAULTS.rust
  );
}

/** `cargo-chef` Debian 12 bookworm builder image for Rust `minor`. */
export function rustChefImage(minor: string, resolve?: ResolveImageDigest): BaseImage {
  return resolveImage(
    `lukemathwalker/cargo-chef:${CARGO_CHEF_VERSION}-rust-${minor}-slim-bookworm`,
    IMAGES.cargoChef,
    resolve,
  );
}

/** Rust zero-shell distroless runtime image (`gcr.io/distroless/cc-debian12:nonroot`). */
export function rustRuntimeImage(): BaseImage {
  return pinnedImage(IMAGES.distrolessCc);
}
