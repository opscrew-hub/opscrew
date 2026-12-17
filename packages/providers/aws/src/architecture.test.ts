import { AwsComputeKindSchema, AwsTargetSchema, targetArch } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  applyAwsOverrides,
  awsComputeArchitecture,
  designAwsTarget,
  renderAwsDeployWorkflow,
  renderAwsHcl,
} from "./index";

/** The app's image in its ECR repository, which `lambda-web` needs before its function is planned. */
const APP_IMAGE =
  "123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:" + "a".repeat(64);

/**
 * Each AWS compute runs one CPU architecture end to end: the design prices it, the HCL runs it and
 * the deploy workflow builds the image for it (#87). The workflow builds on GitHub's standard
 * amd64 runner, with QEMU for arm64 images.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function target(preset: "lean" | "balanced" | "production-ha", sets: string[] = []) {
  const designed = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset,
  });
  return applyAwsOverrides(designed.target, sets).target;
}

function computeTf(t: ReturnType<typeof target>): string {
  return (
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: t,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      appImage: APP_IMAGE,
    }).find((f) => f.path === "infra/compute.tf")?.content ?? ""
  );
}

function workflow(t: ReturnType<typeof target>): string {
  return renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: t,
  }).content;
}

const VARIANTS = [
  {
    name: "ecs-fargate",
    target: () => target("balanced"),
    arch: "arm64",
    hcl: /runtime_platform \{\n\s+cpu_architecture\s+= "ARM64"\n\s+operating_system_family = "LINUX"\n\s+\}/,
  },
  {
    name: "ecs-ec2 (t4g.medium)",
    target: () =>
      target("balanced", ["compute.service=ecs-ec2", "compute.instanceType=t4g.medium"]),
    arch: "arm64",
    hcl: /cpu_architecture\s+= "ARM64"/,
  },
  {
    name: "lambda-web",
    target: () => target("balanced", ["compute.service=lambda-web"]),
    arch: "arm64",
    hcl: /architectures = \["arm64"\]/,
  },
  {
    name: "ec2-compose (t4g)",
    target: () => target("lean", ["compute.service=ec2-compose"]),
    arch: "arm64",
    hcl: /ubuntu\/server\/24\.04\/stable\/current\/arm64\/hvm/,
  },
  {
    name: "lightsail-containers",
    target: () => target("lean", ["compute.service=lightsail-containers"]),
    arch: "x86_64",
    hcl: /resource "aws_lightsail_container_service" "app"/,
  },
  {
    name: "ec2-compose on an x86 instance type (t3.small)",
    target: () => target("lean", ["compute.service=ec2-compose", "compute.instanceType=t3.small"]),
    arch: "x86_64",
    hcl: /ubuntu\/server\/24\.04\/stable\/current\/amd64\/hvm/,
  },
  {
    name: "ecs-fargate set to x86_64",
    target: () => target("balanced", ["compute.architecture=x86_64"]),
    arch: "x86_64",
    hcl: /cpu_architecture\s+= "X86_64"/,
  },
] as const;

describe("034 AWS image architecture matches the compute's design, HCL and build (#87)", () => {
  for (const v of VARIANTS) {
    it(`${v.name}: runs and builds ${v.arch}`, () => {
      const t = v.target();
      expect(awsComputeArchitecture(t)).toBe(v.arch);
      expect(computeTf(t)).toMatch(v.hcl);
      // ec2-compose is built and deployed by OpsCrew's server workflow, not an AWS one (#87).
      if (t.compute === "ec2-compose") return;

      const wf = workflow(t);
      const platform = v.arch === "arm64" ? "linux/arm64" : "linux/amd64";
      expect(wf).toContain("runs-on: ubuntu-latest");
      expect(wf).toMatch(/uses: docker\/setup-buildx-action@[0-9a-f]{40}/);
      expect(wf).toContain(
        `docker buildx build --platform ${platform} --provenance=false --load -t "$IMAGE_URI" .`,
      );
      expect(wf).toContain('docker push "$IMAGE_URI"');
      expect(wf).not.toMatch(/docker build -t/);
      // QEMU only when the image is for another CPU than the amd64 runner.
      if (v.arch === "arm64") {
        expect(wf).toMatch(/uses: docker\/setup-qemu-action@[0-9a-f]{40}/);
        expect(wf).toContain("platforms: arm64");
      } else {
        expect(wf).not.toContain("setup-qemu-action");
      }
    });
  }

  it("the design prices Fargate and Lambda as arm64 and picks Graviton instances for EC2", () => {
    expect(target("balanced").components.compute?.config.architecture).toBe("arm64");
    expect(awsComputeArchitecture(target("lean", ["compute.service=ec2-compose"]))).toBe("arm64");
  });

  it("refuses an architecture AWS doesn't run, in plain words", () => {
    expect(() =>
      awsComputeArchitecture(target("balanced", ["compute.architecture=amd64"])),
    ).toThrow(/compute\.architecture "amd64".*arm64 or x86_64/);
    // The same message at --set time, before anything is rendered.
    const designed = target("balanced");
    expect(() => applyAwsOverrides(designed, ["compute.architecture=amd64"])).toThrow(
      /compute\.architecture "amd64".*arm64 or x86_64/,
    );
  });

  it("refuses x86_64 for Lambda Web Functions, whose prices AWS lists for Arm only", () => {
    expect(() =>
      applyAwsOverrides(target("balanced"), [
        "compute.service=lambda-web",
        "compute.architecture=x86_64",
      ]),
    ).toThrow(/Lambda Web Functions run on arm64 only[\s\S]*compute\.architecture=arm64/);
  });

  it("refuses an architecture the EC2 instance type or Lightsail doesn't run, naming what to change", () => {
    const lean = target("lean");
    expect(() =>
      applyAwsOverrides(lean, ["compute.service=ec2-compose", "compute.architecture=x86_64"]),
    ).toThrow(/ec2-compose runs the instance type's architecture \(arm64.*compute\.instanceType/);
    expect(() =>
      applyAwsOverrides(lean, [
        "compute.service=ecs-ec2",
        "compute.instanceType=t3.medium",
        "compute.architecture=arm64",
      ]),
    ).toThrow(/compute\.instanceType/);
    expect(() =>
      applyAwsOverrides(lean, [
        "compute.service=lightsail-containers",
        "compute.architecture=arm64",
      ]),
    ).toThrow(/Lightsail Containers run only x86_64/);
    // A matching value is fine.
    expect(
      awsComputeArchitecture(
        applyAwsOverrides(lean, [
          "compute.service=ec2-compose",
          "compute.instanceType=t3.small",
          "compute.architecture=x86_64",
        ]).target,
      ),
    ).toBe("x86_64");
  });

  it("switching from Fargate or Lambda to EC2 or Lightsail drops their designed architecture", () => {
    const fargate = target("balanced");
    expect(fargate.components.compute?.config.architecture).toBe("arm64");
    for (const sets of [
      ["compute.service=lightsail-containers"],
      ["compute=lightsail-containers"],
      ["compute.service=ec2-compose", "compute.instanceType=t3.small"],
    ]) {
      const switched = applyAwsOverrides(fargate, sets).target;
      expect(switched.components.compute?.config.architecture, sets.join(" ")).toBeUndefined();
      expect(awsComputeArchitecture(switched)).toBe("x86_64");
    }
    // Lambda keeps it.
    expect(
      applyAwsOverrides(fargate, ["compute.service=lambda-web"]).target.components.compute?.config
        .architecture,
    ).toBe("arm64");
  });

  it.each([
    ["t4g.micro", "arm64"],
    ["m7gd.large", "arm64"],
    ["c6gn.large", "arm64"],
    ["a1.medium", "arm64"],
    ["r8g.xlarge", "arm64"],
    ["g5g.xlarge", "arm64"],
    ["g5.xlarge", "x86_64"],
    ["g4dn.xlarge", "x86_64"],
    ["t3.micro", "x86_64"],
    ["c6in.large", "x86_64"],
    ["m5zn.large", "x86_64"],
  ] as const)("instance type %s runs %s", (instanceType, arch) => {
    const t = target("lean", [
      "compute.service=ec2-compose",
      `compute.instanceType=${instanceType}`,
    ]);
    expect(awsComputeArchitecture(t)).toBe(arch);
  });
});

/**
 * The plan's own reading of the architecture (`targetArch` in `@opscrew/plan-schema`, which can't
 * import this package) mirrors {@link awsComputeArchitecture}: every image built from the plan
 * (the PHP and Python runtimes' tini, supercronic) is for the CPU the compute runs (#409). Each
 * row is a compute and its `compute` config, as `plan.yaml` holds them.
 */
