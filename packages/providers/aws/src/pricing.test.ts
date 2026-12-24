import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget } from "./index";

/**
 * The compute's price follows the architecture it runs (#87): Fargate and Lambda at their x86_64
 * or Arm rates, EC2 at the instance type's own price. Rates are AWS's us-east-1 list prices
 * (Fargate: aws.amazon.com/fargate/pricing; Lambda and EC2: AWS's price list), written out here
 * so the test checks the catalog against the documented numbers.
 */

const SECONDS_PER_MONTH = 730 * 3600;
const FARGATE = {
  arm64: { vcpu: 0.0000089944, gb: 0.0000009889 },
  x86_64: { vcpu: 0.000011244, gb: 0.000001235 },
};
const LAMBDA_GB_SECOND = { arm64: 0.0000133334, x86_64: 0.0000166667 };
const EC2_HOURLY = { "t4g.micro": 0.0084, "t4g.small": 0.0168, "t3.small": 0.0208 };
const GP3_GB_MONTH = 0.08;
const IPV4_MONTH = 3.65;

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 500, currency: "USD" as const },
};

function designed(preset: "lean" | "balanced" | "production-ha", computeOverride?: string) {
  return designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset,
    ...(computeOverride === undefined
      ? {}
      : { computeOverride: computeOverride as "lambda-event" | "ecs-ec2" }),
  }).target;
}

function computeUsd(target: ReturnType<typeof designed>): number {
  return target.components.compute?.monthlyCostUsd ?? Number.NaN;
}

function fargateTaskUsd(arch: "arm64" | "x86_64", vcpu: number, gb: number): number {
  return (vcpu * FARGATE[arch].vcpu + gb * FARGATE[arch].gb) * SECONDS_PER_MONTH;
}

