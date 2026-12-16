import { OpsCrewError } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MANAGED_PHP_TARGETS, requireManagedPhpTarget } from "./managed-php";

const FILE = "opscrew/declared.yaml";

type Facts = Parameters<typeof requireManagedPhpTarget>[0]["facts"];

function laravel(extra: Partial<ProjectFacts> = {}): Facts {
  return { frameworks: [{ name: "laravel", path: "." }], ...extra };
}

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
      stopGraceSeconds: 120,
      fileShare: "Amazon EFS",
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).toMatchObject({
      tmp: "in-memory filesystem",
      stopGraceSeconds: 10,
    });
    expect(MANAGED_PHP_TARGETS.gcp["cloud-run"]).not.toHaveProperty("fileShare");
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
          facts: laravel(),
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

  it("refuses an app that keeps files on a compute that loses them when a container stops", () => {
    const keeps: [Facts, string][] = [
      [laravel({ sqlite: { paths: ["database/app.sqlite"], dir: "database" } }), "SQLite"],
      [laravel({ files: { dir: "storage" } }), "storage/"],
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
        facts: laravel({ files: { dir: "storage" } }),
        file: FILE,
      }),
    );
    expect(fargate.message).toContain("keeps them only on Amazon EFS, which OpsCrew doesn't mount");
    const aca = refusal(() =>
      requireManagedPhpTarget({
        cloud: "azure",
        compute: "container-apps",
        build: { phpRuntime: "php-fpm" },
        facts: laravel({ files: { dir: "storage" } }),
        file: FILE,
      }),
    );
    expect(aca.message).toContain("keeps them only on Azure Files, which OpsCrew doesn't mount");
  });

  it("accepts WordPress whose uploads go to object storage", () => {
    expect(
      requireManagedPhpTarget({
        cloud: "aws",
        compute: "ecs-fargate",
        build: { phpRuntime: "php-fpm" },
        facts: {
          frameworks: [{ name: "wordpress", path: "." }],
          objectStorage: { client: "aws/aws-sdk-php", presignedUploads: false, variables: [] },
        },
        file: FILE,
      }),
    ).toBe(60);
  });

  it("refuses a phpRequestTimeoutSeconds longer than the target's stop grace", () => {
    const cases = [
      ["aws", "ecs-fargate", 121, 120, "ECS Fargate"],
      ["gcp", "cloud-run", 11, 10, "Cloud Run"],
      ["azure", "container-apps", 31, 30, "Container Apps"],
    ] as const;
    for (const [cloud, compute, seconds, grace, title] of cases) {
      const error = refusal(() =>
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: seconds },
          facts: laravel(),
          file: FILE,
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        `app.build.phpRequestTimeoutSeconds in ${FILE} is ${seconds}`,
      );
      expect(error.message).toContain(
        `${title} gives a stopping container at most ${grace} seconds`,
      );
      expect(error.hint).toContain(`${grace} or less`);
      expect(
        requireManagedPhpTarget({
          cloud,
          compute,
          build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: grace },
          facts: laravel(),
          file: FILE,
        }),
      ).toBe(grace);
    }
  });

  it("bounds the default 60-second request timeout by the target's stop grace", () => {
    const build = { phpRuntime: "frankenphp-octane" };
    const timeout = (cloud: "aws" | "gcp" | "azure", compute: string) =>
      requireManagedPhpTarget({ cloud, compute, build, facts: laravel(), file: FILE });
    expect(timeout("aws", "ecs-fargate")).toBe(60);
    expect(timeout("gcp", "cloud-run")).toBe(10);
    expect(timeout("azure", "container-apps")).toBe(30);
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
