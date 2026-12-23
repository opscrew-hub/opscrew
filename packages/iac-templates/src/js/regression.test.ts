// Feature 086, SC-8601: a JavaScript app whose plan sets no `jsRuntime` renders byte for byte as it
// did before the feature. The snapshot holds the SHA-256 of each file a JavaScript runtime's wiring
// reaches (the Dockerfile and the image's build context, the runtime's Compose files, a Portainer
// stack, a Swarm stack, the edge's sites and the deploy steps, where kamal-proxy's flags live),
// taken before any runtime was wired, so a feature 086 change that reaches these apps fails here
// and names the file: render the plan on `main` and on the branch and diff that file. Each file is
// hashed with its pins written as placeholders (`<pin:IMAGES.caddy>`), so a pin refresh changes no
// hash. Only a change outside feature 086 that means to change these files for every app updates
// the snapshot, as #522 did for the Swarm stack: main changed the health check of every image
// OpsCrew builds to Compose's own probe, which is no break of SC-8601.
import { createHash } from "node:crypto";
import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { designProbe, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { detectStack, renderDockerAssets } from "../docker";
import { withPinPlaceholders } from "../pin-snapshots";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderSwarmStack } from "../swarm/stack";
import type { RenderedFile } from "../types";

function facts(overrides: Partial<ProjectFacts>): ProjectFacts {
  return {
    name: "shop",
    languages: ["typescript"],
    packageManager: "npm",
    frameworks: [],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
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

const EXPRESS = facts({
  frameworks: [{ name: "express", version: "5.1.0", path: "." }],
  build: { startCommand: "npm start", buildCommand: "npm run build" },
});
const FASTIFY_PNPM = facts({
  packageManager: "pnpm",
  frameworks: [{ name: "fastify", path: "." }],
  build: { startCommand: "pnpm start", releaseCommand: "pnpm exec prisma migrate deploy" },
  services: [{ kind: "postgres", evidence: ["package.json: pg"] }],
});
const KOA_YARN = facts({
  packageManager: "yarn",
  frameworks: [{ name: "koa", path: "." }],
  build: { startCommand: "yarn start" },
});
const NEXT = facts({
  frameworks: [{ name: "next", version: "16.0.0", path: "." }],
  appKind: "fullstack",
  build: { buildCommand: "npm run build", startCommand: "npm start" },
  envVars: [
    {
      name: "NEXT_PUBLIC_API_URL",
      files: ["app/page.tsx"],
      required: true,
      clientExposed: true,
      secretLikely: false,
      hasDefault: false,
    } as ProjectFacts["envVars"][number],
  ],
});
const NEXT_MONOREPO = facts({
  packageManager: "pnpm",
  frameworks: [{ name: "next", version: "16.0.0", path: "apps/web" }],
  appKind: "fullstack",
  monorepo: true,
  appDir: "apps/web",
  build: { buildCommand: "pnpm --filter ./apps/web run build" },
});
const HONO_FOLDER = facts({
  frameworks: [{ name: "hono", path: "api" }],
  appDir: "api",
  build: { startCommand: "cd api && npm start" },
});
/** Bun only installs the packages: the app runs on Node.js. */
const HONO_BUN = facts({
  packageManager: "bun",
  frameworks: [{ name: "hono", path: "." }],
  build: { startCommand: "bun run start", buildCommand: "bun run build" },
});
const STATIC = facts({
  frameworks: [{ name: "vite", path: "." }],
  appKind: "static-spa",
  build: { buildCommand: "npm run build", outputDir: "dist" },
});

interface Case {
  facts: ProjectFacts;
  builder: AppBuild["builder"];
  releaseCommand?: string;
  workers?: Record<string, unknown>[];
  cron?: Record<string, unknown>[];
  deploy?: Record<string, unknown>;
  /** Where it runs: a Hetzner server OpsCrew creates (default), the user's own, Portainer or Swarm. */
  where?: "hetzner" | "own" | "portainer" | "swarm";
}

const WORKER = [{ name: "jobs", command: "node dist/worker.js", source: "library", count: 2 }];
const CRON = [
  { name: "cleanup", schedule: "0 3 * * *", command: "node dist/cleanup.js" },
  { name: "ping", schedule: "*/5 * * * *", route: "/api/cron" },
];

/** JavaScript apps as feature 086 found them: no JavaScript runtime field in any plan. */
const CASES: Record<string, Case> = {
  "Express, npm": { facts: EXPRESS, builder: "generated-dockerfile" },
  "Express, workers and cron": {
    facts: EXPRESS,
    builder: "generated-dockerfile",
    workers: WORKER,
    cron: CRON,
  },
  "Express, the user's own server, rolling": {
    facts: EXPRESS,
    builder: "generated-dockerfile",
    deploy: { strategy: "rolling", drainSeconds: 45 },
    where: "own",
  },
  "Express, Portainer, workers and cron": {
    facts: EXPRESS,
    builder: "generated-dockerfile",
    releaseCommand: "npm run migrate",
    workers: WORKER,
    cron: CRON,
    where: "portainer",
  },
  "Express, Swarm, workers and cron": {
    facts: EXPRESS,
    builder: "generated-dockerfile",
    workers: WORKER,
    cron: CRON,
    where: "swarm",
  },
  "Fastify, pnpm, Prisma migrations": {
    facts: FASTIFY_PNPM,
    builder: "generated-dockerfile",
    releaseCommand: "pnpm exec prisma migrate deploy",
  },
  "Koa, Yarn": { facts: KOA_YARN, builder: "generated-dockerfile" },
  "Next.js": { facts: NEXT, builder: "generated-dockerfile" },
  "Next.js in a pnpm monorepo": { facts: NEXT_MONOREPO, builder: "generated-dockerfile" },
  "Hono in a folder": { facts: HONO_FOLDER, builder: "generated-dockerfile" },
  "a static site": { facts: STATIC, builder: "generated-dockerfile" },
  "Hono, Bun installs, Railpack": { facts: HONO_BUN, builder: "railpack", workers: WORKER },
  "Express, Buildpacks": { facts: EXPRESS, builder: "buildpacks" },
  "Express, own Dockerfile": { facts: EXPRESS, builder: "own-dockerfile" },
};

/** The plan for `c`: `shop` with a JavaScript build and no JavaScript runtime field. */
function planOf(c: Case): DeployPlan {
  const base =
    c.where === "portainer" || c.where === "swarm"
      ? portainerTestPlan(c.where === "swarm" ? { web: { mode: "caddy" } } : {})
      : testPlan(c.where === "own" ? { provider: "own" } : {});
  const generated = c.builder === "generated-dockerfile";
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 3000,
      healthPath: "/healthz",
      ...(c.releaseCommand === undefined ? {} : { releaseCommand: c.releaseCommand }),
      build: {
        builder: c.builder,
        chosen: "auto",
        reason: "SC-8601 regression",
        runtime: { language: "node", version: "24" },
        probe:
          generated && detectStack(c.facts) === "static-spa"
            ? "wget"
            : designProbe(c.builder, "node"),
      },
    },
    ...(c.deploy === undefined ? {} : { deploy: c.deploy }),
    processes: { workers: c.workers ?? [], cron: c.cron ?? [] },
  });
}

