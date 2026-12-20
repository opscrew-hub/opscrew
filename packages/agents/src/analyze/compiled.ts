/**
 * Feature 088's compiled & JVM/CLR runtime signals as `analyze`, `design`, and `adapt` read them:
 * calls `detectCompiledRuntime`, refines facts for Java/Kotlin, Go, Rust, and .NET apps, derives
 * deterministic analysis risks (never secrets), and builds `JavaBuiltApp`, `DotnetBuiltApp`,
 * `GoBuiltApp`, and `RustBuiltApp` for `renderDockerAssets`.
 */
import { join } from "node:path";
import { exists, readTextIfExists } from "@opscrew/core";
import { type CompiledRuntimeSignals, detectCompiledRuntime } from "@opscrew/detect";
import type {
  CompiledRuntimeLanguage,
  DotnetBuiltApp,
  GoBuiltApp,
  JavaBuiltApp,
  RustBuiltApp,
} from "@opscrew/iac-templates";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { appDirOf, under } from "../design/code-changes";

/** Detection's compiled & JVM/CLR runtime signals of the app in `appDir`. */
export function compiledRuntimeSignals(
  root: string,
  appDir: string,
): Promise<CompiledRuntimeSignals> {
  return detectCompiledRuntime(root, appDir);
}

/** True when `facts` may belong to a Java, Go, Rust, or .NET project (including multi-target `.csproj` detected as `"other"`). */
export function hasCompiledLanguageFacts(
  facts: Pick<ProjectFacts, "languages" | "runtimeVersions">,
): boolean {
  return (
    facts.languages.includes("java") ||
    facts.languages.includes("go") ||
    facts.languages.includes("rust") ||
    facts.languages.includes("other") ||
    facts.runtimeVersions.dotnet !== undefined
  );
}

/**
 * Refines `facts` from `detectCompiledRuntime` signals:
 * - .NET ASP.NET Core / Kestrel projects without a detected framework get `appKind: "api"` and
 *   default port `8080`;
 * - Java/Kotlin HTTP frameworks (`spring-boot` with an embedded server, `quarkus`, `micronaut`,
 *   `ktor`) get `appKind: "api"` and default port `8080` when unset;
 * - Rust web frameworks (`axum`, `actix-web`, `poem`, `rocket`) get `appKind: "api"` and default
 *   port `8080` (`8000` for Rocket) when unset.
 */
export function withCompiledFacts(
  facts: ProjectFacts,
  signals: CompiledRuntimeSignals,
): ProjectFacts {
  let appKind = facts.appKind;
  let port = facts.port;

  const isJavaHttp =
    signals.java.framework !== undefined &&
    (signals.java.framework !== "spring-boot" || signals.java.springServer !== undefined);
  if (isJavaHttp) {
    if (appKind === "unknown") appKind = "api";
    if (port === undefined) port = 8080;
  } else if (signals.dotnet.kestrel) {
    if (appKind === "unknown") appKind = "api";
    if (port === undefined) port = 8080;
  } else if (signals.rust.frameworks.length > 0) {
    if (appKind === "unknown") appKind = "api";
    if (port === undefined) {
      port = signals.rust.frameworks.includes("rocket") ? 8000 : 8080;
    }
  }

  const dotnetVersion =
    facts.runtimeVersions.dotnet === undefined ? signals.dotnet.targetFramework : undefined;

  if (appKind === facts.appKind && port === facts.port && dotnetVersion === undefined) return facts;
  return {
    ...facts,
    appKind,
    ...(port === undefined ? {} : { port }),
    ...(dotnetVersion === undefined
      ? {}
      : { runtimeVersions: { ...facts.runtimeVersions, dotnet: dotnetVersion } }),
  };
}

/**
 * Deterministic deployment risks for Java/Kotlin, Go, Rust, and .NET repositories (shown in
 * `ARCHITECTURE.md` and `architecture.json`). Never includes secret values.
 */
