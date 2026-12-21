import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { checkCompiledRuntimeConfig } from "./config";

describe("checkCompiledRuntimeConfig — JVM JDWP & JMX (T8806)", () => {
  it("flags -agentlib:jdwp and -Xrunjdwp in final-stage ENV, ENTRYPOINT, CMD, scripts, and env", () => {
    const dockerfile = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_TOOL_OPTIONS="-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005"',
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");

    const findings = checkCompiledRuntimeConfig({
      language: "java",
      files: [{ path: "Dockerfile", content: dockerfile }],
    });
    expect(findings.map((f) => f.ruleId)).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);
    expect(findings[0]?.severity).toBe("high");
    expect(findings[0]?.line).toBe(2);

    const xrun = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENTRYPOINT ["java", "-Xrunjdwp:transport=dt_socket,server=y,address=5005", "-jar", "/app/app.jar"]',
    ].join("\n");
    const xrunFindings = checkCompiledRuntimeConfig({
      language: "java",
      files: [{ path: "Dockerfile", content: xrun }],
    });
    expect(xrunFindings.map((f) => f.ruleId)).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);

    const scriptFindings = checkCompiledRuntimeConfig({
      language: "java",
      files: [
        {
          path: "scripts/start.sh",
          content: [
            "#!/bin/sh",
            "# java -agentlib:jdwp=transport=dt_socket,address=5005 -jar app.jar",
            "exec java -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar /app/app.jar",
          ].join("\n"),
        },
      ],
    });
    expect(scriptFindings.map((f) => f.ruleId)).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);
    expect(scriptFindings[0]?.line).toBe(3);

    const envFindings = checkCompiledRuntimeConfig({
      language: "java",
      files: [],
      env: { JAVA_OPTS: "-agentlib:jdwp=transport=dt_socket,server=y,address=*:5005" },
    });
    expect(envFindings.map((f) => f.ruleId)).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);
  });

  it("flags EXPOSE 5005 for Java Dockerfiles, but does not false-positive on Go/Rust", () => {
    const javaDf = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      "EXPOSE 8080 5005",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        files: [{ path: "Dockerfile", content: javaDf }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);

    const goDf = [
      "FROM gcr.io/distroless/static-debian12:nonroot",
      "EXPOSE 5005",
      'ENTRYPOINT ["/app/app"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "go",
        files: [{ path: "Dockerfile", content: goDf }],
      }),
    ).toEqual([]);
  });

  it("flags remote, unauthenticated, or unencrypted JMX and exposed JMX ports", () => {
    const insecureJmx = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_TOOL_OPTIONS="-Dcom.sun.management.jmxremote.port=9010 -Dcom.sun.management.jmxremote.authenticate=false -Dcom.sun.management.jmxremote.ssl=false"',
      "EXPOSE 8080 9010",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    const findings = checkCompiledRuntimeConfig({
      language: "java",
      files: [{ path: "Dockerfile", content: insecureJmx }],
    });
    expect(findings.every((f) => f.ruleId === "compiled-runtime/jvm-jmx-exposed")).toBe(true);
    expect(findings.length).toBeGreaterThanOrEqual(2);
    expect(findings.some((f) => f.title.includes("authentication or SSL"))).toBe(true);
    expect(findings.some((f) => f.title.includes("port 9010"))).toBe(true);

    // Custom JMX port exposed via EXPOSE
    const customPort = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENTRYPOINT ["java", "-Dcom.sun.management.jmxremote.port=12345", "-jar", "/app/app.jar"]',
      "EXPOSE 12345",
    ].join("\n");
    const customFindings = checkCompiledRuntimeConfig({
      language: "java",
      files: [{ path: "Dockerfile", content: customPort }],
    });
    expect(
      customFindings.filter((f) => f.ruleId === "compiled-runtime/jvm-jmx-exposed"),
    ).toHaveLength(2);

    // Bare -Dcom.sun.management.jmxremote
    const bareJmx = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_OPTS="-Dcom.sun.management.jmxremote"',
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        files: [{ path: "Dockerfile", content: bareJmx }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/jvm-jmx-exposed"]);
  });

  it("allows local-only JMX without remote port or disabled auth/SSL, and ignores builder-only flags", () => {
    const localOnly = [
      "FROM maven:3.9-eclipse-temurin-21 AS build",
      'ENV MAVEN_OPTS="-agentlib:jdwp=transport=dt_socket,server=y,address=5005 -Dcom.sun.management.jmxremote.authenticate=false"',
      "RUN mvn package",
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75.0 -Dcom.sun.management.jmxremote.local.only=true"',
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        files: [{ path: "Dockerfile", content: localOnly }],
      }),
    ).toEqual([]);
  });

  it("excludes appPort from canonical JDWP/JMX port heuristics while keeping explicit jmxremote.port authoritative (B1)", () => {
    const webOn9999 = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      "EXPOSE 9999",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        appPort: 9999,
        files: [{ path: "Dockerfile", content: webOn9999 }],
      }),
    ).toEqual([]);

    const webOn5005 = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      "EXPOSE 5005",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        appPort: 5005,
        files: [{ path: "Dockerfile", content: webOn5005 }],
      }),
    ).toEqual([]);

    // Explicit jmxremote.port=9999 remains authoritative even if appPort is 9999
    const explicitJmxOn9999 = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_TOOL_OPTIONS="-Dcom.sun.management.jmxremote.port=9999"',
      "EXPOSE 9999",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    const explicitFindings = checkCompiledRuntimeConfig({
      language: "java",
      appPort: 9999,
      files: [{ path: "Dockerfile", content: explicitJmxOn9999 }],
    });
    expect(
      explicitFindings.filter((f) => f.ruleId === "compiled-runtime/jvm-jmx-exposed"),
    ).toHaveLength(2);
  });

  it("downgrades jvm-jmx-exposed (including EXPOSE of the configured JMX port) to medium when both authenticate=true and ssl=true are explicitly set", () => {
    const authSslJmx = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'ENV JAVA_TOOL_OPTIONS="-Dcom.sun.management.jmxremote -Dcom.sun.management.jmxremote.port=9010 -Dcom.sun.management.jmxremote.authenticate=true -Dcom.sun.management.jmxremote.ssl=true"',
      "EXPOSE 9010",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    const findings = checkCompiledRuntimeConfig({
      language: "java",
      files: [{ path: "Dockerfile", content: authSslJmx }],
    });
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.ruleId === "compiled-runtime/jvm-jmx-exposed")).toBe(true);
    expect(findings.every((f) => f.severity === "medium")).toBe(true);
  });

  it("checks EXPOSE across finalChain, clears inherited parent CMD on child ENTRYPOINT, and keeps same-stage CMD before ENTRYPOINT (B1)", () => {
    // Inherited EXPOSE 5005 in ancestor stage of finalChain IS caught
    const inheritedExpose = [
      "FROM gcr.io/distroless/java21-debian12:nonroot AS base",
      "EXPOSE 5005",
      "FROM base AS runtime",
      "EXPOSE 8080",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        files: [{ path: "Dockerfile", content: inheritedExpose }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);

    // Overridden CMD from ancestor stage in finalChain does NOT false-positive
    const overriddenCmd = [
      "FROM gcr.io/distroless/java21-debian12:nonroot AS base",
      'CMD ["java", "-agentlib:jdwp=transport=dt_socket,server=y,address=5005", "-jar", "/app/app.jar"]',
      "FROM base AS runtime",
      'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        files: [{ path: "Dockerfile", content: overriddenCmd }],
      }),
    ).toEqual([]);

    // Same-stage CMD before ENTRYPOINT IS still active and caught (B1)
    const sameStageCmdBeforeEntrypoint = [
      "FROM gcr.io/distroless/java21-debian12:nonroot",
      'CMD ["-agentlib:jdwp=transport=dt_socket,server=y,address=*:5005", "-jar", "/app/app.jar"]',
      'ENTRYPOINT ["java"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "java",
        files: [{ path: "Dockerfile", content: sameStageCmdBeforeEntrypoint }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/jvm-jdwp-enabled"]);
  });

  it("scans Procfile process lines for JDWP, JMX, and .NET Development env (B2)", () => {
    const findings = checkCompiledRuntimeConfig({
      files: [
        {
          path: "Procfile",
          content: [
            "# comment with -agentlib:jdwp ignored",
            "web: java -agentlib:jdwp=transport=dt_socket,server=y,address=*:5005 -jar app.jar",
            "worker: ASPNETCORE_ENVIRONMENT=Development dotnet Worker.dll",
          ].join("\n"),
        },
      ],
    });
    expect(findings.map((f) => f.ruleId).sort()).toEqual([
      "compiled-runtime/dotnet-development-env",
      "compiled-runtime/jvm-jdwp-enabled",
    ]);
    expect(findings.every((f) => f.severity === "high")).toBe(true);
  });
});

