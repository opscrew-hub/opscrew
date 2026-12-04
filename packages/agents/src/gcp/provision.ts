/**
 * GCP provision phase orchestration (Feature 039, T3906).
 * Enforces credential check, vendored HCL/WIF workflow rendering, fail-closed GCP SecOps gate,
 * SHA-256 plan-hash-bound approval, out-of-band Secret Manager version writes, and the domain's
 * records (Certificate Manager's DNS authorization CNAME and the domain's A record at the load
 * balancer or the server) written in its Cloudflare zone through a records plan approved by its
 * hash.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudRenderedFile,
  ManagedCloudSecretWrite,
  PlanSummary,
  PolicyResult,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluatePlanPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { managedPlan, markManagedPlanApplied, saveManagedPlan } from "../provision/managed-plan";
import { publishDeployment } from "../provision/steps";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
} from "../shared/managed-dns";
import { GCP_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import {
  type GcpPluginOptions,
  loadGcpPlugin,
  requireGcpTarget,
  resolveGcpConnector,
} from "./loader";

export interface RunGcpProvisionOptions extends GcpPluginOptions {
  readonly engine: IacEngine;
  readonly githubRepo: string;
  readonly plan?: DeployPlan;
  readonly secrets?: readonly ManagedCloudSecretWrite[];
  /** The domain's Cloudflare zone, required when the plan's DNS is on Cloudflare. */
  readonly cloudflare?: ManagedDnsZone;
  readonly planOnly?: boolean;
  /**
   * Every hash given with `--approve`: one that names this cloud's saved plan (from an earlier
   * `--plan-only`) is applied instead of planning again.
   */
  readonly approveHashes?: readonly string[];
  /** When provided (and not `planOnly`), commits and opens the deploy-setup pull request. */
  readonly publish?: {
    readonly git: GitClient;
    readonly github: GitHubSetup;
    readonly push?: boolean;
  };
}

export interface GcpProvisionResult {
  readonly accountId?: string;
  readonly renderedFiles: readonly string[];
  readonly planSummary: PlanSummary;
  readonly policyResults: readonly PolicyResult[];
  readonly applied: boolean;
  readonly applyResult?: IacApplyResult;
  readonly writtenSecretNames: readonly string[];
  /** The records the domain needs (validation, then the app's), as far as the outputs tell. */
  readonly dnsRecords: readonly ManagedDnsRecord[];
  /** The Cloudflare records plan's hash while it waits for approval (`planOnly`). */
  readonly dnsPlanHash?: string;
  /** Deploy-setup pull request result when `options.publish` ran. */
  readonly branch?: string;
  readonly base?: string;
  readonly prUrl?: string;
  readonly published?: boolean;
  readonly pushed?: boolean;
}

function safeRepoPath(root: string, rel: string): string {
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused to write rendered plugin file outside the repository: "${rel}".`,
    );
  }
  const resolved = path.resolve(root, normalized);
  const relBack = path.relative(root, resolved);
  if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused to write rendered plugin file outside the repository: "${rel}".`,
    );
  }
  return resolved;
}

/**
 * The domain's records from the outputs: Certificate Manager's DNS authorization CNAME, and the
 * address the domain points at: the global load balancer's IP (`alb_ip`), else a Compute Engine
 * server's (`app_endpoint`). Cloud Run without the load balancer serves only its `run.app` address.
 */
function syncGcpDns(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    compute: string;
    zone: ManagedDnsZone | undefined;
    outputs: Record<string, unknown>;
    planOnly: boolean;
  },
) {
  const { outputs, plan, compute } = input;
  const address =
    typeof outputs.alb_ip === "string"
      ? outputs.alb_ip
      : compute === "compute-engine" && typeof outputs.app_endpoint === "string"
        ? outputs.app_endpoint
        : undefined;
  return syncManagedDns(deps, {
    plan,
    provider: "Google Cloud",
    zone: input.zone,
    validation: validationPairs(outputs.acme_validation_records).map((pair) => ({
      type: "CNAME",
      name: pair.name,
      content: pair.value,
      purpose:
        "Google Certificate Manager checks this record before it issues the domain's certificate.",
    })),
    address,
    noAddress:
      compute === "cloud-run"
        ? `Cloud Run without the global load balancer serves only its run.app address, so OpsCrew wrote no record for ${plan.dns.domain}: the domain does not reach the app. Choose the load balancer with \`opscrew design --set edge.service=global-alb-cloud-cdn\`, then run \`opscrew provision\` again.`
        : `The Google Cloud ${compute} setup has no address for ${plan.dns.domain} to point at, so OpsCrew wrote no record for the domain itself: the domain does not reach the app yet.`,
    planOnly: input.planOnly,
  });
}

