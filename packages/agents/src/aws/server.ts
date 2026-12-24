/**
 * An ec2-compose host's deploy setup (#87): it deploys as OpsCrew's servers do, over SSH, so
 * provision waits for the host, pins its SSH host key and stores the deploy secrets in GitHub, as
 * it does for a server it creates.
 */
import { randomBytes } from "node:crypto";
import { OpsCrewError } from "@opscrew/core";
import { caddyDnsModule, usesSharedOriginHeader } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { readEdgeOriginToken, writeEdgeOriginToken } from "../provision/edge-origin-token";
import { buildAppEnvironment, deploySecrets, setDeploySecrets } from "../provision/secrets";
import type { ProvisionServices } from "../provision/types";
import { ensureDeployKey } from "../shared";
import type { AppEnvironment } from "../shared/app-env";
import { isDeployLoginTimeout, readyNewServer } from "../shared/wait";
import { loadAwsPlugin, resolveAwsConnector } from "./loader";

/** Out-of-band reader for a CloudFront KeyValueStore entry (T3415). */
export type GetCloudFrontKvsKeyFn = (input: {
  readonly kvsArn: string;
  readonly key: string;
}) => Promise<{ readonly value: string; readonly etag: string } | undefined>;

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
 * The zone-scoped Cloudflare token Caddy's DNS-01 needs on an ec2-compose host behind CloudFront
 * whose DNS stays on Cloudflare, registered with the redactor; `undefined` when the plan needs
 * none. Provision checks it before the apply too, so a missing token stops the run before any
 * change. Never falls back to the operator's broad `CLOUDFLARE_API_TOKEN`.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when the plan needs it and it is not set.
 */
export function requireCloudflareDnsToken(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: DeployPlan,
): string | undefined {
  if (caddyDnsModule(plan) !== "github.com/caddy-dns/cloudflare") return undefined;
  const raw = deps.env.OPSCREW_CLOUDFLARE_DNS_TOKEN?.trim();
  if (!raw) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      "OPSCREW_CLOUDFLARE_DNS_TOKEN is required for Caddy DNS-01 TLS on AWS ec2-compose behind CloudFront.",
      {
        hint: "Create a zone-scoped Cloudflare API token with only Zone:DNS:Edit for your app's zone, export it as OPSCREW_CLOUDFLARE_DNS_TOKEN, and re-run `opscrew provision`.",
      },
    );
  }
  deps.redactor.addLiteral(raw, "OPSCREW_CLOUDFLARE_DNS_TOKEN");
  return raw;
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
    /** The app's settings as provision gathered them (`AwsProvisionResult.appEnvironment`). */
    environment?: AppEnvironment;
    /** Optional 64-char hex origin-verification token (e.g. synced to CloudFront KVS for ec2-compose). */
    edgeOriginToken?: string;
    /** CloudFront KeyValueStore ARN (from apply output `cloudfront_origin_kvs_arn`) to sync `origin_verify` out-of-band. */
    cloudfrontOriginKvsArn?: string;
    /** Injectable KVS reader for unit tests; defaults to the AWS plugin's `getCloudFrontKvsKey`. */
    getKvsKey?: GetCloudFrontKvsKeyFn;
    /** Injectable KVS writer for unit tests; defaults to the AWS plugin's `putCloudFrontKvsKey`. */
    putKvsKey?: PutCloudFrontKvsKeyFn;
  },
): Promise<{ edgeOriginToken?: string }> {
  const { plan } = input;
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  const environment =
    input.environment ?? (await buildAppEnvironment(deps, plan, input.services, input.host));

  let kvsConnector:
    | { getCloudFrontKvsKey?: GetCloudFrontKvsKeyFn; putCloudFrontKvsKey?: PutCloudFrontKvsKeyFn }
    | undefined;
  const resolveKvs = async () => {
    if (kvsConnector !== undefined) return kvsConnector;
    const plugin = await loadAwsPlugin(deps);
    kvsConnector = resolveAwsConnector(plugin, deps) as {
      getCloudFrontKvsKey?: GetCloudFrontKvsKeyFn;
      putCloudFrontKvsKey?: PutCloudFrontKvsKeyFn;
    };
    return kvsConnector;
  };

  let edgeOriginToken = input.edgeOriginToken;
  let kvsExistingValue: string | undefined;
  if (usesSharedOriginHeader(plan)) {
    // Check CloudFront KVS FIRST: if the live edge already has a valid 64-hex token, prefer it
    // over any stale local file so provision never overwrites KVS ahead of the running host.
    if (input.cloudfrontOriginKvsArn !== undefined) {
      const readKvs =
        input.getKvsKey ??
        (async (req: { readonly kvsArn: string; readonly key: string }) => {
          const conn = await resolveKvs();
          return conn.getCloudFrontKvsKey?.(req);
        });
      const existing = await readKvs({
        kvsArn: input.cloudfrontOriginKvsArn,
        key: "origin_verify",
      });
      if (existing !== undefined && /^[0-9a-f]{64}$/.test(existing.value)) {
        kvsExistingValue = existing.value;
        if (input.edgeOriginToken === undefined) edgeOriginToken = existing.value;
      }
    }
    // Fall back to the local token if KVS is empty (e.g. first bootstrap), then generate fresh.
    if (edgeOriginToken === undefined) {
      const local = await readEdgeOriginToken(deps);
      if (local?.current !== undefined) edgeOriginToken = local.current;
    }
    if (edgeOriginToken === undefined) {
      edgeOriginToken = randomBytes(32).toString("hex");
    }
    deps.redactor.addLiteral(edgeOriginToken, "OPSCREW_EDGE_ORIGIN_TOKEN");
    await writeEdgeOriginToken(deps, { current: edgeOriginToken });
  }

  const cloudflareDnsToken = requireCloudflareDnsToken(deps, plan);

  const secrets = deploySecrets({
    plan,
    host: input.host,
    privateKey: key.privateKeyOpenSsh,
    knownHosts: input.knownHosts,
    environment,
    ...(edgeOriginToken !== undefined ? { edgeOriginToken } : {}),
    ...(cloudflareDnsToken !== undefined ? { cloudflareDnsToken } : {}),
  });
  await setDeploySecrets(deps, input.github, plan, secrets, environment.names, "provision", {
    ...(environment.notes === undefined ? {} : { notes: environment.notes }),
  });

  if (
    edgeOriginToken !== undefined &&
    input.cloudfrontOriginKvsArn !== undefined &&
    kvsExistingValue !== edgeOriginToken
  ) {
    let writeKvs = input.putKvsKey;
    if (writeKvs === undefined) {
      const conn = await resolveKvs();
      if (typeof conn.putCloudFrontKvsKey !== "function") {
        throw new OpsCrewError(
          "ARTIFACT_INVALID",
          "Installed AWS provider plugin does not support writing CloudFront KeyValueStore entries.",
          {
            hint: "Update the plugin with `opscrew plugin add aws` and re-run `opscrew provision`.",
          },
        );
      }
      writeKvs = conn.putCloudFrontKvsKey.bind(conn);
    }
    await writeKvs({
      kvsArn: input.cloudfrontOriginKvsArn,
      key: "origin_verify",
      value: edgeOriginToken,
    });
  }
  return edgeOriginToken !== undefined ? { edgeOriginToken } : {};
}
