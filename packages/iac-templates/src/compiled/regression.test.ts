// Feature 088, SC-8801: Java/Kotlin, Go, Rust, and .NET apps using Railpack, Buildpacks, or their
// own Dockerfile render byte for byte as they did before feature 088. The snapshot holds the
// SHA-256 of each file feature 088's wiring reaches (the image's build context, the runtime's
// Compose files, a Portainer stack, the edge's sites and the deploy steps, where kamal-proxy's
// flags live), captured before any compiled-runtime hardening was wired, so any change that
// accidentally alters Railpack/Buildpacks/own-dockerfile output fails here and names the file.
// Each file is hashed with its pins written as placeholders (`<pin:IMAGES.caddy>`), so a pin
// refresh changes no hash.
import { createHash } from "node:crypto";
import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  type RuntimeLanguage,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { designProbe, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderDockerAssets } from "../docker";
import { withPinPlaceholders } from "../pin-snapshots";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import type { RenderedFile } from "../types";

function facts(overrides: Partial<ProjectFacts>): ProjectFacts {
  return {
    name: "shop",
    languages: ["go"],
    packageManager: "none",
    frameworks: [],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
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

const SPRING = facts({
  languages: ["java"],
  frameworks: [{ name: "spring-boot", version: "3.4.0", path: "." }],
  runtimeVersions: { java: "21" },
  services: [{ kind: "postgres", evidence: ["pom.xml: postgresql"] }],
});
const GO_API = facts({
  languages: ["go"],
  runtimeVersions: { go: "1.26" },
  services: [{ kind: "postgres", evidence: ["go.mod: pgx"] }],
});
const RUST_AXUM = facts({
  languages: ["rust"],
  frameworks: [{ name: "axum", version: "0.8.0", path: "." }],
  runtimeVersions: { rust: "1.98" },
  services: [{ kind: "postgres", evidence: ["Cargo.toml: sqlx"] }],
});
const DOTNET_KESTREL = facts({
  languages: ["other"],
  frameworks: [{ name: "aspnet-core", version: "10.0", path: "." }],
  runtimeVersions: { dotnet: "10.0" },
  services: [{ kind: "postgres", evidence: ["App.csproj: Npgsql"] }],
});

interface Case {
  facts: ProjectFacts;
  language: Extract<RuntimeLanguage, "java" | "go" | "rust" | "dotnet">;
  version: string;
  builder: Exclude<AppBuild["builder"], "generated-dockerfile">;
  releaseCommand?: string;
  workers?: Record<string, unknown>[];
  cron?: Record<string, unknown>[];
  deploy?: Record<string, unknown>;
  memoryMb?: number;
  where?: "hetzner" | "own" | "portainer";
}

const CASES: Record<string, Case> = {
  "Java Spring Boot, Railpack": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "railpack",
  },
  "Java Spring Boot, Railpack, rolling": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "railpack",
    deploy: { strategy: "rolling", drainSeconds: 45 },
    memoryMb: 1024,
  },
  "Java Spring Boot, Buildpacks": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "buildpacks",
  },
  "Java Spring Boot, own Dockerfile": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "own-dockerfile",
  },
  "Java Spring Boot, Railpack, own server": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "railpack",
    where: "own",
  },
  "Java Spring Boot, Railpack, Portainer": {
    facts: SPRING,
    language: "java",
    version: "21",
    builder: "railpack",
    where: "portainer",
  },
  "Go API, Railpack": {
    facts: GO_API,
    language: "go",
    version: "1.26",
    builder: "railpack",
    memoryMb: 512,
  },
  "Go API, Buildpacks": {
    facts: GO_API,
    language: "go",
    version: "1.26",
    builder: "buildpacks",
  },
  "Go API, own Dockerfile": {
    facts: GO_API,
    language: "go",
    version: "1.26",
    builder: "own-dockerfile",
  },
  "Rust Axum, Railpack": {
    facts: RUST_AXUM,
    language: "rust",
    version: "1.98",
    builder: "railpack",
    cron: [{ name: "cleanup", schedule: "0 3 * * *", command: "/app/app cleanup" }],
  },
  "Rust Axum, own Dockerfile": {
    facts: RUST_AXUM,
    language: "rust",
    version: "1.98",
    builder: "own-dockerfile",
  },
  ".NET Kestrel, Railpack": {
    facts: DOTNET_KESTREL,
    language: "dotnet",
    version: "10.0",
    builder: "railpack",
  },
  ".NET Kestrel, Buildpacks": {
    facts: DOTNET_KESTREL,
    language: "dotnet",
    version: "10.0",
    builder: "buildpacks",
  },
  ".NET Kestrel, own Dockerfile": {
    facts: DOTNET_KESTREL,
    language: "dotnet",
    version: "10.0",
    builder: "own-dockerfile",
  },
};

