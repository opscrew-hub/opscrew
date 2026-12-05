/**
 * An ec2-compose host's deploy setup (#87): it deploys as OpsCrew's servers do, over SSH, so
 * provision waits for the host, pins its SSH host key and stores the deploy secrets in GitHub, as
 * it does for a server it creates.
 */
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { buildAppEnvironment, deploySecrets, setDeploySecrets } from "../provision/secrets";
import type { ProvisionServices } from "../provision/types";
import { ensureDeployKey } from "../shared";
import { readyNewServer } from "../shared/wait";

/** How the host is named in what provision says, and where its console is. */
const EC2_PROFILE = {
  id: "aws",
  displayName: "AWS",
  serverNoun: "EC2 instance",
  consoleUrl: "https://console.aws.amazon.com/ec2/",
} as const;

/** How to replace a host whose first boot never added the deploy key, in `infraDir`. */
export function replaceHostHint(infraDir: string): string {
  return `Replace it so its first boot adds the key: in ${infraDir}, run \`tofu apply -replace=aws_instance.app\` (or \`terraform\`). Its address stays (the Elastic IP moves to the new host); nothing on the old host is kept, and the next deploy puts the app back.`;
}

/**
 * Waits until the host at `host` accepts SSH and its first boot is done, and pins its SSH host key.
 * A host that answers SSH but never lets the deploy user in booted without the deploy key (one an
 * earlier OpsCrew created, which reached it through Systems Manager): the stop says to replace it,
 * on every run until it is.
 */
export async function readyEc2ComposeHost(
  deps: PhaseDeps,
  input: {
    host: string;
    again: string;
    services: Pick<ProvisionServices, "tcpConnect" | "remote" | "sleep" | "now">;
    infraDir?: string;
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
    if (error instanceof OpsCrewError && error.message.includes("did not let the deploy user in")) {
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
  },
): Promise<void> {
  const { plan } = input;
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  const environment = await buildAppEnvironment(deps, plan, input.services, input.host);
  const secrets = deploySecrets({
    plan,
    host: input.host,
    privateKey: key.privateKeyOpenSsh,
    knownHosts: input.knownHosts,
    environment,
  });
  await setDeploySecrets(deps, input.github, plan, secrets, environment.names, "provision");
}
