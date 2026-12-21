import { afterEach, describe, expect, it } from "vitest";
import {
  detectCompiledRuntime,
  detectDotnetRuntime,
  detectGoRuntime,
  detectJavaRuntime,
  detectProject,
  detectRustRuntime,
} from "./index";
import { makeTree, removeTree } from "./test-helpers";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

async function tree(files: Record<string, string>) {
  const root = await makeTree(files, "compiled-runtime");
  roots.push(root);
  return root;
}

describe("detectJavaRuntime", () => {
  it("returns empty signals when no Java/Kotlin build manifest exists", async () => {
    const root = await tree({ "README.md": "hello\n" });
    expect(await detectJavaRuntime(root)).toEqual({
      wrapper: false,
      kotlin: false,
      migrations: [],
      nativeImage: false,
    });
  });

  it("detects Spring Boot with Maven, Tomcat default, Flyway, and wrapper", async () => {
    const root = await tree({
      "pom.xml": `<project>
  <properties>
    <java.version>21</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <dependency>
      <groupId>org.flywaydb</groupId>
      <artifactId>flyway-core</artifactId>
    </dependency>
  </dependencies>
</project>`,
      mvnw: "#!/bin/sh\n",
      "src/main/java/com/example/App.java": "package com.example;\nclass App {}\n",
      "src/main/resources/db/migration/V1__init.sql": "CREATE TABLE users (id INT);\n",
    });

    expect(await detectJavaRuntime(root)).toEqual({
      buildTool: "maven",
      wrapper: true,
      kotlin: false,
      framework: "spring-boot",
      springServer: "tomcat",
      migrations: ["flyway"],
      nativeImage: false,
      javaVersion: "21",
      manifestFile: "pom.xml",
    });

    const facts = await detectProject(root);
    expect(facts.frameworks.map((f) => f.name)).toContain("spring-boot");
    expect(facts.port).toBe(8080);
  });

  it("detects Spring Boot Undertow, Jetty, and WebFlux Netty embedded servers", async () => {
    const undertowRoot = await tree({
      "build.gradle.kts": `plugins {
  id("org.springframework.boot") version "3.4.0"
  kotlin("jvm") version "2.1.0"
}
java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }
dependencies {
  implementation("org.springframework.boot:spring-boot-starter-web")
  implementation("org.springframework.boot:spring-boot-starter-undertow")
  implementation("org.liquibase:liquibase-core")
}`,
      gradlew: "#!/bin/sh\n",
      "src/main/kotlin/com/example/App.kt": "package com.example\nfun main() {}\n",
    });
    expect(await detectJavaRuntime(undertowRoot)).toMatchObject({
      buildTool: "gradle-kts",
      wrapper: true,
      kotlin: true,
      framework: "spring-boot",
      springServer: "undertow",
      migrations: ["liquibase"],
      javaVersion: "21",
    });

    const jettyRoot = await tree({
      "pom.xml": `<project><dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-jetty</artifactId></dependency>
</dependencies></project>`,
    });
    expect((await detectJavaRuntime(jettyRoot)).springServer).toBe("jetty");

    const nettyRoot = await tree({
      "pom.xml": `<project><dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-webflux</artifactId></dependency>
</dependencies></project>`,
    });
    expect((await detectJavaRuntime(nettyRoot)).springServer).toBe("netty");
  });

  it("detects Quarkus, Micronaut, and Ktor frameworks and GraalVM native image", async () => {
    const quarkusRoot = await tree({
      "pom.xml": `<project>
  <properties><maven.compiler.release>21</maven.compiler.release></properties>
  <dependencies>
    <dependency><groupId>io.quarkus</groupId><artifactId>quarkus-rest</artifactId></dependency>
    <dependency><groupId>io.quarkus</groupId><artifactId>quarkus-flyway</artifactId></dependency>
  </dependencies>
</project>`,
      "src/main/resources/application.properties": "quarkus.native.enabled=true\n",
    });
    expect(await detectJavaRuntime(quarkusRoot)).toMatchObject({
      buildTool: "maven",
      framework: "quarkus",
      migrations: ["flyway"],
      nativeImage: true,
      javaVersion: "21",
    });

    const micronautRoot = await tree({
      "build.gradle": `plugins {
  id 'io.micronaut.application' version '4.4.0'
  id 'org.graalvm.buildtools.native' version '0.10.0'
}
dependencies {
  implementation 'io.micronaut:micronaut-http-server-netty'
}`,
    });
    expect(await detectJavaRuntime(micronautRoot)).toMatchObject({
      buildTool: "gradle",
      framework: "micronaut",
      nativeImage: true,
    });

    const ktorRoot = await tree({
      "build.gradle.kts": `dependencies {
  implementation("io.ktor:ktor-server-core:3.0.0")
  implementation("io.ktor:ktor-server-netty:3.0.0")
}`,
      "src/main/kotlin/Application.kt": "fun main() {}\n",
    });
    expect(await detectJavaRuntime(ktorRoot)).toMatchObject({
      buildTool: "gradle-kts",
      kotlin: true,
      framework: "ktor",
    });
    const ktorFacts = await detectProject(ktorRoot);
    expect(ktorFacts.frameworks.filter((f) => f.name === "ktor")).toHaveLength(1);
  });

  it("handles Quarkus native false positive and nested YAML positive, and reads from manifestDir", async () => {
    const disabledRoot = await tree({
      "pom.xml": `<project><dependencies>
  <dependency><groupId>io.quarkus</groupId><artifactId>quarkus-rest</artifactId></dependency>
</dependencies></project>`,
      "src/main/resources/application.properties": "quarkus.native.enabled=false\n",
    });
    expect((await detectJavaRuntime(disabledRoot)).nativeImage).toBe(false);

    const yamlRoot = await tree({
      "pom.xml": `<project><dependencies>
  <dependency><groupId>io.quarkus</groupId><artifactId>quarkus-rest</artifactId></dependency>
</dependencies></project>`,
      "src/main/resources/application.yml": "quarkus:\n  native:\n    enabled: true\n",
    });
    expect((await detectJavaRuntime(yamlRoot)).nativeImage).toBe(true);
  });

  it("does not classify non-HTTP spring-boot-starter as a server on port 8080", async () => {
    const cliRoot = await tree({
      "pom.xml": `<project><dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency>
</dependencies></project>`,
    });
    const facts = await detectProject(cliRoot);
    expect(facts.frameworks).toEqual([]);
    expect(facts.appKind).toBe("unknown");
    expect(facts.port).toBeUndefined();
  });

  it("normalizes JavaVersion.VERSION_1_8 to '8', detects jvmToolchain(21), and ignores test-scoped Flyway", async () => {
    const legacyRoot = await tree({
      "build.gradle": `java {
  sourceCompatibility = JavaVersion.VERSION_1_8
}
dependencies {
  testImplementation 'org.flywaydb:flyway-core'
}`,
    });
    expect(await detectJavaRuntime(legacyRoot)).toMatchObject({
      javaVersion: "8",
      migrations: [],
    });

    const kotlinRoot = await tree({
      "build.gradle.kts": `kotlin {
  jvmToolchain(21)
}`,
    });
    expect((await detectJavaRuntime(kotlinRoot)).javaVersion).toBe("21");

    const groovyStringRoot = await tree({
      "build.gradle": `java {
  sourceCompatibility = '1.8'
}`,
    });
    expect((await detectJavaRuntime(groovyStringRoot)).javaVersion).toBe("8");
  });
});

