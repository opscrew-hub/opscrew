import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { detectProject } from "@opscrew/detect";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { phpRuntimeSignals, withWordPressFacts } from "../analyze/php";
import {
  MANAGED_PHP_TARGETS,
  managedPhpNotes,
  managedSymfonyEnv,
  planPhpFieldsNotUsed,
  requireManagedPhpTarget,
} from "./managed-php";

const FILE = "opscrew/declared.yaml";

type Facts = Parameters<typeof requireManagedPhpTarget>[0]["facts"];

/** A Laravel app as detection reports it: `storage/app` is always its kept folder. */
function laravel(extra: Partial<ProjectFacts> = {}): Facts {
  return { frameworks: [{ name: "laravel", path: "." }], files: { dir: "storage/app" }, ...extra };
}

/** Laravel's S3 disk as detection reports it (`league/flysystem-aws-s3-v3`). */
const S3: NonNullable<ProjectFacts["objectStorage"]> = {
  client: "league/flysystem-aws-s3-v3",
  presignedUploads: false,
  variables: ["AWS_BUCKET"],
};

function refusal(run: () => unknown): OpsCrewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  }
  throw new Error("expected a refusal");
}

describe("the managed-cloud capability matrix for PHP runtimes (T8304g)", () => {
  it("records ECS Fargate, Cloud Run and Container Apps with their stop grace and storage", () => {
    // Fargate's at most 120, which the web task's stopTimeout gets (T8311).
    expect(MANAGED_PHP_TARGETS.aws["ecs-fargate"]).toMatchObject({
      stopGraceSeconds: 120,
      fileShare: "Amazon EFS",
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).toMatchObject({
      stopGraceSeconds: 10,
      requestTimeoutSeconds: 300,
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).not.toHaveProperty("fileShare");
    expect(MANAGED_PHP_TARGETS.aws["ecs-fargate"]).not.toHaveProperty("requestTimeoutSeconds");
    expect(MANAGED_PHP_TARGETS.azure["container-apps"]).not.toHaveProperty("requestTimeoutSeconds");
    expect(MANAGED_PHP_TARGETS.azure["container-apps"]).toMatchObject({
      stopGraceSeconds: 30,
      fileShare: "Azure Files",
    });
  });

  it("checks nothing when the build sets no PHP runtime field, or only standard FrankenPHP", () => {
    for (const build of [undefined, {}, { phpRuntime: "frankenphp" }]) {
      expect(
        requireManagedPhpTarget({
          cloud: "aws",
          compute: "lambda-web",
          build,
          facts: laravel({ sqlite: { paths: [], dir: "database" } }),
          file: FILE,
        }),
      ).toBeUndefined();
    }
  });

  it("fails closed on a managed compute the matrix has no row for, naming the one it has", () => {
    const cases = [
      ["aws", "lightsail-containers", "AWS", "--set compute.service=ecs-fargate"],
      ["aws", "lambda-web", "AWS", "--set compute.service=ecs-fargate"],
      ["aws", "ecs-ec2", "AWS", "--set compute.service=ecs-fargate"],
      ["gcp", "compute-engine", "Google Cloud", "--set compute=cloud-run"],
      ["azure", "app-service", "Azure", "--set compute=container-apps"],
    ] as const;
    for (const [cloud, compute, title, flag] of cases) {
      const error = refusal(() =>
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm" },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`${compute} on ${title} is not offered for this app`);
      expect(error.message).toContain(`app.build.phpRuntime in ${FILE}`);
      expect(error.message).toContain("Nothing was written.");
      expect(error.hint).toContain(flag);
      expect(error.hint).toContain("opscrew interview");
    }
  });

  it("refuses an app that keeps files without object storage on a compute that loses them", () => {
    const keeps: [Facts, string][] = [
      [laravel(), "storage/app/"],
      [
        laravel({
          statelessIssues: [
            {
              kind: "local-uploads",
              framework: "laravel",
              evidence: "FILESYSTEM_DISK=local",
              remediation: "Move uploads to object storage.",
            },
          ],
        }),
        "FILESYSTEM_DISK=local",
      ],
      [{ frameworks: [{ name: "wordpress", path: "." }] }, "wp-content/uploads"],
    ];
    for (const [facts, reason] of keeps) {
      const cloudRun = refusal(() =>
        requireManagedPhpTarget({
          cloud: "gcp",
          compute: "cloud-run",
          build: { phpRuntime: "php-fpm" },
          facts,
          file: FILE,
        }),
      );
      expect(cloudRun.code).toBe("PHASE_PRECONDITION");
      expect(cloudRun.message).toContain("Cloud Run on Google Cloud is not offered for this app");
      expect(cloudRun.message).toContain(reason);
      expect(cloudRun.message).toContain("has no volume that keeps them");
      expect(cloudRun.hint).toContain("object storage");
      expect(cloudRun.hint).toContain("opscrew interview");
    }
    const fargate = refusal(() =>
      requireManagedPhpTarget({
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "frankenphp-octane" },
        facts: laravel(),
        file: FILE,
      }),
    );
    expect(fargate.message).toContain("keeps them only on Amazon EFS, which OpsCrew doesn't mount");
    const aca = refusal(() =>
      requireManagedPhpTarget({
        cloud: "azure",
        compute: "container-apps",
        build: { phpRuntime: "php-fpm" },
        facts: laravel(),
        file: FILE,
      }),
    );
    expect(aca.message).toContain("keeps them only on Azure Files, which OpsCrew doesn't mount");
  });

  it("refuses SQLite with a database hint, even with object storage", () => {
    const error = refusal(() =>
      requireManagedPhpTarget({
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "php-fpm" },
        facts: laravel({
          objectStorage: S3,
          sqlite: { paths: ["database/database.sqlite"], dir: "database" },
        }),
        file: FILE,
      }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("the app keeps its data in SQLite on local disk");
    expect(error.hint).toContain("managed MySQL or PostgreSQL database");
    expect(error.hint).toContain("DB_CONNECTION");
    expect(error.hint).toContain("opscrew analyze");
    expect(error.hint).toContain("opscrew interview");
    expect(error.hint).not.toContain("object storage");
  });

  it("accepts Laravel's storage/app and WordPress uploads when the app uses object storage", () => {
    for (const facts of [
      laravel({ objectStorage: S3 }),
      { frameworks: [{ name: "wordpress", path: "." }], objectStorage: S3 },
    ]) {
      expect(
        requireManagedPhpTarget({
          cloud: "aws",
          compute: "ecs-fargate",
          build: { phpRuntime: "php-fpm" },
          facts,
          file: FILE,
        }),
        // The 60-second default fits Fargate's 120-second stop grace.
      ).toEqual({ timeoutSeconds: 60, lowered: false });
    }
  });

  it("refuses a phpRequestTimeoutSeconds longer than ECS's or Container Apps' stop grace", () => {
    const cases = [
      ["aws", "ecs-fargate", "ECS Fargate", 120],
      ["azure", "container-apps", "Container Apps", 30],
    ] as const;
    for (const [cloud, compute, title, bound] of cases) {
      const error = refusal(() =>
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: bound + 1 },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        `app.build.phpRequestTimeoutSeconds in ${FILE} is ${bound + 1}`,
      );
      expect(error.message).toContain(
        `${title} gives a stopping container at most ${bound} seconds`,
      );
      expect(error.hint).toContain(`${bound} or less`);
      expect(
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: bound },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      ).toEqual({ timeoutSeconds: bound, lowered: false });
    }
  });

  it("bounds Cloud Run by its 300-second request timeout, not its 10-second stop grace", () => {
    const cloudRun = (phpRequestTimeoutSeconds: number) =>
      requireManagedPhpTarget({
        cloud: "gcp",
        compute: "cloud-run",
        build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds },
        facts: laravel({ objectStorage: S3 }),
        file: FILE,
      });
    expect(cloudRun(300)).toEqual({ timeoutSeconds: 300, lowered: false });
    const error = refusal(() => cloudRun(301));
    expect(error.message).toContain(`app.build.phpRequestTimeoutSeconds in ${FILE} is 301`);
    expect(error.message).toContain("Cloud Run ends a request after 300 seconds");
    expect(error.hint).toContain("300 or less");
  });

  it("bounds the default 60-second request timeout and says when it lowered it", () => {
    const build = { phpRuntime: "frankenphp-octane" };
    const timeout = (cloud: "aws" | "gcp" | "azure", compute: string) =>
      requireManagedPhpTarget({
        cloud,
        compute,
        build,
        facts: laravel({ objectStorage: S3 }),
        file: FILE,
      });
    expect(timeout("aws", "ecs-fargate")).toEqual({ timeoutSeconds: 60, lowered: false });
    expect(timeout("gcp", "cloud-run")).toEqual({ timeoutSeconds: 60, lowered: false });
    expect(timeout("azure", "container-apps")).toEqual({ timeoutSeconds: 30, lowered: true });
    // PHP-FPM's supervisor stops its workers 2 seconds before the stop grace ends.
    const fpm = (cloud: "aws" | "azure", compute: string) =>
      requireManagedPhpTarget({
        cloud,
        compute,
        build: { phpRuntime: "php-fpm" },
        facts: laravel({ objectStorage: S3 }),
        file: FILE,
      });
    expect(fpm("azure", "container-apps")).toEqual({ timeoutSeconds: 28, lowered: true });
    expect(fpm("aws", "ecs-fargate")).toEqual({ timeoutSeconds: 60, lowered: false });
  });

  it("names --set for a value given with it, not the declared file (T8309 review L3)", () => {
    const error = refusal(() =>
      requireManagedPhpTarget({
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 300 },
        facts: laravel({ objectStorage: S3 }),
        file: FILE,
        set: { phpRequestTimeoutSeconds: 300 },
      }),
    );
    expect(error.message).toContain("--set build.phpRequestTimeoutSeconds is 300 seconds");
    expect(error.message).not.toContain(FILE);
    expect(error.hint).toContain("Lower --set build.phpRequestTimeoutSeconds to 120 or less");
  });

  it("checks any PHP setting, not only phpRuntime", () => {
    const error = refusal(() =>
      requireManagedPhpTarget({
        cloud: "gcp",
        compute: "compute-engine",
        build: { phpWorkers: 4, phpMemoryLimitMb: 512 },
        facts: laravel(),
        file: FILE,
      }),
    );
    expect(error.message).toContain(
      `app.build.phpWorkers and app.build.phpMemoryLimitMb in ${FILE}`,
    );
    // Those --set gives are named as such.
    expect(
      refusal(() =>
        requireManagedPhpTarget({
          cloud: "gcp",
          compute: "compute-engine",
          build: { phpRuntime: "php-fpm", phpWorkers: 4, phpMemoryLimitMb: 512 },
          facts: laravel(),
          file: FILE,
          set: { phpRuntime: "php-fpm" },
        }),
      ).message,
    ).toContain(
      `PHP runtime settings (--set build.phpRuntime, and app.build.phpWorkers and app.build.phpMemoryLimitMb in ${FILE})`,
    );
  });
});