describe("targetArch() gives the architecture awsComputeArchitecture() runs (#409)", () => {
  const COMPUTES = [
    "ec2-compose",
    "lightsail-containers",
    "ecs-fargate",
    "ecs-ec2",
    "lambda-web",
    "lambda-event",
  ] as const;
  const CONFIGS: readonly Record<string, unknown>[] = [
    {},
    { architecture: "arm64" },
    { architecture: "x86_64" },
    { instanceType: "t4g.small" },
    { instanceType: "t3.small" },
    { instanceType: "m7gd.large" },
    { instanceType: "c6in.large" },
    { instanceType: "t4g.small", architecture: "arm64" },
    { instanceType: "t3.small", architecture: "x86_64" },
    { instanceType: "t4g.small", architecture: "x86_64" },
    { instanceType: "t3.small", architecture: "arm64" },
    { power: "nano", scale: 1 },
    { cpu: 512, memory: 1024 },
  ];

  /** An AWS target of `plan.yaml` with `compute` and its compute `config`. */
  const planTarget = (compute: string, config?: Record<string, unknown>) =>
    AwsTargetSchema.parse({
      provider: "aws",
      mode: "aws-managed",
      region: "us-east-1",
      preset: "lean",
      compute,
      components:
        config === undefined
          ? {}
          : { compute: { service: compute, config, monthlyCostUsd: 12, why: "fixture" } },
    });

  /** What this package runs and builds for `target`, in the plan's names; undefined when it refuses the config. */
  const runs = (target: ReturnType<typeof planTarget>): "amd64" | "arm64" | undefined => {
    try {
      return awsComputeArchitecture(target) === "arm64" ? "arm64" : "amd64";
    } catch {
      return undefined;
    }
  };

  const ROWS = COMPUTES.flatMap((compute) =>
    [undefined, ...CONFIGS].map((config) => ({
      compute,
      config,
      name: `${compute} ${config === undefined ? "without a compute component" : JSON.stringify(config)}`,
    })),
  );

  it.each(ROWS)("$name", ({ compute, config }) => {
    const target = planTarget(compute, config);
    const expected = runs(target);
    // A config this package refuses never reaches a build, so the plan's reading of it is free.
    if (expected === undefined) return;
    expect(targetArch(target)).toBe(expected);
  });

  it("covers every AWS compute, and both architectures for each that runs both", () => {
    const seen = new Map<string, Set<string>>();
    for (const { compute, config } of ROWS) {
      const arch = runs(planTarget(compute, config));
      if (arch !== undefined) seen.set(compute, (seen.get(compute) ?? new Set()).add(arch));
    }
    expect(
      Object.fromEntries([...seen].map(([compute, archs]) => [compute, [...archs].sort()])),
    ).toEqual({
      "ec2-compose": ["amd64", "arm64"],
      "lightsail-containers": ["amd64"],
      "ecs-fargate": ["amd64", "arm64"],
      "ecs-ec2": ["amd64", "arm64"],
      "lambda-web": ["arm64"],
      "lambda-event": ["amd64", "arm64"],
    });
    expect([...seen.keys()].sort()).toEqual([...AwsComputeKindSchema.options].sort());
  });

  it("the designed targets agree too", () => {
    for (const v of VARIANTS) {
      const t = v.target();
      expect(targetArch(AwsTargetSchema.parse(t)), v.name).toBe(
        v.arch === "arm64" ? "arm64" : "amd64",
      );
    }
  });
});
