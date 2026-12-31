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
import { cloudProcesses, type RenderedFile } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, requireWebProcess } from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluatePlanPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { databaseTlsText } from "../design/database-tls";
import { computeRuns, runsOnServer } from "../design/idle-processes";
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
import type { LaterPlan, ProvisionServices } from "../provision/types";
import { addedProcesses, keepProcesses, mergeFirstText } from "../shared/added-processes";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { bucketSignIn, SIGN_LINKS_TEXT, sharedServerText } from "../shared/cloud-bucket";
import { findKeptBucket, requireBucketKept, switchApprovalText } from "../shared/cloud-bucket-life";
import { deletedDataTexts, resizedServerTexts } from "../shared/cloud-data";
import { cloudWorkerAndJobNames, cloudWorkersAndJobs } from "../shared/cloud-jobs";
import { provisionOfStopped } from "../shared/cloud-parts";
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
  appRecords,
  type HeldAddress,
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  type RecordsAfterPlan,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
} from "../shared/managed-dns";
import { noteManagedDomain, removeEarlierDns } from "../shared/managed-dns-left";
import { GCP_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import { placeOf } from "../shared/managed-place";
import { releaseTaskText, serverReleaseText } from "../shared/release-task";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { subjectChangeText } from "../shared/token-subject";
import { fileRulesInput } from "../snapshot/cloud-files-rules";
import { deletesOldVersions, fileVersionsText } from "../snapshot/cloud-files-text";
import { GCP_FACTS } from "./facts";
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
import { reservedByUser, serverAddress } from "./server-address";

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
/** The deploys' role on the project, which older versions made; the plan can't put its end after the new ones. */
const EARLIER_DEPLOY_ROLE = "google_project_iam_member.deploy_role";
/** What lets the app's own server write log lines. */
const SERVER_LOG_ROLE = "google_project_iam_member.runtime_log_writer";

/** Where the settings of an app on an earlier OpsCrew's server are. */
const SERVER_SETTINGS = "/opt/opscrew/compose.yml on the app's server";

export interface RunGcpProvisionOptions extends GcpPluginOptions {
  readonly engine: IacEngine;
  readonly githubRepo: string;
  /** The repository's own id on GitHub, which the sign-in then checks beside the name. */
  readonly githubRepoId?: string;
  readonly plan?: DeployPlan;
  readonly secrets?: readonly ManagedCloudSecretWrite[];
  /**
   * How provision asks for the app's values (issue #540). Without it, `secrets` are written as they
   * are and nothing is gathered.
   */
  readonly valueServices?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  /** The domain's Cloudflare zone, required when the plan's DNS is on Cloudflare. */
  readonly cloudflare?: ManagedDnsZone;
  /** A move's new side (feature 104): the domain keeps leading to the old one. */
  readonly holdAddress?: boolean;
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
  /** With `holdAddress`: the records that send visitors to the app here, for later. */
  readonly heldDnsRecords?: readonly ManagedDnsRecord[];
  /** The Cloudflare records plan's hash while it waits for approval (`planOnly`). */
  readonly dnsPlanHash?: string;
  /** The hash of the deletion of the records at the domain before, while it waits (`planOnly`). */
  readonly leftDnsPlanHash?: string;
  /** With `planOnly`: the plans that can only be made after this one (`ProvisionResult.later`). */
  readonly later?: LaterPlan[];
  /** What approving the plan makes the user type, when that is the bucket it deletes. */
  readonly typedName?: string;
  /** What to do before the next push, when the workflow on the branch no longer fits. */
  readonly mergeFirst?: string;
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
  const creates = makes("google_storage_bucket");
  return `${server}${await switchApprovalText(plan, { outputs, values, creates })}`;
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

/** The address the domain points at, from the outputs: {@link syncGcpDns}. */
function gcpAddress(compute: string, outputs: Record<string, unknown>): string | undefined {
  if (typeof outputs.alb_ip === "string") return outputs.alb_ip;
  const { app_endpoint: endpoint } = outputs;
  return compute === "compute-engine" && typeof endpoint === "string" ? endpoint : undefined;
}

/**
 * The domain's records from the outputs: Certificate Manager's DNS authorization CNAME, and the
 * address the domain points at: the global load balancer's IP (`alb_ip`), else a Compute Engine
 * server's (`app_endpoint`). Cloud Run without the load balancer serves only its `run.app` address.
 */
async function syncGcpDns(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    compute: string;
    zone: ManagedDnsZone | undefined;
    outputs: Record<string, unknown>;
    planOnly: boolean;
    hold?: HeldAddress | undefined;
    after?: Omit<RecordsAfterPlan, "names"> | undefined;
  },
) {
  const { outputs, plan, compute } = input;
  // The next run finds these records by it, once the plan names another domain (#607).
  if (!input.planOnly) await noteManagedDomain(deps.paths, plan);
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
    address: gcpAddress(compute, outputs),
    noAddress:
      compute === "cloud-run"
        ? `Cloud Run without the global load balancer serves only its run.app address, so OpsCrew wrote no record for ${plan.dns.domain}: the domain does not reach the app. Choose the load balancer with \`opscrew design --set edge.service=global-alb-cloud-cdn\`, then run \`opscrew provision\` again.`
        : `The Google Cloud ${compute} setup has no address for ${plan.dns.domain} to point at, so OpsCrew wrote no record for the domain itself: the domain does not reach the app yet.`,
    planOnly: input.planOnly,
    hold: input.hold,
    ...(input.after === undefined
      ? {}
      : {
          after: {
            ...input.after,
            outputs,
            // Cloud Run's own `app_endpoint` is no address a domain can point at.
            names: [
              "alb_ip",
              "acme_validation_records",
              ...(compute === "compute-engine" ? ["app_endpoint"] : []),
            ],
          },
        }),
  });
}

