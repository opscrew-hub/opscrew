/**
 * `@opscrew/provider-aws` — Official installable AWS managed-services provider plugin
 * (Feature 034, ADR 0040).
 */
import {
  MANAGED_CLOUD_CONTRACT_VERSION,
  type ManagedCloudProviderDefinition,
} from "@opscrew/contracts";
import { AwsTargetSchema, type ProjectFacts, type Requirements } from "@opscrew/plan-schema";
import { awsAppServices } from "./app-services";
import { createAwsConnector } from "./connector";
import { designAwsTarget } from "./design";
import { ecsAutoscaleConfig, ecsAutoscaleSummary } from "./ecs-autoscale";
import { awsServerSizes } from "./ecs-task";
import { NEW_DATABASE_VERSIONS, renderAwsHcl } from "./hcl";
import { applyAwsOverrides, parseAwsSetFlag } from "./overrides";
import { AWS_REGIONS } from "./pricing";
import { renderAwsDeployWorkflow } from "./workflow";

export { awsReleaseDbSecretName, isAwsDatabaseSecretName } from "./app-secrets";
export { type AwsCpuArchitecture, awsComputeArchitecture } from "./architecture";
export {
  ATLAS_API_ACCEPT_HEADER,
  ATLAS_API_BASE_URL,
  ATLAS_COPY_INSTANCE_PREFIX,
  ATLAS_DEFAULT_MONGO_MAJOR_VERSION,
  ATLAS_DEFAULT_RETENTION_DAYS,
  ATLAS_DEFAULT_STORAGE_GB,
  ATLAS_DEFAULT_TIER,
  ATLAS_DUAL_USER_A,
  ATLAS_DUAL_USER_B,
  ATLAS_ENV_VARS,
  ATLAS_INSTANCE_PREFIX,
  ATLAS_OAUTH_TOKEN_URL,
  ATLAS_PRICES_AS_OF,
  ATLAS_PROVIDER_VERSION,
  ATLAS_S3_EXPORT_GB_USD,
  ATLAS_SNAPSHOT_KEEPS_DAYS,
  ATLAS_TIERS,
  type AtlasAdminClient,
  type AtlasBackupSchedule,
  type AtlasClusterInfo,
  type AtlasDatabaseUser,
  type AtlasMonthlyPrice,
  type AtlasRestoreJobInfo,
  type AtlasSnapshotInfo,
  type AtlasTier,
  type AtlasUserInput,
  type AwsAtlasConfig,
  atlasConfig,
  atlasMonthlyUsd,
  atlasRegionForAws,
  atlasWarnings,
  buildAtlasDecision,
  createAtlasClient,
  isAtlasInstanceId,
  mongoDbPriceComparison,
  type ParsedAtlasInstance,
  parseAtlasInstanceId,
} from "./atlas";
export {
  AURORA_DEFAULT_AUTO_PAUSE_SECONDS,
  AURORA_DEFAULT_MAX_ACU,
  AURORA_DEFAULT_MIN_ACU,
  AURORA_DEFAULT_PROD_MAX_ACU,
  AURORA_DEFAULT_PROD_MIN_ACU,
  AURORA_DEFAULT_RETENTION_DAYS,
  AURORA_DEFAULT_STORAGE_GB,
  AURORA_IDLE_DAY_ACTIVE_HOURS,
  AURORA_INSTANCE_PREFIX,
  AURORA_POSTGRES_MASTER_USER,
  AURORA_POSTGRES_OWNER_USER,
  AURORA_POSTGRES_RUNTIME_USER,
  AURORA_PRICES_AS_OF,
  AURORA_RATES_USD,
  AURORA_SPECS,
  type AuroraEngineSpec,
  type AuroraMonthlyPrice,
  type AwsAuroraConfig,
  auroraConfig,
  auroraMonthlyUsd,
  auroraParameterGroupFamily,
  auroraPriceComparison,
  auroraSpec,
  auroraZeroAcuWarnings,
  buildAuroraDecision,
  isAuroraInstanceId,
  parseAuroraInstanceId,
} from "./aurora";
export {
  type AwsCredentials,
  AwsProviderError,
  buildAwsV4AStringToSign,
  cloudFrontKvsEndpoint,
  createAwsConnector,
  deriveSigV4APrivateKey,
  getCloudFrontKvsKey,
  putCloudFrontKvsKey,
  signAwsV4ARequest,
  signAwsV4Request,
} from "./connector";
export {
  type DesignAwsInput,
  type DesignAwsResult,
  defaultAwsPreset,
  designAwsTarget,
} from "./design";
export {
  AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
  AWS_INTERFACE_ENDPOINT_MONTHLY_USD,
  buildEc2DbDecision,
  EC2_DB_ALLOWED_INSTANCE_TYPES,
  EC2_DB_CONTAINER_NAME,
  EC2_DB_COPY_CONTAINER_MEMORY_MB,
  EC2_DB_COPY_INSTANCE_PREFIX,
  EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  EC2_DB_COPY_MOUNT_BASE,
  EC2_DB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_DEFAULT_RETENTION_DAYS,
  EC2_DB_DEFAULT_STORAGE_GB,
  EC2_DB_INSTANCE_PREFIX,
  EC2_DB_MONGODB_COPY_CONTAINER_MEMORY_MB,
  EC2_DB_MONGODB_COPY_MIN_FREE_MEMORY_MB,
  EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_MONGODB_DEFAULT_STORAGE_GB,
  EC2_DB_MOUNT_PATH,
  EC2_DB_POSTGRES_ADMIN,
  EC2_DB_POSTGRES_OWNER,
  EC2_DB_POSTGRES_RUNTIME,
  EC2_DB_PRICES_AS_OF,
  EC2_DB_ROOT_VOLUME_GB,
  EC2_DB_SPECS,
  type Ec2DbEngineSpec,
  type Ec2DbMonthlyPrice,
  type Ec2DbPriceComparisonRow,
  ebsVolumeByIdPath,
  ec2DbMonthlyUsd,
  ec2DbPlacementFor,
  ec2DbPriceComparison,
  ec2DbSpec,
  isEc2DbInstanceId,
  type ParsedEc2DbInstance,
  parseEc2DbInstanceId,
} from "./ec2-db";
export {
  buildEc2DbCopyStartScript,
  buildEc2DbDataTaskScript,
  buildEc2DbPasswordScript,
  sanitizeCopySlug,
} from "./ec2-db-copy";
export {
  type AwsEcsAutoscaleConfig,
  type AwsEcsAutoscaleMaxCost,
  checkEcsAutoscaleBudget,
  ecsAutoscaleConfig,
  ecsAutoscaleMaxMonthlyCost,
  ecsAutoscaleSummary,
} from "./ecs-autoscale";
export {
  AWS_PROVIDER_VERSION,
  awsDbIdentifier,
  githubOidcSubject,
  hclString,
  type RenderAwsHclContext,
  renderAwsHcl,
} from "./hcl";
export {
  ec2DbPasswordParamName,
  renderEc2DbContainerStartScript,
  renderEc2DbMountScript,
  renderEc2DbUserData,
} from "./hcl/ec2-db";
export {
  type AwsOverrideEntry,
  type AwsOverrideResult,
  applyAwsOverrides,
  parseAwsSetFlag,
} from "./overrides";
export {
  AWS_PRICES_AS_OF,
  AWS_REGIONS,
  AWS_UNIT_RATES_USD,
  awsRegionFor,
  awsRegionMultiplier,
  estimateAwsMonthlyCost,
  regionalUsd,
  roundUsd,
} from "./pricing";
export {
  type AwsSesConfig,
  awsSesConfig,
  buildSesDecision,
  deriveSesSmtpPassword,
  EXTERNAL_EMAIL_ENV_VARS,
  hasExternalEmailProvider,
  SES_A_LA_CARTE_PER_1000_USD,
  SES_ATTACHMENTS_PER_GB_USD,
  SES_ESSENTIALS_PER_1000_USD,
  SES_PRICES_AS_OF,
  SES_SANDBOX_WARNING,
  SES_SMTP_PORT,
  SES_TRAFFIC_MONTHLY_EMAILS,
  sesIdentityDomain,
  sesMailFromDomain,
  sesMonthlyUsd,
  sesSmtpHost,
  sesSmtpUserName,
} from "./ses-smtp";
export {
  AWS_WORKFLOW_ACTIONS,
  type RenderAwsWorkflowInput,
  renderAwsDeployWorkflow,
} from "./workflow";