describe("detectGoRuntime", () => {
  it("detects a pure-Go module with main package and no CGO needs", async () => {
    const root = await tree({
      "go.mod": "module example.com/api\n\ngo 1.24.1\n\nrequire github.com/go-chi/chi/v5 v5.2.0\n",
      "cmd/server/main.go":
        'package main\n\nimport "net/http"\n\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n',
    });
    expect(await detectGoRuntime(root)).toEqual({
      hasGoMod: true,
      modulePath: "example.com/api",
      goVersion: "1.24.1",
      mainPackages: ["cmd/server"],
      cgoNeeded: false,
      cgoEvidence: [],
      migrations: [],
    });
  });

  it('detects CGO needs from import "C", #cgo directives, and CGO-dependent libraries', async () => {
    const cgoImportRoot = await tree({
      "go.mod": "module example.com/cgoapp\n\ngo 1.23\n",
      "main.go": 'package main\n\n// #cgo LDFLAGS: -lm\nimport "C"\n\nfunc main() {}\n',
    });
    const cgoImport = await detectGoRuntime(cgoImportRoot);
    expect(cgoImport.cgoNeeded).toBe(true);
    expect(cgoImport.cgoEvidence).toContain('import "C" in main.go');
    expect(cgoImport.mainPackages).toEqual(["."]);

    const sqliteRoot = await tree({
      "go.mod":
        "module example.com/sqliteapp\n\ngo 1.24\n\nrequire github.com/mattn/go-sqlite3 v1.14.24\n",
      "main.go": "package main\n\nfunc main() {}\n",
    });
    const sqlite = await detectGoRuntime(sqliteRoot);
    expect(sqlite.cgoNeeded).toBe(true);
    expect(sqlite.cgoEvidence).toContain("go.mod: github.com/mattn/go-sqlite3");
  });

  it('ignores import "C" in comments and test files', async () => {
    const root = await tree({
      "go.mod": "module example.com/pure\n\ngo 1.24\n",
      "main.go": 'package main\n// import "C"\nfunc main() {}\n',
      "main_test.go": 'package main\nimport "C"\n',
    });
    const signals = await detectGoRuntime(root);
    expect(signals.cgoNeeded).toBe(false);
    expect(signals.cgoEvidence).toEqual([]);
  });

  it("detects CGO needs from indirect go.mod requires and gorm.io/driver/sqlite", async () => {
    const indirectRoot = await tree({
      "go.mod": [
        "module example.com/indirectcgo",
        "",
        "go 1.24",
        "",
        "require (",
        "\tgorm.io/driver/sqlite v1.5.7",
        "\tgithub.com/mattn/go-sqlite3 v1.14.24 // indirect",
        ")",
        "",
      ].join("\n"),
      "main.go": "package main\nfunc main() {}\n",
    });
    const signals = await detectGoRuntime(indirectRoot);
    expect(signals.cgoNeeded).toBe(true);
    expect(signals.cgoEvidence).toEqual([
      "go.mod: github.com/mattn/go-sqlite3",
      "go.mod: gorm.io/driver/sqlite",
    ]);

    const imagickRoot = await tree({
      "go.mod":
        "module example.com/img\n\ngo 1.24\n\nrequire gopkg.in/gographics/imagick.v3 v3.7.0\n",
      "main.go": "package main\nfunc main() {}\n",
    });
    const imagick = await detectGoRuntime(imagickRoot);
    expect(imagick.cgoNeeded).toBe(true);
    expect(imagick.cgoEvidence).toEqual(["go.mod: gopkg.in/gographics/imagick"]);
  });
});

