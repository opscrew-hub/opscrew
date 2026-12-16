// Feature 084, SC-8401: a Python app whose plan sets none of the Python runtime fields
// (`pythonRuntime`, `pythonInterface`, `pythonWorkers`, `pythonWorkerMemoryMb`,
// `pythonMaxRequests`) renders byte for byte as it did before the feature. The snapshot holds the
// SHA-256 of each file a Python runtime's wiring reaches (the image's files, the runtime's Compose
// files, a Portainer stack, the edge's sites and the deploy steps, where kamal-proxy's flags
// live), taken before any Python runtime was wired, so a feature 084 change that reaches these
// apps fails here and names the file: render the plan on `main` and on the branch and diff that
// file. Only a change outside feature 084 that means to change these files for every app updates
// the snapshot.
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
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import type { RenderedFile } from "../types";

function facts(overrides: Partial<ProjectFacts>): ProjectFacts {
  return {
    name: "shop",
    languages: ["python"],
    packageManager: "pip",
    frameworks: [],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { python: "3.12" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 8000,
    ...overrides,
  };
}

const DJANGO = facts({
  packageManager: "poetry",
  frameworks: [{ name: "django", path: "." }],
  appKind: "fullstack",
  build: {
    startCommand: "gunicorn shop.wsgi --bind 0.0.0.0:8000",
    releaseCommand: "python manage.py migrate --noinput",
  },
});
const FASTAPI = facts({
  frameworks: [{ name: "fastapi", path: "." }],
  build: { startCommand: "uvicorn app.main:api --host 0.0.0.0 --port 8000" },
});
const FLASK = facts({
  packageManager: "uv",
  frameworks: [{ name: "flask", path: "." }],
  appKind: "fullstack",
  build: { startCommand: "gunicorn 'app:create_app()' --bind 0.0.0.0:8000" },
});
const GUNICORN_UVICORN = facts({
  build: {
    startCommand: "gunicorn app.main:api -k uvicorn.workers.UvicornWorker --bind 0.0.0.0:8000",
  },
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

const CELERY = [
  { name: "worker", command: "celery -A shop worker -l info", source: "library", count: 2 },
  { name: "beat", command: "celery -A shop beat", source: "library", single: true },
];
const RQ = [{ name: "rq", command: "rq worker $QUEUES", source: "user" }];

/** Python apps as feature 084 found them: no Python runtime field in any plan. */
const CASES: Record<string, Case> = {
  "Django, generated Dockerfile, Celery, migrations": {
    facts: DJANGO,
    builder: "generated-dockerfile",
    releaseCommand: "python manage.py migrate --noinput",
    workers: CELERY,
    cron: [{ name: "cleanup", schedule: "0 3 * * *", command: "python manage.py clearsessions" }],
  },
  "Django, generated Dockerfile, rolling": {
    facts: DJANGO,
    builder: "generated-dockerfile",
    deploy: { strategy: "rolling", drainSeconds: 45 },
    memoryMb: 1024,
  },
  "Django, Railpack": { facts: DJANGO, builder: "railpack", workers: CELERY },
  "Django, own Dockerfile": { facts: DJANGO, builder: "own-dockerfile" },
  "FastAPI, generated Dockerfile, RQ": {
    facts: FASTAPI,
    builder: "generated-dockerfile",
    workers: RQ,
  },
  "FastAPI, Railpack": { facts: FASTAPI, builder: "railpack" },
  "FastAPI, own Dockerfile": { facts: FASTAPI, builder: "own-dockerfile" },
  "Django, generated Dockerfile, the user's own server": {
    facts: DJANGO,
    builder: "generated-dockerfile",
    releaseCommand: "python manage.py migrate --noinput",
    workers: CELERY,
    where: "own",
  },
  "Django, generated Dockerfile, Portainer": {
    facts: DJANGO,
    builder: "generated-dockerfile",
    releaseCommand: "python manage.py migrate --noinput",
    workers: CELERY,
    where: "portainer",
  },
  "Flask, generated Dockerfile": { facts: FLASK, builder: "generated-dockerfile" },
  "Gunicorn with Uvicorn workers, generated Dockerfile": {
    facts: GUNICORN_UVICORN,
    builder: "generated-dockerfile",
  },
};

/** The plan for `c`: `shop` on a Hetzner server, with a Python build and no Python runtime field. */
function planOf(c: Case): DeployPlan {
  const base =
    c.where === "portainer"
      ? portainerTestPlan()
      : testPlan(c.where === "own" ? { provider: "own" } : {});
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 8000,
      healthPath: "/health",
      ...(c.releaseCommand === undefined ? {} : { releaseCommand: c.releaseCommand }),
      ...(c.memoryMb === undefined ? {} : { memoryMb: c.memoryMb }),
      build: {
        builder: c.builder,
        chosen: "auto",
        reason: "SC-8401 regression",
        runtime: { language: "python", version: "3.12" },
        probe: designProbe(c.builder, "python"),
      },
    },
    ...(c.deploy === undefined ? {} : { deploy: c.deploy }),
    processes: { workers: c.workers ?? [], cron: c.cron ?? [] },
  });
}

/** The render context: the Portainer case's tunnel needs a Cloudflare account. */
const CTX = testContext({ cloudflare: testCloudflareAccount() });

/**
 * The image's files, the runtime's Compose files (a server's app, a Portainer stack; not the shared edge stack) with
 * the edge's sites, and the deploy steps.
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
 * The files OpsCrew renders for `c` that a Python runtime's wiring reaches ({@link reached}): the
 * deployment's, and the image's for its builder.
 */
function rendered(c: Case): RenderedFile[] {
  const plan = planOf(c);
  return [
    ...renderDeployment(plan, CTX),
    ...renderDockerAssets(c.facts, {
      appPort: plan.app.port ?? 8000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: c.builder === "generated-dockerfile",
    }),
  ].filter((file) => reached(file.path));
}

/** Each file's path, with the SHA-256 of its content and its mode. */
function digests(files: RenderedFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    expect(out, `${file.path} is rendered twice`).not.toHaveProperty(file.path);
    const hash = createHash("sha256").update(file.content).digest("hex");
    out[file.path] = file.mode === undefined ? hash : `${hash} ${file.mode.toString(8)}`;
  }
  return out;
}

describe("Python apps without a Python runtime render as before feature 084 (SC-8401)", () => {
  it("have no Python runtime field in their plans", () => {
    for (const c of Object.values(CASES)) {
      const build = planOf(c).app.build ?? {};
      for (const field of Object.keys(build)) expect(field).not.toMatch(/^python/);
    }
  });

  it.each(Object.entries(CASES))("%s", (_name, c) => {
    const files = rendered(c);
    expect(files.some((file) => file.path.endsWith("compose.yaml"))).toBe(true);
    expect(files.some((file) => file.path === "Dockerfile")).toBe(
      c.builder === "generated-dockerfile",
    );
    expect(digests(files)).toMatchSnapshot();
  });

  it("render the same files on every run", () => {
    for (const c of Object.values(CASES)) expect(rendered(c)).toEqual(rendered(c));
  });
});
