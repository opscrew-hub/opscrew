/**
 * Every name OpsCrew may store in the repository's Git host, secrets and variables, whether
 * today's plans use it or not: what the uniqueness check compares between the repository's apps and
 * environments (#642). A name's constant stays with the code that reads it; one that the code
 * stores without being here fails `secret-names.test.ts`.
 */
import {
  AGENT_CONNECTION_VARIABLE,
  AGENT_TOKEN_SECRET,
  AGENT_URL_VARIABLE,
  CHECK_PAUSED_VARIABLE,
  CHECK_SECRETS,
  CLOUDFLARE_DEPLOY_SECRETS,
  CLOUDFLARE_DEPLOY_SECRETS_NEW,
  CREATED_ENV_SECRETS,
  copyServerEnvSecrets,
  createdEnvFiles,
  DEPLOY_PAUSED_VARIABLE,
  DEPLOY_SECRETS,
  FORGE_REGISTRY_TOKEN_SECRET,
  GAME_AGENT_CONNECTION_VARIABLE,
  GAME_AGENT_TOKEN_SECRET,
  GAME_AGENT_URL_VARIABLE,
  GAME_RCON_PASSWORD_SECRET,
  K8S_DEPLOY_SECRETS,
  K8S_OIDC_VARS,
  OFFSITE_ENV_SECRET,
  PORTAINER_DEPLOY_SECRETS,
  PORTAINER_DEPLOY_SECRETS_NEW,
  PREVIEW_GATE_SECRET,
  postgresPauseVariable,
  previousValueVariables,
  REGISTRY_USER_SECRET,
  RELEASE_DB_ENV,
  RELEASE_SIGNING_KEY_SECRET,
  SFTP_DEPLOY_SECRETS,
  serverDeploySecrets,
  serviceEnvSecret,
  siteEnvSecret,
  TUNNEL_DEPLOY_SECRETS,
  TUNNEL_DEPLOY_SECRETS_NEW,
  WORKER_DB_ENV,
} from "@opscrew/iac-templates";
import {
  DATA_KEY_ENV_VAR,
  type DeployPlan,
  deploySecretNameOf,
  gameServerAgentOf,
  isServerlessProvider,
  type ManagedCloudProvider,
  UNLOCK_SSH_KEY_ENV_VAR,
} from "@opscrew/plan-schema";

/** Secret name holding the recovery copy's age private key for ephemeral CI/Actions runs (041, #126 C2). */
export const RECOVERY_KEY_SECRET = "OPSCREW_RECOVERY_KEY";

/** The name of the secret the sealed facts are stored as, and of the variable a run reads. */
export const SHARED_SERVER_SECRET = "OPSCREW_SHARED_SERVER";

/** The names a managed cloud's `renderWorkflow` takes for the variables it signs in with. */
export type ManagedCloudVariableInput =
  | "roleArnVar"
  | "clientIdVar"
  | "tenantIdVar"
  | "subscriptionIdVar"
  | "wifProviderVar"
  | "deployServiceAccountVar"
  | "projectIdVar";

export interface ManagedCloudVariable {
  /** The field of `renderWorkflow`'s input that takes the name. */
  readonly input: ManagedCloudVariableInput;
  readonly name: string;
  /** Where its value comes from. */
  readonly source: string;
}

/**
 * GitHub Actions repository variables each managed-cloud deploy workflow reads for OIDC sign-in,
 * as the first app's prod names them, and where each value comes from. OpsCrew does not write them
 * to GitHub automatically yet, so managed-cloud pull requests tell the user to add them before
 * merging.
 */
export const MANAGED_CLOUD_VARIABLES: Record<
  ManagedCloudProvider,
  readonly ManagedCloudVariable[]
> = {
  aws: [
    {
      input: "roleArnVar",
      name: "OPSCREW_AWS_DEPLOY_ROLE_ARN",
      source: "infrastructure output `deploy_role_arn`",
    },
  ],
  azure: [
    {
      input: "clientIdVar",
      name: "AZURE_CLIENT_ID",
      source: "infrastructure output `deploy_client_id`",
    },
    { input: "tenantIdVar", name: "AZURE_TENANT_ID", source: "your Azure tenant ID" },
    {
      input: "subscriptionIdVar",
      name: "AZURE_SUBSCRIPTION_ID",
      source: "your Azure subscription ID",
    },
  ],
  gcp: [
    {
      input: "wifProviderVar",
      name: "GCP_WIF_PROVIDER",
      source: "infrastructure output `wif_provider`",
    },
    {
      input: "deployServiceAccountVar",
      name: "GCP_DEPLOY_SERVICE_ACCOUNT",
      source: "infrastructure output `deploy_service_account`",
    },
    { input: "projectIdVar", name: "GCP_PROJECT_ID", source: "your Google Cloud project ID" },
  ],
};

/**
 * The secrets each app's environment may have of its own, as the first app's prod names them. The
 * dashboard's two tokens and Bitbucket's one variable for each agent are the owner's to store.
 */