describe("034 AWS compute pricing follows the architecture (#87)", () => {
  it("Fargate: x86_64 costs the documented x86 rate more per task than arm64", () => {
    const arm = designed("balanced");
    const x86 = applyAwsOverrides(arm, ["compute.architecture=x86_64"]);
    const expected = fargateTaskUsd("x86_64", 0.25, 0.5) - fargateTaskUsd("arm64", 0.25, 0.5);
    expect(x86.deltaMonthlyUsd).toBeCloseTo(expected, 1);
    expect(computeUsd(x86.target) - computeUsd(arm)).toBeCloseTo(expected, 1);
  });

  it("Fargate: production-ha's two 0.5 vCPU / 1 GB tasks reprice together", () => {
    const arm = designed("production-ha");
    const x86 = applyAwsOverrides(arm, ["compute.architecture=x86_64"]);
    const expected = 2 * (fargateTaskUsd("x86_64", 0.5, 1) - fargateTaskUsd("arm64", 0.5, 1));
    expect(x86.deltaMonthlyUsd).toBeCloseTo(expected, 1);
  });

  it("Fargate: the arm64 task is priced at the Arm rate, not a rounded figure", () => {
    const lean = designed("balanced");
    // One 0.25 vCPU / 0.5 GB task with its public IPv4 address + the ALB ($18) with its two.
    expect(computeUsd(lean)).toBeCloseTo(
      fargateTaskUsd("arm64", 0.25, 0.5) + 18 + 3 * IPV4_MONTH,
      1,
    );
  });

  it("Fargate: one worker task per worker the app has, each at the web task's size (#87)", () => {
    const withWorkers = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["python"],
        services: [],
        cronJobs: [],
        workers: [{ name: "queue" }, { name: "beat" }],
      },
      requirements,
      preset: "balanced",
    }).target;
    expect(withWorkers.components.compute?.config.workerTasks).toBe(2);
    // Without a NAT Gateway each worker task has its own public IPv4 address too.
    expect(computeUsd(withWorkers) - computeUsd(designed("balanced"))).toBeCloseTo(
      2 * (fargateTaskUsd("arm64", 0.25, 0.5) + IPV4_MONTH),
      1,
    );
  });

  it("Fargate: each worker copy at its own size; Horizon's 768 MB is a 0.25 vCPU / 1 GB task (#87)", () => {
    const balanced = designed("balanced");
    const horizon = applyAwsOverrides(balanced, [
      "compute.workerTasks=1",
      "compute.workerMemoryMb=768",
    ]).target;
    expect(computeUsd(horizon) - computeUsd(balanced)).toBeCloseTo(
      fargateTaskUsd("arm64", 0.25, 1) + IPV4_MONTH,
      1,
    );
    // One copy each of 768 and 256 MB (256 MB is Fargate's 0.25 vCPU / 512 MiB).
    const mixed = applyAwsOverrides(balanced, [
      "compute.workerTasks=2",
      "compute.workerMemoryMb=768,256",
    ]).target;
    expect(computeUsd(mixed) - computeUsd(balanced)).toBeCloseTo(
      fargateTaskUsd("arm64", 0.25, 1) + fargateTaskUsd("arm64", 0.25, 0.5) + 2 * IPV4_MONTH,
      1,
    );
    // A --set of the web task's CPU reprices the workers too: at 0.5 vCPU, 768 MB takes 1 GB.
    const halfVcpu = applyAwsOverrides(horizon, ["compute.cpu=512", "compute.memoryMb=1024"]);
    const web = fargateTaskUsd("arm64", 0.5, 1) - fargateTaskUsd("arm64", 0.25, 0.5);
    const worker = fargateTaskUsd("arm64", 0.5, 1) - fargateTaskUsd("arm64", 0.25, 1);
    expect(computeUsd(halfVcpu.target) - computeUsd(horizon)).toBeCloseTo(web + worker, 1);
  });

  it("refuses a worker memory list whose copies don't match compute.workerTasks (#87)", () => {
    const mixed = applyAwsOverrides(designed("balanced"), [
      "compute.workerTasks=2",
      "compute.workerMemoryMb=768,256",
    ]).target;
    expect(() => applyAwsOverrides(mixed, ["compute.workerTasks=3"])).toThrow(
      /compute\.workerMemoryMb lists 2 worker copies[\s\S]*compute\.workerTasks is 3/,
    );
  });

  it("Fargate behind a NAT Gateway: the tasks have no public IPv4 address to pay for (#87)", () => {
    const ha = designed("production-ha");
    expect(ha.components.network?.config.natGateway).toBe(true);
    // Two 0.5 vCPU / 1 GB tasks + the ALB ($18) with its two addresses.
    expect(computeUsd(ha)).toBeCloseTo(
      2 * fargateTaskUsd("arm64", 0.5, 1) + 18 + 2 * IPV4_MONTH,
      1,
    );
    const noNat = applyAwsOverrides(ha, ["network.natGateway=false"]);
    expect(noNat.deltaMonthlyUsd).toBeCloseTo(
      2 * IPV4_MONTH - (ha.components.network?.monthlyCostUsd ?? 0),
      1,
    );
  });

  it("prices the one NAT Gateway it makes, and none in a network the user has (#540)", () => {
    const network = (target: ReturnType<typeof designed>) =>
      target.components.network?.monthlyCostUsd;
    const ha = designed("production-ha");
    expect(network(ha)).toBe(36.5);
    const own = applyAwsOverrides(ha, ["pins.existingVpcId=vpc-0123456789abcdef0"]).target;
    expect(network(own)).toBe(0);
    expect(network(applyAwsOverrides(ha, ["network.natGateway=false"]).target)).toBe(0);
  });

  it("names no monitoring that OpsCrew doesn't turn on (#540)", () => {
    expect(designed("production-ha").observability.containerInsights).toBe(false);
    for (const field of ["containerInsights", "managedGrafana", "openSearch"]) {
      expect(() =>
        applyAwsOverrides(designed("balanced"), [`observability.${field}=true`]),
      ).toThrow(/CloudWatch's logs and nothing more/);
    }
    // An earlier plan's can still be turned off.
    const older = designed("production-ha");
    const target = { ...older, observability: { ...older.observability, containerInsights: true } };
    const off = applyAwsOverrides(target, ["observability.containerInsights=false"]);
    expect(off.deltaMonthlyUsd).toBe(-5);
  });

  it("Lambda event functions: x86_64 at the x86 duration rate", () => {
    const arm = designed("lean", "lambda-event");
    const x86 = applyAwsOverrides(arm, ["compute.architecture=x86_64"]).target;
    expect(computeUsd(x86) / computeUsd(arm)).toBeCloseTo(
      LAMBDA_GB_SECOND.x86_64 / LAMBDA_GB_SECOND.arm64,
      2,
    );
  });

  it("Lightsail: switching to it reprices the compute as power × scale", () => {
    const fargate = designed("balanced");
    const nano = applyAwsOverrides(fargate, ["compute.service=lightsail-containers"]).target;
    expect(computeUsd(nano)).toBe(7);
    const micro = applyAwsOverrides(nano, ["compute.power=micro", "compute.scale=2"]).target;
    expect(computeUsd(micro)).toBe(20);
  });

  it("Lightsail: a power with no known price is said plainly and left out", () => {
    const set = applyAwsOverrides(designed("lean"), [
      "compute.service=lightsail-containers",
      "compute.power=xlarge",
    ]);
    expect(computeUsd(set.target)).toBe(0);
    expect(set.warnings.join(" ")).toMatch(/no price for the Lightsail power xlarge/);
  });

  it("a stored target in a refused state can still take the --set that fixes it", () => {
    const lambda = applyAwsOverrides(designed("balanced"), ["compute.service=lambda-web"]).target;
    const bad = structuredClone(lambda);
    (bad.components.compute as { config: Record<string, unknown> }).config.architecture = "x86_64";
    const fixed = applyAwsOverrides(bad, ["compute.architecture=arm64"]);
    expect(fixed.target.components.compute?.config.architecture).toBe("arm64");
    expect(computeUsd(fixed.target)).toBeGreaterThan(0);
  });

  it("EC2 + Compose: the design's t4g.micro is its instance, disk and IPv4 address", () => {
    const lean = applyAwsOverrides(designed("lean"), ["compute.service=ec2-compose"]).target;
    expect(computeUsd(lean)).toBeCloseTo(
      EC2_HOURLY["t4g.micro"] * 730 + 20 * GP3_GB_MONTH + IPV4_MONTH,
      1,
    );
  });

  it("EC2 + Compose: a non-Graviton instance type is priced as that type", () => {
    const graviton = applyAwsOverrides(designed("lean"), [
      "compute.service=ec2-compose",
      "compute.instanceType=t4g.small",
    ]);
    const intel = applyAwsOverrides(graviton.target, ["compute.instanceType=t3.small"]);
    expect(intel.deltaMonthlyUsd).toBeCloseTo(
      (EC2_HOURLY["t3.small"] - EC2_HOURLY["t4g.small"]) * 730,
      1,
    );
  });

  it("ECS on EC2: each instance is priced as the set type", () => {
    const graviton = applyAwsOverrides(designed("balanced", "ecs-ec2"), [
      "compute.instanceType=t4g.small",
    ]);
    const intel = applyAwsOverrides(graviton.target, ["compute.instanceType=t3.small"]);
    const count = Number(graviton.target.components.compute?.config.desiredCount);
    expect(count).toBe(2);
    expect(intel.deltaMonthlyUsd).toBeCloseTo(
      count * (EC2_HOURLY["t3.small"] - EC2_HOURLY["t4g.small"]) * 730,
      1,
    );
  });

  it("an instance type with no known price is said plainly and left out of the estimate", () => {
    const set = applyAwsOverrides(designed("lean"), [
      "compute.service=ec2-compose",
      "compute.instanceType=x9z.mega",
    ]);
    expect(computeUsd(set.target)).toBeCloseTo(20 * GP3_GB_MONTH + IPV4_MONTH, 2);
    expect(set.warnings.join(" ")).toMatch(
      /no price for the instance type x9z\.mega[\s\S]*leaves the instance out/,
    );
    expect(set.warnings.join(" ")).toContain("https://aws.amazon.com/ec2/pricing/on-demand/");
  });
});