describe("design's notes on a PHP runtime on a managed cloud (T8309)", () => {
  const S3_LARAVEL = laravel({ objectStorage: S3 });

  it("says, with the figures, when the compute lowered the 60-second request timeout", () => {
    expect(
      managedPhpNotes({
        cloud: "azure",
        compute: "container-apps",
        build: { phpRuntime: "frankenphp-octane" },
        facts: S3_LARAVEL,
        file: FILE,
      }).lines,
    ).toEqual([
      "PHP requests may run at most 30 seconds here, not the 60-second default: Container Apps gives a stopping container at most 30 seconds to finish its requests. To choose another limit, set app.build.phpRequestTimeoutSeconds in opscrew/declared.yaml, or --set build.phpRequestTimeoutSeconds=<seconds> (30 or less).",
    ]);
    // ECS Fargate's 120-second stop grace (the web task's stopTimeout) lowers nothing.
    expect(
      managedPhpNotes({
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "php-fpm" },
        facts: S3_LARAVEL,
        file: FILE,
      }),
    ).toMatchObject({ lines: [], warnings: [] });
    // Cloud Run's 300-second request timeout lowers nothing.
    expect(
      managedPhpNotes({
        cloud: "gcp",
        compute: "cloud-run",
        build: { phpRuntime: "php-fpm" },
        facts: S3_LARAVEL,
        file: FILE,
      }),
    ).toMatchObject({ lines: [], warnings: [] });
  });

  it("lowers PHP-FPM's default below the stop grace, and warns only of the user's own longer timeout", () => {
    // OpsCrew's own default fits the grace and its margin: a note, no warning.
    expect(
      managedPhpNotes({
        cloud: "azure",
        compute: "container-apps",
        build: { phpRuntime: "php-fpm" },
        facts: S3_LARAVEL,
        file: FILE,
      }),
    ).toMatchObject({
      timeout: { timeoutSeconds: 28, lowered: true },
      lines: [
        "PHP requests may run at most 28 seconds here, not the 60-second default: Container Apps gives a stopping container at most 30 seconds to finish its requests, and PHP-FPM's supervisor stops its workers 2 seconds before that. To choose another limit, set app.build.phpRequestTimeoutSeconds in opscrew/declared.yaml, or --set build.phpRequestTimeoutSeconds=<seconds> (28 or less).",
      ],
      warnings: [],
    });
    const { warnings } = managedPhpNotes({
      cloud: "azure",
      compute: "container-apps",
      build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 30 },
      facts: S3_LARAVEL,
      file: FILE,
      set: { phpRequestTimeoutSeconds: 30 },
    });
    expect(warnings).toEqual([
      "Container Apps stops a container at most 30 seconds after SIGTERM, less than the 32 seconds PHP-FPM's supervisor needs (the 30-second request timeout of --set build.phpRequestTimeoutSeconds and its 2-second margin): a request still running 28 seconds after the app is replaced or scaled in is cut off. To avoid it, lower --set build.phpRequestTimeoutSeconds to 28.",
    ]);
    for (const build of [
      { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 28 },
      { phpRuntime: "frankenphp-octane" },
    ]) {
      expect(
        managedPhpNotes({
          cloud: "azure",
          compute: "container-apps",
          build,
          facts: S3_LARAVEL,
          file: FILE,
        }).warnings,
      ).toEqual([]);
    }
  });

  it("leaves Swoole and RoadRunner the seconds they take to stop inside the stop grace", () => {
    const on = (phpRuntime: string, phpRequestTimeoutSeconds?: number) =>
      managedPhpNotes({
        cloud: "azure",
        compute: "container-apps",
        build: {
          phpRuntime,
          ...(phpRequestTimeoutSeconds === undefined ? {} : { phpRequestTimeoutSeconds }),
        },
        facts: S3_LARAVEL,
        file: FILE,
      });
    for (const [runtime, title] of [
      ["swoole", "Swoole"],
      ["roadrunner", "RoadRunner"],
    ] as const) {
      expect(on(runtime)).toMatchObject({
        timeout: { timeoutSeconds: 28, lowered: true },
        lines: [
          `PHP requests may run at most 28 seconds here, not the 60-second default: Container Apps gives a stopping container at most 30 seconds to finish its requests, and ${title} takes up to 2 seconds of that to stop. To choose another limit, set app.build.phpRequestTimeoutSeconds in opscrew/declared.yaml, or --set build.phpRequestTimeoutSeconds=<seconds> (28 or less).`,
        ],
        warnings: [],
      });
      expect(on(runtime, 28).warnings).toEqual([]);
      expect(on(runtime, 30).warnings).toEqual([
        `Container Apps stops a container at most 30 seconds after SIGTERM, less than the 32 seconds ${title} needs (the 30-second request timeout of app.build.phpRequestTimeoutSeconds in ${FILE} and up to 2 seconds to stop): a request still running 28 seconds after the app is replaced or scaled in is cut off. To avoid it, lower app.build.phpRequestTimeoutSeconds in ${FILE} to 28.`,
      ]);
    }
  });

  it("says plainly that the user supplies Symfony's DEFAULT_URI without a domain", () => {
    const symfony = { frameworks: [{ name: "symfony", path: "." }] };
    const input = {
      cloud: "gcp",
      compute: "cloud-run",
      build: undefined,
      facts: symfony,
      file: FILE,
    } as const;
    expect(managedPhpNotes(input).warnings).toEqual([
      "You supply DEFAULT_URI, the app's address Symfony's router reads: OpsCrew fills it only from a domain, and on Cloud Run the service's URL is known only once it runs. Give the app a domain in `opscrew interview` and run `opscrew design` again, and OpsCrew fills DEFAULT_URI and APP_ENV=prod. Or, after the first deploy, give DEFAULT_URI that URL as one of the app's secrets: set secret: true on DEFAULT_URI in app.env of opscrew/plan.yaml, set DEFAULT_URI to the URL in the environment you run `npx opscrew provision` from, and run it again.",
    ]);
    // Azure takes no value from you for the app, so a domain is the way there.
    expect(
      managedPhpNotes({ ...input, cloud: "azure", compute: "container-apps" }).warnings,
    ).toEqual([
      "You supply DEFAULT_URI, the app's address Symfony's router reads: OpsCrew fills it only from a domain, and on Container Apps the service's URL is known only once it runs. Give the app a domain in `opscrew interview` and run `opscrew design` again, and OpsCrew fills DEFAULT_URI and APP_ENV=prod. OpsCrew passes no value of yours to an app on Azure, so the domain is the way to set it there.",
    ]);
    expect(managedPhpNotes({ ...input, domain: "shop.example.com" }).warnings).toEqual([]);
  });

  it("refuses a classic WordPress site's uploads once analyze names it WordPress (T8304g review)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-managed-wp-"));
    try {
      await writeFile(join(root, "wp-settings.php"), "<?php\n");
      await writeFile(join(root, "index.php"), "<?php\n");
      const detected = await detectProject(root);
      const facts = withWordPressFacts(detected, await phpRuntimeSignals(root, "."));
      const error = refusal(() =>
        managedPhpNotes({
          cloud: "azure",
          compute: "container-apps",
          build: { phpRuntime: "php-fpm" },
          facts,
          file: FILE,
        }),
      );
      expect(error.message).toBe(
        "Container Apps on Azure is not offered for this app: the app keeps files in wp-content/uploads/, and Container Apps keeps them only on Azure Files, which OpsCrew doesn't mount yet. Nothing was written.",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Symfony's APP_ENV and DEFAULT_URI on a managed cloud (T8311 review)", () => {
  const symfony = { frameworks: [{ name: "symfony", path: "." }] };
  const derived = (name: string) => ({ name, secret: false, source: "derived" as const });

  it("with a domain derives both, replacing the user's secret DEFAULT_URI (B1)", () => {
    const env = managedSymfonyEnv({
      cloud: "aws",
      compute: "ecs-fargate",
      facts: symfony,
      domain: "shop.example.com",
      env: [
        { name: "DEFAULT_URI", secret: true, source: "user" },
        { name: "MAILER_DSN", secret: true, source: "user" },
      ],
    });
    expect(env).toEqual([
      { name: "MAILER_DSN", secret: true, source: "user" },
      derived("APP_ENV"),
      derived("DEFAULT_URI"),
    ]);
  });

  it("drops the derived ones off an env compute, without a domain, or for another app (B2)", () => {
    const earlier = [derived("APP_ENV"), derived("DEFAULT_URI"), derived("OTHER")];
    const kept = [derived("OTHER")];
    const cases: [string, typeof symfony | { frameworks: [] }, string | undefined][] = [
      ["ec2-compose", symfony, "shop.example.com"],
      ["ecs-fargate", symfony, undefined],
      ["ecs-fargate", { frameworks: [] }, "shop.example.com"],
    ];
    for (const [compute, facts, domain] of cases) {
      expect(managedSymfonyEnv({ cloud: "aws", compute, facts, domain, env: earlier })).toEqual(
        kept,
      );
    }
    // The user's own entries stay.
    const own = [{ name: "DEFAULT_URI", secret: true, source: "user" as const }];
    expect(
      managedSymfonyEnv({
        cloud: "gcp",
        compute: "cloud-run",
        facts: symfony,
        domain: undefined,
        env: own,
      }),
    ).toEqual(own);
  });
});

