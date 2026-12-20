import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { checkCompiledRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { compiledBuiltAppFor } from "../analyze/compiled";
import { makeFacts } from "../testing";
import { makePlan } from "./__fixtures__/repo";
import { compiledRuntimeDockerfileOf, renderDockerFiles } from "./build-files";

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-compiled-image-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

function compiledPlan(
  build: Partial<AppBuild> & Pick<AppBuild, "runtime">,
  overrides: { port?: number; memoryMb?: number; drainSeconds?: number } = {},
): DeployPlan {
  const base = makePlan([]);
  return {
    ...base,
    app: {
      ...base.app,
      port: overrides.port ?? 8080,
      healthPath: "/health",
      memoryMb: overrides.memoryMb ?? 1024,
      build: {
        builder: "generated-dockerfile",
        chosen: "user",
        reason: "Hardened multi-stage compiled Dockerfile.",
        probe: "none",
        ...build,
      },
    },
    deploy: {
      ...base.deploy,
      drainSeconds: overrides.drainSeconds ?? 45,
    },
  };
}

const offlineFetch = async () => {
  throw new Error("offline");
};

describe("adapt: Java/Kotlin, .NET, Go, and Rust hardened image wiring (T8807, M2)", () => {
  it("passes javaApp and drainSeconds into renderDockerAssets for Spring Boot Maven", async () => {
    const root = await repo({
      "pom.xml": [
        "<project>",
        "  <properties><java.version>21</java.version></properties>",
        "  <dependencies>",
        "    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>",
        "  </dependencies>",
        "</project>",
      ].join("\n"),
      mvnw: "#!/bin/sh\n",
    });
    const facts: ProjectFacts = makeFacts({
      name: "shop-java",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
    });
    const plan = compiledPlan(
      { runtime: { language: "java", version: "21" }, jvmMaxRamPercentage: 80 },
      { drainSeconds: 45 },
    );

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
      dockerfile: true,
      warn: () => undefined,
      root,
    });
    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";
    const dockerignore = files.find((f) => f.path === ".dockerignore")?.content ?? "";

    expect(dockerfile).toContain("gcr.io/distroless/java21-debian12:nonroot");
    expect(dockerfile).toContain("-XX:MaxRAMPercentage=80.0");
    expect(dockerfile).toContain("SERVER_SHUTDOWN=graceful");
    expect(dockerfile).toContain("SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE=45s");
    expect(dockerfile).toContain("SERVER_FORWARD_HEADERS_STRATEGY=framework");
    expect(dockerfile).toContain("./mvnw");
    expect(dockerignore).toContain("target");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });

  it("passes dotnetApp (including multiTarget and assemblyName) into renderDockerAssets for .NET", async () => {
    const root = await repo({
      "src/Api/ShopApi.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk.Web">',
        "  <PropertyGroup>",
        "    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>",
        "    <AssemblyName>Shop.WebApi</AssemblyName>",
        "  </PropertyGroup>",
        "</Project>",
      ].join("\n"),
    });
    const facts: ProjectFacts = makeFacts({
      name: "shop-dotnet",
      languages: ["other"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { dotnet: "8.0" },
    });
    const plan = compiledPlan({ runtime: { language: "dotnet", version: "8.0" } });

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
      dockerfile: true,
      warn: () => undefined,
      root,
    });
    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";
    const dockerignore = files.find((f) => f.path === ".dockerignore")?.content ?? "";

    expect(dockerfile).toContain("mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled");
    expect(dockerfile).toContain("DOTNET_GCHeapHardLimitPercent=0x4B");
    expect(dockerfile).toContain("ASPNETCORE_ENVIRONMENT=Production");
    expect(dockerfile).toContain("-f net8.0");
    expect(dockerfile).toContain("Shop.WebApi.dll");
    expect(dockerignore).toContain("obj");
    expect(
      checkCompiledRuntimeConfig({
        language: "dotnet",
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });

  it("passes goApp (mainPackages) and plan memoryMb (GOMEMLIMIT) into renderDockerAssets for Go", async () => {
    const root = await repo({
      "go.mod": "module example.com/shop\n\ngo 1.25\n",
      "cmd/api/main.go": "package main\nfunc main() {}\n",
    });
    const facts: ProjectFacts = makeFacts({
      name: "shop-go",
      languages: ["go"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { go: "1.25" },
    });
    const plan = compiledPlan({ runtime: { language: "go", version: "1.25" } }, { memoryMb: 1024 });

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
      dockerfile: true,
      warn: () => undefined,
      root,
    });
    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";

    expect(dockerfile).toContain("gcr.io/distroless/static-debian12:nonroot");
    expect(dockerfile).toContain("GOMEMLIMIT=870MiB");
    expect(dockerfile).toContain("./cmd/api");
    expect(
      checkCompiledRuntimeConfig({
        language: "go",
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });

  it("passes rustApp (binaryNames + framework) into renderDockerAssets for Rust", async () => {
    const root = await repo({
      "Cargo.toml": [
        "[package]",
        'name = "shop-rocket"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'rocket = "0.5"',
      ].join("\n"),
      "src/main.rs": "fn main() {}\n",
    });
    const facts: ProjectFacts = makeFacts({
      name: "shop-rocket",
      languages: ["rust"],
      packageManager: "none",
      frameworks: [{ name: "rocket", path: "." }],
      appKind: "api",
      port: 8000,
      runtimeVersions: { rust: "1.98" },
    });
    const plan = compiledPlan({ runtime: { language: "rust", version: "1.98" } }, { port: 8000 });

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
      dockerfile: true,
      warn: () => undefined,
      root,
    });
    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";
    const dockerignore = files.find((f) => f.path === ".dockerignore")?.content ?? "";

    expect(dockerfile).toContain("gcr.io/distroless/cc-debian12:nonroot");
    expect(dockerfile).toContain("--bin shop-rocket");
    expect(dockerfile).toContain("ROCKET_ADDRESS=0.0.0.0");
    expect(dockerfile).toContain("ROCKET_PORT=8000");
    expect(dockerignore).toContain("target");
    expect(
      checkCompiledRuntimeConfig({
        language: "rust",
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });

  it("renders identical Dockerfiles in design (compiledRuntimeDockerfileOf) and adapt (renderDockerFiles), including monorepo .NET apps (I1, I3)", async () => {
    const root = await repo({
      "apps/api/src/Web/ShopApi.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk.Web">',
        "  <PropertyGroup>",
        "    <TargetFramework>net8.0</TargetFramework>",
        "    <AssemblyName>Shop.MonoApi</AssemblyName>",
        "  </PropertyGroup>",
        "</Project>",
      ].join("\n"),
    });
    const facts: ProjectFacts = makeFacts({
      name: "shop-mono-dotnet",
      languages: ["other"],
      packageManager: "none",
      appKind: "api",
      appDir: "apps/api",
      monorepo: true,
      port: 8080,
      runtimeVersions: { dotnet: "8.0" },
    });
    const plan = compiledPlan({ runtime: { language: "dotnet", version: "8.0" } });

    const builtApps = await compiledBuiltAppFor("dotnet", root, facts);
    const fromDesign = compiledRuntimeDockerfileOf(facts, plan, builtApps);
    const fromAdapt =
      (
        await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
          dockerfile: true,
          warn: () => undefined,
          root,
        })
      ).find((f) => f.path === "apps/api/Dockerfile")?.content ?? "";

    expect(fromDesign).toBe(fromAdapt);
    expect(fromDesign).toContain("Shop.MonoApi.dll");
    expect(fromDesign).toContain("apps/api");
  });
});