/**
 * Renders the GCP HCL and WIF workflow, plans, runs the GCP policies, applies after the plan-hash
 * approval (a plan without changes is neither asked nor applied), writes Secret Manager versions
 * out-of-band, then writes the domain's records in its Cloudflare zone through a records plan
 * approved by its own hash. With the domain on Cloudflare and no zone, stops before anything
 * changes.
 */
export function runGcpProvision(
  deps: PhaseDeps,
  options: RunGcpProvisionOptions,
): Promise<GcpProvisionResult> {
  return sayingAtTheEnd(deps, (end) => provision(deps, options, end));
}

async function provision(
  deps: PhaseDeps,
  options: RunGcpProvisionOptions,
  end: RunEnd,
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
  // Those that the last design had are gone with their settings.
  const { workers } = runs === undefined ? {} : cloudWorkerAndJobNames(plan);
  const running = await beforeChanges(deps, () =>
    runningVariables(deps, {
      plan,
      connector,
      engine: options.engine,
      region,
      runs,
      ...(workers === undefined ? {} : { workers }),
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
      ...(runs === undefined
        ? {}
        : {
            runs: { computeKind: runs.computeKind, ...(workers === undefined ? {} : { workers }) },
          }),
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

  const stop = await provisionOfStopped(deps, {
    cloud: "gcp",
    connector,
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
    held,
    again,
  });
  // The store keeps them, and the app doesn't get them.
  const staying = await beforeChanges(deps, () => sharedKeysLeft(deps, plan, connector, region));
  const keptBucket = await findKeptBucket(deps, {
    plan,
    connector,
    region: target.region,
    held,
    outputs: outputs,
  });
  const address = await serverAddress(deps, connector, {
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region,
      compute: target.compute,
    },
    held,
    reservedAs: await reservedByUser(infraDir),
    again,
  });
  if (address.unknown !== undefined) deps.reporter.warn(address.unknown);

  const settings = managedRenderInputs(plan);
  // On Cloud Run, a worker pool or a job each.
  const beside = cloudWorkersAndJobs(plan);
  const web = requireWebProcess(plan, "the Google Cloud render");
  const hclFiles = plugin.renderHcl({
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    ...(options.githubRepoId === undefined ? {} : { githubRepoId: options.githubRepoId }),
    branch: plan.cicd.branch,
    containerPort: web.port,
    ...dataTaskInput(plugin, target),
    ...(values.names.length + staying.length > 0
      ? { secretNames: [...values.names, ...staying] }
      : {}),
    ...settings,
    ...beside,
    ...(held.length > 0 ? { stateResources: held } : {}),
    ...keptBucket.input,
    ...(await fileRulesInput(deps, {
      plan,
      connector,
      outputs: keptBucket.outputs,
      held: keptBucket.held,
    })),
    ...(address.unknown === undefined ? {} : { serverAddressUnknown: true }),
    ...(address.reservedAs === undefined ? {} : { serverAddressReservedAs: address.reservedAs }),
    ...(await deployedDatabaseInput(deps, {
      plan,
      connector,
      engine: options.engine,
      infraDir,
      outputs,
    })),
  });

  const processes = runsOnServer(target.compute) ? cloudProcesses(plan) : undefined;
  const added =
    !computeRuns(target.compute).cron || held.length === 0
      ? undefined
      : await addedProcesses(
          deps,
          plan,
          { workflow: plan.cicd.workflowPath },
          runsOnServer(target.compute) ? "the app's server" : "the app",
        );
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
    ...(processes === undefined ? {} : { processes }),
    // Only an app whose web process never runs twice has one there (`app.single`).
    ...(processes === undefined || settings.stopGraceSeconds === undefined
      ? {}
      : { stopGraceSeconds: settings.stopGraceSeconds }),
    ...beside,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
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
  if (added !== undefined) deps.reporter.info(added);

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
  // As a variable: the infrastructure's files, which are committed, never name the address.
  const env = {
    ...deps.env,
    ...stop.env,
    ...(address.present === undefined ? {} : { TF_VAR_server_address: address.present }),
  };
  const planned = await managedPlan(
    { ...deps, env },
    {
      cloud: "gcp",
      engine: options.engine,
      dir: infraDir,
      ...(options.approveHashes === undefined ? {} : { approveHashes: options.approveHashes }),
    },
  );
  stop.requireKept(planned);
  const planSummary = planned.summary;
  const dropped = await requireBucketKept(deps, plan, planSummary.changes, {
    planOnly: options.planOnly,
    connector,
    region: target.region,
    state: planned.state,
    end,
    kept: keptBucket.input.keptBucket,
  });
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
  const mergeFirst = mergeFirstText(planSummary, plan.cicd.workflowPath);
  const signIn = subjectChangeText(planSummary.planJson, GCP_FACTS.repoTrust(target));
  const effects = [
    ...(mergeFirst === undefined ? [] : [mergeFirst]),
    ...(signIn === undefined ? [] : [signIn]),
    ...deletedDataTexts(planSummary.changes),
    ...resizedServerTexts(planSummary, { keepsAddress: address.unknown === undefined }),
    ...(target.compute === "cloud-run" &&
    planSummary.changes.some(
      ({ address, action }) => address === EARLIER_DEPLOY_ROLE && action === "delete",
    )
      ? [
          "The deploys get rights on this app's own service, workers and jobs, in place of their role on the project. A deploy that runs during this change can be refused, so start none until some minutes after it. One that was refused only has to run again then; a `single` worker that it stopped stays stopped until then.",
        ]
      : []),
    ...(planSummary.changes.some(
      ({ address, action }) => address === SERVER_LOG_ROLE && action === "create",
    )
      ? [
          "The server's own account may from now on write log lines into the Google project (the role Logs Writer, roles/logging.logWriter), and gets no other right by it. The next deploy sets up a timer on the server, which once a minute sends the new lines of the app, its workers and its scheduled jobs, and of no database, to Cloud Logging. They are stored in your project then, 30 days unless you changed that, and whoever may read its logs can read them. Google charges nothing for the first 50 GiB of logs a month in a project, and 0.50 USD per GiB after that; this server sends at most about 50 GiB a month.",
        ]
      : []),
    ...(address.present === undefined
      ? []
      : [
          "This plan reserves the public address the app's server has, so it stays the same when the server stops and starts. It costs the same.",
        ]),
    ...(address.reservedAs === undefined || held.includes("data.google_compute_address.app")
      ? []
      : [
          `The app's server keeps your own reserved address ${address.reservedAs}: OpsCrew neither changes nor deletes it.`,
        ]),
    ...stop.texts,
  ];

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
  const hold = options.holdAddress === true ? { issuer: "pki.goog" } : undefined;
  const dnsInput = { plan, compute: target.compute, zone: options.cloudflare, hold };
  const heldRecords = (dns: Awaited<ReturnType<typeof syncGcpDns>>) =>
    dns.held === undefined ? {} : { heldDnsRecords: dns.held };
  // The domain before the plan's: its records go right before the apply (#607).
  const leaveDomain = (outputs: Record<string, unknown>, planOnly: boolean) =>
    removeEarlierDns(deps, {
      plan,
      provider: "Google Cloud",
      outputs,
      records: appRecords(plan, gcpAddress(target.compute, outputs)),
      planOnly,
      moving: options.holdAddress !== undefined,
      command: again,
    });
  if (options.planOnly === true) {
    for (const text of effects) deps.reporter.warn(text);
    if (filesText !== "") deps.reporter.info(filesText.trim());
    if (fileKey.due) deps.reporter.info(`After the apply:${fileKey.text}`);
    // The records plan of what an earlier apply left in the state, so a script can approve it too.
    const leaving = await leaveDomain(earlier, true);
    const later: LaterPlan[] = [];
    const dns = await syncGcpDns(deps, {
      ...dnsInput,
      outputs: earlier,
      planOnly: true,
      // A move has plans of its own (`opscrew retarget`), and says what follows itself.
      ...(options.holdAddress === undefined
        ? { after: { later, planJson: planSummary.planJson } }
        : {}),
    });
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
      ...heldRecords(dns),
      ...(dropped === undefined ? {} : { typedName: dropped.name }),
      ...(dns.pendingHash === undefined ? {} : { dnsPlanHash: dns.pendingHash }),
      ...(leaving.pendingHash === undefined ? {} : { leftDnsPlanHash: leaving.pendingHash }),
      ...(later.length > 0 ? { later } : {}),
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
    await keepProcesses(deps, plan, computeRuns(target.compute).cron);
    deps.reporter.success(`The Google Cloud infrastructure of ${plan.app.name} is up to date.`);
    for (const text of stop.texts) deps.reporter.info(text);
    await leaveDomain(earlier, false);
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
      ...heldRecords(dns),
    };
  }

  const project = plannedProject(plan, planSummary.planJson);
  const letGo = earlierResources(held);
  const deletes = planSummary.hasDestroy || deletesOldVersions(planSummary);
  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: `Apply GCP ${target.preset} plan for ${plan.app.name} (${target.region})`,
    details: `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).${project === undefined ? "" : ` In the Google Cloud project ${project}.`}${dropped?.text ?? ""}${keptBucket.text}${effects.map((text) => ` ${text}`).join("")}${dataTaskText(planSummary.changes)}${releaseTaskText(plan, planSummary)}${fileVersionsText(planSummary)}${databaseTlsText(target)}${letGo.before}${await managedValuesText(values, earlier, STORE)}${fileKey.text}${filesText}`,
    planHash: planSummary.planHash,
    policy: policyResults,
    ...(deletes ? { allowDestroy: true, confirmPhrase: dropped?.name ?? plan.app.name } : {}),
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
  await stop.requireStill();
  await leaveDomain(earlier, false);

  await values.keep();
  await dropped?.empty(planSummary.planHash);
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
  await keepProcesses(deps, plan, computeRuns(target.compute).cron);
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
    ...heldRecords(dns),
    ...(mergeFirst === undefined ? {} : { mergeFirst }),
  };
}
