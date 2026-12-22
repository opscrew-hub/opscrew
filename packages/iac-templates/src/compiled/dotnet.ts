/**
 * Feature 088 (T8804): Hardened multi-stage Dockerfile renderer for .NET / ASP.NET Core (Kestrel)
 * applications.
 *
 * - Standard ASP.NET Core: `mcr.microsoft.com/dotnet/sdk:<ver>-noble` -> digest-pinned non-root
 *   zero-shell `mcr.microsoft.com/dotnet/aspnet:<ver>-noble-chiseled` (`uid 1654`), with
 *   `DOTNET_EnableDiagnostics=0`, `DOTNET_GCHeapHardLimitPercent=0x4B` (hexadecimal for 75%!),
 *   `ASPNETCORE_ENVIRONMENT=Production`, `ASPNETCORE_HTTP_PORTS=<port>`, and
 *   `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` with `KnownNetworks` proxy guidance.
 * - Optional Native AOT (`dotnetNativeAot: true`): publishes a native binary onto
 *   `mcr.microsoft.com/dotnet/runtime-deps:<ver>-noble-chiseled` (`uid 1654`, zero shell, zero SDK).
 * - Multi-target projects (`<TargetFrameworks>`): passes `-f net<version>` during `dotnet publish`
 *   so multi-targeted projects publish cleanly without NETSDK1129.
 * - Exec-form `ENTRYPOINT` runs Kestrel/app directly as PID 1 for clean `SIGTERM` request drain.
 */
import { OpsCrewError } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { type ResolveImageDigest, tagOnlyNote } from "../docker/images";
import {
  appDirectory,
  copy,
  envLine,
  type KeptFolders,
  runAs,
  supercronic,
} from "../docker/stacks";
import { IMAGES, type PinArch } from "../pins";
import { dotnetRuntimeImage, dotnetSdkImage, dotnetVersion } from "./images";
import { DOTNET_CHISELED_USER } from "./server";

/**
 * What detection found in a .NET repository (`detectDotnetRuntime` shape, copied since
 * `@opscrew/iac-templates` does not depend on `@opscrew/detect`).
 */
export interface DotnetBuiltApp {
  projects?: readonly string[] | undefined;
  webProject?: string | undefined;
  assemblyName?: string | undefined;
  kestrel?: boolean | undefined;
  targetFramework?: string | undefined;
  /** True when the primary `.csproj` declares plural `<TargetFrameworks>` and requires `-f net<ver>`. */
  multiTarget?: boolean | undefined;
  publishAot?: boolean | undefined;
  efCore?: boolean | undefined;
}

/** The `app.build` fields {@link dotnetDockerfile} reads. */
export interface DotnetImageBuild {
  dotnetNativeAot?: boolean | undefined;
  runtime?: { language: string; version?: string | undefined } | undefined;
}

/** Options for {@link dotnetDockerfile}. */
export interface DotnetImageOptions {
  build?: DotnetImageBuild | undefined;
  app?: DotnetBuiltApp | undefined;
  /** Port Kestrel listens on inside the container (default 8080). */
  port?: number | undefined;
  /** The app's plan path, referenced in Dockerfile comments. */
  planFile: string;
  /** Architecture for supercronic when the plan has cron jobs. */
  cron?: PinArch | undefined;
  kept?: KeptFolders | undefined;
  resolveImageDigest?: ResolveImageDigest | undefined;
}

const DEFAULT_DOTNET_PORT = 8080;
const SAFE_ASSEMBLY = /^[A-Za-z0-9._-]+$/;
const SAFE_PROJECT_PATH = /^[A-Za-z0-9._/@+-]+$/;

function validateAssemblyName(raw: string): string {
  const name = raw.replace(/\.dll$/i, "").trim();
  if (!name || name.includes("..") || !SAFE_ASSEMBLY.test(name)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid .NET assembly name "${raw}".`, {
      hint: "Check <AssemblyName> or the .csproj filename; it may only use letters, digits, '.', '_' and '-'.",
    });
  }
  return name;
}

function relativeProjectPath(dir: string, webProject: string | undefined): string | undefined {
  if (webProject === undefined) return undefined;
  const cleaned = webProject.replace(/^\.\//, "");
  const rel =
    dir !== "." && cleaned.startsWith(`${dir}/`) ? cleaned.slice(dir.length + 1) : cleaned;
  if (rel.includes("..") || rel.startsWith("/") || !SAFE_PROJECT_PATH.test(rel)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid .NET project path "${webProject}".`, {
      hint: "The .csproj path must be a relative path inside the app folder.",
    });
  }
  return rel;
}

/**
 * Renders a hardened multi-stage Dockerfile for a .NET / ASP.NET Core application.
 */
