/**
 * `@opscrew/provider-azure` — Official installable Microsoft Azure managed-services provider plugin
 * (Feature 038, ADR 0040).
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { AzureProviderError, createAzureConnector } from "./connector";
import { designAzureTarget } from "./design";
import { MOST_DUMP_BYTES } from "./dump-upload";
import { NEW_DATABASE_VERSIONS, renderAzureHcl } from "./hcl";
import { applyAzureOverrides, parseAzureSetFlag } from "./overrides";
import { AZURE_REGIONS } from "./pricing";
import { StandaloneAzureTargetSchema } from "./schema";
import { azureAppServices } from "./services";
import { azureMadeWith, azureServerSizes } from "./sizes";
import { renderAzureDeployWorkflow } from "./workflow";

const CONTRACT_VERSION = 1 as const;

export {
  type AzureCredentials,
  AzureProviderError,
  azureAppResourceName,
  azureJobName,
  azureResourceGroupName,
  azureUniqueNames,
  azureUniquePart,
  azureWorkerName,
  createAzureConnector,
} from "./connector";
export {
  type DesignAzureInput,
  type DesignAzureResult,
  defaultAzurePreset,
  designAzureTarget,
} from "./design";
export {
  AZURE_PROVIDER_VERSION,
  azureGithubOidcSubject,
  hclString,
  type RenderAzureHclContext,
  renderAzureHcl,
} from "./hcl";
export {
  type AzureOverrideEntry,
  type AzureOverrideResult,
  applyAzureOverrides,
  parseAzureSetFlag,
} from "./overrides";
export {
  AZURE_PRICES_AS_OF,
  AZURE_REGIONS,
  AZURE_UNIT_RATES_USD,
  azureRegionFor,
  azureRegionMultiplier,
  estimateAzureMonthlyCost,
  regionalUsd,
  roundUsd,
} from "./pricing";
export {
  AZURE_WORKFLOW_ACTIONS,
  type RenderAzureWorkflowInput,
  renderAzureDeployWorkflow,
} from "./workflow";

/** Azure credential specification (names and secret patterns only — never values). */
export const AZURE_CREDENTIALS_SPEC = {
  envVars: [
    "AZURE_SUBSCRIPTION_ID",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_ACCESS_TOKEN",
  ],
  secretPatterns: [
    {
      id: "azure-client-secret",
      title: "Azure AD Client Secret",
      pattern: /\b[A-Za-z0-9_~.-]{3}~[A-Za-z0-9_~.-]{31,37}\b/g,
    },
  ],
  consoleUrl:
    "https://portal.azure.com/#view/Microsoft_AAD_IAM/ActiveDirectoryMenuBlade/~/RegisteredApps",
  instructions:
    "Configure short-lived Azure credentials via `az login` + `AZURE_ACCESS_TOKEN` or `AZURE_SUBSCRIPTION_ID` + service principal env vars (deployments from GitHub Actions use keyless OIDC Federated Identity Credentials with zero stored secrets).",
} as const;

