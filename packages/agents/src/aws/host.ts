import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { renderCloudInit } from "@opscrew/iac-templates";
import type { AwsTarget } from "@opscrew/plan-schema";

/**
 * The files core adds beside the AWS plugin's HCL (issue #87): for an `ec2-compose` host, the
 * first-boot file its `aws_instance` reads as user data (`file("${path.module}/cloud-init.yaml")`),
 * which is OpsCrew's own server cloud-init (Docker and Compose, the deploy user and its folders,
 * the host firewall). The deploy user gets the project's deploy key (its public half only), as on
 * OpsCrew's servers: the server deploy reaches the host over SSH.
 */
export function awsHostFiles(
  target: AwsTarget,
  deployPublicKey: string,
): ManagedCloudRenderedFile[] {
  if (target.compute !== "ec2-compose") return [];
  return [
    {
      path: "cloud-init.yaml",
      content: renderCloudInit({ sshPublicKey: deployPublicKey.trim(), web: true }),
      kind: "iac",
    },
  ];
}
