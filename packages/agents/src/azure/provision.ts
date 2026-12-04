/**
 * Azure provision phase orchestration (Feature 038, T3806).
 *
 * Enforces every non-negotiable safety boundary in core (Constitution I & IV):
 * 1. Credential verification via injected Azure connector (fail-closed).
 * 2. Vendored readable HCL + keyless GitHub Actions OIDC workflow rendered into repo.
 * 3. `tofu plan` + deterministic `@opscrew/secops` Azure policy gate (hard-blocks any violation).
 * 4. Plan-hash-bound approval (`ApprovalGate.request` + `assertApprovedPlan`) before `apply`.
 * 5. Out-of-band secret writes to Azure Key Vault (never in HCL, `.tfstate`, or logs).
 * 6. The domain's records (the `asuid` TXT verification and the domain's CNAME) written in its
 *    Cloudflare zone through a records plan approved by its hash, then the domain bound to the
 *    Container App or App Service with its managed certificate.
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
import { normalizeHostName, OpsCrewError } from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import { type AzureTarget, type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluatePlanPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { managedPlan, markManagedPlanApplied, saveManagedPlan } from "../provision/managed-plan";
import { publishDeployment } from "../provision/steps";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  appRecord,
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
  zoneHolds,
} from "../shared/managed-dns";
import { AZURE_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import {
  type AzurePluginOptions,
  loadAzurePlugin,
  requireAzureTarget,
  resolveAzureConnector,
} from "./loader";

export interface RunAzureProvisionOptions extends AzurePluginOptions {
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

export interface AzureProvisionResult {
  readonly accountId?: string;
  readonly renderedFiles: readonly string[];
  /** The last infrastructure plan of the run (the domain's binding, when it followed). */
  readonly planSummary: PlanSummary;
  readonly policyResults: readonly PolicyResult[];
  readonly applied: boolean;
  readonly applyResult?: IacApplyResult;
  readonly writtenSecretNames: readonly string[];
  /** The records the domain needs (verification, then the app's), as far as the outputs tell. */
  readonly dnsRecords: readonly ManagedDnsRecord[];
  /** The Cloudflare records plan's hash while it waits for approval (`planOnly`). */
  readonly dnsPlanHash?: string;
  /** The domain is bound to the app (its binding rendered in this run's last plan). */
  readonly domainBound: boolean;
  /**
   * The saved hash of the domain's binding plan when it was not approved in this run (a script's
   * `--approve` can't name a plan made after the records were written): a later
   * `opscrew provision --approve <hash>` applies that very plan.
   */
  readonly bindingPlanHash?: string;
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
 * The target with the domain's binding on its hosting resource (`compute.config.customDomain`).
 * At the zone apex the managed certificate is validated over HTTP (`customDomainValidation`), as
 * Azure requires there; a subdomain's by its CNAME.
 */
function withBinding(target: AzureTarget, apex: boolean): AzureTarget {
  const draft = structuredClone(target);
  const compute = draft.components.compute;
  if (compute !== undefined) {
    compute.config.customDomain = true;
    if (apex) compute.config.customDomainValidation = "HTTP";
  }
  return draft;
}

/** The `asuid` TXT records the outputs list, for the records plan. */
function asuidRecords(outputs: Record<string, unknown>): ManagedDnsRecord[] {
  return validationPairs(outputs.asuid_validation_records).map((pair) => ({
    type: "TXT",
    name: pair.name,
    content: pair.value,
    purpose:
      "Azure checks this record to confirm you own the domain before it binds it to the app.",
    hideContent: true,
  }));
}

/**
 * True when the zone already holds what Azure checks before it binds `domain`, by content and
 * whoever wrote it: the `asuid` TXT record with the value the earlier `outputs` give, and the
 * domain's record pointing at the app's `address` (a CNAME to `app_fqdn`, or an A to `static_ip`
 * at a Container App's zone apex). Without earlier outputs (a first run), false.
 */
