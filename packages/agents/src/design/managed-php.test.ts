import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { detectProject } from "@opscrew/detect";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { phpRuntimeSignals, withWordPressFacts } from "../analyze/php";
import { MANAGED_PHP_TARGETS, managedPhpNotes, requireManagedPhpTarget } from "./managed-php";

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
    expect(MANAGED_PHP_TARGETS.aws["ecs-fargate"]).toMatchObject({
      tmp: "ephemeral bind mount",
      stopGraceSeconds: 30,
      fileShare: "Amazon EFS",
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).toMatchObject({
      tmp: "in-memory filesystem",
      stopGraceSeconds: 10,
      requestTimeoutSeconds: 300,
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).not.toHaveProperty("fileShare");
    expect(MANAGED_PHP_TARGETS.aws["ecs-fargate"]).not.toHaveProperty("requestTimeoutSeconds");
    expect(MANAGED_PHP_TARGETS.azure["container-apps"]).not.toHaveProperty("requestTimeoutSeconds");
    expect(MANAGED_PHP_TARGETS.azure["container-apps"]).toMatchObject({
      tmp: "EmptyDir volume",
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
        // PHP-FPM's supervisor's 2 seconds below the 30-second stop grace.
      ).toEqual({ timeoutSeconds: 28, lowered: true });
    }
  });

  it("refuses a phpRequestTimeoutSeconds longer than ECS's or Container Apps' stop grace", () => {
    const cases = [
      ["aws", "ecs-fargate", "ECS Fargate"],
      ["azure", "container-apps", "Container Apps"],
    ] as const;
    for (const [cloud, compute, title] of cases) {
      const error = refusal(() =>
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 31 },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`app.build.phpRequestTimeoutSeconds in ${FILE} is 31`);
      expect(error.message).toContain(`${title} gives a stopping container at most 30 seconds`);
      expect(error.hint).toContain("30 or less");
      expect(
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 30 },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      ).toEqual({ timeoutSeconds: 30, lowered: false });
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
    expect(timeout("aws", "ecs-fargate")).toEqual({ timeoutSeconds: 30, lowered: true });
    expect(timeout("gcp", "cloud-run")).toEqual({ timeoutSeconds: 60, lowered: false });
    expect(timeout("azure", "container-apps")).toEqual({ timeoutSeconds: 30, lowered: true });
    // PHP-FPM's supervisor stops its workers 2 seconds before the stop grace ends.
    for (const [cloud, compute] of [
      ["aws", "ecs-fargate"],
      ["azure", "container-apps"],
    ] as const) {
      expect(
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm" },
          facts: laravel({ objectStorage: S3 }),
          file: FILE,
        }),
      ).toEqual({ timeoutSeconds: 28, lowered: true });
    }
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
    expect(error.hint).toContain("Lower --set build.phpRequestTimeoutSeconds to 30 or less");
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
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "frankenphp-octane" },
        facts: S3_LARAVEL,
        file: FILE,
      }).lines,
    ).toEqual([
      "PHP requests may run at most 30 seconds here, not the 60-second default: ECS Fargate gives a stopping container at most 30 seconds to finish its requests. To choose another limit, set app.build.phpRequestTimeoutSeconds in opscrew/declared.yaml, or --set build.phpRequestTimeoutSeconds=<seconds> (30 or less).",
    ]);
    // Cloud Run's 300-second request timeout lowers nothing.
    expect(
      managedPhpNotes({
        cloud: "gcp",
        compute: "cloud-run",
        build: { phpRuntime: "php-fpm" },
        facts: S3_LARAVEL,
        file: FILE,
      }),
    ).toEqual({ lines: [], warnings: [] });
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
    ).toEqual({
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

  it("warns that Symfony's DEFAULT_URI waits for the service's URL without a domain", () => {
    const symfony = { frameworks: [{ name: "symfony", path: "." }] };
    const input = {
      cloud: "gcp",
      compute: "cloud-run",
      build: undefined,
      facts: symfony,
      file: FILE,
    } as const;
    expect(managedPhpNotes(input).warnings).toEqual([
      "Symfony's router reads DEFAULT_URI, the app's address, and without a domain OpsCrew can't fill it on Cloud Run: the service's URL is known only once it runs. After the first deploy, set DEFAULT_URI to that URL in the app's production values, or give the app a domain in `opscrew interview`.",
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