export function dotnetDockerfile(facts: ProjectFacts, options: DotnetImageOptions): string {
  const app = options.app;
  const build = options.build;
  const dir = appDirectory(facts);
  const nativeAot = build?.dotnetNativeAot === true;
  const version = dotnetVersion(facts, build, app?.targetFramework);
  const port = options.port ?? facts.port ?? DEFAULT_DOTNET_PORT;
  const isHttp = app?.kestrel !== false && facts.appKind !== "worker";
  const kept = options.kept ?? {};

  const assembly = validateAssemblyName(app?.assemblyName ?? facts.name);
  const projectRel = relativeProjectPath(dir, app?.webProject);
  const projectArg = projectRel === undefined ? "" : ` ${projectRel}`;

  // Pass `-f net<version>` (using the normalized `version`, e.g. `8.0` / `9.0` / `10.0`) whenever
  // plural `<TargetFrameworks>` or a concrete `targetFramework` is known so `dotnet publish` never
  // fails with NETSDK1129 and always matches the selected SDK/runtime image version.
  const frameworkFlag =
    app?.multiTarget === true || app?.targetFramework !== undefined ? ` -f net${version}` : "";

  const sdk = dotnetSdkImage(version, nativeAot);
  const runtime = dotnetRuntimeImage(version, nativeAot);

  const tagNotes = [
    ...tagOnlyNote(sdk.image, "builder FROM line"),
    ...tagOnlyNote(runtime, "runtime FROM line"),
  ];

  const buildLines: string[] = [`FROM ${sdk.image.ref} AS build`];
  if (nativeAot) buildLines.push("ARG TARGETARCH");
  buildLines.push("WORKDIR /src");

  if (sdk.needsAotToolchain) {
    buildLines.push(
      "# Native AOT linker toolchain (build stage only; absent from the chiseled runtime image).",
      "RUN apt-get update && apt-get install -y --no-install-recommends clang zlib1g-dev && rm -rf /var/lib/apt/lists/*",
    );
  }

  buildLines.push(copy("COPY", [dir], "."));

  if (nativeAot) {
    buildLines.push(
      'RUN rid=$([ "$TARGETARCH" = "arm64" ] && echo linux-arm64 || echo linux-x64) \\',
      `  && dotnet publish${projectArg} -c Release -r "$rid"${frameworkFlag} -p:PublishAot=true -o /out`,
    );
  } else {
    buildLines.push(
      `RUN dotnet restore${projectArg} \\`,
      `  && dotnet publish${projectArg} -c Release --no-restore${frameworkFlag} -p:UseAppHost=false -o /out`,
    );
  }

  const runtimeEnv: Record<string, string> = {
    DOTNET_EnableDiagnostics: "0",
    // Hexadecimal 0x4B = 75 decimal (75% of container memory limit).
    DOTNET_GCHeapHardLimitPercent: "0x4B",
    DOTNET_ENVIRONMENT: "Production",
    ...(isHttp
      ? {
          ASPNETCORE_ENVIRONMENT: "Production",
          ASPNETCORE_HTTP_PORTS: String(port),
          ASPNETCORE_FORWARDEDHEADERS_ENABLED: "true",
        }
      : {}),
  };

  const runtimeLines: string[] = [
    `FROM ${runtime.ref} AS runtime`,
    "WORKDIR /app",
    ...supercronic(options.cron, options.planFile),
    "# DOTNET_GCHeapHardLimitPercent is hexadecimal: 0x4B = 75% of the container memory limit.",
    ...(isHttp
      ? [
          "# ASPNETCORE_FORWARDEDHEADERS_ENABLED=true trusts forwarded headers on Docker's isolated",
          "# internal network behind Caddy -> kamal-proxy --forward-headers (no public port on app);",
          "# if exposed directly, restrict ForwardedHeadersOptions.KnownNetworks in Program.cs.",
          "# Note: under read_only: true, DataProtection keys are ephemeral unless persisted to a volume or Redis/DB.",
        ]
      : []),
    envLine(runtimeEnv),
    `COPY --from=build --chown=${DOTNET_CHISELED_USER} /out ./`,
    ...runAs(DOTNET_CHISELED_USER, kept, options.planFile),
    ...(isHttp ? [`EXPOSE ${port}`] : []),
    "# Exec-form ENTRYPOINT runs directly as PID 1 so SIGTERM triggers Kestrel/host graceful drain (zero shell).",
    nativeAot ? `ENTRYPOINT ["/app/${assembly}"]` : `ENTRYPOINT ["dotnet", "/app/${assembly}.dll"]`,
  ];

  return [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew (dotnet-${nativeAot ? "aot" : "kestrel"}). You own this file: edit it freely; OpsCrew only creates it`,
    "# when it is missing.",
    ...tagNotes,
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the build stage.`]),
    "",
    ...buildLines,
    "",
    ...runtimeLines,
    "",
  ].join("\n");
}