async function verifiedInZone(
  zone: ManagedDnsZone,
  domain: string,
  outputs: Record<string, unknown>,
  address: unknown,
): Promise<boolean> {
  const asuid = asuidRecords(outputs);
  if (asuid.length === 0 || typeof address !== "string" || address === "") return false;
  for (const record of [...asuid, appRecord(domain, address, "")]) {
    if (!(await zoneHolds(zone, record))) return false;
  }
  return true;
}

/** One infrastructure plan, approved by its hash and applied (unless it changes nothing). */
interface Round {
  planSummary: PlanSummary;
  policyResults: readonly PolicyResult[];
  applyResult?: IacApplyResult;
  outputs: Record<string, unknown>;
  /** The domain's binding round was not approved: its plan is saved for a later `--approve`. */
  unapproved?: true;
}

/**
 * Renders Azure OpenTofu HCL & keyless OIDC workflow, plans, runs `@opscrew/secops` Azure policies,
 * enforces plan-hash-bound approval, applies (a plan without changes is neither asked nor applied),
 * populates Key Vault secrets out-of-band, then writes the domain's records in its Cloudflare zone
 * through a records plan approved by its own hash. On Container Apps and App Service the domain's
 * binding and managed certificate need those records in DNS first: they are rendered once the zone
 * holds them, so the run that writes them plans the binding next, approved by its own hash. With
 * the domain on Cloudflare and no zone, stops before anything changes.
 */
