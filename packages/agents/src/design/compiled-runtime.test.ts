import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type Architecture, type ProjectFacts, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { compiledSetFlags, designCompiledBuild } from "./compiled-runtime";
import { runDesign } from "./run";

async function setupCompiledRepo(
  facts: ProjectFacts,
  files: Record<string, string>,
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [rel, text] of Object.entries(files)) {
    const full = join(deps.paths.root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text, "utf8");
  }
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "Compiled runtime app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const SPRING_POM = [
  "<project>",
  "  <properties><java.version>21</java.version></properties>",
  "  <dependencies>",
  "    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>",
  "  </dependencies>",
  "</project>",
].join("\n");

const DOTNET_CSPROJ = [
  '<Project Sdk="Microsoft.NET.Sdk.Web">',
  "  <PropertyGroup>",
  "    <TargetFramework>net8.0</TargetFramework>",
  "    <AssemblyName>ShopApi</AssemblyName>",
  "  </PropertyGroup>",
  "</Project>",
].join("\n");

const GO_MOD = "module example.com/shop\n\ngo 1.25\n";

const RUST_CARGO = [
  "[package]",
  'name = "shop-api"',
  'version = "0.1.0"',
  'edition = "2021"',
  "",
  "[dependencies]",
  'axum = "0.8"',
].join("\n");

describe("compiledSetFlags (T8807)", () => {
  it("parses all 4 feature 088 build flags and forwards unrelated flags", () => {
    expect(
      compiledSetFlags([
        "build.jvmMaxRamPercentage=80",
        "build.javaNativeImage=true",
        "build.goCgoEnabled=false",
        "app.build.dotnetNativeAot=true",
        "other.key=1",
      ]),
    ).toEqual({
      settings: {
        jvmMaxRamPercentage: 80,
        javaNativeImage: true,
        goCgoEnabled: false,
        dotnetNativeAot: true,
      },
      rest: ["other.key=1"],
    });
  });

  it("rejects out-of-range jvmMaxRamPercentage, non-boolean toggles, and mistyped flag paths", () => {
    expect(() => compiledSetFlags(["build.jvmMaxRamPercentage=99"])).toThrow(
      /takes a number from 10 to 95/,
    );
    expect(() => compiledSetFlags(["build.goCgoEnabled=yes"])).toThrow(/takes "true" or "false"/);
    expect(() => compiledSetFlags(["goCgoEnabled=true"])).toThrow(/not how opscrew design takes/);
    expect(() => compiledSetFlags(["build.jvmFoo=1"])).toThrow(/names no compiled-runtime setting/);
  });
});