function planOf(c: Case): DeployPlan {
  const base =
    c.where === "portainer"
      ? portainerTestPlan()
      : testPlan(c.where === "own" ? { provider: "own" } : {});
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 8080,
      healthPath: "/health",
      ...(c.releaseCommand === undefined ? {} : { releaseCommand: c.releaseCommand }),
      ...(c.memoryMb === undefined ? {} : { memoryMb: c.memoryMb }),
      build: {
        builder: c.builder,
        chosen: "auto",
        reason: "SC-8801 regression",
        runtime: { language: c.language, version: c.version },
        probe: designProbe(c.builder, c.language),
      },
    },
    ...(c.deploy === undefined ? {} : { deploy: c.deploy }),
    processes: { workers: c.workers ?? [], cron: c.cron ?? [] },
  });
}

const CTX = testContext({ cloudflare: testCloudflareAccount() });

function reached(path: string): boolean {
  return (
    path === "Dockerfile" ||
    path === ".dockerignore" ||
    path === ".env.example" ||
    (path.startsWith("opscrew/runtime/") && path !== "opscrew/runtime/edge/compose.yaml") ||
    path.startsWith("opscrew/deploy-steps/")
  );
}

function rendered(c: Case): RenderedFile[] {
  const plan = planOf(c);
  return [
    ...renderDeployment(plan, CTX),
    ...renderDockerAssets(c.facts, {
      appPort: plan.app.port ?? 8080,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: false,
    }),
  ].filter((file) => reached(file.path));
}

function digests(files: RenderedFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    expect(out, `${file.path} is rendered twice`).not.toHaveProperty(file.path);
    const hash = createHash("sha256").update(withPinPlaceholders(file.content)).digest("hex");
    out[file.path] = file.mode === undefined ? hash : `${hash} ${file.mode.toString(8)}`;
  }
  return out;
}

describe("Compiled/JVM apps on Railpack, Buildpacks or own Dockerfile render byte-identically (SC-8801)", () => {
  it("have no compiled build hardening fields in their plans", () => {
    for (const c of Object.values(CASES)) {
      const build = planOf(c).app.build ?? {};
      expect(build).not.toHaveProperty("jvmMaxRamPercentage");
      expect(build).not.toHaveProperty("javaNativeImage");
      expect(build).not.toHaveProperty("goCgoEnabled");
      expect(build).not.toHaveProperty("dotnetNativeAot");
    }
  });

  it.each(Object.entries(CASES))("%s", (_name, c) => {
    const files = rendered(c);
    expect(files.some((file) => file.path.endsWith("compose.yaml"))).toBe(true);
    expect(files.some((file) => file.path === "Dockerfile")).toBe(false);
    expect(digests(files)).toMatchSnapshot();
  });

  it("render the same files on every run", () => {
    for (const c of Object.values(CASES)) expect(rendered(c)).toEqual(rendered(c));
  });

  it("never lets goApp/javaApp/dotnetApp/rustApp override an explicit Node or Railpack plan (B4, SC-8801)", () => {
    const nodeFacts = facts({
      languages: ["typescript"],
      packageManager: "npm",
      frameworks: [{ name: "express", version: "5.0.0", path: "." }],
      build: { startCommand: "node server.js" },
      runtimeVersions: { node: "24" },
      port: 3000,
    });
    const nodePlan = DeployPlanSchema.parse({
      ...testPlan(),
      app: {
        ...testPlan().app,
        port: 3000,
        healthPath: "/health",
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "SC-8801 explicit Node plan",
          runtime: { language: "node", version: "24" },
          probe: designProbe("generated-dockerfile", "node"),
        },
      },
    });
    const plainNode = renderDockerAssets(nodeFacts, {
      appPort: 3000,
      healthPath: "/health",
      app: nodePlan.app,
    });
    const nodeWithGoApp = renderDockerAssets(nodeFacts, {
      appPort: 3000,
      healthPath: "/health",
      app: nodePlan.app,
      goApp: { hasGoMod: true, mainPackages: ["."] },
    });
    expect(nodeWithGoApp).toEqual(plainNode);
  });
});
