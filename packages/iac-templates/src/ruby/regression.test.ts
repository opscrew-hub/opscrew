// Feature 085, SC-8501: a Ruby app whose plan sets none of the Ruby runtime fields (`rubyRuntime`,
// `rubyVersion`, `rubyWorkers`, `rubyThreads`, `rubyYjit`, `rubyJemalloc`) renders byte for byte
// as it did before the feature. The snapshot holds the SHA-256 of each file a Ruby runtime's
// wiring reaches (the image's build context, the runtime's Compose files, a Portainer stack, the
// edge's sites and the deploy steps, where kamal-proxy's flags live), taken before any Ruby
// runtime was wired, so a feature 085 change that reaches these apps fails here and names the
// file: render the plan on `main` and on the branch and diff that file. Each file is hashed with
// its pins written as placeholders (`<pin:IMAGES.caddy>`), so a pin refresh changes no hash. Only
// a change outside feature 085 that means to change these files for every app updates the
// snapshot.
import { createHash } from "node:crypto";
import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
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
    languages: ["ruby"],
    packageManager: "none",
    frameworks: [],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { ruby: "3.4.1" },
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

const RAILS = facts({
  frameworks: [{ name: "rails", version: "8.0.2", path: "." }],
  build: {
    startCommand: "bundle exec puma -C config/puma.rb",
    releaseCommand: "bin/rails db:migrate",
  },
  services: [
    { kind: "postgres", evidence: ["Gemfile: pg"] },
    { kind: "redis", evidence: ["Gemfile: sidekiq"] },
  ],
});
const RAILS_THRUSTER = facts({
  frameworks: [{ name: "rails", version: "8.0.2", path: "." }],
  build: {
    startCommand: "./bin/thrust ./bin/rails server",
    releaseCommand: "bin/rails db:prepare",
  },
  services: [{ kind: "sqlite", evidence: ["Gemfile: sqlite3"] }],
});
const RAILS_JSBUNDLING = facts({
  languages: ["javascript", "ruby"],
  packageManager: "yarn",
  frameworks: [{ name: "rails", version: "7.1.3", path: "." }],
  build: {
    installCommand: "yarn install --frozen-lockfile",
    buildCommand: "yarn build",
    startCommand: "bundle exec puma -C config/puma.rb",
    releaseCommand: "bin/rails db:migrate",
  },
});
const SINATRA = facts({
  frameworks: [{ name: "sinatra", path: "." }],
  appKind: "api",
  build: { startCommand: "bundle exec falcon serve --bind http://0.0.0.0:3000" },
});

interface Case {
  facts: ProjectFacts;
  builder: AppBuild["builder"];
  releaseCommand?: string;
  workers?: Record<string, unknown>[];
  cron?: Record<string, unknown>[];
  deploy?: Record<string, unknown>;
  memoryMb?: number;
  /** Where the app runs: a Hetzner server OpsCrew creates (default), the user's own, or Portainer. */
  where?: "hetzner" | "own" | "portainer";
}

const SIDEKIQ = [{ name: "sidekiq", command: "bundle exec sidekiq", source: "library", count: 2 }];
const SOLID_QUEUE = [{ name: "jobs", command: "bin/jobs", source: "library", single: true }];

/** Ruby apps as feature 085 found them: no Ruby runtime field in any plan. */
const CASES: Record<string, Case> = {
  "Rails, Railpack, Sidekiq, migrations, cron": {
    facts: RAILS,
    builder: "railpack",
    releaseCommand: "bin/rails db:migrate",
    workers: SIDEKIQ,
    cron: [{ name: "cleanup", schedule: "0 3 * * *", command: "bin/rails runner Cleanup.run" }],
  },
  "Rails, Railpack, rolling": {
    facts: RAILS,
    builder: "railpack",
    deploy: { strategy: "rolling", drainSeconds: 45 },
    memoryMb: 1024,
  },
  "Rails 8 with Thruster, Railpack, Solid Queue": {
    facts: RAILS_THRUSTER,
    builder: "railpack",
    releaseCommand: "bin/rails db:prepare",
    workers: SOLID_QUEUE,
  },
  "Rails with jsbundling, Railpack": {
    facts: RAILS_JSBUNDLING,
    builder: "railpack",
    releaseCommand: "bin/rails db:migrate",
  },
  "Rails, Buildpacks": { facts: RAILS, builder: "buildpacks", workers: SIDEKIQ },
  "Rails, own Dockerfile": { facts: RAILS, builder: "own-dockerfile" },
  "Rails, Railpack, the user's own server": {
    facts: RAILS,
    builder: "railpack",
    releaseCommand: "bin/rails db:migrate",
    workers: SIDEKIQ,
    where: "own",
  },
  "Rails, Railpack, Portainer": {
    facts: RAILS,
    builder: "railpack",
    releaseCommand: "bin/rails db:migrate",
    workers: SIDEKIQ,
    where: "portainer",
  },
  "Sinatra, Railpack": { facts: SINATRA, builder: "railpack" },
};

/** The plan for `c`: `shop` on a Hetzner server, with a Ruby build and no Ruby runtime field. */
function planOf(c: Case): DeployPlan {
  const base =
    c.where === "portainer"
      ? portainerTestPlan()
      : testPlan(c.where === "own" ? { provider: "own" } : {});
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 3000,
      healthPath: "/up",
      ...(c.releaseCommand === undefined ? {} : { releaseCommand: c.releaseCommand }),
      ...(c.memoryMb === undefined ? {} : { memoryMb: c.memoryMb }),
      build: {
        builder: c.builder,
        chosen: "auto",
        reason: "SC-8501 regression",
        runtime: { language: "ruby", version: "3.4" },
        probe: designProbe(c.builder, "ruby"),
      },
    },
    ...(c.deploy === undefined ? {} : { deploy: c.deploy }),
    processes: { workers: c.workers ?? [], cron: c.cron ?? [] },
  });
}

/** The render context: the Portainer case's tunnel needs a Cloudflare account. */
const CTX = testContext({ cloudflare: testCloudflareAccount() });

/**
 * The image's build context, the runtime's Compose files (a server's app, a Portainer stack; not
 * the shared edge stack) with the edge's sites, and the deploy steps.
 */
function reached(path: string): boolean {
  return (
    path === "Dockerfile" ||
    path === ".dockerignore" ||
    path === ".env.example" ||
    (path.startsWith("opscrew/runtime/") && path !== "opscrew/runtime/edge/compose.yaml") ||
    path.startsWith("opscrew/deploy-steps/")
  );
}

/**
 * The files OpsCrew renders for `c` that a Ruby runtime's wiring reaches ({@link reached}): the
 * deployment's, and the build context's for its builder (OpsCrew writes no Dockerfile for these).
 */
function rendered(c: Case): RenderedFile[] {
  const plan = planOf(c);
  return [
    ...renderDeployment(plan, CTX),
    ...renderDockerAssets(c.facts, {
      appPort: plan.app.port ?? 3000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: false,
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

describe("Ruby apps without a Ruby runtime render as before feature 085 (SC-8501)", () => {
  it("have no Ruby runtime field in their plans", () => {
    for (const c of Object.values(CASES)) {
      const build = planOf(c).app.build ?? {};
      for (const field of Object.keys(build)) expect(field).not.toMatch(/^ruby/);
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
});
