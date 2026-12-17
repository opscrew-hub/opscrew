/**
 * The CPU architecture each AWS compute runs (#87): the one source the design prices, the HCL runs
 * and the deploy workflow builds the image for.
 */
import {
  type AwsComponentDecision,
  type AwsTarget,
  isAwsGravitonInstanceType,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";

/** A CPU architecture AWS compute runs (Lambda's and ECS's names for them). */
export type AwsCpuArchitecture = "arm64" | "x86_64";

/** What `awsComputeArchitecture` reads: the compute kind and its design config. */
export type AwsComputeShape = Pick<AwsTarget, "compute"> & {
  readonly components: { readonly compute?: Pick<AwsComponentDecision, "config"> };
};

/** The computes whose architecture follows their hardware, not `compute.architecture`. */
export const FIXED_ARCHITECTURE_COMPUTES: readonly string[] = [
  "ec2-compose",
  "ecs-ec2",
  "lightsail-containers",
];

/**
 * The CPU architecture the target's compute runs, read from its design config: the one source the
 * HCL runs and the deploy workflow builds the image for (#87).
 * - EC2 (`ec2-compose`, `ecs-ec2`): the instance type's (Graviton is arm64); the design picks t4g.
 * - Lightsail Containers: x86_64. Its docs name no architecture and no setting for one; its nodes
 *   run amd64 images (arm64-only images fail there with "exec format error").
 * - Fargate and Lambda event functions: `compute.architecture` (`arm64`, the default the design
 *   prices, or `x86_64`).
 * - Lambda Web Functions: arm64 only. AWS's price list names their rates for Arm only, so x86_64
 *   is refused.
 *
 * A `compute.architecture` that isn't arm64 or x86_64, or that differs from what an EC2 or
 * Lightsail compute runs, is refused in plain words.
 *
 * `targetArch()` in `@opscrew/plan-schema` mirrors this without refusing anything; a change here
 * changes it too (`architecture.test.ts` compares them).
 */
export function awsComputeArchitecture(target: AwsComputeShape): AwsCpuArchitecture {
  const cfg = target.components.compute?.config ?? {};
  const set = cfg.architecture;
  if (set !== undefined && set !== "arm64" && set !== "x86_64") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.architecture "${String(set)}" is not one AWS runs. Set it to arm64 or x86_64 (--set compute.architecture=arm64) and try again.`,
    );
  }
  if (target.compute === "lambda-web" && set === "x86_64") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "compute.architecture is x86_64, but OpsCrew's Lambda Web Functions run on arm64 only, since AWS lists their prices for Arm alone. Set compute.architecture=arm64, or pick a compute that runs x86_64 (--set compute.service=ecs-fargate).",
    );
  }
  if (!FIXED_ARCHITECTURE_COMPUTES.includes(target.compute)) return set ?? "arm64";

  const runs: AwsCpuArchitecture =
    target.compute === "lightsail-containers"
      ? "x86_64"
      : typeof cfg.instanceType !== "string" || isAwsGravitonInstanceType(cfg.instanceType)
        ? "arm64"
        : "x86_64";
  if (set !== undefined && set !== runs) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      target.compute === "lightsail-containers"
        ? `compute.architecture is ${set}, but Lightsail Containers run only x86_64. Set compute.architecture=x86_64, or pick a compute that runs ${set} (--set compute.service=ecs-fargate).`
        : `compute.architecture is ${set}, but ${target.compute} runs the instance type's architecture (${runs} for ${typeof cfg.instanceType === "string" ? cfg.instanceType : "the default t4g"}). Pick an instance type for ${set} with --set compute.instanceType=<type> (Graviton types such as t4g are arm64), or set compute.architecture=${runs}.`,
    );
  }
  return runs;
}