describe("PHP fields edited in plan.yaml on a managed cloud (T8311 review L1)", () => {
  it("names each field the new build doesn't keep, with where to set it instead", () => {
    expect(
      planPhpFieldsNotUsed(
        "AWS",
        { phpRuntime: "php-fpm", phpWorkers: 4, phpVersion: "8.4" },
        { phpRuntime: "php-fpm", phpVersion: "8.4" },
      ),
    ).toEqual([
      "app.build.phpWorkers from the earlier opscrew/plan.yaml (a hand edit or an earlier --set) isn't kept on AWS; set it in opscrew/declared.yaml or with --set build.phpWorkers=<value>.",
    ]);
    // Without a PHP build now, each of the earlier plan's PHP fields; the same build, nothing.
    expect(planPhpFieldsNotUsed("Azure", { phpRuntime: "php-fpm" }, undefined)).toEqual([
      "app.build.phpRuntime from the earlier opscrew/plan.yaml (a hand edit or an earlier --set) isn't kept on Azure; set it in opscrew/declared.yaml or with --set build.phpRuntime=<value>.",
    ]);
    expect(planPhpFieldsNotUsed("AWS", { phpWorkers: 2 }, { phpWorkers: 2 })).toEqual([]);
    expect(planPhpFieldsNotUsed("AWS", undefined, { phpWorkers: 2 })).toEqual([]);
  });
});
