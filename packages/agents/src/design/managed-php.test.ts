import { OpsCrewError } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MANAGED_PHP_TARGETS, requireManagedPhpTarget } from "./managed-php";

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
      ).toEqual({ timeoutSeconds: 30, lowered: true });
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
  });
});
