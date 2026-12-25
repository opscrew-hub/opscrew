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
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudRenderedFile,
  ManagedCloudSecretWrite,
  PlanSummary,
  PolicyResult,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, requireWebProcess } from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluatePlanPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { databaseTlsText } from "../design/database-tls";
import { managedRenderInputs } from "../design/managed-php";
import { commandFlags } from "../environments/choice";
import { managedPlan, markManagedPlanApplied, saveManagedPlan } from "../provision/managed-plan";
import {
  gatherManagedValues,
  hasManagedValues,
  leftStorageKeys,
  type ManagedStore,
  type ManagedValues,
  managedBuildInputs,
  managedValuesText,
  requireListedVariables,
  sharedKeysLeft,
  storeManagedValues,
  tooLong,
} from "../provision/managed-values";
import { managedCloudVariableInputs } from "../provision/publish";
import { type RunningCompute, runningVariables } from "../provision/running-variables";
import type { ProvisionServices } from "../provision/types";
import { storageVariableKind } from "../shared/app-env";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import {
  bucketSignIn,
  COPY_AGAIN,
  connectedBucketValue,
  MANAGED_BUCKET,
  SIGN_LINKS_TEXT,
  sharedServerText,
} from "../shared/cloud-bucket";
import { deletedDataTexts, requireBucketKept } from "../shared/cloud-data";
import { DATA_TASK_NAME, dataTaskInput, dataTaskText } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { approveAndWriteRenderedFiles, readValidJson } from "../shared/files";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  beforeChanges,
  previousOutputs,
  provisionCommand,
  stateAddresses,
} from "../shared/managed-cloud";
import {
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
} from "../shared/managed-dns";
import { GCP_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import { placeOf } from "../shared/managed-place";
import { releaseTaskText, serverReleaseText } from "../shared/release-task";
import { fileRulesInput } from "../snapshot/cloud-files-rules";
import { deletesOldVersions, fileVersionsText } from "../snapshot/cloud-files-text";
import { planFileKey, writeFileKey } from "./file-key";
import {
  type GcpPluginOptions,
  loadGcpPlugin,
  requireGcpTarget,
  resolveGcpConnector,
} from "./loader";
import {
  appliedProject,
  earlierResources,
  gcpSecretId,
  inProject,
  plannedProject,
  requireProject,
} from "./project";

const CLOUD_RUN: RunningCompute = {
  computeKind: "cloud-run",
  address: "google_cloud_run_v2_service.app",
  title: "the app's Cloud Run service",
  removal: "in the Cloud Run console, with a new revision",
};

/** The role OpsCrew makes before each server, since 0.2.18, and so before it updates an older one. */
const SERVER_MARK = "google_project_iam_member.deploy_reads_project";

/** The app's right to sign links to its files. */
const SIGNS_LINKS = "google_service_account_iam_member.runtime_signs_links";

/** Where the settings of an app on an earlier OpsCrew's server are. */
const SERVER_SETTINGS = "/opt/opscrew/compose.yml on the app's server";

export interface RunGcpProvisionOptions extends GcpPluginOptions {
  readonly engine: IacEngine;
  readonly githubRepo: string;
  readonly plan?: DeployPlan;
  readonly secrets?: readonly ManagedCloudSecretWrite[];
  /**
   * How provision asks for the app's values (issue #540). Without it, `secrets` are written as they
   * are and nothing is gathered.
   */
  readonly valueServices?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  /** The domain's Cloudflare zone, required when the plan's DNS is on Cloudflare. */
  readonly cloudflare?: ManagedDnsZone;
  readonly planOnly?: boolean;
  /** Waits between two tries of a write. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Every hash given with `--approve`: one that names this cloud's saved plan (from an earlier
   * `--plan-only`) is applied instead of planning again.
   */
  readonly approveHashes?: readonly string[];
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
}

/** Keeps whether the server's settings are still those of an earlier OpsCrew. */
async function keepEarlierServer(deps: PhaseDeps, earlier: boolean): Promise<void> {
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  if ((kept?.earlierServer === true) === earlier) return;
  await changeGenerated(deps, ({ earlierServer: _before, ...values }) => ({
    ...values,
    ...(earlier ? { earlierServer: true } : {}),
  }));
}

/** Where the app's values go. */
const STORE = "Google Cloud's Secret Manager";

/** The app's own address without a domain: Cloud Run's, or the server's over plain HTTP. */
function gcpAppUrl(outputs: Readonly<Record<string, unknown>>): string | undefined {
  const { app_endpoint: address } = outputs;
  if (typeof address !== "string" || address === "") return undefined;
  return address.includes("://") ? address : `http://${address}`;
}

/**
 * What the approval says when the app gets its way into the bucket: that new copies of a version
 * that runs already use it right after the apply, with the order to follow, and who else on the
 * app's server can. Each sentence after a space.
 */
async function storageAccessText(
  plan: DeployPlan,
  input: {
    changes: PlanSummary["changes"];
    outputs: Readonly<Record<string, unknown>>;
    /** The app gets a key for it. */
    due: boolean;
    values: Pick<ManagedValues, "changes">;
  },
): Promise<string> {
  const { changes, outputs, due, values } = input;
  const signIn = bucketSignIn(plan);
  if (signIn === undefined || plan.target.provider !== "gcp") return "";
  const unsigned =
    signIn === "google" &&
    changes.some(({ address, action }) => address === SIGNS_LINKS && action === "delete")
      ? ` This plan takes away the app's right to sign links to its files. ${SIGN_LINKS_TEXT} instead of approving this.`
      : "";
  const { compute } = plan.target;
  const makes = (type: string) =>
    changes.some(
      (one) => one.type === type && one.name !== DATA_TASK_NAME && one.action === "create",
    );
  const server =
    compute === "compute-engine" && (due || makes("google_storage_bucket_iam_member"))
      ? `${unsigned} ${sharedServerText(signIn)}`
      : unsigned;
  if (compute !== "cloud-run" || gcpAppUrl(outputs) === undefined) return server;
  const named = new Set(
    plan.app.env.flatMap(({ name, source }) =>
      source === "derived" &&
      connectedBucketValue(name, storageVariableKind(name), plan) === MANAGED_BUCKET
        ? [name]
        : [],
    ),
  );
  const { values: written, waiting } = await values.changes(outputs);
  if (![...written.map(({ name }) => name), ...waiting].some((name) => named.has(name))) {
    return server;
  }
  return `${server} The app then looks for its files in its bucket: new copies of the version that runs now do so right after this apply, before any deploy. ${
    makes("google_storage_bucket")
      ? `OpsCrew makes the bucket, and it is empty: approve this when nobody uploads files, copy the files as soon as the bucket is there, then deploy, and ${COPY_AGAIN}.`
      : `So copy the files that the app needs to the bucket before you approve this, deploy after it, and ${COPY_AGAIN}.`
  }`;
}

/** Where the app's values go: `connector` writes each to the app's own secret for it. */
export function gcpValueStore(
  connector: ManagedCloudConnector,
  region: string,
  app: { plan: DeployPlan; environment: string },
): ManagedStore {
  return {
    provider: "gcp",
    connector,
    region,
    store: STORE,
    writes: (list) =>
      list.map(({ name, value }) => ({
        store: "secret-manager",
        name: gcpSecretId(app.plan.app.name, app.environment, name),
        value,
      })),
  };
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
  const { region } = target;
  const infraDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  const outputs = await previousOutputs(options.engine, infraDir, deps.env);
  const plugin = await loadGcpPlugin(deps, options);
  // The app's own project, whatever GOOGLE_CLOUD_PROJECT names in this terminal.
  const { account } = await placeOf(deps, plan, outputs);
  const connector = resolveGcpConnector(plugin, inProject(deps, account), options);

  deps.reporter.step("Verifying Google Cloud credentials");
  const identity = await connector.verifyCredentials();
  if (!identity.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      deps.redactor.redact(identity.error ?? "Google Cloud credential verification failed."),
      { hint: plugin.credentials.instructions },
    );
  }

  const again = await provisionCommand(deps);
  const held = (await stateAddresses(options.engine, infraDir, deps.env)) ?? [];
  const runs = held.some((address) => address.startsWith("google_cloud_run_v2_service."))
    ? CLOUD_RUN
    : undefined;
  const running = await beforeChanges(deps, () =>
    runningVariables(deps, {
      plan,
      connector,
      engine: options.engine,
      region,
      runs,
      stored: connector,
      again,
    }),
  );
  // OpsCrew 0.2.17 gave a server's app no settings: the user put them on the server by hand. An
  // apply that stopped halfway may have made the mark, and says so on this computer.
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  const earlierServer =
    held.some((address) => address.startsWith("google_compute_instance.")) &&
    (!held.includes(SERVER_MARK) || kept?.earlierServer === true);
  if (earlierServer) {
    await requireListedVariables(deps, { plan, replaced: SERVER_SETTINGS, again });
  }
  const values = await beforeChanges(deps, () =>
    gatherManagedValues(deps, {
      plan,
      plugin,
      connector,
      region,
      outputs,
      held,
      unread: async () => earlierServer,
      ...(runs === undefined ? {} : { runs: { computeKind: runs.computeKind } }),
      running,
      server: held.some((address) => address.startsWith("google_compute_instance.")),
      ...(earlierServer ? { replaced: SERVER_SETTINGS } : {}),
      appUrl: gcpAppUrl,
      planOnly: options.planOnly === true,
      refuses: (list) =>
        tooLong(list, 64 * 1024, "Secret Manager", "Shorten it, then run opscrew provision again."),
      ...(options.valueServices === undefined ? {} : { services: options.valueServices }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      again,
    }),
  );

  // The store keeps them, and the app doesn't get them.
  const staying = await beforeChanges(deps, () => sharedKeysLeft(deps, plan, connector, region));
  const settings = managedRenderInputs(plan);
  const web = requireWebProcess(plan, "the Google Cloud render");
  const hclFiles = plugin.renderHcl({
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    branch: plan.cicd.branch,
    containerPort: web.port,
    ...dataTaskInput(plugin, target),
    ...(values.names.length + staying.length > 0
      ? { secretNames: [...values.names, ...staying] }
      : {}),
    ...settings,
    ...(held.length > 0 ? { stateResources: held } : {}),
    ...(await fileRulesInput(deps, { plan, connector, outputs, held })),
    ...(await deployedDatabaseInput(deps, {
      plan,
      connector,
      engine: options.engine,
      infraDir,
      outputs,
    })),
  });

  const workflowFile = plugin.renderWorkflow({
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    branch: plan.cicd.branch,
    healthPath: web.healthPath,
    ...(values.names.length > 0 ? { secretNames: values.names } : {}),
    ...managedBuildInputs(plan, values),
    ...(settings.appEnv === undefined ? {} : { appEnv: settings.appEnv }),
    ...(settings.release === undefined ? {} : { release: settings.release }),
    ...managedCloudVariableInputs(plan),
    imageRegistry: plan.cicd.registry === "ghcr" ? "ghcr" : "artifact-registry",
  });

  const renderedFiles: string[] = [];
  for (const file of hclFiles) safeRepoPath(infraDir, file.path);

  safeRepoPath(deps.paths.root, plan.cicd.workflowPath);
  const workflowRendered: RenderedFile = {
    path: plan.cicd.workflowPath,
    content: workflowFile.content,
    kind: "workflow",
    ...(plugin.workflowTemplate !== undefined ? { template: plugin.workflowTemplate } : {}),
  };
  await approveAndWriteRenderedFiles(deps, deps.paths.root, [workflowRendered], {
    what: "the deploy workflow",
    note: serverReleaseText(plan),
  });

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
  const unrendered = await removeUnrendered(
    infraDir,
    GCP_RENDERED_FILES,
    hclFiles.map((file) => file.path),
  );
  // It described nothing: it only let go of what an earlier OpsCrew made, once.
  const removed = unrendered.filter((name) => name !== "earlier.tf");
  if (removed.length > 0) deps.reporter.info(removedText(plan.infra.dir, removed));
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
  await requireBucketKept(deps, plan, planSummary.changes, options.planOnly);
  await requireProject(deps, plan, planSummary.planJson);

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
  const deleted = deletedDataTexts(planSummary.changes);

  values.newDatabase?.(planSummary.changes);
  const earlier = await options.engine.output(infraDir, { env: deps.env });
  const { root, environment, app } = deps.paths;
  const rotate = `opscrew rotate storage${await commandFlags(root, environment, app)}`;
  const fileKey = await beforeChanges(deps, () =>
    planFileKey(deps, {
      plan,
      connector,
      region,
      outputs: earlier,
      changes: planSummary.changes,
      rotate,
      again,
    }),
  );
  if (fileKey.waiting !== undefined) deps.reporter.warn(fileKey.waiting);
  const filesText = await storageAccessText(plan, {
    changes: planSummary.changes,
    outputs: earlier,
    due: fileKey.due,
    values,
  });
  const old = await beforeChanges(deps, () =>
    leftStorageKeys(deps, {
      plan,
      connector,
      region,
      store: STORE,
      outputs: earlier,
      kept: "shared",
    }),
  );
  if (old !== undefined) deps.reporter.warn(old);
  const dnsInput = { plan, compute: target.compute, zone: options.cloudflare };
  if (options.planOnly === true) {
    for (const text of deleted) deps.reporter.warn(text);
    if (filesText !== "") deps.reporter.info(filesText.trim());
    if (fileKey.due) deps.reporter.info(`After the apply:${fileKey.text}`);
    // The records plan of what an earlier apply left in the state, so a script can approve it too.
    const dns = await syncGcpDns(deps, {
      ...dnsInput,
      outputs: earlier,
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

  // The app's values are written only after an approved apply, so with one to write the plan is
  // asked and applied even when it changes nothing.
  if (
    planChangesNothing(planSummary) &&
    !fileKey.due &&
    !(await hasManagedValues(values, earlier))
  ) {
    await keepEarlierServer(deps, false);
    deps.reporter.success(`The Google Cloud infrastructure of ${plan.app.name} is up to date.`);
    const dns = await syncGcpDns(deps, {
      ...dnsInput,
      outputs: earlier,
      planOnly: false,
    });
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
    };
  }

  const project = plannedProject(plan, planSummary.planJson);
  const letGo = earlierResources(held);
  const deletes = planSummary.hasDestroy || deletesOldVersions(planSummary);
  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: `Apply GCP ${target.preset} plan for ${plan.app.name} (${target.region})`,
    details: `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).${project === undefined ? "" : ` In the Google Cloud project ${project}.`}${deleted.map((text) => ` ${text}`).join("")}${dataTaskText(planSummary.changes)}${releaseTaskText(plan, planSummary)}${fileVersionsText(planSummary)}${databaseTlsText(target)}${letGo.before}${await managedValuesText(values, earlier, STORE)}${fileKey.text}${filesText}`,
    planHash: planSummary.planHash,
    policy: policyResults,
    ...(deletes ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `GCP apply was not approved (${decision.reason ?? "declined"}). Nothing was changed in Google Cloud.`,
    );
  }
  await deps.approvals.assertApprovedPlan(planSummary.planHash, {
    allowDestroy: deletes,
  });

  await values.keep();
  deps.reporter.step("Applying approved GCP plan");
  await keepEarlierServer(deps, earlierServer);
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
  for (const text of letGo.after) deps.reporter.info(text);

  const applied = appliedProject(applyResult.outputs) ?? project;
  const store = resolveGcpConnector(plugin, inProject(deps, applied), options);
  const writtenSecretNames = await storeManagedValues(deps, {
    ...gcpValueStore(store, target.region, { plan, environment: deps.paths.environment }),
    values,
    outputs: applyResult.outputs,
    action: "gcp-secrets-write",
    hash: planSummary.planHash,
    again,
  });
  await writeFileKey(deps, {
    plan,
    connector: store,
    region,
    outputs: applyResult.outputs,
    work: fileKey,
    rotate,
    hash: planSummary.planHash,
    again,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });

  await keepEarlierServer(deps, false);
  deps.reporter.success(
    `Applied GCP plan for ${plan.app.name} in ${target.region} (plan hash ${planSummary.planHash.slice(0, 12)}).`,
  );

  const dns = await syncGcpDns(deps, {
    ...dnsInput,
    outputs: applyResult.outputs,
    planOnly: false,
  });

  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    renderedFiles,
    planSummary,
    policyResults,
    applied: true,
    applyResult,
    writtenSecretNames,
    dnsRecords: dns.records,
  };
}
