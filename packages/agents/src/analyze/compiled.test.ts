import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  dotnetBuiltApp,
  goBuiltApp,
  javaBuiltApp,
  repoRelativeDotnetProject,
  rustBuiltApp,
} from "./compiled";
import { runAnalyze } from "./run";

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
}

describe("analyze: compiled & JVM/CLR runtimes (088)", () => {
  it("analyzes a Java Spring Boot (Maven + Flyway) repo and builds javaBuiltApp", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "pom.xml": [
        "<project>",
        "  <properties><java.version>21</java.version></properties>",
        "  <dependencies>",
        "    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>",
        "    <dependency><groupId>org.flywaydb</groupId><artifactId>flyway-core</artifactId></dependency>",
        "  </dependencies>",
        "</project>",
      ].join("\n"),
      "src/main/java/app/App.java": "package app; public class App {}\n",
    });

    const result = await runAnalyze(deps, { ai: false });
    const { facts } = result.architecture;
    expect(facts.languages).toEqual(["java"]);
    expect(facts.appKind).toBe("api");
    expect(facts.port).toBe(8080);
    expect(result.architecture.summary).toContain("Spring Boot");
    expect(result.architecture.risks).toEqual(
      expect.arrayContaining([expect.stringContaining("`mvnw`")]),
    );

    const built = await javaBuiltApp(deps.paths.root, facts);
    expect(built).toMatchObject({
      buildTool: "maven",
      wrapper: false,
      framework: "spring-boot",
      springServer: "tomcat",
      migrations: ["flyway"],
      javaVersion: "21",
    });
  });

  it("analyzes a .NET ASP.NET Core (Kestrel + PublishAot + multi-target) repo and builds dotnetBuiltApp", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "ShopApi.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk.Web">',
        "  <PropertyGroup>",
        "    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>",
        "    <AssemblyName>Shop.Api</AssemblyName>",
        "    <PublishAot>true</PublishAot>",
        "  </PropertyGroup>",
        "</Project>",
      ].join("\n"),
      "Program.cs": "var app = WebApplication.CreateBuilder(args).Build(); app.Run();\n",
    });

    const result = await runAnalyze(deps, { ai: false });
    const { facts } = result.architecture;
    expect(facts.appKind).toBe("api");
    expect(facts.port).toBe(8080);
    expect(result.architecture.risks).toEqual(
      expect.arrayContaining([expect.stringContaining("PublishAot")]),
    );

    const built = await dotnetBuiltApp(deps.paths.root, facts);
    expect(built).toMatchObject({
      webProject: "ShopApi.csproj",
      assemblyName: "Shop.Api",
      kestrel: true,
      targetFramework: "9.0",
      multiTarget: true,
      publishAot: true,
    });
  });

  it("treats single-target <TargetFrameworks> without ';' as multiTarget: false and normalizes monorepo webProject paths (I3)", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "apps/api/src/Web/SingleApi.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk.Web">',
        "  <PropertyGroup>",
        "    <TargetFrameworks>net8.0</TargetFrameworks>",
        "  </PropertyGroup>",
        "</Project>",
      ].join("\n"),
    });

    expect(repoRelativeDotnetProject("apps/api", "apps/api/src/Web/SingleApi.csproj")).toBe(
      "apps/api/src/Web/SingleApi.csproj",
    );
    expect(repoRelativeDotnetProject("apps/api", "src/Web/SingleApi.csproj")).toBe(
      "apps/api/src/Web/SingleApi.csproj",
    );

    const built = await dotnetBuiltApp(deps.paths.root, { appDir: "apps/api" });
    expect(built).toMatchObject({
      webProject: "apps/api/src/Web/SingleApi.csproj",
      multiTarget: false,
      targetFramework: "8.0",
    });
  });

  it("analyzes a Go repo with CGO usage and builds goBuiltApp", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "go.mod": [
        "module example.com/shop",
        "",
        "go 1.25",
        "",
        "require github.com/mattn/go-sqlite3 v1.14.24",
      ].join("\n"),
      "cmd/api/main.go": "package main\nfunc main() {}\n",
    });

    const result = await runAnalyze(deps, { ai: false });
    expect(result.architecture.facts.languages).toEqual(["go"]);
    expect(result.architecture.risks).toEqual(
      expect.arrayContaining([expect.stringContaining("goCgoEnabled")]),
    );

    const built = await goBuiltApp(deps.paths.root, result.architecture.facts);
    expect(built).toMatchObject({
      hasGoMod: true,
      modulePath: "example.com/shop",
      goVersion: "1.25",
      mainPackages: ["cmd/api"],
      cgoNeeded: true,
    });
  });

  it("analyzes a Rust Axum repo without Cargo.lock and builds rustBuiltApp", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "Cargo.toml": [
        "[package]",
        'name = "shop-api"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'axum = "0.8"',
      ].join("\n"),
      "src/main.rs": "fn main() {}\n",
    });

    const result = await runAnalyze(deps, { ai: false });
    const { facts } = result.architecture;
    expect(facts.languages).toEqual(["rust"]);
    expect(facts.appKind).toBe("api");
    expect(facts.port).toBe(8080);
    expect(result.architecture.summary).toContain("Axum");
    expect(result.architecture.risks).toEqual(
      expect.arrayContaining([expect.stringContaining("Cargo.lock")]),
    );

    const built = await rustBuiltApp(deps.paths.root, facts);
    expect(built).toMatchObject({
      hasCargoToml: true,
      packageName: "shop-api",
      binaryNames: ["shop-api"],
      frameworks: ["axum"],
    });
  });
});