export async function compiledAnalyzeRisks(
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  signals: CompiledRuntimeSignals,
): Promise<string[]> {
  const risks: string[] = [];
  const dir = appDirOf(facts as ProjectFacts);

  if (signals.java.buildTool !== undefined && !signals.java.wrapper) {
    const wrapper = signals.java.buildTool === "maven" ? "`mvnw`" : "`gradlew`";
    risks.push(
      `No ${wrapper} wrapper was found next to \`${signals.java.manifestFile ?? "the build manifest"}\`. Committing the build wrapper pins the build tool version reproducibly across local and CI builds.`,
    );
  }

  if (signals.go.hasGoMod && signals.go.cgoNeeded) {
    const why = signals.go.cgoEvidence.length > 0 ? ` (${signals.go.cgoEvidence.join(", ")})` : "";
    risks.push(
      `This Go module uses CGO${why}. When using OpsCrew's hardened Dockerfile (\`builder: generated-dockerfile\`), set \`app.build.goCgoEnabled: true\` (or \`--set build.goCgoEnabled=true\`) so the build uses glibc and \`distroless/base-debian12:nonroot\` instead of a static \`CGO_ENABLED=0\` build.`,
    );
  }

  if (signals.rust.hasCargoToml) {
    const hasCargoLock =
      (await exists(join(root, ...under(dir, "Cargo.lock").split("/")))) ||
      (dir !== "." && (await exists(join(root, "Cargo.lock"))));
    if (!hasCargoLock) {
      risks.push(
        "The Rust project has no `Cargo.lock`, so production builds are not locked to exact crate versions. Run `cargo generate-lockfile` and commit `Cargo.lock`.",
      );
    }
  }

  if (signals.dotnet.publishAot) {
    risks.push(
      "`.NET` `<PublishAot>true</PublishAot>` was detected. When using OpsCrew's hardened Dockerfile (`builder: generated-dockerfile`), set `app.build.dotnetNativeAot: true` (or `--set build.dotnetNativeAot=true`) to publish a native binary onto `runtime-deps:*-noble-chiseled`.",
    );
  }

  return risks;
}

/** Builds {@link JavaBuiltApp} from `detectCompiledRuntime` signals (undefined if not a Java/Kotlin project). */
export async function javaBuiltApp(
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  known?: CompiledRuntimeSignals,
): Promise<JavaBuiltApp | undefined> {
  const dir = appDirOf(facts as ProjectFacts);
  const signals = (known ?? (await compiledRuntimeSignals(root, dir))).java;
  if (signals.buildTool === undefined) return undefined;
  return {
    buildTool: signals.buildTool,
    wrapper: signals.wrapper,
    kotlin: signals.kotlin,
    ...(signals.framework === undefined ? {} : { framework: signals.framework }),
    ...(signals.springServer === undefined ? {} : { springServer: signals.springServer }),
    migrations: signals.migrations,
    nativeImage: signals.nativeImage,
    ...(signals.javaVersion === undefined ? {} : { javaVersion: signals.javaVersion }),
    ...(signals.manifestFile === undefined ? {} : { manifestFile: signals.manifestFile }),
  };
}

/**
 * Normalizes a `.NET` project path (`signals.dotnet.webProject`) to a POSIX repo-relative path
 * whether the caller supplied a repo-relative path (as `detectDotnetRuntime` returns) or an
 * `appDir`-relative path (monorepo `appDir !== "."`).
 */
export function repoRelativeDotnetProject(appDir: string, webProject: string): string {
  const dir =
    appDir
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "") || ".";
  const cleaned = webProject.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (dir !== "." && cleaned !== dir && !cleaned.startsWith(`${dir}/`)) {
    return under(dir, cleaned);
  }
  return cleaned;
}

