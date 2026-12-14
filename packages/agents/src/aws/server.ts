/**
 * An ec2-compose host's deploy setup (#87): it deploys as OpsCrew's servers do, over SSH, so
 * provision waits for the host, pins its SSH host key and stores the deploy secrets in GitHub, as
 * it does for a server it creates.
 */
import { randomBytes } from "node:crypto";
import { OpsCrewError } from "@opscrew/core";
import { usesSharedOriginHeader } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { buildAppEnvironment, deploySecrets, setDeploySecrets } from "../provision/secrets";
import type { ProvisionServices } from "../provision/types";
import { ensureDeployKey } from "../shared";
import { isDeployLoginTimeout, readyNewServer } from "../shared/wait";
import { loadAwsPlugin, resolveAwsConnector } from "./loader";

/** Out-of-band writer for a CloudFront KeyValueStore entry (T3415). */
export type PutCloudFrontKvsKeyFn = (input: {
  readonly kvsArn: string;
  readonly key: string;
  readonly value: string;
}) => Promise<{ readonly etag: string }>;

/** How the host is named in what provision says, and where its console is. */
const EC2_PROFILE = {
  id: "aws",
  displayName: "AWS",
  serverNoun: "EC2 instance",
  consoleUrl: "https://console.aws.amazon.com/ec2/",
} as const;

/** How to replace a host whose first boot never added the deploy key, in `infraDir`. */
export function replaceHostHint(infraDir: string): string {
  return `Back up any data on the host first (including any on-host database). Then replace it so its first boot adds the key: in ${infraDir}, run \`tofu apply -replace=aws_instance.app\` (or \`terraform\`). Note that running OpenTofu/Terraform directly bypasses OpsCrew's plan-hash approval and audit log, and permanently deletes everything stored on the old instance (the Elastic IP moves to the new host, and the next deploy puts the app back).`;
}

/**
 * Waits until the host at `host` accepts SSH and its first boot is done, and pins its SSH host key.
 * An existing host (`created !== true`) that answers SSH but never lets the deploy user in booted
 * without the deploy key (one an earlier OpsCrew created, which reached it through Systems
 * Manager): the stop says to replace it, on every run until it is. A host created in this run keeps
 * its original first-boot timeout error instead of advising a destructive replacement.
 */
export async function readyEc2ComposeHost(
  deps: PhaseDeps,
  input: {
    host: string;
    again: string;
    services: Pick<ProvisionServices, "tcpConnect" | "remote" | "sleep" | "now">;
    infraDir?: string;
    /** True when this provision run just created or replaced `aws_instance.app`. */
    created?: boolean;
  },
): Promise<{ host: string; knownHosts: string }> {
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  try {
    const pinned = await readyNewServer(deps, {
      host: input.host,
      server: "EC2 instance",
      profile: EC2_PROFILE,
      keyFile: key.privateKeyFile,
      again: input.again,
      services: input.services,
    });
    return { host: input.host, knownHosts: pinned.knownHostsLines };
  } catch (error) {
    if (input.created !== true && isDeployLoginTimeout(error)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The EC2 instance at ${input.host} answers SSH but doesn't let OpsCrew's deploy key in, so a deploy can't reach it. It was most likely created before OpsCrew deployed ec2-compose over SSH, and booted without the key.`,
        { hint: replaceHostHint(input.infraDir ?? "the infrastructure folder") },
      );
    }
    throw error;
  }
}

/**
 * Stores the deploy workflow's secrets in GitHub, after their approval: the host's address and
 * pinned SSH host key, the deploy key, and the app's settings (`OPSCREW_APP_ENV`, from `.env` or
 * asked), as for a server OpsCrew creates. Values never reach the reporter or the audit log.
 */
export async function storeEc2ComposeDeploySecrets(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    github: GitHubSetup;
    host: string;
    knownHosts: string;
    services: ProvisionServices;
    /** Optional 64-char hex origin-verification token (e.g. synced to CloudFront KVS for ec2-compose). */
    edgeOriginToken?: string;
    /** CloudFront KeyValueStore ARN (from apply output `cloudfront_origin_kvs_arn`) to sync `origin_verify` out-of-band. */
    cloudfrontOriginKvsArn?: string;
    /** Injectable KVS writer for unit tests; defaults to the AWS plugin's `putCloudFrontKvsKey`. */
    putKvsKey?: PutCloudFrontKvsKeyFn;
  },
): Promise<{ edgeOriginToken?: string }> {
  const { plan } = input;
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  const environment = await buildAppEnvironment(deps, plan, input.services, input.host);
  const edgeOriginToken =
    input.edgeOriginToken ??
    (usesSharedOriginHeader(plan) ? randomBytes(32).toString("hex") : undefined);
  if (edgeOriginToken !== undefined) {
    deps.redactor.addLiteral(edgeOriginToken, "OPSCREW_EDGE_ORIGIN_TOKEN");
  }
  const secrets = deploySecrets({
    plan,
    host: input.host,
    privateKey: key.privateKeyOpenSsh,
    knownHosts: input.knownHosts,
    environment,
    ...(edgeOriginToken !== undefined ? { edgeOriginToken } : {}),
  });
  await setDeploySecrets(deps, input.github, plan, secrets, environment.names, "provision");
  if (edgeOriginToken !== undefined && input.cloudfrontOriginKvsArn !== undefined) {
    let writeKvs = input.putKvsKey;
    if (writeKvs === undefined) {
      const plugin = await loadAwsPlugin(deps);
      const connector = resolveAwsConnector(plugin, deps) as {
        putCloudFrontKvsKey?: PutCloudFrontKvsKeyFn;
      };
      if (typeof connector.putCloudFrontKvsKey !== "function") {
        throw new OpsCrewError(
          "ARTIFACT_INVALID",
          "Installed AWS provider plugin does not support writing CloudFront KeyValueStore entries.",
          {
            hint: "Update the plugin with `opscrew plugin add aws` and re-run `opscrew provision`.",
          },
        );
      }
      writeKvs = connector.putCloudFrontKvsKey.bind(connector);
    }
    await writeKvs({
      kvsArn: input.cloudfrontOriginKvsArn,
      key: "origin_verify",
      value: edgeOriginToken,
    });
  }
  return edgeOriginToken !== undefined ? { edgeOriginToken } : {};
}