export const ENVIRONMENT_SECRETS: readonly string[] = [
  ...Object.values(DEPLOY_SECRETS),
  ...Object.values(TUNNEL_DEPLOY_SECRETS),
  ...Object.values(TUNNEL_DEPLOY_SECRETS_NEW),
  ...Object.values(PORTAINER_DEPLOY_SECRETS),
  ...Object.values(PORTAINER_DEPLOY_SECRETS_NEW),
  ...Object.values(CLOUDFLARE_DEPLOY_SECRETS),
  ...Object.values(CLOUDFLARE_DEPLOY_SECRETS_NEW),
  ...Object.values(SFTP_DEPLOY_SECRETS),
  ...Object.values(K8S_DEPLOY_SECRETS),
  ...Object.values(CREATED_ENV_SECRETS),
  RELEASE_SIGNING_KEY_SECRET,
  RELEASE_DB_ENV.secret,
  WORKER_DB_ENV.secret,
  OFFSITE_ENV_SECRET,
  REGISTRY_USER_SECRET,
  FORGE_REGISTRY_TOKEN_SECRET,
  DATA_KEY_ENV_VAR,
  UNLOCK_SSH_KEY_ENV_VAR,
  CHECK_SECRETS.server,
  PREVIEW_GATE_SECRET,
  AGENT_TOKEN_SECRET,
  AGENT_CONNECTION_VARIABLE,
  GAME_AGENT_TOKEN_SECRET,
  GAME_AGENT_CONNECTION_VARIABLE,
  GAME_RCON_PASSWORD_SECRET,
];

/**
 * Those of {@link ENVIRONMENT_SECRETS} that `plan` never uses and that begin with a word an app's
 * key or an environment's name can be (`game`, `pool`): the game agent's without a game server, and
 * the created servers' without servers on demand.
 */
function unusedSecrets(plan: DeployPlan): string[] {
  const created = createdEnvFiles(plan).map(({ secret }) => secret);
  return [
    ...(gameServerAgentOf(plan) === undefined
      ? [GAME_AGENT_TOKEN_SECRET, GAME_AGENT_CONNECTION_VARIABLE, GAME_RCON_PASSWORD_SECRET]
      : []),
    ...Object.values(CREATED_ENV_SECRETS).filter((name) => !created.includes(name)),
  ];
}

/** The secrets the whole repository has once, under the same name for every app. */
export const REPOSITORY_SECRETS: readonly string[] = [
  CHECK_SECRETS.sshKey,
  CHECK_SECRETS.webhook,
  CHECK_SECRETS.ntfyToken,
  RECOVERY_KEY_SECRET,
  SHARED_SERVER_SECRET,
];

/** The variables the whole repository has once. */
export const REPOSITORY_VARIABLES: readonly string[] = [
  DEPLOY_PAUSED_VARIABLE,
  CHECK_PAUSED_VARIABLE,
  AGENT_URL_VARIABLE,
  GAME_AGENT_URL_VARIABLE,
  K8S_OIDC_VARS.awsRegion,
  K8S_OIDC_VARS.eksClusterName,
  K8S_OIDC_VARS.gcpWifProvider,
  K8S_OIDC_VARS.gcpDeploySa,
  K8S_OIDC_VARS.azureClientId,
  K8S_OIDC_VARS.azureTenantId,
  K8S_OIDC_VARS.azureSubscriptionId,
];

/**
 * Every name the app's environment may have in the repository's Git host, each as a phrase with its
 * kind (`the secret …`, `the variable …`), since one of each may share a name: the fixed ones, and
 * those `plan` gives, one or more per service, per extra server and, for a site, per variable of the
 * app. The names the whole repository has once count as the first app's prod's.
 */
export function storedNames(entry: {
  app?: string;
  environment: string;
  plan?: DeployPlan;
  /** Only those `plan` uses today, beside a deployed app, which can't make way. */
  used?: boolean;
}): string[] {
  const { app, environment, plan } = entry;
  const unused = entry.used === true && plan !== undefined ? unusedSecrets(plan) : [];
  const first = app === undefined && environment === "prod";
  const own = (name: string) => deploySecretNameOf(app, environment, name);
  const pause = plan === undefined ? undefined : postgresPauseVariable(plan);
  const secrets = [
    ...[
      ...ENVIRONMENT_SECRETS.filter((name) => !unused.includes(name)),
      ...(plan === undefined ? [] : planSecrets(plan)),
    ].map(own),
    ...(first ? REPOSITORY_SECRETS : []),
  ];
  const variables = [
    ...Object.values(MANAGED_CLOUD_VARIABLES)
      .flat()
      .map(({ name }) => (first ? name : own(name))),
    ...(first ? REPOSITORY_VARIABLES : []),
    ...(pause === undefined ? [] : [pause]),
  ];
  return [
    ...new Set([
      ...secrets.map((name) => `the secret ${name}`),
      ...variables.map((name) => `the variable ${name}`),
    ]),
  ];
}

/** The extra server or service of an environment's plan that its secret `name` is named after. */
export function nameSource(
  entry: { app?: string; environment: string; plan: DeployPlan },
  name: string,
): { kind: "server" | "service"; name: string } | undefined {
  const { app, environment, plan } = entry;
  const has = (secrets: readonly string[]) =>
    secrets.some((secret) => deploySecretNameOf(app, environment, secret) === name);
  const server = (plan.servers ?? []).find((s) =>
    has([
      ...Object.values(serverDeploySecrets(s.name)),
      ...Object.values(copyServerEnvSecrets(s.name)),
    ]),
  );
  if (server !== undefined) return { kind: "server", name: server.name };
  const service = plan.services.find((s) => has([serviceEnvSecret(s.name)]));
  return service === undefined ? undefined : { kind: "service", name: service.name };
}

/** The secrets named after something in `plan`, as the first app's prod names them. */
function planSecrets(plan: DeployPlan): string[] {
  return [
    ...plan.services.map(({ name }) => serviceEnvSecret(name)),
    ...(plan.servers ?? []).flatMap(({ name }) => [
      ...Object.values(serverDeploySecrets(name)),
      ...Object.values(copyServerEnvSecrets(name)),
    ]),
    ...(isServerlessProvider(plan.target.provider)
      ? [...plan.app.env.map(({ name }) => name), ...previousValueVariables(plan)].map(
          siteEnvSecret,
        )
      : []),
  ];
}