/** The render context: the Portainer case's tunnel needs a Cloudflare account. */
const CTX = testContext({ cloudflare: testCloudflareAccount() });

/** True for the files a JavaScript runtime's wiring reaches (not the shared edge stack). */
function reached(path: string): boolean {
  return (
    path === "Dockerfile" ||
    path.endsWith("/Dockerfile") ||
    path === ".dockerignore" ||
    path === ".env.example" ||
    (path.startsWith("opscrew/runtime/") && path !== "opscrew/runtime/edge/compose.yaml") ||
    path.startsWith("opscrew/deploy-steps/")
  );
}

/** The files OpsCrew renders for `c` that a JavaScript runtime's wiring reaches ({@link reached}). */
function rendered(c: Case): RenderedFile[] {
  const plan = planOf(c);
  const jobs = plan.processes.cron.some((job) => job.enabled);
  return [
    ...(c.where === "swarm"
      ? [renderSwarmStack(plan, {}, { configs: "file", dataNodeId: "a".repeat(25) }).stack]
      : renderDeployment(plan, CTX)),
    ...renderDockerAssets(c.facts, {
      appPort: plan.app.port ?? 3000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      ...(jobs ? { supercronic: "amd64" as const } : {}),
      dockerfile: c.builder === "generated-dockerfile",
    }),
  ].filter((file) => reached(file.path));
}

/** Each file's path, with the SHA-256 of its content (pins as placeholders) and its mode. */
function digests(files: RenderedFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    expect(out, `${file.path} is rendered twice`).not.toHaveProperty(file.path);
    const hash = createHash("sha256").update(withPinPlaceholders(file.content)).digest("hex");
    out[file.path] = file.mode === undefined ? hash : `${hash} ${file.mode.toString(8)}`;
  }
  return out;
}

describe("JavaScript apps without a jsRuntime render as before feature 086 (SC-8601)", () => {
  it("have no JavaScript runtime field in their plans", () => {
    for (const c of Object.values(CASES)) {
      const build = planOf(c).app.build ?? {};
      expect(Object.keys(build)).not.toContain("jsRuntime");
      expect(Object.keys(build)).not.toContain("denoPermissions");
    }
  });

  it.each(Object.entries(CASES))("%s", (_name, c) => {
    const files = rendered(c);
    expect(files.some((file) => file.path.endsWith("Dockerfile"))).toBe(
      c.builder === "generated-dockerfile",
    );
    expect(digests(files)).toMatchSnapshot();
  });

  it("render the same files on every run", () => {
    for (const c of Object.values(CASES)) expect(rendered(c)).toEqual(rendered(c));
  });
});
