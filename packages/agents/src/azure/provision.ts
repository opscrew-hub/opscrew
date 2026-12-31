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
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudRenderedFile,
  ManagedCloudSecretWrite,
  PlanSummary,
  PolicyResult,
} from "@opscrew/contracts";
import { normalizeHostName, OpsCrewError } from "@opscrew/core";
import { cloudProcesses, type RenderedFile } from "@opscrew/iac-templates";
import {
  type AzureTarget,
  type DeployPlan,
  readArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluatePlanPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { databaseTlsText } from "../design/database-tls";
import { computeRuns, runsOnServer } from "../design/idle-processes";
import { managedRenderInputs } from "../design/managed-php";
import { managedPlan, markManagedPlanApplied, saveManagedPlan } from "../provision/managed-plan";
import {
  gatherManagedValues,
  hasManagedValues,
  type ManagedStore,
  managedBuildInputs,
  managedValuesText,
  requireListedVariables,
  storeManagedValues,
  tooLong,
} from "../provision/managed-values";
import { follows } from "../provision/plan-steps";
import { managedCloudVariableInputs } from "../provision/publish";
import { type RunningCompute, runningVariables } from "../provision/running-variables";
import type { LaterPlan, ProvisionServices } from "../provision/types";
import { addedProcesses, keepProcesses, mergeFirstText } from "../shared/added-processes";
import { type BucketDrop, findKeptBucket, requireBucketKept } from "../shared/cloud-bucket-life";
import { resizedServerTexts } from "../shared/cloud-data";
import { cloudWorkerAndJobNames, cloudWorkersAndJobs } from "../shared/cloud-jobs";
import { provisionOfStopped } from "../shared/cloud-parts";
import { dataTaskInput, dataTaskText } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  beforeChanges,
  previousOutputs,
  provisionCommand,
  stateAddresses,
} from "../shared/managed-cloud";
import {
  appRecord,
  appRecords,
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
  zoneHolds,
} from "../shared/managed-dns";
import { noteManagedDomain, removeEarlierDns } from "../shared/managed-dns-left";
import { AZURE_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import { managedAddresses } from "../shared/managed-services";
import { releaseTaskText, serverReleaseText } from "../shared/release-task";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { subjectChangeText, subjectInput } from "../shared/token-subject";
import { fileRulesInput } from "../snapshot/cloud-files-rules";
import { deletesOldVersions, fileVersionsText } from "../snapshot/cloud-files-text";
import { deletedParts, deployedParts, partsOfTarget, plannedChanges } from "./deployed";
import { AZURE_FACTS } from "./facts";
import {
  type AzurePluginOptions,
  azureEngineEnv,
  loadAzurePlugin,
  requireAzureTarget,
  resolveAzureConnector,
} from "./loader";

export interface RunAzureProvisionOptions extends AzurePluginOptions {
  readonly engine: IacEngine;
  readonly githubRepo: string;
  /** The repository in the subject of its tokens (`shared/token-subject`); absent: `githubRepo`. */
  readonly githubSubjectRepo?: string | undefined;
  readonly plan?: DeployPlan;
  /**
   * How provision asks for the app's values (issue #540). Without it, `secrets` are written as they
   * are and nothing is gathered.
   */
  readonly valueServices?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  readonly secrets?: readonly ManagedCloudSecretWrite[];
  /** The domain's Cloudflare zone, required when the plan's DNS is on Cloudflare. */
  readonly cloudflare?: ManagedDnsZone;
  readonly planOnly?: boolean;
  /**
   * Every hash given with `--approve`: one that names this cloud's saved plan (from an earlier
   * `--plan-only`) is applied instead of planning again.
   */
  readonly approveHashes?: readonly string[];
  /**
   * A move's new side (feature 104): the domain still leads to the old one, so the records that send
   * visitors here come back as `heldDnsRecords` and only the ones that prove the domain are written.
   * Azure binds the domain and makes its certificate only once it leads here: a later run does that.
   */
  readonly holdAddress?: boolean;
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
  /** With `holdAddress`: the records that send visitors to the app here, for later. */
  readonly heldDnsRecords?: readonly ManagedDnsRecord[];
  /** The Cloudflare records plan's hash while it waits for approval (`planOnly`). */
  readonly dnsPlanHash?: string;
  /** The hash of the deletion of the records at the domain before, while it waits (`planOnly`). */
  readonly leftDnsPlanHash?: string;
  /** With `planOnly`: the plans that can only be made after this one (`ProvisionResult.later`). */
  readonly later?: LaterPlan[];
  /** What a script passes to `--confirm` when this plan deletes the app's files. */
  readonly typedName?: string;
  /** The domain is bound to the app (its binding rendered in this run's last plan). */
  readonly domainBound: boolean;
  /**
   * The saved hash of the domain's binding plan when it was not approved in this run (a script's
   * `--approve` can't name a plan made after the records were written): a later
   * `opscrew provision --approve <hash>` applies that very plan.
   */
  readonly bindingPlanHash?: string;
  /** What to do before the next push, when the workflow on the branch no longer fits. */
  readonly mergeFirst?: string;
}

/** Where the app's values go. */
const STORE = "Azure Key Vault";

/** What can run the app and say which variables it has. */
const COMPUTES: readonly RunningCompute[] = [
  {
    computeKind: "container-apps",
    address: "azurerm_container_app.app",
    title: "the app's Container App",
    // Not with the deploy workflow in the repository, which may still set it.
    removal: "in the Azure portal, with a new revision of the Container App",
  },
  {
    computeKind: "app-service",
    address: "azurerm_linux_web_app.app",
    title: "the app's App Service web app",
    removal: "on the web app's Environment variables page in the Azure portal",
  },
];

/** A server with Docker Compose in the infrastructure's state. */
const SERVER = "azurerm_linux_virtual_machine.app";

/** Where the user set the variables of an app that OpsCrew 0.2.17 put on a server. */
const SERVER_SETTINGS = "the app's server, with its /opt/opscrew/compose.yml";

/** The cache of OpsCrew 0.2.17 in the infrastructure's state, whose outputs said nothing of it. */
const EARLIER_CACHE = "azurerm_managed_redis.app";

/** Where the app's values go: `connector` writes them. */
export function azureValueStore(connector: ManagedCloudConnector, region: string): ManagedStore {
  return {
    provider: "azure",
    connector,
    region,
    store: STORE,
    writes: (list) => list.map((one) => ({ store: "key-vault", ...one })),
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
 * The target with the domain's binding on its hosting resource (`compute.config.customDomain`), or
 * without it for `bind` false. At the zone apex the managed certificate is validated over HTTP
 * (`customDomainValidation`), as Azure requires there; a subdomain's by its CNAME.
 */
export function withBinding(target: AzureTarget, apex: boolean, bind = true): AzureTarget {
  const draft = structuredClone(target);
  const compute = draft.components.compute;
  if (compute !== undefined) {
    compute.config.customDomain = bind;
    if (!bind) return draft;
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

/** Azure's words for a name that something else has. */
const NAME_TAKEN =
  /AlreadyExists|AlreadyTaken|AlreadyInUse|NameNotAvailable|DnsRecordInUse|already (?:exists|in use|taken|used)/i;

/** What to do when a name the app needs at Azure is taken, from the failed apply's `log`. */
function nameTakenAdvice(log: string, appName: string, group: string): string | undefined {
  if (!NAME_TAKEN.test(log)) return undefined;
  return `A name that the app needs at Azure is taken: the message above names it. The names have a part of their own for your subscription, app and environment, so it is probably left from an earlier deployment of this app: look for it in the Azure portal, in the resource group ${group}. If you need nothing in it, data included, delete it there (Azure can hold a deleted name for some days). Otherwise the app needs another name than ${appName}: run \`opscrew destroy --delete-data\`, which deletes what OpsCrew made for it so far, data and files included, and change \`app.name\` in \`opscrew/plan.yaml\`. OpsCrew then plans everything under the new name.`;
}

/** One infrastructure plan, approved by its hash and applied (unless it changes nothing). */
interface Round {
  planSummary: PlanSummary;
  policyResults: readonly PolicyResult[];
  applyResult?: IacApplyResult;
  outputs: Record<string, unknown>;
  /** The app's files that the plan deletes, while it waits for its approval. */
  dropped?: BucketDrop;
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
export function runAzureProvision(
  deps: PhaseDeps,
  options: RunAzureProvisionOptions,
): Promise<AzureProvisionResult> {
  return sayingAtTheEnd(deps, (end) => provision(deps, options, end));
}

async function provision(
  phase: PhaseDeps,
  options: RunAzureProvisionOptions,
  end: RunEnd,
): Promise<AzureProvisionResult> {
  const deps: PhaseDeps = { ...phase, env: azureEngineEnv(phase.env) };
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

  const again = await provisionCommand(deps);
  const infraDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  /** The connector for the vault that `outputs` name. */
  const vaultOf = (outputs: Readonly<Record<string, unknown>>) =>
    typeof outputs.key_vault_uri === "string" && options.connector === undefined
      ? resolveAzureConnector(plugin, deps, {
          ...options,
          envOverrides: { AZURE_KEY_VAULT_URL: outputs.key_vault_uri },
        })
      : connector;
  const before = await previousOutputs(options.engine, infraDir, deps.env);
  const runsAt = typeof before.app_fqdn === "string" ? before.app_fqdn : "";
  // OpsCrew 0.2.17 gave a server no name at Azure, and its app no settings.
  const earlierServer = /^\d+(?:\.\d+){3}$/.test(runsAt);
  // Its web app had no part of its own in the name, so the apply makes another one.
  const earlierWebApp = /\.azurewebsites\.net$/.test(runsAt) && !/-[0-9a-f]{8}\./.test(runsAt);
  const held = (await stateAddresses(options.engine, infraDir, deps.env)) ?? [];
  /** `outputs`, with where the cache of 0.2.17 is while the state has it. */
  const withCache = (outputs: Record<string, unknown>) =>
    held.includes(EARLIER_CACHE) && managedAddresses(outputs).cache === undefined
      ? {
          ...outputs,
          cache_host: `amr-${plan.app.name}-${deps.paths.environment}.${target.region}.redis.azure.net`,
          cache_port: 10_000,
        }
      : outputs;
  // The infrastructure doesn't say whether an app runs in Azure, so an apply leaves what is there as
  // it is. What it makes anew runs at once: `requireKept` refuses that while the app is stopped.
  const stop = await provisionOfStopped(deps, {
    cloud: "azure",
    connector,
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
    held,
    again,
  });
  const vault = vaultOf(before);
  // While the app moves to another compute, the old one is still what it runs on.
  const computes = COMPUTES.filter(({ address }) => held.includes(address));
  const runs = computes.find((one) => one.computeKind !== target.compute) ?? computes[0];
  // Those that the last design had are gone with their settings.
  const { workers } = runs?.computeKind === "container-apps" ? cloudWorkerAndJobNames(plan) : {};
  /** A deploy only adds to the settings of a web app that stays, so none of the others get lost. */
  const adds =
    runs?.computeKind === "app-service" && target.compute === "app-service" && !earlierWebApp;
  const server = held.includes(SERVER);
  const applied = held.length > 0 || Object.keys(before).length > 0;
  const there = await deployedParts(deps, plan, target.compute);
  /** The apply makes the app anew, so its domain still points at the old one, or at none. */
  const moves =
    (applied && runs === undefined && !server) ||
    earlierWebApp ||
    (runs !== undefined && runs.computeKind !== target.compute) ||
    (there !== undefined && deletedParts(there, partsOfTarget(target, plugin)).has("compute"));
  const listed = new Set(plan.app.env.map(({ name }) => name));
  const { runningVariables: read } = vault;
  const running = await beforeChanges(deps, () =>
    runningVariables(deps, {
      plan,
      connector:
        adds && read !== undefined
          ? {
              runningVariables: async (input) =>
                (await read(input))?.filter(({ name }) => listed.has(name)),
            }
          : vault,
      engine: options.engine,
      region: target.region,
      runs,
      ...(workers === undefined ? {} : { workers }),
      stored: vault,
      again,
    }),
  );
  if (earlierServer) {
    await requireListedVariables(deps, { plan, replaced: SERVER_SETTINGS, again });
  }
  const values = await beforeChanges(deps, () =>
    gatherManagedValues(deps, {
      plan,
      plugin,
      connector: vault,
      outputs: withCache(before),
      held,
      ...(runs === undefined
        ? {}
        : {
            runs: { computeKind: runs.computeKind, ...(workers === undefined ? {} : { workers }) },
          }),
      running,
      server,
      unread: async () => earlierServer,
      ...(earlierServer ? { replaced: SERVER_SETTINGS } : {}),
      region: target.region,
      appUrl: ({ app_fqdn: host }) =>
        typeof host === "string" && host !== "" ? `https://${host}` : undefined,
      planOnly: options.planOnly === true,
      refuses: (list) =>
        tooLong(list, 25 * 1024, STORE, `Shorten it, then run \`${again}\` again.`),
      ...(options.valueServices === undefined ? {} : { services: options.valueServices }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      again,
    }),
  );

  const domain = plan.dns.domain;
  const bindable =
    domain !== undefined &&
    target.components.compute !== undefined &&
    (target.compute === "container-apps" || target.compute === "app-service");
  const apex =
    zone !== undefined &&
    domain !== undefined &&
    normalizeHostName(domain) === normalizeHostName(zone.zoneName);
  // An A record to `static_ip`: Azure wants it for a Container App's zone apex, and a server keeps
  // its address while anyone could take its name at Azure once the server is gone.
  const byAddress =
    target.compute === "vm-compose" || (apex && target.compute === "container-apps");
  const appType = byAddress ? "A" : "CNAME";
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
  /** Where the domain points: `static_ip` for an A record, else `app_fqdn`. */
  const addressOf = (outputs: Record<string, unknown>) =>
    byAddress ? outputs.static_ip : outputs.app_fqdn;
  const hold = options.holdAddress === true ? { issuer: "digicert.com" } : undefined;
  const chosenBinding = target.components.compute?.config.customDomain === true;
  // Azure makes the certificate only for a domain that points at the app: the first plan of an app
  // that moves can't have it.
  let bound =
    bindable &&
    !moves &&
    hold === undefined &&
    (chosenBinding || (zone !== undefined && (await verifiedEarlier(zone, domain))));

  /** The hash of {@link leaveDomain}'s deletion, with `planOnly`. */
  let leftDnsPlanHash: string | undefined;
  // The domain before the plan's: its records go right before the first apply (#607).
  const leaveDomain = async (outputs: Record<string, unknown>) => {
    const planOnly = options.planOnly === true;
    const leaving = await removeEarlierDns(deps, {
      plan,
      provider: "Azure",
      outputs,
      records: appRecords(plan, addressOf(outputs)),
      planOnly,
      moving: options.holdAddress !== undefined,
      command: again,
    });
    leftDnsPlanHash = leaving.pendingHash;
  };

  const renderedFiles = new Set<string>();
  const writeRendered = async (baseDir: string, file: ManagedCloudRenderedFile): Promise<void> => {
    const dest = safeRepoPath(baseDir, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
    renderedFiles.add(path.relative(deps.paths.root, dest).replace(/\\/g, "/"));
  };

  // Render and approve the deploy workflow ONCE before any infra write or removal, and before
  // `round()` runs (since `round()` can run twice when binding a custom domain, a declined
  // hand-edited workflow must not be asked about a second time).
  const web = requireWebProcess(plan, "the Azure render");
  const processes = runsOnServer(target.compute) ? cloudProcesses(plan) : undefined;
  // On Container Apps, a Container App or a job each.
  const beside = cloudWorkersAndJobs(plan);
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
    ...(domain === undefined ? {} : { domain }),
    ...(values.names.length > 0 ? { secretNames: values.names } : {}),
    ...managedBuildInputs(plan, values),
    containerPort: web.port,
    healthPath: web.healthPath,
    ...managedRenderInputs(plan),
    ...managedCloudVariableInputs(plan),
    ...(processes === undefined ? {} : { processes }),
    ...beside,
    imageRegistry: target.components.registry === undefined ? "ghcr" : "acr",
  });
  if (target.components.registry === undefined) {
    deps.reporter.warn(
      "This plan is from before OpsCrew gave an app on Azure a container registry of its own. Azure can start the app's image from GitHub's registry only when that package is public. Run `opscrew design` again for a registry of its own (about $5 a month).",
    );
  }
  safeRepoPath(deps.paths.root, plan.cicd.workflowPath);
  const workflowRendered: RenderedFile = {
    path: plan.cicd.workflowPath,
    content: workflowFile.content,
    kind: "workflow",
    ...(plugin.workflowTemplate !== undefined ? { template: plugin.workflowTemplate } : {}),
  };
  const databaseThere = () =>
    deployedDatabaseInput(deps, {
      plan,
      connector,
      engine: options.engine,
      infraDir,
      outputs: before,
    });
  let database = await databaseThere();
  await approveAndWriteRenderedFiles(deps, deps.paths.root, [workflowRendered], {
    what: "the deploy workflow",
    note: serverReleaseText(plan),
  });
  if (added !== undefined) deps.reporter.info(added);
  renderedFiles.add(plan.cicd.workflowPath);

  const keptBucket = await findKeptBucket(deps, {
    plan,
    connector,
    region: target.region,
    held,
    outputs: before,
  });
  const fileRules = {
    ...keptBucket.input,
    ...(await fileRulesInput(deps, {
      plan,
      connector,
      outputs: keptBucket.outputs,
      held: keptBucket.held,
    })),
  };
  let mergeFirst: string | undefined;

  /** `binding` marks the round that follows the records, after this run already applied once. */
  const round = async (bind: boolean, binding = false): Promise<Round> => {
    const rendered = bind || chosenBinding ? withBinding(target, apex, bind) : target;
    // The round before may have made the database.
    if (binding) database = await databaseThere();
    const hclFiles = plugin.renderHcl({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      ...(domain === undefined ? {} : { domain }),
      dnsProvider: plan.dns.provider,
      githubRepo: options.githubRepo,
      ...subjectInput(options),
      branch: plan.cicd.branch,
      containerPort: web.port,
      ...dataTaskInput(plugin, target),
      secretNames: values.names,
      ...managedRenderInputs(plan),
      ...beside,
      ...fileRules,
      ...database,
    });
    for (const file of hclFiles) safeRepoPath(infraDir, file.path);
    await mkdir(infraDir, { recursive: true });
    for (const file of hclFiles) await writeRendered(infraDir, file);
    // A file rendered before and not now (a binding whose domain went) leaves the plan with it.
    const removed = await removeUnrendered(
      infraDir,
      AZURE_RENDERED_FILES,
      hclFiles.map((file) => file.path),
    );
    if (removed.length > 0) deps.reporter.info(removedText(plan.infra.dir, removed));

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
    stop.requireKept(planned);
    const planSummary = planned.summary;
    const { text: changes, refused } = plannedChanges(planSummary, target);
    if (refused !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${refused.message} Nothing was changed at Azure.`,
        { hint: refused.hint },
      );
    }
    const dropped = await requireBucketKept(deps, plan, planSummary.changes, {
      planOnly: options.planOnly,
      connector,
      region: target.region,
      state: planned.state,
      end,
      // The round before the domain's binding took it into the state.
      kept: binding ? undefined : keptBucket.input.keptBucket,
    });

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

    // The app's values are written only after an approved apply, so with one to write the plan is
    // asked and applied even when it changes nothing. The binding's round has none left to write.
    const earlier = await options.engine.output(infraDir, { env: deps.env });
    // A new server has a first password that nobody knows, also where the app's stays the same.
    values.newDatabase?.(planSummary.changes);
    const nothing =
      planChangesNothing(planSummary) && (binding || !(await hasManagedValues(values, earlier)));
    const first = mergeFirstText(planSummary, plan.cicd.workflowPath);
    const lost = [
      ...changes,
      ...resizedServerTexts(planSummary),
      ...(first === undefined ? [] : [first]),
    ].join(" ");
    const signIn = subjectChangeText(planSummary.planJson, AZURE_FACTS.repoTrust(target));
    if (options.planOnly === true || nothing) {
      // The approval of a later run may only have this plan's hash.
      if (lost !== "") deps.reporter.warn(`This plan changes the app that is deployed. ${lost}`);
      if (signIn !== undefined) deps.reporter.warn(signIn);
      if (options.planOnly !== true) {
        deps.reporter.success(`The Azure infrastructure of ${plan.app.name} is up to date.`);
      }
      for (const text of stop.texts) deps.reporter.info(text);
      if (!binding) await leaveDomain(earlier);
      // What an earlier apply left in the state.
      return {
        planSummary,
        policyResults,
        outputs: earlier,
        ...(dropped === undefined ? {} : { dropped }),
      };
    }

    const deletes = planSummary.hasDestroy || deletesOldVersions(planSummary);
    const approvalTitle = `Apply Azure ${target.preset} plan for ${plan.app.name} (${target.region})`;
    const approvalDetails = `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).${dropped?.text ?? ""}${binding ? "" : keptBucket.text}${lost === "" ? "" : ` ${lost}`}${signIn === undefined ? "" : ` ${signIn}`}${stop.texts.map((text) => ` ${text}`).join("")}${dataTaskText(planSummary.changes)}${releaseTaskText(plan, planSummary)}${fileVersionsText(planSummary)}${databaseTlsText(target)}${options.holdAddress === false && bind ? ` ${domain} leads to this app already: visitors see an error in the place of the app until this is applied.` : ""}${binding ? "" : await managedValuesText(values, withCache(earlier), STORE)}`;
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: approvalTitle,
      details: approvalDetails,
      planHash: planSummary.planHash,
      policy: policyResults,
      ...(deletes ? { allowDestroy: true, confirmPhrase: dropped?.name ?? plan.app.name } : {}),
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
      allowDestroy: deletes,
    });
    await stop.requireStill();

    if (!binding) await leaveDomain(earlier);
    if (!binding) await values.keep();
    await dropped?.empty(planSummary.planHash);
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
      advice: (log) =>
        nameTakenAdvice(
          log,
          plan.app.name,
          `rg-opscrew-${plan.app.name}-${deps.paths.environment}`,
        ),
    });
    await markManagedPlanApplied(deps, planned, policyResults);
    mergeFirst ??= first;
    deps.reporter.success(
      `Applied Azure plan for ${plan.app.name} in ${target.region} (plan hash ${planSummary.planHash.slice(0, 12)}).`,
    );
    return { planSummary, policyResults, applyResult, outputs: applyResult.outputs };
  };

  let last = await round(bound);
  let bindingPlanHash: string | undefined;
  let applyResult = last.applyResult;

  const writtenSecretNames =
    applyResult === undefined
      ? []
      : await storeManagedValues(deps, {
          ...azureValueStore(vaultOf(applyResult.outputs), target.region),
          values,
          outputs: applyResult.outputs,
          action: "azure-secrets-write",
          hash: last.planSummary.planHash,
          again,
        });

  const planOnly = options.planOnly === true;
  if (!planOnly) await keepProcesses(deps, plan, computeRuns(target.compute).cron);
  const address = addressOf(last.outputs);
  const staticIp = last.outputs.static_ip;
  // The next run finds these records by it, once the plan names another domain (#607).
  if (!planOnly) await noteManagedDomain(deps.paths, plan);
  // A move has plans of its own (`opscrew retarget`), and says what follows itself.
  const later: LaterPlan[] = [];
  const shows = planOnly && options.holdAddress === undefined;
  const dns = await syncManagedDns(deps, {
    plan,
    provider: "Azure",
    zone,
    ...(shows
      ? {
          after: {
            later,
            planJson: last.planSummary.planJson,
            outputs: last.outputs,
            names: [byAddress ? "static_ip" : "app_fqdn", "asuid_validation_records"],
          },
        }
      : {}),
    validation: asuidRecords(last.outputs),
    address: typeof address === "string" ? address : undefined,
    noAddress: `The Azure ${target.compute} setup has no address (the \`${byAddress ? "static_ip" : "app_fqdn"}\` output) for ${domain} to point at, so OpsCrew wrote no record for the domain itself: the domain does not reach the app yet.`,
    planOnly,
    hold,
    // Without the zone OpsCrew can't tell a root domain, where a Container App needs an A record.
    ...(zone === undefined &&
    domain !== undefined &&
    target.compute === "container-apps" &&
    typeof staticIp === "string"
      ? { rootRecord: appRecord(domain, staticIp, "") }
      : {}),
  });

  if (shows && bindable && !bound && (zone !== undefined || chosenBinding)) {
    follows(deps, later, {
      plan: `the infrastructure plan that binds ${domain} to the app`,
      why: `A second infrastructure plan, which binds ${domain} to the app with its managed certificate, follows once the domain's records are in DNS: \`opscrew provision\` then shows it and asks for its approval separately.`,
    });
  }

  // The records are in DNS now (written or already there): the binding can follow.
  const verified =
    dns.plan !== undefined &&
    dns.records.some((record) => record.type === "TXT") &&
    dns.records.some((record) => record.type === appType && record.name === domain);
  if (bindable && !bound && !planOnly && hold === undefined && verified) {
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

  if (bindable && chosenBinding && !bound && !planOnly && zone === undefined) {
    deps.reporter.warn(
      `${domain} isn't bound to the app yet: the app has moved, and Azure binds a domain only once it points at the app. Change its records to those above, then run \`${again}\` again.`,
    );
  }

  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    renderedFiles: [...renderedFiles],
    planSummary: last.planSummary,
    policyResults: last.policyResults,
    applied: applyResult !== undefined,
    ...(applyResult === undefined ? {} : { applyResult }),
    writtenSecretNames,
    dnsRecords: dns.records,
    ...(dns.held === undefined ? {} : { heldDnsRecords: dns.held }),
    ...(dns.pendingHash === undefined ? {} : { dnsPlanHash: dns.pendingHash }),
    ...(leftDnsPlanHash === undefined ? {} : { leftDnsPlanHash }),
    ...(later.length > 0 ? { later } : {}),
    domainBound: bound,
    ...(planOnly && last.dropped !== undefined ? { typedName: last.dropped.name } : {}),
    ...(bindingPlanHash === undefined ? {} : { bindingPlanHash }),
    ...(mergeFirst === undefined ? {} : { mergeFirst }),
  };
}