export async function runAzureProvision(
  deps: PhaseDeps,
  options: RunAzureProvisionOptions,
): Promise<AzureProvisionResult> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireAzureTarget(plan);
  const zone = options.cloudflare;
  requireManagedZone(plan, zone, "Azure");
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);

  deps.reporter.step("Verifying Azure credentials");
  const identity = await connector.verifyCredentials();
  if (!identity.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      deps.redactor.redact(identity.error ?? "Azure credential verification failed."),
      { hint: plugin.credentials.instructions },
    );
  }

  const domain = plan.dns.domain;
  const bindable =
    domain !== undefined &&
    target.components.compute !== undefined &&
    (target.compute === "container-apps" || target.compute === "app-service");
  const apex =
    zone !== undefined &&
    domain !== undefined &&
    normalizeHostName(domain) === normalizeHostName(zone.zoneName);
  // Azure wants a Container App's zone apex as an A record to the environment's IP (`static_ip`).
  const apexIp = apex && target.compute === "container-apps";
  const appType = apexIp ? "A" : "CNAME";
  /** {@link verifiedInZone} with the outputs an earlier apply left in the state (none at first). */
  async function verifiedEarlier(zone: ManagedDnsZone, name: string): Promise<boolean> {
    // Without a state the engine answers no outputs; a failure here is a real one, and going on
    // without the outputs would plan the binding's removal.
    const earlier = await options.engine
      .output(infraDir, { env: deps.env })
      .catch((error: unknown) => {
        throw new OpsCrewError(
          "ENGINE_FAILED",
          deps.redactor.redact(
            `OpsCrew could not read the outputs of the earlier apply in ${plan.infra.dir} (${error instanceof Error ? error.message : String(error)}). They tell it whether ${name} stays bound to the app, so it stopped before planning. Nothing was changed.`,
          ),
          { hint: "Fix the cause shown above, then run `opscrew provision` again.", cause: error },
        );
      });
    return verifiedInZone(zone, name, earlier, addressOf(earlier));
  }
  /** Where the domain points: the environment's IP at a Container App's apex, else `app_fqdn`. */
  const addressOf = (outputs: Record<string, unknown>) =>
    apexIp ? outputs.static_ip : outputs.app_fqdn;
  const infraDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  let bound =
    bindable &&
    (target.components.compute?.config.customDomain === true ||
      (zone !== undefined && (await verifiedEarlier(zone, domain))));

  const renderedFiles = new Set<string>();
  await mkdir(infraDir, { recursive: true });
  const writeRendered = async (baseDir: string, file: ManagedCloudRenderedFile): Promise<void> => {
    const dest = safeRepoPath(baseDir, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
    renderedFiles.add(path.relative(deps.paths.root, dest).replace(/\\/g, "/"));
  };

  /** `binding` marks the round that follows the records, after this run already applied once. */
  const round = async (bind: boolean, binding = false): Promise<Round> => {
    const rendered = bind ? withBinding(target, apex) : target;
    const hclFiles = plugin.renderHcl({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      ...(domain === undefined ? {} : { domain }),
      dnsProvider: plan.dns.provider,
      githubRepo: options.githubRepo,
      branch: plan.cicd.branch,
      containerPort: plan.app.port,
    });
    const workflowFile = plugin.renderWorkflow({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      branch: plan.cicd.branch,
      imageRegistry: plan.cicd.registry === "ghcr" ? "ghcr" : "acr",
    });
    for (const file of hclFiles) await writeRendered(infraDir, file);
    // A file rendered before and not now (a binding whose domain went) leaves the plan with it.
    const removed = await removeUnrendered(
      infraDir,
      AZURE_RENDERED_FILES,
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
    renderedFiles.add(plan.cicd.workflowPath);

    deps.reporter.step("Running OpenTofu init and plan for Azure");
    await options.engine.init(infraDir, { env: deps.env });
    // A plan applied earlier in this run (the round before the domain's binding) is marked
    // applied, so this round plans afresh.
    const planned = await managedPlan(deps, {
      cloud: "azure",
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
        action: "azure-policy-check",
        target: planSummary.planHash,
        decision: "refused",
        detail: deps.redactor.redact(details),
      });
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Blocked Azure plan due to ${failures.length} security policy failure(s): ${deps.redactor.redact(details)}`,
        {
          hint: "Fix the offending resources or record an explicit guardrail exception in `opscrew/plan.yaml` if applicable.",
        },
      );
    }

    // Saved like a server target's plan, so the hash shown can be approved by a later run.
    await saveManagedPlan(deps, planned, policyResults);

    // Secret values are written only after an approved apply, so with secrets the plan is asked
    // and applied even when it changes nothing.
    const nothing = planChangesNothing(planSummary) && (options.secrets?.length ?? 0) === 0;
    if (options.planOnly === true || nothing) {
      if (options.planOnly !== true) {
        deps.reporter.success(`The Azure infrastructure of ${plan.app.name} is up to date.`);
      }
      // What an earlier apply left in the state.
      const outputs = await options.engine.output(infraDir, { env: deps.env });
      return { planSummary, policyResults, outputs };
    }

    const approvalTitle = `Apply Azure ${target.preset} plan for ${plan.app.name} (${target.region})`;
    const approvalDetails = `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).`;
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: approvalTitle,
      details: approvalDetails,
      planHash: planSummary.planHash,
      policy: policyResults,
      ...(planSummary.hasDestroy ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
    });
    // The run already applied its first plan and wrote the records: the binding waits for its own
    // approval, by the saved plan's hash, instead of failing as if nothing had changed.
    if (!decision.approved && binding) {
      return { planSummary, policyResults, outputs: {}, unapproved: true };
    }
    if (!decision.approved) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        `Azure apply was not approved (${decision.reason ?? "declined"}). Nothing was changed in Azure.`,
      );
    }
    await deps.approvals.assertApprovedPlan(planSummary.planHash, {
      allowDestroy: planSummary.hasDestroy,
    });

    deps.reporter.step("Applying approved Azure plan");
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
      provider: "Azure",
      auditPrefix: "azure",
      operation: "provision",
      appName: plan.app.name,
      planHash: planSummary.planHash,
      result: applyResult,
    });
    await markManagedPlanApplied(deps, planned, policyResults);
    deps.reporter.success(
      `Applied Azure plan for ${plan.app.name} in ${target.region} (plan hash ${planSummary.planHash.slice(0, 12)}).`,
    );
    return { planSummary, policyResults, applyResult, outputs: applyResult.outputs };
  };

  let last = await round(bound);
  let bindingPlanHash: string | undefined;
  let applyResult = last.applyResult;

  let writtenSecretNames: readonly string[] = [];
  if (applyResult !== undefined && options.secrets !== undefined && options.secrets.length > 0) {
    deps.reporter.step(
      `Writing ${options.secrets.length} secret(s) out-of-band to Azure Key Vault (never stored in Terraform state)`,
    );
    const kvUri =
      typeof applyResult.outputs.key_vault_uri === "string"
        ? applyResult.outputs.key_vault_uri
        : undefined;
    const secretConnector =
      kvUri !== undefined && options.connector === undefined
        ? resolveAzureConnector(plugin, deps, {
            ...options,
            envOverrides: { AZURE_KEY_VAULT_URL: kvUri },
          })
        : connector;
    const secretRes = await secretConnector.writeSecrets({
      region: target.region,
      secrets: options.secrets,
    });
    writtenSecretNames = secretRes.written;
    await deps.audit.append({
      at: deps.clock.now().toISOString(),
      kind: "secret-set",
      actor: "opscrew",
      action: "azure-secrets-write",
      target: last.planSummary.planHash,
      decision: "allow",
      detail: `Wrote ${writtenSecretNames.length} secret(s) out-of-band: ${writtenSecretNames.join(", ")}`,
    });
  }

  const planOnly = options.planOnly === true;
  const address = addressOf(last.outputs);
  const staticIp = last.outputs.static_ip;
  const dns = await syncManagedDns(deps, {
    plan,
    provider: "Azure",
    zone,
    validation: asuidRecords(last.outputs),
    address: typeof address === "string" ? address : undefined,
    noAddress: `The Azure ${target.compute} setup has no address (the \`${apexIp ? "static_ip" : "app_fqdn"}\` output) for ${domain} to point at, so OpsCrew wrote no record for the domain itself: the domain does not reach the app yet.`,
    planOnly,
    // Without the zone OpsCrew can't tell a root domain, where a Container App needs an A record.
    ...(zone === undefined &&
    domain !== undefined &&
    target.compute === "container-apps" &&
    typeof staticIp === "string"
      ? { rootRecord: appRecord(domain, staticIp, "") }
      : {}),
  });

  // The records are in DNS now (written or already there): the binding can follow.
  const verified =
    dns.plan !== undefined &&
    dns.records.some((record) => record.type === "TXT") &&
    dns.records.some((record) => record.type === appType && record.name === domain);
  if (bindable && !bound && !planOnly && verified) {
    deps.reporter.step(
      `Binding ${domain} to the Azure app with its managed certificate, now that its records are in DNS (a second infrastructure plan)`,
    );
    const bindingRound = await round(true, true);
    if (bindingRound.unapproved === true) {
      bindingPlanHash = bindingRound.planSummary.planHash;
      deps.reporter.info(
        `The domain's binding is not applied yet: its plan is saved (hash ${bindingPlanHash}). The rest of the Azure plan was applied and the records are in DNS. To bind ${domain}, run \`opscrew provision --approve ${bindingPlanHash}\`.`,
      );
    } else {
      last = bindingRound;
      applyResult = last.applyResult ?? applyResult;
      bound = true;
    }
  }

  const pr =
    !planOnly && options.publish !== undefined
      ? await publishDeployment(deps, {
          git: options.publish.git,
          github: options.publish.github,
          plan,
          files: [...renderedFiles],
          push: options.publish.push !== false,
          secretsStored: true,
          phase: "provision",
          branch: undefined,
          dependabot: undefined,
        }).then(({ published }) => ({
          branch: published.branch,
          base: published.base,
          ...(published.prUrl === undefined ? {} : { prUrl: published.prUrl }),
          published: published.published,
          pushed: published.pushed,
        }))
      : {};

  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    renderedFiles: [...renderedFiles],
    planSummary: last.planSummary,
    policyResults: last.policyResults,
    applied: applyResult !== undefined,
    ...(applyResult === undefined ? {} : { applyResult }),
    writtenSecretNames,
    dnsRecords: dns.records,
    ...(dns.pendingHash === undefined ? {} : { dnsPlanHash: dns.pendingHash }),
    domainBound: bound,
    ...(bindingPlanHash === undefined ? {} : { bindingPlanHash }),
    ...pr,
  };
}
