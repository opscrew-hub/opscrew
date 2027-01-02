/**
 * How visitors reach an app in the user's cluster (feature 111, T11117): with its domain on
 * Cloudflare, OpsCrew creates the tunnel that runs in the namespace, or the record at the Ingress
 * controller's address, through the infrastructure plan's own approval (`iac-apply`) as on every
 * other target. The tunnel's token stays in memory until it is in a Secret in the namespace. With
 * another DNS provider the user gets the exact record to add.
 */
import { isIP } from "node:net";
import { join } from "node:path";
import type { K8sClient, K8sWaitOptions } from "@opscrew/connector-kubernetes";
import { isPublicAddress } from "@opscrew/connector-ssh-host";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  INGRESS_ADDRESS_VARIABLE,
  k8sWorkloadName,
  kubernetesCloudflare,
  kubernetesTarget,
  type RenderedFile,
  renderInfra,
} from "@opscrew/iac-templates";
import { type DeployPlan, type Requirements, webProcessOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { stringOutput } from "../shared/engine";
import { approveAndWriteRenderedFiles } from "../shared/files";
import type { CloudflareSetup } from "./credentials";
import {
  findSavedPlan,
  type PlanAndApplyResult,
  planAndApply,
  ROTATION_PLAN_SUFFIX,
} from "./plan-apply";
import { deploymentRenderContext } from "./render";
import { provisionEngine } from "./steps";
import { BACKUPS_PLAN_SUFFIX } from "./storage";
import type { ProvisionOptions } from "./types";

/** The Ingress controller's public address, when the cluster doesn't say it. */
export const INGRESS_ADDRESS_VAR = "OPSCREW_INGRESS_ADDRESS";

/** How long provision waits for a new Ingress to get its address. */
const ADDRESS_TIMEOUT_MS = 120_000;
const ADDRESS_INTERVAL_MS = 5_000;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Where the app's Ingress is reached: its address, or why OpsCrew has none to point a record at. */
export type IngressAddress =
  | { readonly address: string }
  | { readonly address?: undefined; readonly reason: string };

/** `OPSCREW_INGRESS_ADDRESS`, checked to be a public address or a hostname. */
export function givenIngressAddress(deps: Pick<PhaseDeps, "env">): string | undefined {
  const given = deps.env[INGRESS_ADDRESS_VAR]?.trim();
  if (!given) return undefined;
  if (isIP(given) !== 0 ? isPublicAddress(given) : HOSTNAME.test(given)) return given;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${INGRESS_ADDRESS_VAR} is not a public IP address or a hostname. Nothing was changed.`,
    { hint: "Set it to the address your Ingress controller is reached at from the internet." },
  );
}

/** The addresses the app's Ingress has got from its controller. */
async function ingressAddresses(client: K8sClient, plan: DeployPlan): Promise<string[]> {
  const ingress = await client.getResource(kubernetesTarget(plan).namespace, {
    apiVersion: "networking.k8s.io/v1",
    kind: "Ingress",
    name: k8sWorkloadName(plan.app.name, "web"),
  });
  const status = ingress?.status as
    | { loadBalancer?: { ingress?: { ip?: unknown; hostname?: unknown }[] } }
    | undefined;
  return (status?.loadBalancer?.ingress ?? []).flatMap(({ ip, hostname }) =>
    [ip, hostname].filter((value): value is string => typeof value === "string" && value !== ""),
  );
}

/**
 * The address the domain's record gets: the user's {@link INGRESS_ADDRESS_VAR}, else the public
 * one the cluster shows on the app's Ingress. With `wait`, a new Ingress has two minutes to get
 * one. A private address is never published: it would lead visitors nowhere.
 */
export async function ingressAddress(
  deps: Pick<PhaseDeps, "env">,
  client: K8sClient,
  plan: DeployPlan,
  wait?: K8sWaitOptions | true,
): Promise<IngressAddress> {
  const given = givenIngressAddress(deps);
  if (given !== undefined) return { address: given };
  const options = wait === true || wait === undefined ? {} : wait;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const until = now() + (options.timeoutMs ?? ADDRESS_TIMEOUT_MS);
  for (;;) {
    const found = await ingressAddresses(client, plan);
    const usable =
      found.find((value) => isIP(value) === 4 && isPublicAddress(value)) ??
      found.find((value) => isIP(value) === 0 && HOSTNAME.test(value)) ??
      found.find((value) => isIP(value) === 6 && isPublicAddress(value));
    if (usable !== undefined) return { address: usable };
    if (found.length > 0) {
      return {
        reason:
          "the cluster shows only a private address for the app's Ingress, which visitors on the internet can't reach",
      };
    }
    if (wait === undefined || now() >= until) {
      return { reason: "the app's Ingress has no address yet: its controller hasn't given it one" };
    }
    await sleep(options.intervalMs ?? ADDRESS_INTERVAL_MS);
  }
}

/** How to go on once the address is known. */
export function addressHint(command: string): string {
  return `Check that your Ingress controller has a public address (\`kubectl get ingress\` shows it), or set ${INGRESS_ADDRESS_VAR} to the address it is reached at, then run \`${command}\` again.`;
}

/**
 * The records the user adds at another DNS provider, exactly as they go in; `undefined` for an app
 * OpsCrew makes the records of, or one no visitor reaches.
 */
export function recordsToAdd(plan: DeployPlan, address: string | undefined): string[] | undefined {
  const { domain, www } = plan.dns;
  if (domain === undefined || webProcessOf(plan) === undefined) return undefined;
  if (kubernetesCloudflare(plan) !== undefined || kubernetesTarget(plan).tunnel !== undefined) {
    return undefined;
  }
  const version = address === undefined ? undefined : isIP(address);
  const type = version === undefined || version === 4 ? "A" : version === 6 ? "AAAA" : "CNAME";
  const value = address ?? "<your Ingress controller's public address>";
  return [
    `  ${type}  ${domain}  ${value}`,
    ...(www ? [`  CNAME  www.${domain}  ${domain}`] : []),
    ...(type === "CNAME"
      ? [
          `  (If ${domain} is the zone itself, your DNS provider may allow no CNAME there: use its ALIAS or ANAME record.)`,
        ]
      : []),
  ];
}

/** Marks a root OpsCrew wrote for an app in a cluster (`kubernetesRoot`). */
const CLUSTER_ROOT = /Ingress controller's|connector runs in the app's namespace/;

/**
 * Whether `<infra>/main.tf` is one OpsCrew wrote for a server this app had before. Its state holds
 * that server, so planning the cluster's records in its place would delete it.
 */
export async function hasEarlierRoot(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<boolean> {
  const text = await readTextIfExists(join(deps.paths.root, plan.infra.dir, "main.tf"));
  return (
    text !== undefined && /^# Generated by OpsCrew from /m.test(text) && !CLUSTER_ROOT.test(text)
  );
}

/** Stops before any change while the folder of the app's infrastructure describes a server. */
export async function requireOwnRoot(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: DeployPlan,
): Promise<void> {
  if (!(await hasEarlierRoot(deps, plan))) return;
  if (kubernetesCloudflare(plan) === undefined) {
    deps.reporter.info(
      `${plan.infra.dir}/main.tf describes the server this app had before, so OpsCrew doesn't run it for the cluster. Delete that folder once you no longer need it.`,
    );
    return;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.infra.dir} still describes the server this app had before, and planning the cluster's DNS there would delete that server. Nothing was changed.`,
    {
      hint: `If you still have that server, remove it first: check out the commit whose opscrew/plan.yaml names it and run \`opscrew destroy\` there. Then delete ${plan.infra.dir}, commit, and run the command again.`,
    },
  );
}

/** The saved infrastructure plan that a hash given with `--approve` names, not applied yet. */
async function savedPlan(
  deps: Pick<PhaseDeps, "paths">,
  hashes: readonly string[],
): Promise<string | undefined> {
  for (const hash of hashes) {
    const saved = await findSavedPlan(deps.paths, hash);
    if (saved === undefined || saved.appliedAt !== undefined) continue;
    const others = [ROTATION_PLAN_SUFFIX, BACKUPS_PLAN_SUFFIX];
    if (!others.some((suffix) => saved.planFile.endsWith(suffix))) return hash;
  }
  return undefined;
}

/** What {@link applyClusterCloudflare} did: the plan's outcome, its files and the tunnel's token. */
export interface ClusterCloudflare {
  readonly result: PlanAndApplyResult;
  readonly files: RenderedFile[];
  /** The tunnel connector's token, once the tunnel exists. */
  readonly tunnelToken?: string;
}

/**
 * Writes the app's Cloudflare root (after the `repo-write` approval), then plans it and applies it
 * after the `iac-apply` approval bound to its hash. `address` goes to the engine as a variable, so
 * no committed file holds it.
 */
export async function applyClusterCloudflare(
  deps: PhaseDeps,
  options: ProvisionOptions,
  input: {
    plan: DeployPlan;
    requirements: Requirements | undefined;
    repository: { owner: string; repo: string };
    cloudflare: CloudflareSetup;
    /** The Ingress controller's address; the tunnel needs none. */
    address?: string;
    command: string;
  },
): Promise<ClusterCloudflare> {
  const { plan, address, command } = input;
  const files = await clusterCloudflareFiles(deps, input);
  await approveAndWriteRenderedFiles(deps, deps.paths.root, files, {
    what: "the app's Cloudflare root",
    refused: "Nothing was written, and nothing was changed at Cloudflare.",
  });
  const { engine, env: engineEnv } = await provisionEngine(deps, plan, options);
  const env = {
    ...engineEnv,
    ...(address === undefined ? {} : { [INGRESS_ADDRESS_VARIABLE]: address }),
  };
  const dir = join(deps.paths.root, plan.infra.dir);
  const saved = await savedPlan(deps, options.approveHashes ?? []);
  const result = await planAndApply(deps, {
    engine,
    env,
    dir,
    deployPlan: plan,
    files,
    command,
    phase: "provision",
    costDelta: null,
    ...(options.planOnly === true ? { planOnly: true } : {}),
    ...(saved !== undefined ? { approvePlanHash: saved } : {}),
  });
  if (address !== undefined) return { result, files };
  // A plan alone has no new outputs, but a tunnel an earlier run made has its token already.
  const token =
    stringOutput(result.outputs, "tunnel_token") ??
    stringOutput(await engine.output(dir, { env }).catch(() => ({})), "tunnel_token");
  if (token !== undefined) deps.redactor.addLiteral(token, "tunnel_token");
  return { result, files, ...(token === undefined ? {} : { tunnelToken: token }) };
}

/** The files of the app's Cloudflare root; none without a domain on Cloudflare. */
export async function clusterCloudflareFiles(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    requirements: Requirements | undefined;
    repository: { owner: string; repo: string };
    cloudflare: CloudflareSetup | undefined;
  },
): Promise<RenderedFile[]> {
  if (input.cloudflare === undefined || kubernetesCloudflare(input.plan) === undefined) return [];
  const ctx = await deploymentRenderContext(deps, {
    plan: input.plan,
    requirements: input.requirements,
    github: input.repository,
    deployPublicKey: "",
    cloudflare: input.cloudflare,
  });
  return renderInfra(input.plan, ctx);
}