/** Plain-data managed-cloud provider definition exported by `@opscrew/provider-azure`. */
export const AZURE_MANAGED_PROVIDER: ManagedCloudProviderDefinition = {
  contractVersion: CONTRACT_VERSION,
  id: "azure",
  displayName: "Microsoft Azure",
  packageName: "@opscrew/provider-azure",
  credentials: AZURE_CREDENTIALS_SPEC,
  regions: AZURE_REGIONS,
  presets: ["lean", "balanced", "production-ha"],
  newDatabaseVersions: NEW_DATABASE_VERSIONS,
  mostDumpBytes: MOST_DUMP_BYTES,
  createConnector: createAzureConnector,
  designTarget: (input) => {
    const res = designAzureTarget({
      facts: input.facts as ProjectFacts,
      requirements: input.requirements as Requirements,
      ...(input.preset === undefined ? {} : { preset: input.preset }),
      ...(input.pins === undefined ? {} : { pins: input.pins as Record<string, unknown> }),
      ...(input.runsWorkers === undefined ? {} : { runsWorkers: input.runsWorkers }),
    });
    return {
      target: res.target,
      estimatedMonthlyUsd: res.totalMonthlyUsd,
      costLines: Object.entries(res.target.components).map(([component, c]) => ({
        component,
        label: c.service,
        monthlyUsd: c.monthlyCostUsd,
      })),
      costTrapWarnings: res.warnings,
      notes: Object.entries(res.target.components).map(
        ([component, c]) => `${component}: ${c.why}`,
      ),
    };
  },
  applyOverrides: ({ target, setFlags }) => {
    const parsedTarget = StandaloneAzureTargetSchema.parse(target);
    const entries = setFlags.map(parseAzureSetFlag);
    const result = applyAzureOverrides(parsedTarget, setFlags);
    return {
      target: result.target,
      beforeMonthlyUsd: result.beforeMonthlyUsd,
      afterMonthlyUsd: result.afterMonthlyUsd,
      deltaMonthlyUsd: result.deltaMonthlyUsd,
      applied: entries.map((e) => {
        const [component = e.path, ...rest] = e.path.split(".");
        return {
          component,
          field: rest.join("."),
          value: e.rawValue,
        };
      }),
      warnings: result.warnings,
    };
  },
  appServices: ({ target }) => azureAppServices(StandaloneAzureTargetSchema.parse(target)),
  serverSizes: ({ target }) => azureServerSizes(StandaloneAzureTargetSchema.parse(target)),
  madeWith: ({ target }) => azureMadeWith(StandaloneAzureTargetSchema.parse(target)),
  renderHcl: (input) => {
    const parts = input.githubRepo.trim().split("/");
    const owner = parts[0]?.trim();
    const repo = parts[1]?.trim();
    if (parts.length !== 2 || !owner || !repo) {
      throw new AzureProviderError(
        "INVALID_INPUT",
        `Invalid githubRepo "${input.githubRepo}": expected "<owner>/<repo>" so OIDC subject pinning is exact.`,
      );
    }
    return renderAzureHcl({
      appName: input.appName,
      environment: input.environment,
      target: StandaloneAzureTargetSchema.parse(input.target),
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.dnsProvider === undefined ? {} : { dnsProvider: input.dnsProvider }),
      ...(input.containerPort === undefined ? {} : { containerPort: input.containerPort }),
      ...(input.appEnv === undefined ? {} : { appEnv: input.appEnv }),
      ...(input.secretNames === undefined ? {} : { secretNames: input.secretNames }),
      ...(input.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: input.stopGraceSeconds }),
      ...(input.workers === undefined ? {} : { workers: input.workers }),
      ...(input.jobs === undefined ? {} : { jobs: input.jobs }),
      ...(input.dataTask === undefined ? {} : { dataTask: input.dataTask }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.filesImage === undefined ? {} : { filesImage: input.filesImage }),
      ...(input.fileRules === undefined ? {} : { fileRules: input.fileRules }),
      ...(input.keptBucket === undefined ? {} : { keptBucket: input.keptBucket }),
      ...(input.stateResources === undefined ? {} : { stateResources: input.stateResources }),
      ...(input.deployedDatabase === undefined ? {} : { deployedDatabase: input.deployedDatabase }),
      github: {
        owner,
        repo,
        ...(input.githubSubjectRepo === undefined ? {} : { subjectRepo: input.githubSubjectRepo }),
        environmentName: input.environment,
        ...(input.branch === undefined ? {} : { branch: input.branch }),
      },
    });
  },
  renderWorkflow: (input) =>
    renderAzureDeployWorkflow({
      appName: input.appName,
      environment: input.environment,
      workflowPath: `.github/workflows/opscrew-deploy${input.environment === "prod" ? "" : `-${input.environment}`}.yml`,
      target: StandaloneAzureTargetSchema.parse(input.target),
      branch: input.branch ?? "main",
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.clientIdVar === undefined ? {} : { clientIdVar: input.clientIdVar }),
      ...(input.tenantIdVar === undefined ? {} : { tenantIdVar: input.tenantIdVar }),
      ...(input.subscriptionIdVar === undefined
        ? {}
        : { subscriptionIdVar: input.subscriptionIdVar }),
      ...(input.dockerfile === undefined ? {} : { dockerfile: input.dockerfile }),
      ...(input.buildArgs === undefined ? {} : { buildArgs: input.buildArgs }),
      ...(input.containerPort === undefined ? {} : { containerPort: input.containerPort }),
      ...(input.healthPath === undefined ? {} : { healthPath: input.healthPath }),
      ...(input.secretNames === undefined ? {} : { secretNames: input.secretNames }),
      ...(input.appEnv === undefined ? {} : { appEnv: input.appEnv }),
      ...(input.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: input.stopGraceSeconds }),
      ...(input.processes === undefined ? {} : { processes: input.processes }),
      ...(input.workers === undefined ? {} : { workers: input.workers }),
      ...(input.jobs === undefined ? {} : { jobs: input.jobs }),
      ...(input.release === undefined ? {} : { release: input.release }),
    }),
  workflowTemplate: { id: "azure-deploy", revision: 5 },
};

export default AZURE_MANAGED_PROVIDER;
