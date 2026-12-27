import { AWS_CLOUDFRONT_EDGE_SERVICE } from "./aws";

/**
 * True for a managed cloud's server that OpsCrew's deploy reaches over SSH and runs the app's
 * containers on, as on a server of its own: what holds there holds on it too. The one place that
 * says which cloud has such a server (feature 119).
 */
export function isCloudHostTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: "aws" }> & { compute: "ec2-compose" } {
  return target.provider === "aws" && "compute" in target && target.compute === "ec2-compose";
}

/**
 * True for {@link isCloudHostTarget} behind the cloud's own content network (Amazon CloudFront),
 * which reaches the server with OpsCrew's origin header.
 */
export function hasCloudFront<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: "aws" }> & { compute: "ec2-compose" } {
  if (!isCloudHostTarget(target)) return false;
  const { components } = target as {
    components?: Readonly<Record<string, { service?: string } | undefined>>;
  };
  return components?.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE;
}