/** AWS credential specification (names and secret patterns only — never values). */
export const AWS_CREDENTIALS_SPEC = {
  envVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_REGION"],
  profileEnvVars: ["AWS_PROFILE"],
  secretPatterns: [
    {
      id: "aws-access-key-id",
      title: "AWS Access Key ID",
      pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    },
    {
      id: "mongodb-atlas-sa-secret",
      title: "MongoDB Atlas OAuth Service Account Secret",
      pattern: /(?<![A-Za-z0-9_-])mdb_sa_sk_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    },
  ],
  consoleUrl: "https://console.aws.amazon.com/iam/",
  instructions:
    "Configure short-lived AWS credentials via `aws sso login` / `AWS_PROFILE` or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (deployments from GitHub Actions use keyless OIDC with zero stored AWS keys).",
} as const;

/** Plain-data managed-cloud provider definition exported by `@opscrew/provider-aws`. */
export const AWS_MANAGED_PROVIDER: ManagedCloudProviderDefinition = {
  contractVersion: MANAGED_CLOUD_CONTRACT_VERSION,
  id: "aws",
  displayName: "Amazon Web Services (AWS)",
  packageName: "@opscrew/provider-aws",
  credentials: AWS_CREDENTIALS_SPEC,
  regions: AWS_REGIONS,
  presets: ["lean", "balanced", "production-ha"],
  newDatabaseVersions: NEW_DATABASE_VERSIONS,
  createConnector: createAwsConnector,
  designTarget: (input) => {
    const res = designAwsTarget({
      facts: input.facts as ProjectFacts,
      requirements: input.requirements as Requirements,
      ...(input.preset === undefined ? {} : { preset: input.preset }),
      ...(input.pins === undefined ? {} : { pins: input.pins as Record<string, unknown> }),
      ...(input.runsWorkers === undefined ? {} : { runsWorkers: input.runsWorkers }),
      ...(input.wafCustomRules === false ? { wafCustomRules: false } : {}),
      ...(input.appBucket === undefined ? {} : { appBucket: input.appBucket }),
      ...(input.externalEmailConfigured === true ? { externalEmailConfigured: true } : {}),
      ...(input.databaseService === undefined ? {} : { databaseService: input.databaseService }),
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
      notes: [
        ...Object.entries(res.target.components).map(([component, c]) => `${component}: ${c.why}`),
        ...(res.notes ?? []),
      ],
    };
  },
  applyOverrides: ({ target, setFlags, wafCustomRules }) => {
    const parsedTarget = AwsTargetSchema.parse(target);
    const entries = setFlags.map(parseAwsSetFlag);
    const result = applyAwsOverrides(
      parsedTarget,
      setFlags,
      wafCustomRules === false ? { wafCustomRules: false } : {},
    );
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
  serverSizes: ({ target }) => awsServerSizes(AwsTargetSchema.parse(target)),
  appServices: ({ target }) => awsAppServices(AwsTargetSchema.parse(target)),
  renderHcl: (input) => {
    const [owner = "owner", repo = input.appName] = input.githubRepo.split("/");
    return renderAwsHcl({
      appName: input.appName,
      environment: input.environment,
      infraDir: ".",
      target: AwsTargetSchema.parse(input.target),
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.wwwAlias === true ? { wwwAlias: true } : {}),
      github: {
        owner,
        repo,
        environmentName: input.environment,
        ...(input.githubOrgId === undefined ? {} : { ownerId: Number(input.githubOrgId) }),
        ...(input.githubRepoId === undefined ? {} : { repoId: Number(input.githubRepoId) }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
      },
      ...(input.containerPort === undefined ? {} : { containerPort: input.containerPort }),
      ...(input.healthPath === undefined ? {} : { healthPath: input.healthPath }),
      ...(input.secretNames === undefined ? {} : { secretNames: input.secretNames }),
      ...(input.workers === undefined ? {} : { workers: input.workers }),
      ...(input.jobs === undefined ? {} : { jobs: input.jobs }),
      ...(input.endpointUrl === undefined ? {} : { endpointUrl: input.endpointUrl }),
      ...(input.appImage === undefined ? {} : { appImage: input.appImage }),
      ...(input.sshAllowedCidrs === undefined ? {} : { sshAllowedCidrs: input.sshAllowedCidrs }),
      ...(input.webAllowedCidrs === undefined ? {} : { webAllowedCidrs: input.webAllowedCidrs }),
      ...(input.createOidcProvider === true ? { createOidcProvider: true } : {}),
      ...(input.appEnv === undefined ? {} : { appEnv: input.appEnv }),
      ...(input.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: input.stopGraceSeconds }),
      ...(input.wordpress === true ? { wordpress: true } : {}),
      ...(input.wordpressXmlrpc === true ? { wordpressXmlrpc: true } : {}),
      ...(input.probeRule === undefined ? {} : { probeRule: input.probeRule }),
      ...(input.wafCustomRules === false ? { wafCustomRules: false } : {}),
      ...(input.dataTask === undefined ? {} : { dataTask: input.dataTask }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.fileRules === undefined ? {} : { fileRules: input.fileRules }),
      ...(input.keptBucket === undefined ? {} : { keptBucket: input.keptBucket }),
      ...(input.stateResources === undefined ? {} : { stateResources: input.stateResources }),
      ...(input.deployedDatabase === undefined ? {} : { deployedDatabase: input.deployedDatabase }),
      ...(input.existingEmailIdentity === true ? { existingEmailIdentity: true } : {}),
      ...(input.skipDmarcRecord === true ? { skipDmarcRecord: true } : {}),
    });
  },
  renderWorkflow: (input) =>
    renderAwsDeployWorkflow({
      appName: input.appName,
      environment: input.environment,
      workflowPath: `.github/workflows/opscrew-deploy${input.environment === "prod" ? "" : `-${input.environment}`}.yml`,
      target: AwsTargetSchema.parse(input.target),
      branch: input.branch ?? "main",
      ...(input.containerPort === undefined ? {} : { containerPort: input.containerPort }),
      ...(input.healthPath === undefined ? {} : { healthPath: input.healthPath }),
      ...(input.secretNames === undefined ? {} : { secretNames: input.secretNames }),
      ...(input.workers === undefined ? {} : { workers: input.workers }),
      ...(input.jobs === undefined ? {} : { jobs: input.jobs }),
      ...(input.appEnv === undefined ? {} : { appEnv: input.appEnv }),
      ...(input.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: input.stopGraceSeconds }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.dockerfile === undefined ? {} : { dockerfile: input.dockerfile }),
      ...(input.buildArgs === undefined ? {} : { buildArgs: input.buildArgs }),
      ...(input.roleArnVar === undefined ? {} : { roleArnVar: input.roleArnVar }),
    }),
  describeAutoscale: ({ target, serviceName }) => {
    const parsedTarget = AwsTargetSchema.parse(target);
    const autoscale = ecsAutoscaleConfig(parsedTarget);
    if (autoscale === undefined) return undefined;
    return {
      summary: ecsAutoscaleSummary(parsedTarget, autoscale, serviceName),
      allowScaleInRemoval: autoscale.allowScaleInRemoval,
    };
  },
  workflowTemplate: { id: "aws-deploy", revision: 4 },
};

export default AWS_MANAGED_PROVIDER;
