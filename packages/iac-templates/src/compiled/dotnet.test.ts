import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderDockerAssets } from "../docker";
import { IMAGES, TOOLS } from "../pins";
import { dotnetDockerfile } from "./dotnet";

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "Orders.Api",
    languages: ["other"],
    packageManager: "none",
    frameworks: [{ name: "aspnet-core", version: "9.0", path: "." }],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { dotnet: "9.0" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 8080,
    ...overrides,
  };
}

describe("dotnetDockerfile (T8804)", () => {
  it("renders a hardened .NET Kestrel chiseled non-root multi-stage Dockerfile", () => {
    const out = dotnetDockerfile(facts(), {
      app: {
        webProject: "Orders.Api.csproj",
        assemblyName: "Orders.Api",
        kestrel: true,
        targetFramework: "9.0",
      },
      port: 8080,
      planFile: "opscrew/plan.yaml",
    });

    expect(out).toContain(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    expect(out).toContain(`FROM ${IMAGES.dotnet9Sdk.ref} AS build`);
    expect(out).toContain(`FROM ${IMAGES.dotnet9Aspnet.ref} AS runtime`);
    expect(out).toContain(
      "dotnet publish Orders.Api.csproj -c Release --no-restore -f net9.0 -p:UseAppHost=false -o /out",
    );
    expect(out).toContain("DOTNET_EnableDiagnostics=0");
    // Hexadecimal 0x4B = 75% (never decimal 75!)
    expect(out).toContain("DOTNET_GCHeapHardLimitPercent=0x4B");
    expect(out).toContain("ASPNETCORE_ENVIRONMENT=Production");
    expect(out).not.toContain("Development");
    expect(out).toContain("ASPNETCORE_HTTP_PORTS=8080");
    expect(out).toContain("ASPNETCORE_FORWARDEDHEADERS_ENABLED=true");
    expect(out).toContain("internal network");
    expect(out).toContain("KnownNetworks");
    expect(out).toContain("DataProtection");
    expect(out).toContain("COPY --from=build --chown=1654:1654 /out ./");
    expect(out).toContain("USER 1654:1654");
    expect(out).toContain("EXPOSE 8080");
    expect(out).toContain('ENTRYPOINT ["dotnet", "/app/Orders.Api.dll"]');
  });

  it("passes -f net<version> when plural <TargetFrameworks> (multiTarget) is detected (Wave 1 review)", () => {
    const out = dotnetDockerfile(facts({ runtimeVersions: { dotnet: "8.0" } }), {
      app: {
        webProject: "src/Web/Web.csproj",
        assemblyName: "Web",
        kestrel: true,
        targetFramework: "8.0",
        multiTarget: true,
      },
      port: 8080,
      planFile: "opscrew/plan.yaml",
    });
    expect(out).toContain(`FROM ${IMAGES.dotnet8Sdk.ref} AS build`);
    expect(out).toContain(`FROM ${IMAGES.dotnet8Aspnet.ref} AS runtime`);
    expect(out).toContain("dotnet publish src/Web/Web.csproj -c Release --no-restore -f net8.0");
  });

  it("normalizes net-prefixed targetFramework without doubling 'net' and honors plan runtime version (B1)", () => {
    const prefixed = dotnetDockerfile(facts({ runtimeVersions: { dotnet: "8.0" } }), {
      app: {
        webProject: "App.csproj",
        assemblyName: "App",
        kestrel: true,
        targetFramework: "net8.0",
        multiTarget: true,
      },
      planFile: "opscrew/plan.yaml",
    });
    expect(prefixed).toContain("-f net8.0");
    expect(prefixed).not.toContain("netnet8.0");

    const planOverride = dotnetDockerfile(facts({ runtimeVersions: { dotnet: "8.0" } }), {
      build: { runtime: { language: "dotnet", version: "10.0" } },
      app: {
        webProject: "App.csproj",
        assemblyName: "App",
        kestrel: true,
        targetFramework: "net8.0",
        multiTarget: true,
      },
      planFile: "opscrew/plan.yaml",
    });
    expect(planOverride).toContain(`FROM ${IMAGES.dotnet10Sdk.ref} AS build`);
    expect(planOverride).toContain(`FROM ${IMAGES.dotnet10Aspnet.ref} AS runtime`);
    expect(planOverride).toContain("-f net10.0");
    expect(planOverride).not.toContain("-f net8.0");
  });

  it("refuses unsupported .NET versions with an actionable upgrade or own-dockerfile error (B5)", () => {
    for (const unsupported of ["6.0", "7.0", "net6.0"]) {
      expect(
        () =>
          dotnetDockerfile(facts({ runtimeVersions: { dotnet: unsupported } }), {
            app: { targetFramework: unsupported },
            planFile: "opscrew/plan.yaml",
          }),
        unsupported,
      ).toThrow(/8\.0, 9\.0, 10\.0/);
    }
  });

  it("renders Native AOT onto runtime-deps:*-noble-chiseled (10.0 uses pinned sdkAot; 8.0 installs clang)", () => {
    const aot10 = dotnetDockerfile(facts({ runtimeVersions: { dotnet: "10.0" } }), {
      build: { dotnetNativeAot: true },
      app: {
        webProject: "App.csproj",
        assemblyName: "App",
        kestrel: true,
        targetFramework: "10.0",
        publishAot: true,
      },
      port: 8080,
      planFile: "opscrew/plan.yaml",
    });
    expect(aot10).toContain("# Generated by OpsCrew (dotnet-aot).");
    expect(aot10).toContain(`FROM ${IMAGES.dotnet10SdkAot.ref} AS build`);
    expect(aot10).toContain(`FROM ${IMAGES.dotnet10RuntimeDeps.ref} AS runtime`);
    expect(aot10).not.toContain("apt-get");
    expect(aot10).toContain("-p:PublishAot=true");
    expect(aot10).toContain('ENTRYPOINT ["/app/App"]');
    expect(aot10).toContain("USER 1654:1654");

    const aot8 = dotnetDockerfile(facts({ runtimeVersions: { dotnet: "8.0" } }), {
      build: { dotnetNativeAot: true },
      app: {
        webProject: "App.csproj",
        assemblyName: "App",
        kestrel: true,
        targetFramework: "8.0",
        publishAot: true,
      },
      port: 8080,
      planFile: "opscrew/plan.yaml",
    });
    expect(aot8).toContain(`FROM ${IMAGES.dotnet8Sdk.ref} AS build`);
    expect(aot8).toContain("apt-get install -y --no-install-recommends clang zlib1g-dev");
    expect(aot8).toContain(`FROM ${IMAGES.dotnet8RuntimeDeps.ref} AS runtime`);
    expect(aot8).toContain('ENTRYPOINT ["/app/App"]');
  });

  it("omits ASPNETCORE HTTP settings and EXPOSE for non-Kestrel workers", () => {
    const out = dotnetDockerfile(facts({ appKind: "worker" }), {
      app: { assemblyName: "Worker", kestrel: false, targetFramework: "8.0" },
      planFile: "opscrew/plan.yaml",
    });
    expect(out).not.toContain("ASPNETCORE_HTTP_PORTS");
    expect(out).not.toContain("ASPNETCORE_FORWARDEDHEADERS_ENABLED");
    expect(out).not.toContain("EXPOSE ");
    expect(out).toContain("DOTNET_GCHeapHardLimitPercent=0x4B");
    expect(out).toContain("DOTNET_EnableDiagnostics=0");
  });

  it("supports monorepo appDir, supercronic, kept folders, and renderDockerAssets dispatch", () => {
    const mono = facts({ appDir: "backend" });
    const files = renderDockerAssets(mono, {
      appPort: 8080,
      healthPath: "/health",
      dotnetApp: {
        webProject: "backend/Orders.Api.csproj",
        assemblyName: "Orders.Api",
        kestrel: true,
        targetFramework: "10.0",
      },
      supercronic: "arm64",
      sqliteFolder: "/app/data",
    });
    expect(files.map((f) => f.path)).toEqual([
      "backend/Dockerfile",
      ".dockerignore",
      ".env.example",
    ]);
    expect(files[0]?.content).toContain("dotnet publish Orders.Api.csproj");
    expect(files[0]?.content).toContain(TOOLS.supercronic.sha256.arm64);
    expect(files[0]?.content).toContain("WORKDIR /app/data");
    expect(files[1]?.content).toContain("**/bin");
    expect(files[1]?.content).toContain("**/obj");
  });

  it("rejects unsafe assembly names and project paths", () => {
    expect(() =>
      dotnetDockerfile(facts(), {
        app: { assemblyName: "../evil;rm -rf /" },
        planFile: "opscrew/plan.yaml",
      }),
    ).toThrow(/Invalid \.NET assembly name/);
    expect(() =>
      dotnetDockerfile(facts(), {
        app: { webProject: "../../outside.csproj" },
        planFile: "opscrew/plan.yaml",
      }),
    ).toThrow(/Invalid \.NET project path/);
  });
});