/**
 * Renders the GCP HCL and WIF workflow, plans, runs the GCP policies, applies after the plan-hash
 * approval (a plan without changes is neither asked nor applied), writes Secret Manager versions
 * out-of-band, then writes the domain's records in its Cloudflare zone through a records plan
 * approved by its own hash. With the domain on Cloudflare and no zone, stops before anything
 * changes.
 */
export async function runGcpProvision(
  deps: PhaseDeps,
  options: RunGcpProvisionOptions,
): Promise<GcpProvisionResult> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireGcpTarget(plan);
  requireManagedZone(plan, options.cloudflare, "Google Cloud");
  const plugin = await loadGcpPlugin(deps, options);
  const connector = resolveGcpConnector(plugin, deps, options);

  deps.reporter.step("Verifying Google Cloud credentials");
  const identity = await connector.verifyCredentials();
  if (!identity.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      deps.redactor.redact(identity.error ?? "Google Cloud credential verification failed."),
      { hint: plugin.credentials.instructions },
    );
  }

  const declaredSecretNames = Array.from(
    new Set([
      ...plan.app.env.filter((e) => e.secret).map((e) => e.name),
      ...(options.secrets ?? []).map((s) => s.name),
    ]),
  );

  const hclFiles = plugin.renderHcl({
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    branch: plan.cicd.branch,
    containerPort: plan.app.port,
    ...(declaredSecretNames.length > 0 ? { secretNames: declaredSecretNames } : {}),
  });

  const workflowFile = plugin.renderWorkflow({
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    branch: plan.cicd.branch,
    imageRegistry: plan.cicd.registry === "ghcr" ? "ghcr" : "artifact-registry",
  });

  const renderedFiles: string[] = [];
  const infraDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  await mkdir(infraDir, { recursive: true });

  const writeRendered = async (
    baseDir: string,
    file: ManagedCloudRenderedFile,
  ): Promise<string> => {
    const dest = safeRepoPath(baseDir, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
    const rel = path.relative(deps.paths.root, dest).replace(/\\/g, "/");
    renderedFiles.push(rel);
    return rel;
  };

  for (const file of hclFiles) {
    await writeRendered(infraDir, file);
  }
  // A file rendered before and not now (a binding whose domain went) leaves the plan with it.
  const removed = await removeUnrendered(
    infraDir,
    GCP_RENDERED_FILES,
    hclFiles.map((file) => file.path),
  );
  if (removed.length > 0) deps.reporter.info(removedText(plan.infra.dir, removed));
  safeRepoPath(deps.paths.root, plan.cicd.workflowPath);
  const workflowRendered: RenderedFile = {
    path: plan.cicd.workflowPath,
    content: workflowFile.content,
    kind: "workflow",
    ...(plugin.workflowTemplate !== undefined ? { template: plugin.workflowTemplate } : {}),
  };
  await approveAndWriteRenderedFiles(deps, deps.paths.root, [workflowRendered], {
    what: "the deploy workflow",
  });
  renderedFiles.push(plan.cicd.workflowPath);

  deps.reporter.step("Running OpenTofu init and plan for Google Cloud");
  await options.engine.init(infraDir, { env: deps.env });
  const planned = await managedPlan(deps, {
    cloud: "gcp",
    engine: options.engine,
    dir: infraDir,
    ...(options.approveHashes === undefined ? {} : { approveHashes: options.approveHashes }),
  });
  const planSummary = planned.summary;

  const policyResults = evaluatePlanPolicies(planSummary.planJson, plan);
  const failures = blockingPolicyFailures(policyResults);
  if (failures.length > 0) {
    const details = failures.map((f) => `[${f.policyId}] ${f.message}`).join("; ");
    await deps.audit.append({
      at: deps.clock.now().toISOString(),
      kind: "iac",
      actor: "opscrew",
      action: "gcp-policy-check",
      target: planSummary.planHash,
      decision: "refused",
      detail: deps.redactor.redact(details),
    });
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Blocked GCP plan due to ${failures.length} security policy failure(s): ${deps.redactor.redact(details)}`,
      {
        hint: "Fix the offending resources or record an explicit guardrail exception in `opscrew/plan.yaml` if applicable.",
      },
    );
  }

  // Saved like a server target's plan, so the hash shown can be approved by a later run.
  await saveManagedPlan(deps, planned, policyResults);

  const dnsInput = { plan, compute: target.compute, zone: options.cloudflare };
  if (options.planOnly === true) {
    // The records plan of what an earlier apply left in the state, so a script can approve it too.
    const dns = await syncGcpDns(deps, {
      ...dnsInput,
      outputs: await options.engine.output(infraDir, { env: deps.env }),
      planOnly: true,
    });
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
      ...(dns.pendingHash === undefined ? {} : { dnsPlanHash: dns.pendingHash }),
    };
  }

  const publishIfConfigured = async () => {
    if (options.publish === undefined) return {};
    const { published } = await publishDeployment(deps, {
      git: options.publish.git,
      github: options.publish.github,
      plan,
      files: renderedFiles,
      push: options.publish.push !== false,
      secretsStored: true,
      phase: "provision",
      branch: undefined,
      dependabot: undefined,
    });
    return {
      branch: published.branch,
      base: published.base,
      ...(published.prUrl === undefined ? {} : { prUrl: published.prUrl }),
      published: published.published,
      pushed: published.pushed,
    };
  };

  // Secret values are written only after an approved apply, so with secrets the plan is asked
  // and applied even when it changes nothing.
  if (planChangesNothing(planSummary) && (options.secrets?.length ?? 0) === 0) {
    deps.reporter.success(`The Google Cloud infrastructure of ${plan.app.name} is up to date.`);
    const dns = await syncGcpDns(deps, {
      ...dnsInput,
      outputs: await options.engine.output(infraDir, { env: deps.env }),
      planOnly: false,
    });
    const pr = await publishIfConfigured();
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
      ...pr,
    };
  }

  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: `Apply GCP ${target.preset} plan for ${plan.app.name} (${target.region})`,
    details: `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).`,
    planHash: planSummary.planHash,
    policy: policyResults,
    ...(planSummary.hasDestroy ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `GCP apply was not approved (${decision.reason ?? "declined"}). Nothing was changed in Google Cloud.`,
    );
  }
  await deps.approvals.assertApprovedPlan(planSummary.planHash, {
    allowDestroy: planSummary.hasDestroy,
  });

  deps.reporter.step("Applying approved GCP plan");
  const applyResult = await options.engine.apply(
    infraDir,
    planSummary.planFile,
    {
      approvedPlanHash: planSummary.planHash,
      ...(planSummary.hasDestroy ? { allowDestroy: true } : {}),
    },
    { env: deps.env },
  );
  await requireManagedApplySucceeded(deps, {
    provider: "Google Cloud",
    auditPrefix: "gcp",
    operation: "provision",
    appName: plan.app.name,
    planHash: planSummary.planHash,
    result: applyResult,
  });
  await markManagedPlanApplied(deps, planned, policyResults);

  let writtenSecretNames: readonly string[] = [];
  if (options.secrets !== undefined && options.secrets.length > 0) {
    deps.reporter.step(
      `Writing ${options.secrets.length} secret(s) out-of-band to Google Secret Manager (never stored in Terraform state)`,
    );
    const secretRes = await connector.writeSecrets({
      region: target.region,
      secrets: options.secrets,
    });
    writtenSecretNames = secretRes.written;
    await deps.audit.append({
      at: deps.clock.now().toISOString(),
      kind: "secret-set",
      actor: "opscrew",
      action: "gcp-secrets-write",
      target: planSummary.planHash,
      decision: "allow",
      detail: `Wrote ${writtenSecretNames.length} secret(s) out-of-band: ${writtenSecretNames.join(", ")}`,
    });
  }

  deps.reporter.success(
    `Applied GCP plan for ${plan.app.name} in ${target.region} (plan hash ${planSummary.planHash.slice(0, 12)}).`,
  );

  const dns = await syncGcpDns(deps, {
    ...dnsInput,
    outputs: applyResult.outputs,
    planOnly: false,
  });
  const pr = await publishIfConfigured();

  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    renderedFiles,
    planSummary,
    policyResults,
    applied: true,
    applyResult,
    writtenSecretNames,
    dnsRecords: dns.records,
    ...pr,
  };
}