describe("design: compiled & JVM/CLR runtimes end-to-end (T8807)", () => {
  it("keeps default Go/Java/Rust/.NET plans byte-identical (SC-8801) while proposing hardened Dockerfiles", async () => {
    const facts = makeFacts({
      name: "shop-go",
      languages: ["go"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { go: "1.25" },
    });
    const deps = await setupCompiledRepo(facts, {
      "go.mod": GO_MOD,
      "main.go": "package main\nfunc main() {}\n",
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build).toMatchObject({
      builder: "buildpacks",
      chosen: "auto",
      probe: "bash",
      runtime: { language: "go", version: "1.25" },
    });
    expect(result.plan.app.build?.goCgoEnabled).toBeUndefined();
    expect(deps.reporter.lines.map((l) => l.message).join("\n")).toContain(
      "Hardened Go distroless Dockerfile available",
    );
  });

  it("opts Java Spring Boot into hardened distroless Dockerfile via --set build.jvmMaxRamPercentage=80", async () => {
    const facts = makeFacts({
      name: "shop-java",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      "src/main/resources/application.properties": "server.port=8080\n",
    });

    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.jvmMaxRamPercentage=80"],
    });
    expect(result.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      probe: "none",
      runtime: { language: "java", version: "21" },
      jvmMaxRamPercentage: 80,
    });
    expect(deps.reporter.lines.map((l) => l.message).join("\n")).toContain(
      "-XX:MaxRAMPercentage=80",
    );
    expect(result.plan.codeChanges.some((c) => c.kind === "dockerfile")).toBe(true);

    // I2: A second plain `runDesign` (without --set) preserves the generated-dockerfile opt-in
    // and jvmMaxRamPercentage byte-identically.
    const firstPlanYaml = await readFile(deps.paths.files.plan, "utf8");
    const second = await runDesign(deps, { catalog: euCatalog() });
    const secondPlanYaml = await readFile(deps.paths.files.plan, "utf8");
    expect(second.plan.app.build).toEqual(result.plan.app.build);
    expect(secondPlanYaml).toBe(firstPlanYaml);
  });

  it("allows a Java app serving HTTP on port 9999 without false-positive JMX port refusal (B1)", async () => {
    const facts = makeFacts({
      name: "shop-java-9999",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 9999,
      runtimeVersions: { java: "21" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      "opscrew/declared.yaml":
        "schemaVersion: 1\napp:\n  build:\n    builder: generated-dockerfile\n",
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.port).toBe(9999);
    expect(result.plan.app.build?.builder).toBe("generated-dockerfile");
  });

  it("finds appsettings.json next to webProject inside a monorepo appDir (I3)", async () => {
    const facts = makeFacts({
      name: "mono-dotnet",
      languages: ["other"],
      packageManager: "none",
      appKind: "api",
      appDir: "apps/api",
      monorepo: true,
      port: 8080,
      runtimeVersions: { dotnet: "8.0" },
    });
    const deps = await setupCompiledRepo(facts, {
      "apps/api/src/Web/ShopApi.csproj": DOTNET_CSPROJ,
      "apps/api/src/Web/appsettings.json": JSON.stringify({
        ASPNETCORE_ENVIRONMENT: "Development",
      }),
    });

    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(
      /ASPNETCORE_ENVIRONMENT=Development/,
    );
  });

  it("downgrades findings in unreferenced local scripts to warnings, but fails closed when referenced by Procfile", async () => {
    const facts = makeFacts({
      name: "shop-java-script",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      "run.sh":
        "#!/bin/sh\njava -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar\n",
    });

    // Unreferenced local run.sh -> warning only, plan succeeds
    const warned = await runDesign(deps, { catalog: euCatalog() });
    expect(warned.warnings.join("\n")).toContain("JDWP");

    // Referenced in Procfile -> fails closed
    await writeFile(join(deps.paths.root, "Procfile"), "web: ./run.sh\n", "utf8");
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(/JDWP/);
  });

  it("fails closed when a script is referenced only by a plan process command and when Procfile itself contains JDWP (B2)", async () => {
    // (a) Script referenced only by plan's startCommand (no Dockerfile / no Procfile) stays high
    const startCmdFacts = makeFacts({
      name: "shop-java-startcmd",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
      build: { startCommand: "./start.sh" },
    });
    const depsStart = await setupCompiledRepo(startCmdFacts, {
      "pom.xml": SPRING_POM,
      "start.sh":
        "#!/bin/sh\njava -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar\n",
    });
    await expect(runDesign(depsStart, { catalog: euCatalog() })).rejects.toThrow(/JDWP/);

    // (b) Procfile directly containing JDWP fails closed
    const procfileFacts = makeFacts({
      name: "shop-java-procfile",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
    });
    const depsProcfile = await setupCompiledRepo(procfileFacts, {
      "pom.xml": SPRING_POM,
      Procfile:
        "web: java -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar\n",
    });
    await expect(runDesign(depsProcfile, { catalog: euCatalog() })).rejects.toThrow(/JDWP/);
  });

  it("uses compiledDockerAssetOptions appPort consistently for no-web-process Java apps on port 9999 (I3)", async () => {
    const facts = makeFacts({
      name: "shop-java-noweb-9999",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 9999,
      runtimeVersions: { java: "21" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      "opscrew/declared.yaml": [
        "schemaVersion: 1",
        "app:",
        "  healthCheck:",
        "    kind: process",
        "  build:",
        "    builder: generated-dockerfile",
        "",
      ].join("\n"),
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.port).toBeUndefined();
    expect(result.plan.app.healthCheck).toEqual({ kind: "process" });
    expect(result.plan.app.build?.builder).toBe("generated-dockerfile");
  });

  it("recognizes scripts referenced by declared plan commands (workers, command healthCheck) and shell operators (;, &&, |) as high fail-closed (R3 B1, I1)", async () => {
    // Declared worker command differs from facts.build.startCommand and chains with `&&` / `;` / `|`
    for (const workerCmd of ["./start.sh;", "./start.sh&&true", "exec ./start.sh|cat"]) {
      const facts = makeFacts({
        name: "shop-java-declared-cmd",
        languages: ["java"],
        packageManager: "none",
        frameworks: [{ name: "spring-boot", path: "." }],
        appKind: "api",
        port: 8080,
        runtimeVersions: { java: "21" },
        build: { startCommand: "java -jar app.jar" },
      });
      const deps = await setupCompiledRepo(facts, {
        "pom.xml": SPRING_POM,
        "start.sh":
          "#!/bin/sh\njava -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar\n",
        "opscrew/declared.yaml": [
          "schemaVersion: 1",
          "processes:",
          "  workers:",
          "    - name: jobs",
          `      command: "${workerCmd}"`,
          "",
        ].join("\n"),
      });
      await expect(runDesign(deps, { catalog: euCatalog() }), workerCmd).rejects.toThrow(/JDWP/);
    }

    // Declared healthCheck command referencing ./start.sh also stays fail-closed
    const hcFacts = makeFacts({
      name: "shop-java-hc-cmd",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
      build: { startCommand: "java -jar app.jar" },
    });
    const depsHc = await setupCompiledRepo(hcFacts, {
      "pom.xml": SPRING_POM,
      "start.sh":
        "#!/bin/sh\njava -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar\n",
      "opscrew/declared.yaml": [
        "schemaVersion: 1",
        "app:",
        "  healthCheck:",
        "    kind: command",
        '    command: "./start.sh"',
        "",
      ].join("\n"),
    });
    await expect(runDesign(depsHc, { catalog: euCatalog() })).rejects.toThrow(/JDWP/);
  });

  it("fails closed on a Railpack Java app with a hardcoded config secret while keeping clean Railpack plans byte-identical (R3 I2)", async () => {
    const secretVal = fakeSecret("generic-password");
    const facts = makeFacts({
      name: "shop-java-railpack",
      languages: ["java"],
      packageManager: "none",
      frameworks: [{ name: "spring-boot", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      "src/main/resources/application.properties": "server.port=8080\n",
      "opscrew/declared.yaml": "schemaVersion: 1\napp:\n  build:\n    builder: railpack\n",
    });

    // Clean Railpack Java plan succeeds and stays byte-identical on re-design with no compiled fields
    const clean1 = await runDesign(deps, { catalog: euCatalog() });
    const yaml1 = await readFile(deps.paths.files.plan, "utf8");
    expect(clean1.plan.app.build).toMatchObject({
      builder: "railpack",
      chosen: "user",
      probe: "bash",
      runtime: { language: "java", version: "21" },
    });
    expect(clean1.plan.app.build?.jvmMaxRamPercentage).toBeUndefined();
    const clean2 = await runDesign(deps, { catalog: euCatalog() });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(yaml1);
    expect(clean2.plan.app.build).toEqual(clean1.plan.app.build);

    // Adding a hardcoded secret in application.properties fails closed even on Railpack (and never leaks the secret)
    await writeFile(
      join(deps.paths.root, "src/main/resources/application.properties"),
      `server.port=8080\nspring.datasource.password=${secretVal}\n`,
      "utf8",
    );
    const err = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).message).toContain("Hardcoded secret");
    expect((err as OpsCrewError).message).not.toContain(secretVal);
  });

  it("opts .NET into Native AOT chiseled Dockerfile via declared.yaml + --set build.dotnetNativeAot=true", async () => {
    const facts = makeFacts({
      name: "shop-dotnet",
      languages: ["other"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { dotnet: "8.0" },
    });
    const deps = await setupCompiledRepo(facts, {
      "ShopApi.csproj": DOTNET_CSPROJ,
      "appsettings.json": JSON.stringify({ Logging: { LogLevel: { Default: "Information" } } }),
      "opscrew/declared.yaml":
        "schemaVersion: 1\napp:\n  build:\n    builder: generated-dockerfile\n",
    });

    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.dotnetNativeAot=true"],
    });
    expect(result.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      probe: "none",
      runtime: { language: "dotnet", version: "8.0" },
      dotnetNativeAot: true,
    });
    expect(deps.reporter.lines.map((l) => l.message).join("\n")).toContain(
      "Native AOT on `runtime-deps:*-noble-chiseled`",
    );
  });

  it("opts Rust Axum into cargo-chef distroless Dockerfile via declared.yaml", async () => {
    const facts = makeFacts({
      name: "shop-rust",
      languages: ["rust"],
      packageManager: "none",
      frameworks: [{ name: "axum", path: "." }],
      appKind: "api",
      port: 8080,
      runtimeVersions: { rust: "1.98" },
    });
    const deps = await setupCompiledRepo(facts, {
      "Cargo.toml": RUST_CARGO,
      "src/main.rs": "fn main() {}\n",
      "opscrew/declared.yaml":
        "schemaVersion: 1\napp:\n  build:\n    builder: generated-dockerfile\n",
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      probe: "none",
      runtime: { language: "rust" },
    });
    expect(deps.reporter.lines.map((l) => l.message).join("\n")).toContain(
      "distroless/cc-debian12:nonroot",
    );
  });

  it("warns when Go CGO is detected on generated-dockerfile without goCgoEnabled=true", async () => {
    const facts = makeFacts({
      name: "shop-go-cgo",
      languages: ["go"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { go: "1.25" },
    });
    const deps = await setupCompiledRepo(facts, {
      "go.mod":
        "module example.com/shop\n\ngo 1.25\n\nrequire github.com/mattn/go-sqlite3 v1.14.24\n",
      "main.go": "package main\nfunc main() {}\n",
      "opscrew/declared.yaml":
        "schemaVersion: 1\napp:\n  build:\n    builder: generated-dockerfile\n",
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build?.builder).toBe("generated-dockerfile");
    expect(result.warnings.join("\n")).toContain("CGO usage was detected");
  });

  it("refuses build-time compiled flags on own-dockerfile (Constitution I) and cross-language flags", async () => {
    const facts = makeFacts({
      name: "shop-java",
      languages: ["java"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
      docker: { dockerfile: "Dockerfile" },
    });
    const deps = await setupCompiledRepo(facts, {
      "pom.xml": SPRING_POM,
      Dockerfile:
        'FROM gcr.io/distroless/java21-debian12:nonroot\nENTRYPOINT ["java", "-jar", "/app/app.jar"]\n',
    });

    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.jvmMaxRamPercentage=80"] }),
    ).rejects.toThrow(/own-dockerfile/);

    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.goCgoEnabled=true"] }),
    ).rejects.toThrow(/only for a Go app/);
  });

  it("fails closed at design time on JDWP/JMX, SDK in final stage, .NET Development env, and hardcoded config secrets", async () => {
    // 1. Own Dockerfile with JDWP + JDK in final stage
    const javaFacts = makeFacts({
      name: "shop-java",
      languages: ["java"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { java: "21" },
      docker: { dockerfile: "Dockerfile" },
    });
    const javaDeps = await setupCompiledRepo(javaFacts, {
      "pom.xml": SPRING_POM,
      Dockerfile: [
        "FROM eclipse-temurin:21-jdk",
        'ENV JAVA_TOOL_OPTIONS="-agentlib:jdwp=transport=dt_socket,server=y,address=*:5005"',
        'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
      ].join("\n"),
    });
    const javaErr = await runDesign(javaDeps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(javaErr).toBeInstanceOf(OpsCrewError);
    expect((javaErr as OpsCrewError).message).toContain("JDWP");
    expect((javaErr as OpsCrewError).message).toContain("build SDK/compiler");

    // 2. .NET appsettings.json with ASPNETCORE_ENVIRONMENT=Development & hardcoded secret
    const secretVal = fakeSecret("generic-password");
    const dotnetFacts = makeFacts({
      name: "shop-dotnet",
      languages: ["other"],
      packageManager: "none",
      appKind: "api",
      port: 8080,
      runtimeVersions: { dotnet: "8.0" },
    });
    const dotnetDeps = await setupCompiledRepo(dotnetFacts, {
      "ShopApi.csproj": DOTNET_CSPROJ,
      "appsettings.json": JSON.stringify({
        ASPNETCORE_ENVIRONMENT: "Development",
        ConnectionStrings: { DefaultConnection: `Host=db.internal;Password=${secretVal}` },
      }),
    });
    const dotnetErr = await runDesign(dotnetDeps, { catalog: euCatalog() }).catch(
      (e: unknown) => e,
    );
    expect(dotnetErr).toBeInstanceOf(OpsCrewError);
    expect((dotnetErr as OpsCrewError).message).toContain("ASPNETCORE_ENVIRONMENT=Development");
    expect((dotnetErr as OpsCrewError).message).toContain("Hardcoded secret");
    // Constitution IV: never print the secret value!
    expect((dotnetErr as OpsCrewError).message).not.toContain(secretVal);
  });

  it("refuses compiled --set flags on non-compiled apps (e.g. Node.js)", async () => {
    const nodeFacts = makeFacts({
      name: "web-node",
      languages: ["typescript"],
      packageManager: "pnpm",
      appKind: "api",
      port: 3000,
    });
    const deps = await setupCompiledRepo(nodeFacts, {
      "package.json": '{"name":"web-node","dependencies":{"express":"^5.0.0"}}\n',
    });

    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.jvmMaxRamPercentage=75"] }),
    ).rejects.toThrow(/only for a Java\/Kotlin, Go, Rust, or \.NET app/);
  });

  it("refuses compiled build settings when user explicitly chose railpack", () => {
    expect(() =>
      designCompiledBuild({
        language: "go",
        facts: makeFacts({ languages: ["go"] }),
        signals: {
          java: { wrapper: false, kotlin: false, migrations: [], nativeImage: false },
          go: {
            hasGoMod: true,
            mainPackages: ["."],
            cgoNeeded: false,
            cgoEvidence: [],
            migrations: [],
          },
          rust: {
            hasCargoToml: false,
            binaryNames: [],
            workspace: false,
            frameworks: [],
            migrations: [],
          },
          dotnet: { projects: [], kestrel: false, publishAot: false, efCore: false },
        },
        builder: "railpack",
        chosen: "user",
        memoryMb: 512,
        drainSeconds: 30,
        set: { goCgoEnabled: true },
        command: "opscrew design",
      }),
    ).toThrow(/not user-chosen "railpack"/);
  });
});