/** Builds {@link DotnetBuiltApp} from `detectCompiledRuntime` signals (undefined if no `.csproj`). */
export async function dotnetBuiltApp(
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  known?: CompiledRuntimeSignals,
): Promise<DotnetBuiltApp | undefined> {
  const dir = appDirOf(facts as ProjectFacts);
  const signals = (known ?? (await compiledRuntimeSignals(root, dir))).dotnet;
  if (signals.projects.length === 0) return undefined;
  const repoWebProject =
    signals.webProject === undefined
      ? undefined
      : repoRelativeDotnetProject(dir, signals.webProject);
  let multiTarget = false;
  if (repoWebProject !== undefined) {
    const csproj = await readTextIfExists(join(root, ...repoWebProject.split("/")));
    if (csproj !== undefined) {
      // Only genuinely multi-targeted `<TargetFrameworks>net8.0;net9.0</TargetFrameworks>` needs `-f`.
      multiTarget = /<TargetFrameworks>\s*[^<]*;[^<]*<\/TargetFrameworks>/i.test(csproj);
    }
  }
  return {
    projects: signals.projects.map((p) => repoRelativeDotnetProject(dir, p)),
    ...(repoWebProject === undefined ? {} : { webProject: repoWebProject }),
    ...(signals.assemblyName === undefined ? {} : { assemblyName: signals.assemblyName }),
    kestrel: signals.kestrel,
    ...(signals.targetFramework === undefined ? {} : { targetFramework: signals.targetFramework }),
    multiTarget,
    publishAot: signals.publishAot,
    efCore: signals.efCore,
  };
}

/** Builds {@link GoBuiltApp} from `detectCompiledRuntime` signals (undefined if no `go.mod`). */
export async function goBuiltApp(
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  known?: CompiledRuntimeSignals,
): Promise<GoBuiltApp | undefined> {
  const dir = appDirOf(facts as ProjectFacts);
  const signals = (known ?? (await compiledRuntimeSignals(root, dir))).go;
  if (!signals.hasGoMod) return undefined;
  return {
    hasGoMod: signals.hasGoMod,
    ...(signals.modulePath === undefined ? {} : { modulePath: signals.modulePath }),
    ...(signals.goVersion === undefined ? {} : { goVersion: signals.goVersion }),
    mainPackages: signals.mainPackages,
    cgoNeeded: signals.cgoNeeded,
    cgoEvidence: signals.cgoEvidence,
    migrations: signals.migrations,
  };
}

/** Builds {@link RustBuiltApp} from `detectCompiledRuntime` signals (undefined if no `Cargo.toml`). */
export async function rustBuiltApp(
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  known?: CompiledRuntimeSignals,
): Promise<RustBuiltApp | undefined> {
  const dir = appDirOf(facts as ProjectFacts);
  const signals = (known ?? (await compiledRuntimeSignals(root, dir))).rust;
  if (!signals.hasCargoToml) return undefined;
  return {
    hasCargoToml: signals.hasCargoToml,
    ...(signals.packageName === undefined ? {} : { packageName: signals.packageName }),
    binaryNames: signals.binaryNames,
    workspace: signals.workspace,
    frameworks: signals.frameworks,
    migrations: signals.migrations,
    ...(signals.rustVersion === undefined ? {} : { rustVersion: signals.rustVersion }),
  };
}

/** Built-app payload for one compiled runtime language, ready to spread into `DockerAssetOptions`. */
export interface CompiledBuiltAppPayload {
  javaApp?: JavaBuiltApp;
  dotnetApp?: DotnetBuiltApp;
  goApp?: GoBuiltApp;
  rustApp?: RustBuiltApp;
}

/** Builds the appropriate `*BuiltApp` payload for `language`. */
export async function compiledBuiltAppFor(
  language: CompiledRuntimeLanguage,
  root: string,
  facts: Pick<ProjectFacts, "appDir">,
  known?: CompiledRuntimeSignals,
): Promise<CompiledBuiltAppPayload> {
  switch (language) {
    case "java": {
      const app = await javaBuiltApp(root, facts, known);
      return app === undefined ? {} : { javaApp: app };
    }
    case "dotnet": {
      const app = await dotnetBuiltApp(root, facts, known);
      return app === undefined ? {} : { dotnetApp: app };
    }
    case "go": {
      const app = await goBuiltApp(root, facts, known);
      return app === undefined ? {} : { goApp: app };
    }
    case "rust": {
      const app = await rustBuiltApp(root, facts, known);
      return app === undefined ? {} : { rustApp: app };
    }
  }
}
