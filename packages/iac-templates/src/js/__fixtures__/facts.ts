import type { ProjectFacts } from "@opscrew/plan-schema";

/** An Express app on npm. */
export function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "shop",
    languages: ["typescript"],
    packageManager: "npm",
    frameworks: [{ name: "express", path: "." }],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: { startCommand: "npm start", buildCommand: "npm run build" },
    runtimeVersions: { node: "24" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 3000,
    ...overrides,
  };
}
