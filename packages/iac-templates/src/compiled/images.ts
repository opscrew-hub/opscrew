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

function javaSet(major: string) {
  return major in JAVA_RUNTIME_IMAGES ? JAVA_RUNTIME_IMAGES[major as JavaMajor] : undefined;
}

/** Pinned or resolved JDK/Maven/Gradle/GraalVM builder image for Java `major`. */
export function javaBuilderImage(
  major: string,
  options: {
    buildTool: "maven" | "gradle" | "gradle-kts";
    wrapper: boolean;
    nativeImage: boolean;
  },
  resolve?: ResolveImageDigest,
): BaseImage {
  const set = javaSet(major);
  if (options.nativeImage) {
    return resolveImage(`ghcr.io/graalvm/native-image-community:${major}`, set?.graalvm, resolve);
  }
  if (options.wrapper) {
    return resolveImage(`eclipse-temurin:${major}-jdk-noble`, set?.jdk, resolve);
  }
  if (options.buildTool === "gradle" || options.buildTool === "gradle-kts") {
    const gradleMajor = Number(major) >= 25 ? "9" : "8";
    return resolveImage(`gradle:${gradleMajor}-jdk${major}`, set?.gradle, resolve);
  }
  return resolveImage(`maven:3.9-eclipse-temurin-${major}`, set?.maven, resolve);
}

/** Distroless JRE (or distroless glibc base for GraalVM Native Image) runtime image for Java `major`. */
export function javaRuntimeImage(
  major: string,
  nativeImage: boolean,
  resolve?: ResolveImageDigest,
): BaseImage {
  if (nativeImage) return pinnedImage(IMAGES.distrolessBase);
  const set = javaSet(major);
  const debian = Number(major) >= 25 ? "debian13" : "debian12";
  return resolveImage(`gcr.io/distroless/java${major}-${debian}:nonroot`, set?.runtime, resolve);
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

function dotnetSet(version: string) {
  return version in DOTNET_RUNTIME_IMAGES
    ? DOTNET_RUNTIME_IMAGES[version as DotnetVersion]
    : undefined;
}

/** .NET SDK builder image, indicating whether the build stage needs `clang` + `zlib1g-dev` for AOT. */
export function dotnetSdkImage(
  version: string,
  nativeAot: boolean,
  resolve?: ResolveImageDigest,
): { image: BaseImage; needsAotToolchain: boolean } {
  const set = dotnetSet(version);
  if (nativeAot && set?.sdkAot !== undefined) {
    return { image: pinnedImage(set.sdkAot), needsAotToolchain: false };
  }
  return {
    image: resolveImage(`mcr.microsoft.com/dotnet/sdk:${version}-noble`, set?.sdk, resolve),
    needsAotToolchain: nativeAot,
  };
}

/** .NET non-root chiseled runtime image (`aspnet` or `runtime-deps` for Native AOT). */
export function dotnetRuntimeImage(
  version: string,
  nativeAot: boolean,
  resolve?: ResolveImageDigest,
): BaseImage {
  const set = dotnetSet(version);
  if (nativeAot) {
    return resolveImage(
      `mcr.microsoft.com/dotnet/runtime-deps:${version}-noble-chiseled`,
      set?.runtimeDeps,
      resolve,
    );
  }
  return resolveImage(
    `mcr.microsoft.com/dotnet/aspnet:${version}-noble-chiseled`,
    set?.aspnet,
    resolve,
  );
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
