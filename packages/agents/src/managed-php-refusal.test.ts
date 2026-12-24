/**
 * T8304g: AWS, Azure and Google Cloud design refuse, before writing the plan, a PHP runtime their
 * chosen compute can't run (`requireManagedPhpTarget`).
 */
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ApprovalGate,
  CostLedger,
  MemoryApprovalStore,
  MemoryAuditLog,
  OpsCrewError,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import {
  type DeclaredApp,
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAwsDesign } from "./aws";
import { loadAwsPlugin } from "./aws/loader";
import { runAzureDesign } from "./azure";
import { loadAzurePlugin } from "./azure/loader";
import type { PhaseDeps } from "./context";
import { managedAppEnv, managedRenderInputs } from "./design/managed-php";
import { runGcpDesign } from "./gcp";
import { loadGcpPlugin } from "./gcp/loader";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeDeps(): Promise<PhaseDeps> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-managed-php-"));
  tempDirs.push(root);
  const audit = new MemoryAuditLog();
  return {
    paths: resolveProjectPaths(root, { homedir: path.join(root, ".home") }),
    reporter: { info: vi.fn(), step: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
    approvals: new ApprovalGate({
      handler: {
        request: async () => ({
          approved: false,
          approver: "tester",
          decidedAt: "2026-12-16T00:00:00.000Z",
        }),
      },
      store: new MemoryApprovalStore(),
      audit,
    }),
    audit,
    state: {} as PhaseDeps["state"],
    costs: new CostLedger(path.join(root, ".opscrew", "costs.jsonl")),
    runner: { run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })) },
    fetch: vi.fn(async () => new Response("ok", { status: 200 })) as unknown as PhaseDeps["fetch"],
    env: {},
    clock: { now: () => new Date("2026-12-16T00:00:00.000Z") },
    redactor: new Redactor(),
    interactive: false,
    version: "0.2.18",
  };
}

/**
 * A Laravel app as detection reports it: `storage/app` is always its kept folder, and with
 * `s3: true` its S3 disk (`league/flysystem-aws-s3-v3`) as the `s3` service and `objectStorage`.
 */