describe("detectRustRuntime", () => {
  it("detects Axum, SQLx migrations, binary name, and toolchain version", async () => {
    const root = await tree({
      "Cargo.toml": `[package]
name = "shop-api"
version = "0.1.0"
edition = "2021"
rust-version = "1.84"

[dependencies]
axum = "0.8"
tokio = { version = "1", features = ["full"] }
sqlx = { version = "0.8", features = ["postgres", "migrate"] }
`,
      "src/main.rs": "fn main() {}\n",
      "migrations/20260101000000_init.sql": "CREATE TABLE items (id INT);\n",
    });
    expect(await detectRustRuntime(root)).toEqual({
      hasCargoToml: true,
      packageName: "shop-api",
      binaryNames: ["shop-api"],
      workspace: false,
      frameworks: ["axum"],
      migrations: ["sqlx"],
      rustVersion: "1.84",
    });

    const facts = await detectProject(root);
    expect(facts.frameworks.map((f) => f.name)).toContain("axum");
    expect(facts.port).toBe(8080);
  });

  it("detects Actix-web, Rocket, Diesel, and workspace members", async () => {
    const actixRoot = await tree({
      "Cargo.toml": `[package]
name = "web"
version = "0.1.0"

[[bin]]
name = "server"
path = "src/server.rs"

[dependencies]
actix-web = "4"
diesel = { version = "2", features = ["postgres"] }
`,
      "diesel.toml": '[migrations_directory]\ndir = "migrations"\n',
      "migrations/2026-01-01-000000_init/up.sql": "CREATE TABLE t (id INT);\n",
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\n',
    });
    expect(await detectRustRuntime(actixRoot)).toEqual({
      hasCargoToml: true,
      packageName: "web",
      binaryNames: ["server"],
      workspace: false,
      frameworks: ["actix-web"],
      migrations: ["diesel"],
      rustVersion: "1.85.0",
    });

    const rocketWorkspace = await tree({
      "Cargo.toml": `[workspace]
members = ["crates/api"]
`,
      "crates/api/Cargo.toml": `[package]
name = "rocket-api"
version = "0.1.0"

[dependencies]
rocket = "0.5"
`,
      "crates/api/src/main.rs": "fn main() {}\n",
    });
    expect(await detectRustRuntime(rocketWorkspace)).toMatchObject({
      hasCargoToml: true,
      workspace: true,
      frameworks: ["rocket"],
      binaryNames: ["rocket-api"],
    });
  });

  it("ignores dev-only Cargo web framework dependencies", async () => {
    const devOnlyRoot = await tree({
      "Cargo.toml": `[package]
name = "cli-tool"
version = "0.1.0"

[dev-dependencies]
axum = "0.8"
`,
      "src/main.rs": "fn main() {}\n",
    });
    expect((await detectRustRuntime(devOnlyRoot)).frameworks).toEqual([]);
  });
});