describe("checkCompiledRuntimeConfig — .NET Development environment (T8806)", () => {
  it("flags ASPNETCORE_ENVIRONMENT=Development and DOTNET_ENVIRONMENT=Development in Dockerfile, scripts, env, and appsettings.json", () => {
    const df1 = [
      "FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled",
      "ENV ASPNETCORE_ENVIRONMENT=Development",
      'ENTRYPOINT ["dotnet", "App.dll"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "dotnet",
        files: [{ path: "Dockerfile", content: df1 }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/dotnet-development-env"]);

    const df2 = [
      "FROM mcr.microsoft.com/dotnet/aspnet:9.0-noble-chiseled",
      "ENV DOTNET_ENVIRONMENT Development",
      'ENTRYPOINT ["dotnet", "App.dll"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "dotnet",
        files: [{ path: "Dockerfile", content: df2 }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/dotnet-development-env"]);

    const dfCmd = [
      "FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled",
      'ENTRYPOINT ["dotnet", "App.dll", "--environment", "Development"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        language: "dotnet",
        files: [{ path: "Dockerfile", content: dfCmd }],
      }).map((f) => f.ruleId),
    ).toEqual(["compiled-runtime/dotnet-development-env"]);

    const scriptFindings = checkCompiledRuntimeConfig({
      language: "dotnet",
      files: [
        {
          path: "entrypoint.sh",
          content:
            "# export ASPNETCORE_ENVIRONMENT=Development\nexport DOTNET_ENVIRONMENT=Development\ndotnet App.dll\n",
        },
      ],
    });
    expect(scriptFindings.map((f) => f.ruleId)).toEqual([
      "compiled-runtime/dotnet-development-env",
    ]);
    expect(scriptFindings[0]?.line).toBe(2);

    const envFindings = checkCompiledRuntimeConfig({
      language: "dotnet",
      files: [],
      env: { ASPNETCORE_ENVIRONMENT: "development" },
    });
    expect(envFindings.map((f) => f.ruleId)).toEqual(["compiled-runtime/dotnet-development-env"]);

    const settingsFindings = checkCompiledRuntimeConfig({
      language: "dotnet",
      files: [
        {
          path: "appsettings.json",
          content: JSON.stringify({ ASPNETCORE_ENVIRONMENT: "Development" }, null, 2),
        },
      ],
    });
    expect(settingsFindings.map((f) => f.ruleId)).toEqual([
      "compiled-runtime/dotnet-development-env",
    ]);
  });

  it("allows Production env, builder-only Development env, overridden ancestor env, and appsettings.Development.json", () => {
    const safeDf = [
      "FROM mcr.microsoft.com/dotnet/sdk:8.0-noble AS build",
      "ENV DOTNET_ENVIRONMENT=Development",
      "RUN dotnet publish -c Release -o /out",
      "FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled AS base",
      "ENV ASPNETCORE_ENVIRONMENT=Development",
      "FROM base AS runtime",
      "ENV ASPNETCORE_ENVIRONMENT=Production",
      'ENTRYPOINT ["dotnet", "App.dll"]',
    ].join("\n");

    expect(
      checkCompiledRuntimeConfig({
        language: "dotnet",
        files: [
          { path: "Dockerfile", content: safeDf },
          {
            path: "appsettings.Development.json",
            content: JSON.stringify({ ASPNETCORE_ENVIRONMENT: "Development" }),
          },
          {
            path: "appsettings.json",
            content: JSON.stringify({ Logging: { LogLevel: { Default: "Information" } } }),
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("checkCompiledRuntimeConfig — SDKs & compilers in final stage (T8806)", () => {
  it.each([
    [
      "JDK (eclipse-temurin:21-jdk)",
      'FROM eclipse-temurin:21-jdk\nENTRYPOINT ["java", "-jar", "/app.jar"]',
    ],
    [
      "JDK (eclipse-temurin:21 default)",
      'FROM eclipse-temurin:21\nENTRYPOINT ["java", "-jar", "/app.jar"]',
    ],
    ["JDK (openjdk:21-slim)", 'FROM openjdk:21-slim\nENTRYPOINT ["java", "-jar", "/app.jar"]'],
    ["Maven", 'FROM maven:3.9-eclipse-temurin-21\nCMD ["mvn", "spring-boot:run"]'],
    ["Gradle", 'FROM gradle:8.10-jdk21\nCMD ["gradle", "bootRun"]'],
    ["GraalVM", 'FROM ghcr.io/graalvm/native-image-community:21\nENTRYPOINT ["/app/app"]'],
    ["Go", 'FROM golang:1.25-alpine\nENTRYPOINT ["/app/app"]'],
    ["Rust", 'FROM rust:1.85-slim\nENTRYPOINT ["/app/app"]'],
    [
      "cargo-chef",
      'FROM lukemathwalker/cargo-chef:0.1.78-rust-1.85-slim-bookworm\nENTRYPOINT ["/app/app"]',
    ],
    [".NET SDK", 'FROM mcr.microsoft.com/dotnet/sdk:8.0-noble\nENTRYPOINT ["dotnet", "App.dll"]'],
  ])("flags %s as the final stage base image", (_label, dockerfile) => {
    const findings = checkCompiledRuntimeConfig({
      files: [{ path: "Dockerfile", content: dockerfile }],
    });
    expect(findings.map((f) => f.ruleId)).toEqual(["compiled-runtime/sdk-in-final-stage"]);
    expect(findings[0]?.severity).toBe("high");
    expect(findings[0]?.line).toBe(1);
  });

  it("flags an SDK ancestor inherited into the final stage via FROM <alias>", () => {
    const chained = [
      "FROM golang:1.25-alpine AS base",
      "WORKDIR /app",
      "FROM base AS runtime",
      'ENTRYPOINT ["/app/app"]',
    ].join("\n");
    const findings = checkCompiledRuntimeConfig({
      language: "go",
      files: [{ path: "docker/prod", kind: "dockerfile", content: chained }],
    });
    expect(findings.map((f) => f.ruleId)).toEqual(["compiled-runtime/sdk-in-final-stage"]);
    expect(findings[0]?.file).toBe("docker/prod");
    expect(findings[0]?.line).toBe(1);
  });

  it("flags installing compilers/SDKs via RUN in the final stage (including Alpine/RHEL/Temurin/Corretto/Microsoft JDKs) and avoids URL/substring false positives (I4)", () => {
    for (const runLine of [
      "RUN apt-get update && apt-get install -y openjdk-21-jdk maven",
      "RUN apt-get install -y openjdk-17-jdk-headless",
      "RUN apk add --no-cache openjdk21",
      "RUN apk add --no-cache openjdk21-jdk",
      "RUN apt-get install -y temurin-21-jdk",
      "RUN dnf install -y java-21-amazon-corretto-devel",
      "RUN apt-get install -y msopenjdk-21",
      "RUN apk add --no-cache go",
      "RUN apt-get install -y golang-1.22-go",
      "RUN apk add --no-cache dotnet8-sdk",
      "RUN apt-get install -y dotnet-sdk-8.0=8.0.400",
      'RUN ["apt-get", "install", "-y", "maven"]',
      'RUN ["sh", "-c", "apt-get install -y gradle"]',
      "RUN curl https://sh.rustup.rs -sSf | sh -s -- -y",
    ]) {
      const df = ["FROM debian:bookworm-slim", runLine, 'ENTRYPOINT ["/app/app"]'].join("\n");
      expect(
        checkCompiledRuntimeConfig({
          files: [{ path: "Dockerfile", content: df }],
        }).map((f) => f.ruleId),
        runLine,
      ).toEqual(["compiled-runtime/sdk-in-final-stage"]);
    }

    // False-positive prevention: maven URL in chained curl, golang-github-* package, and JRE-only apk
    const cleanRuns = [
      "FROM debian:bookworm-slim",
      "RUN apt-get update && apt-get install -y curl ca-certificates && curl -fsSL https://repo.maven.apache.org/maven2/foo.jar -o /app/foo.jar",
      "RUN apt-get install -y golang-github-prometheus-common",
      "RUN apk add --no-cache openjdk21-jre",
      'ENTRYPOINT ["/app/app"]',
    ].join("\n");
    expect(
      checkCompiledRuntimeConfig({
        files: [{ path: "Dockerfile", content: cleanRuns }],
      }),
    ).toEqual([]);
  });

  it.each([
    [
      "Java Maven -> distroless JRE",
      [
        "FROM maven:3.9-eclipse-temurin-21 AS build",
        "RUN mvn package -DskipTests",
        "FROM gcr.io/distroless/java21-debian12:nonroot",
        "COPY --from=build /app/target/app.jar /app/app.jar",
        'ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "/app/app.jar"]',
      ].join("\n"),
    ],
    [
      "Java Gradle -> Temurin JRE",
      [
        "FROM gradle:8-jdk21 AS build",
        "RUN gradle bootJar",
        "FROM eclipse-temurin:21-jre-alpine",
        "COPY --from=build /app/build/libs/app.jar /app/app.jar",
        'ENTRYPOINT ["java", "-jar", "/app/app.jar"]',
      ].join("\n"),
    ],
    [
      "Go -> distroless static",
      [
        "FROM golang:1.25-alpine AS build",
        "RUN CGO_ENABLED=0 go build -o /out/app .",
        "FROM gcr.io/distroless/static-debian12:nonroot",
        "COPY --from=build /out/app /app/app",
        'ENTRYPOINT ["/app/app"]',
      ].join("\n"),
    ],
    [
      "Rust cargo-chef -> distroless cc",
      [
        "FROM lukemathwalker/cargo-chef:0.1.78-rust-1.85-slim-bookworm AS chef",
        "FROM chef AS planner",
        "RUN cargo chef prepare --recipe-path recipe.json",
        "FROM chef AS builder",
        "RUN cargo build --release",
        "FROM gcr.io/distroless/cc-debian12:nonroot",
        "COPY --from=builder /app/target/release/app /app/app",
        'ENTRYPOINT ["/app/app"]',
      ].join("\n"),
    ],
    [
      ".NET SDK -> aspnet chiseled",
      [
        "FROM mcr.microsoft.com/dotnet/sdk:8.0-noble AS build",
        "RUN apt-get update && apt-get install -y clang zlib1g-dev",
        "RUN dotnet publish -c Release -o /out",
        "FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled",
        "COPY --from=build /out /app",
        'ENTRYPOINT ["dotnet", "/app/App.dll"]',
      ].join("\n"),
    ],
    [
      ".NET SDK -> runtime-deps chiseled (Native AOT)",
      [
        "FROM mcr.microsoft.com/dotnet/sdk:9.0-noble-aot AS build",
        "RUN dotnet publish -c Release -o /out",
        "FROM mcr.microsoft.com/dotnet/runtime-deps:9.0-noble-chiseled",
        "COPY --from=build /out /app",
        'ENTRYPOINT ["/app/App"]',
      ].join("\n"),
    ],
  ])("passes clean multi-stage %s with zero findings", (_label, dockerfile) => {
    expect(
      checkCompiledRuntimeConfig({
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });
});

describe("checkCompiledRuntimeConfig — hardcoded secrets in JVM & .NET configs (FR-8804, Constitution IV)", () => {
  it("flags hardcoded secrets in application.properties, application.yml, and appsettings.json without ever printing the secret value", () => {
    const dbPass = fakeSecret("generic-password");
    const jwtKey = fakeSecret("generic-password");
    const csPass = fakeSecret("generic-password");

    const findings = checkCompiledRuntimeConfig({
      files: [
        {
          path: "src/main/resources/application.properties",
          content: [
            "server.port=8080",
            "spring.datasource.username=app",
            `spring.datasource.password=${dbPass}`,
            `app.jwt.secret=\${JWT_SECRET:${jwtKey}}`,
            "app.jwt.token.expiration=3600",
          ].join("\n"),
        },
        {
          path: "src/main/resources/application-prod.yml",
          content: ["spring:", "  data:", "    redis:", `      password: "${dbPass}"`].join("\n"),
        },
        {
          path: "appsettings.json",
          content: [
            "{",
            "  // JSONC comment supported by ASP.NET Core",
            '  "ConnectionStrings": {',
            `    "DefaultConnection": "Host=db.internal;Database=app;Username=app;Password=${csPass}"`,
            "  },",
            '  "Jwt": {',
            `    "SigningKey": "${jwtKey}",`,
            '    "Issuer": "https://api.example.com"',
            "  }",
            "}",
          ].join("\n"),
        },
      ],
    });

    expect(findings.every((f) => f.ruleId === "compiled-runtime/config-hardcoded-secret")).toBe(
      true,
    );
    expect(findings).toHaveLength(5);
    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(dbPass);
    expect(serialized).not.toContain(jwtKey);
    expect(serialized).not.toContain(csPass);
  });

  it("ignores env placeholders, dev/test configs, and non-secret metadata keys", () => {
    const secretVal = fakeSecret("generic-password");
    const findings = checkCompiledRuntimeConfig({
      files: [
        {
          path: "src/main/resources/application.properties",
          content: [
            `spring.datasource.password=\${DB_PASSWORD}`,
            `spring.mail.password=\${MAIL_PASSWORD:}`,
            "spring.security.password-encoder=bcrypt",
            "app.auth.token.header=Authorization",
            "app.auth.token.ttl=3600",
          ].join("\n"),
        },
        {
          path: "src/main/resources/application-dev.properties",
          content: `spring.datasource.password=${secretVal}\n`,
        },
        {
          path: "src/test/resources/application.properties",
          content: `spring.datasource.password=${secretVal}\n`,
        },
        {
          path: "appsettings.Development.json",
          content: JSON.stringify({
            ConnectionStrings: { DefaultConnection: `Host=localhost;Password=${secretVal}` },
          }),
        },
        {
          path: "appsettings.json",
          content: JSON.stringify({
            ConnectionStrings: { DefaultConnection: "" },
            Auth: { TokenExpirationMinutes: "60", SigningKey: `\${SIGNING_KEY}` },
          }),
        },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("handles multi-doc Spring application.yml (skipping dev/test profiles, scanning prod), jdbc: URLs, numeric scalars, trailing-comma JSONC, and emits medium on unparseable configs (B2)", () => {
    const prodPass = fakeSecret("generic-password");
    const devPass = fakeSecret("generic-password");

    const multiDocYaml = [
      "server:",
      "  port: 8080",
      "---",
      "spring:",
      "  config:",
      "    activate:",
      "      on-profile: dev",
      "  datasource:",
      `    password: "${devPass}"`,
      "---",
      "spring:",
      "  profiles: test",
      "  datasource:",
      `    password: "${devPass}"`,
      "---",
      "spring:",
      "  config:",
      "    activate:",
      "      on-profile: prod",
      "  datasource:",
      `    url: "jdbc:mysql://app:${prodPass}@db.internal:3306/shop"`,
      "  mail:",
      "    password: 987654321",
    ].join("\n");

    const trailingCommaJsonc = [
      "{",
      "  // ASP.NET Core JSONC allows trailing commas",
      '  "ConnectionStrings": {',
      `    "DefaultConnection": "Host=db.internal;Password=${prodPass}",`,
      "  },",
      '  "Security": {',
      '    "PinCode": "ignored-non-secret",',
      '    "ApiKey": 123456789,',
      '    "Note": "value with ,} inside string",',
      "  },",
      "}",
    ].join("\n");

    const findings = checkCompiledRuntimeConfig({
      files: [
        { path: "src/main/resources/application.yml", content: multiDocYaml },
        { path: "appsettings.json", content: trailingCommaJsonc },
      ],
    });
    expect(findings.every((f) => f.ruleId === "compiled-runtime/config-hardcoded-secret")).toBe(
      true,
    );
    expect(findings).toHaveLength(4);
    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(prodPass);
    expect(serialized).not.toContain(devPass);

    // Unparseable production YAML & JSON emit medium config-unparseable (never fail open silently)
    const badConfigs = checkCompiledRuntimeConfig({
      files: [
        { path: "src/main/resources/application.yml", content: "spring:\n  broken: [unclosed\n" },
        { path: "appsettings.json", content: '{ "Broken": true' },
      ],
    });
    expect(badConfigs).toHaveLength(2);
    expect(badConfigs.every((f) => f.ruleId === "compiled-runtime/config-unparseable")).toBe(true);
    expect(badConfigs.every((f) => f.severity === "medium")).toBe(true);

    // UTF-8 BOM-prefixed appsettings.json is stripped before parsing (I2)
    const bomSecret = fakeSecret("generic-password");
    const bomFindings = checkCompiledRuntimeConfig({
      files: [
        {
          path: "appsettings.json",
          content: `\uFEFF{\n  "Jwt": { "SigningKey": "${bomSecret}" }\n}\n`,
        },
      ],
    });
    expect(bomFindings.map((f) => f.ruleId)).toEqual(["compiled-runtime/config-hardcoded-secret"]);
    expect(bomFindings[0]?.severity).toBe("high");
    expect(JSON.stringify(bomFindings)).not.toContain(bomSecret);
  });
});