function laravelFacts({ s3 = false }: { s3?: boolean } = {}): ProjectFacts {
  return {
    name: "shop",
    languages: ["php"],
    packageManager: "none",
    frameworks: [{ name: "laravel", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    port: 8080,
    runtimeVersions: {},
    envVars: [],
    services: s3 ? [{ kind: "s3", evidence: ["dependency:league/flysystem-aws-s3-v3"] }] : [],
    ...(s3
      ? {
          objectStorage: {
            client: "league/flysystem-aws-s3-v3",
            presignedUploads: false,
            variables: ["AWS_BUCKET"],
          },
        }
      : {}),
    files: { dir: "storage/app" },
    docker: {},
    healthEndpoint: "/up",
    monorepo: false,
    appDir: ".",
    git: { owner: "acme", repo: "shop", defaultBranch: "main" },
  };
}

function requirements(provider: "aws" | "azure" | "gcp", domain?: string): Requirements {
  return {
    schemaVersion: 1,
    answeredAt: "2026-12-16T00:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 200, currency: "USD" },
    provider,
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "important",
    keepExternalServices: {},
    dnsProvider: "none",
    ...(domain === undefined ? {} : { domain }),
  };
}

function declared(build: NonNullable<NonNullable<DeclaredApp["app"]>["build"]>): DeclaredApp {
  return { schemaVersion: 1, app: { build } };
}

async function refusalOf(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

async function planWritten(deps: PhaseDeps): Promise<boolean> {
  return access(deps.paths.files.plan).then(
    () => true,
    () => false,
  );
}

describe("managed-cloud design refuses a PHP runtime its compute can't run (T8304g)", () => {
  it("Google Cloud: bounds requests by Cloud Run's 300-second request timeout", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runGcpDesign(deps, {
        optionId: "gcp-balanced",
        facts: laravelFacts({ s3: true }),
        requirements: requirements("gcp"),
        declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 600 }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("Cloud Run on Google Cloud is not offered for this app");
    expect(error.hint).toContain("300 or less");
    expect(await planWritten(deps)).toBe(false);

    const accepted = await makeDeps();
    const res = await runGcpDesign(accepted, {
      optionId: "gcp-balanced",
      facts: laravelFacts({ s3: true }),
      requirements: requirements("gcp"),
      declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 120 }),
      allowWorkspaceFallback: true,
    });
    expect(res.target.compute).toBe("cloud-run");
    expect(await planWritten(accepted)).toBe(true);
  });

  it("Google Cloud: refuses a PHP runtime moved to Compute Engine by --set", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runGcpDesign(deps, {
        optionId: "gcp-balanced",
        setFlags: ["compute=compute-engine"],
        facts: laravelFacts(),
        requirements: requirements("gcp"),
        declared: declared({ phpRuntime: "frankenphp-octane" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain("compute-engine on Google Cloud is not offered for this app");
    expect(error.hint).toContain("--set compute=cloud-run");
    expect(await planWritten(deps)).toBe(false);
  });

  it("Azure: refuses a Laravel app without an S3 disk on Container Apps", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runAzureDesign(deps, {
        optionId: "azure-balanced",
        facts: laravelFacts(),
        requirements: requirements("azure"),
        declared: declared({ phpRuntime: "php-fpm" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain("Container Apps on Azure is not offered for this app");
    expect(error.message).toContain("the app keeps files in storage/app/");
    expect(error.message).toContain("Azure Files, which OpsCrew doesn't mount yet");
    expect(await planWritten(deps)).toBe(false);
  });

  it("AWS: refuses a PHP runtime on Lightsail and accepts it on ECS Fargate within 120 seconds", async () => {
    const refused = await makeDeps();
    const error = await refusalOf(
      runAwsDesign(refused, {
        optionId: "aws-lean",
        facts: laravelFacts(),
        requirements: requirements("aws"),
        declared: declared({ phpRuntime: "php-fpm" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain(
      "lightsail-containers on AWS is not offered for this app: OpsCrew applies PHP runtime settings (app.build.phpRuntime in opscrew/declared.yaml) on AWS only on ECS Fargate",
    );
    expect(error.hint).toContain("--set compute.service=ecs-fargate");
    expect(await planWritten(refused)).toBe(false);

    const tooLong = await makeDeps();
    const timeout = await refusalOf(
      runAwsDesign(tooLong, {
        optionId: "aws-balanced",
        facts: laravelFacts({ s3: true }),
        requirements: requirements("aws"),
        declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 300 }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(timeout.message).toContain("ECS Fargate gives a stopping container at most 120 seconds");

    const accepted = await makeDeps();
    const res = await runAwsDesign(accepted, {
      optionId: "aws-balanced",
      facts: laravelFacts({ s3: true }),
      requirements: requirements("aws"),
      declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 120 }),
      allowWorkspaceFallback: true,
    });
    expect(res.target.compute).toBe("ecs-fargate");
    expect(await planWritten(accepted)).toBe(true);
  });

  it("takes --set build.php* beside the cloud's own flags, and keeps the default within Fargate's grace (T8309)", async () => {
    const refused = await makeDeps();
    const error = await refusalOf(
      runAwsDesign(refused, {
        optionId: "aws-balanced",
        setFlags: ["build.phpRuntime=php-fpm", "build.phpRequestTimeoutSeconds=300"],
        facts: laravelFacts({ s3: true }),
        requirements: requirements("aws"),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain("ECS Fargate gives a stopping container at most 120 seconds");
    // The value came from --set, not the declared file (T8309 review L3).
    expect(error.message).toContain("--set build.phpRequestTimeoutSeconds is 300 seconds");
    expect(await planWritten(refused)).toBe(false);

    const lowered = await makeDeps();
    const res = await runAwsDesign(lowered, {
      optionId: "aws-balanced",
      setFlags: ["build.phpRuntime=php-fpm", "compute.service=ecs-fargate"],
      facts: laravelFacts({ s3: true }),
      requirements: requirements("aws"),
      allowWorkspaceFallback: true,
    });
    expect(res.target.compute).toBe("ecs-fargate");
    // ECS Fargate's 120-second stop grace (the web task's stopTimeout) lowers nothing (T8311).
    expect(res.lines.join("\n")).not.toContain("PHP requests may run at most");
    // OpsCrew's own default fits the stop grace: no warning about it (T8309 review L2).
    expect(res.warnings.join("\n")).not.toContain("PHP-FPM's supervisor needs");
  });
});

/** A Symfony app as detection reports it, with no files kept on local disk. */
function symfonyFacts(): ProjectFacts {
  const { files: _files, ...laravel } = laravelFacts();
  return { ...laravel, frameworks: [{ name: "symfony", path: "." }] };
}

/** The compute file the cloud's own renderer makes from `plan` and its render inputs. */
async function renderedCompute(deps: PhaseDeps, plan: DeployPlan): Promise<string> {
  const common = {
    appName: plan.app.name,
    environment: "prod",
    target: plan.target,
    githubRepo: "acme/shop",
    containerPort: plan.app.port,
    secretNames: plan.app.env.filter((v) => v.secret).map((v) => v.name),
    ...managedRenderInputs(plan),
  };
  const options = { allowWorkspaceFallback: true };
  const provider = plan.target.provider;
  const plugin =
    provider === "aws"
      ? await loadAwsPlugin(deps, options)
      : provider === "azure"
        ? await loadAzurePlugin(deps, options)
        : await loadGcpPlugin(deps, options);
  const files = plugin.renderHcl(common);
  return files.find((file) => file.path.endsWith("compute.tf"))?.content ?? "";
}

describe("managed-cloud design carries the PHP build into the plan and the renderers (T8311)", () => {
  const cases = [
    { cloud: "aws", option: "aws-balanced", grace: 120, timeout: 60 },
    { cloud: "azure", option: "azure-balanced", grace: 30, timeout: 28 },
    { cloud: "gcp", option: "gcp-balanced", grace: 10, timeout: 60 },
  ] as const;
  const design = (cloud: "aws" | "azure" | "gcp", deps: PhaseDeps, extra: object) => {
    const run = cloud === "aws" ? runAwsDesign : cloud === "azure" ? runAzureDesign : runGcpDesign;
    return run(deps, {
      optionId: cases.find((c) => c.cloud === cloud)?.option,
      requirements: requirements(cloud),
      allowWorkspaceFallback: true,
      ...extra,
    });
  };

  for (const { cloud, grace, timeout } of cases) {
    it(`${cloud}: --set build.phpRuntime reaches the plan, the image's settings and the renderer`, async () => {
      const deps = await makeDeps();
      const res = await design(cloud, deps, {
        setFlags: ["build.phpRuntime=php-fpm", "build.phpWorkers=2"],
        facts: laravelFacts({ s3: true }),
      });
      // As the server path designs it, with the request timeout the compute bounds.
      expect(res.plan.app.build).toMatchObject({
        builder: "generated-dockerfile",
        probe: "php",
        phpRuntime: "php-fpm",
        phpWorkers: 2,
        phpRequestTimeoutSeconds: timeout,
      });
      expect(res.plan.app.build?.reason).toContain('phpRuntime "php-fpm" (--set build.phpRuntime)');
      // The sizer's settings go in as plain values; the stop grace is the compute's.
      const inputs = managedRenderInputs(res.plan);
      expect(inputs.stopGraceSeconds).toBe(grace);
      expect(inputs.appEnv).toMatchObject({
        OPSCREW_PHP_MEMORY_LIMIT: "256M",
        OPSCREW_PHP_FIXED_WORKERS: "2",
      });
      const compute = await renderedCompute(deps, res.plan);
      expect(compute).toMatch(/name\s+= "OPSCREW_PHP_FIXED_WORKERS"\n\s+value = "2"/);
      if (cloud === "aws") expect(compute).toMatch(/stopTimeout\s+= 120/);
      if (cloud === "azure") expect(compute).toContain("termination_grace_period_seconds = 30");
    });
  }

  it("declared.yaml's PHP fields reach the plan too, and an app without them gets only Laravel's own settings", async () => {
    const deps = await makeDeps();
    const res = await design("gcp", deps, {
      facts: laravelFacts({ s3: true }),
      declared: declared({ phpRuntime: "frankenphp-octane", phpRequestTimeoutSeconds: 90 }),
    });
    expect(res.plan.app.build).toMatchObject({
      phpRuntime: "frankenphp-octane",
      phpRequestTimeoutSeconds: 90,
    });
    expect(managedRenderInputs(res.plan).appEnv).toMatchObject({ OCTANE_SERVER: "frankenphp" });

    const plain = await design("gcp", await makeDeps(), { facts: laravelFacts({ s3: true }) });
    expect(plain.plan.app.build).toBeUndefined();
    expect(managedRenderInputs(plain.plan)).toEqual({
      appEnv: { APP_DEBUG: "false", APP_ENV: "production", LOG_CHANNEL: "stderr" },
    });
  });

  it("refuses a planned secret's name as a plain value", async () => {
    const res = await design("aws", await makeDeps(), {
      setFlags: ["build.phpRuntime=php-fpm"],
      facts: laravelFacts({ s3: true }),
    });
    const plan: DeployPlan = {
      ...res.plan,
      app: {
        ...res.plan.app,
        env: [
          ...res.plan.app.env,
          { name: "OPSCREW_PHP_MEMORY_LIMIT", secret: true, source: "user" },
        ],
      },
    };
    const error = await refusalOf(Promise.resolve().then(() => managedAppEnv(plan)));
    expect(error.message).toBe(
      "OPSCREW_PHP_MEMORY_LIMIT is marked secret in app.env of opscrew/plan.yaml, and OpsCrew sets it as a plain value the cloud shows in the app's settings, so nothing was rendered.",
    );
  });

  for (const { cloud } of cases) {
    it(`${cloud}: Symfony with a domain gets DEFAULT_URI from it and APP_ENV=prod`, async () => {
      const deps = await makeDeps();
      const res = await design(cloud, deps, {
        facts: symfonyFacts(),
        requirements: requirements(cloud, "shop.example.com"),
      });
      expect(res.plan.app.env).toEqual(
        expect.arrayContaining([
          { name: "APP_ENV", secret: false, source: "derived" },
          { name: "DEFAULT_URI", secret: false, source: "derived" },
        ]),
      );
      expect(managedAppEnv(res.plan)).toEqual({
        APP_ENV: "prod",
        DEFAULT_URI: "https://shop.example.com",
      });
      expect(res.warnings.join("\n")).not.toContain("DEFAULT_URI");
      expect(await renderedCompute(deps, res.plan)).toMatch(
        /name\s+= "DEFAULT_URI"\n\s+value = "https:\/\/shop\.example\.com"/,
      );
    });
  }

  it("Symfony without a domain: OpsCrew fills DEFAULT_URI from the address the cloud gives (#540)", async () => {
    const res = await design("aws", await makeDeps(), { facts: symfonyFacts() });
    expect(res.plan.app.env).toEqual(
      expect.arrayContaining([
        { name: "APP_ENV", secret: false, source: "derived" },
        { name: "DEFAULT_URI", secret: false, source: "derived" },
      ]),
    );
    // The address isn't known yet, so it is no plain setting of the infrastructure.
    expect(managedAppEnv(res.plan)).toEqual({ APP_ENV: "prod" });
    expect(res.warnings.join("\n")).not.toContain("DEFAULT_URI");
  });
});

describe("an earlier managed plan on the next design (T8311 review)", () => {
  /** plan.yaml as the user leaves it: `edit` of the one design wrote. */
  async function editPlan(deps: PhaseDeps, edit: (plan: DeployPlan) => DeployPlan) {
    const plan = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, edit(plan));
  }
  const secretUri = (plan: DeployPlan): DeployPlan => ({
    ...plan,
    app: {
      ...plan.app,
      env: [...plan.app.env, { name: "DEFAULT_URI", secret: true, source: "user" }],
    },
  });

  it("B1: a secret DEFAULT_URI from before the domain gives way to it, and APP_ENV is prod", async () => {
    const deps = await makeDeps();
    const base = { optionId: "aws-balanced", facts: symfonyFacts(), allowWorkspaceFallback: true };
    await runAwsDesign(deps, { ...base, requirements: requirements("aws") });
    await editPlan(deps, secretUri);
    const res = await runAwsDesign(deps, {
      ...base,
      requirements: requirements("aws", "shop.example.com"),
    });
    expect(res.plan.app.env.filter((v) => v.name === "DEFAULT_URI")).toEqual([
      { name: "DEFAULT_URI", secret: false, source: "derived" },
    ]);
    expect(managedAppEnv(res.plan)).toEqual({
      APP_ENV: "prod",
      DEFAULT_URI: "https://shop.example.com",
    });
  });

  it("B2: off ECS provision renders no plain variable, and the app reads them from the store", async () => {
    const deps = await makeDeps();
    const base = {
      optionId: "aws-balanced",
      facts: symfonyFacts(),
      requirements: requirements("aws", "shop.example.com"),
      allowWorkspaceFallback: true,
    };
    const onFargate = await runAwsDesign(deps, base);
    expect(managedRenderInputs(onFargate.plan).appEnv).toMatchObject({ APP_ENV: "prod" });
    for (const service of ["ec2-compose", "lightsail-containers"]) {
      const moved = await runAwsDesign(deps, {
        ...base,
        setFlags: [`compute.service=${service}`],
      });
      expect(moved.target.compute).toBe(service);
      expect(managedRenderInputs(moved.plan)).toEqual({});
      expect(moved.plan.app.env.filter((v) => v.source === "derived").map((v) => v.name)).toEqual([
        "APP_ENV",
        "DEFAULT_URI",
      ]);
    }
  });

  it("L1: says which PHP fields edited in plan.yaml aren't used", async () => {
    const deps = await makeDeps();
    const base = {
      optionId: "gcp-balanced",
      facts: laravelFacts({ s3: true }),
      requirements: requirements("gcp"),
      setFlags: ["build.phpRuntime=php-fpm"],
      allowWorkspaceFallback: true,
    };
    await runGcpDesign(deps, base);
    await editPlan(deps, (plan) => ({
      ...plan,
      app: { ...plan.app, build: plan.app.build && { ...plan.app.build, phpWorkers: 6 } },
    }));
    const res = await runGcpDesign(deps, base);
    expect(res.plan.app.build).not.toHaveProperty("phpWorkers");
    expect(res.lines).toContain(
      "app.build.phpWorkers from the earlier opscrew/plan.yaml (a hand edit or an earlier --set) isn't kept on Google Cloud; set it in opscrew/declared.yaml or with --set build.phpWorkers=<value>.",
    );
  });

  it("L2: Google Cloud keeps the variables the user added to its earlier plan", async () => {
    const deps = await makeDeps();
    const base = {
      optionId: "gcp-balanced",
      facts: symfonyFacts(),
      requirements: requirements("gcp"),
      allowWorkspaceFallback: true,
    };
    await runGcpDesign(deps, base);
    const mailer = { name: "MAILER_DSN", secret: true, source: "user" as const };
    await editPlan(deps, (plan) => ({
      ...plan,
      app: { ...plan.app, env: [...plan.app.env, mailer] },
    }));
    const res = await runGcpDesign(deps, base);
    expect(res.plan.app.env).toContainEqual(mailer);
  });
});