describe("detectDotnetRuntime", () => {
  it("detects ASP.NET Core / Kestrel, PublishAot, EF Core, and TargetFramework", async () => {
    const root = await tree({
      "src/Shop.Api/Shop.Api.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web">
  <PropertyGroup>
    <TargetFramework>net9.0</TargetFramework>
    <PublishAot>true</PublishAot>
    <AssemblyName>ShopApi</AssemblyName>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.EntityFrameworkCore" Version="9.0.0" />
    <PackageReference Include="Npgsql.EntityFrameworkCore.PostgreSQL" Version="9.0.0" />
  </ItemGroup>
</Project>`,
      "src/Shop.Api/Program.cs": "var builder = WebApplication.CreateSlimBuilder(args);\n",
      "tests/Shop.Api.Tests/Shop.Api.Tests.csproj": `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>
  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /></ItemGroup>
</Project>`,
    });
    expect(await detectDotnetRuntime(root)).toEqual({
      projects: ["src/Shop.Api/Shop.Api.csproj"],
      webProject: "src/Shop.Api/Shop.Api.csproj",
      assemblyName: "ShopApi",
      kestrel: true,
      targetFramework: "9.0",
      publishAot: true,
      efCore: true,
    });
  });

  it("detects PublishAot from Directory.Build.props and non-AOT defaults", async () => {
    const root = await tree({
      "Api.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web">
  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
</Project>`,
      "Directory.Build.props": `<Project>
  <PropertyGroup><PublishAot>true</PublishAot></PropertyGroup>
</Project>`,
    });
    expect(await detectDotnetRuntime(root)).toEqual({
      projects: ["Api.csproj"],
      webProject: "Api.csproj",
      assemblyName: "Api",
      kestrel: true,
      targetFramework: "8.0",
      publishAot: true,
      efCore: false,
    });
  });

  it("reads plural TargetFrameworks and lets project-level PublishAot=false override Directory.Build.props", async () => {
    const root = await tree({
      "Api.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web">
  <PropertyGroup>
    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>
    <PublishAot>false</PublishAot>
  </PropertyGroup>
</Project>`,
      "Directory.Build.props": `<Project>
  <PropertyGroup><PublishAot>true</PublishAot></PropertyGroup>
</Project>`,
    });
    expect(await detectDotnetRuntime(root)).toEqual({
      projects: ["Api.csproj"],
      webProject: "Api.csproj",
      assemblyName: "Api",
      kestrel: true,
      targetFramework: "9.0",
      publishAot: false,
      efCore: false,
    });
  });
});

describe("detectCompiledRuntime", () => {
  it("aggregates all four compiled runtime signals for an app directory", async () => {
    const root = await tree({
      "apps/api/go.mod": "module example.com/subapi\n\ngo 1.24\n",
      "apps/api/main.go": "package main\nfunc main() {}\n",
    });
    const compiled = await detectCompiledRuntime(root, "apps/api");
    expect(compiled.go.hasGoMod).toBe(true);
    expect(compiled.go.modulePath).toBe("example.com/subapi");
    expect(compiled.java.buildTool).toBeUndefined();
    expect(compiled.rust.hasCargoToml).toBe(false);
    expect(compiled.dotnet.projects).toEqual([]);
  });
});
