/**
 * Lightweight, injectable Microsoft Azure ARM + Key Vault + Log Analytics connector
 * (Feature 038, T3805, ADR 0040 D3).
 *
 * Zero `@azure/*` SDK dependencies and zero runtime `@opscrew/core` imports. All HTTP calls go
 * through injected `deps.fetch`, every error/log line passes through `deps.redactor.redact()`,
 * tokens expire cleanly, secrets are written out-of-band to Key Vault (never `.tfstate`), and
 * PITR restore drills validate timestamps, support PostgreSQL & MySQL, sleep & poll cleanly, and
 * verify DELETE status + 404 before claiming `cleanedUp: true`.
 */
import { createHash } from "node:crypto";
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudLogLine,
  ManagedCloudScalingSummary,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  ManagedRunningApp,
  ManagedRunningVariable,
} from "@opscrew/contracts";
import { azureAppParts, startAzureApp, stopAzureApp } from "./app-stop";
import { runAzureDataTask } from "./data-task";
import { azureDatabaseCopies } from "./database-copy";
import {
  azureDumpToken,
  deleteAzureDump,
  openAzureDump,
  startAzureDumpUpload,
} from "./dump-upload";
import { runAzureFilesTask } from "./files-task";
import { type ServerQuestion, type ServerSaid, serverReadRequest, serverSaid } from "./server-read";

const ARM_BASE = "https://management.azure.com";
/** The keys of an Azure Managed Redis are read with this version of its API. */
const REDIS_API_VERSION = "2025-07-01";
const VAULT_API_VERSION = "7.4";
export const CONTAINER_APPS_API_VERSION = "2024-03-01";
const STORAGE_API_VERSION = "2023-05-01";
const GROUPS_API_VERSION = "2021-04-01";
/** The role "Storage Blob Data Contributor", by its id, which every subscription shares. */
const BLOB_CONTRIBUTOR = "ba92f5b4-2d11-453d-a403-e96b0029c9fe";
/** OpsCrew's own rule in the lifecycle policy of the app's storage, by its name there. */
export const OLD_VERSIONS_RULE = "old-versions";
/** Azure gives a new role in up to ten minutes: how long a first write waits for it. */
const ROLE_WAIT = { tries: 40, ms: 15_000 };
const LOG_ANALYTICS_BASE = "https://api.loganalytics.io";

/** Local error class carrying `code` and `hint` without importing `@opscrew/core` at runtime. */
export class AzureProviderError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, options?: { readonly hint?: string }) {
    super(message);
    this.name = "AzureProviderError";
    this.code = code;
    if (options?.hint !== undefined) {
      this.hint = options.hint;
    }
  }
}

export interface AzureCredentials {
  readonly subscriptionId: string;
  readonly tenantId?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly accessToken?: string;
  readonly keyVaultAccessToken?: string;
  readonly logAnalyticsAccessToken?: string;
}

/** Canonical Azure resource group name matching `azurerm_resource_group.app.name`. */
export function azureResourceGroupName(appName: string, environment: string): string {
  return `rg-opscrew-${appName}-${environment}`.slice(0, 90);
}

/** Canonical Azure Container App / Web App / VM name clamped to Azure's 32-char Container App limit. */
export function azureAppResourceName(appName: string, environment: string): string {
  const raw = `opscrew-${appName}-${environment}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (raw.length <= 32) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${raw.slice(0, 25).replace(/-+$/g, "")}-${suffix}`;
}

/** `name` as a Container App or a job takes it; one that has to change gets a part of its own. */
function containerAppName(name: string): string {
  const taken = name.replace(/-+/g, "-").replace(/-$/, "");
  if (taken === name && name.length <= 32) return name;
  const suffix = createHash("sha256").update(name).digest("hex").slice(0, 6);
  return `${taken.slice(0, 25).replace(/-$/, "")}-${suffix}`;
}

/** The Container App of a worker, and the job of a scheduled job: the app's group is all its own. */
export const azureWorkerName = (name: string): string => containerAppName(`worker-${name}`);
export const azureJobName = (name: string): string => containerAppName(`job-${name}`);

/** The Log Analytics workspace that has the app's logs. */
export function azureLogWorkspaceName(appName: string, environment: string): string {
  return `log-opscrew-${appName}-${environment}`.slice(0, 63);
}

/** The public address of the app's virtual machine, which has the server's name at Azure. */
export function azureServerAddressName(appName: string, environment: string): string {
  return `pip-${azureAppResourceName(appName, environment)}`;
}

/**
 * The part of an app's names that its subscription, its own name and its environment give them:
 * no two Azure customers can share the names of {@link azureUniqueNames}. The infrastructure and
 * the deploy workflow each work out the same.
 */
export function azureUniquePart(
  subscriptionId: string,
  appName: string,
  environment: string,
): string {
  return createHash("sha256")
    .update(`${subscriptionId.toLowerCase()}/${appName}/${environment}`)
    .digest("hex")
    .slice(0, 8);
}

/** The most of an app's name and environment in its database server's name. */
const DATABASE_STEM = 45;

/**
 * The names that Azure keeps unique across all its customers. `unique` is {@link azureUniquePart},
 * or what stands for its eight characters in a file.
 */
export function azureUniqueNames(appName: string, environment: string, unique: string) {
  const plain = `${appName}${environment}`.toLowerCase().replace(/[^a-z0-9]/g, "");
  const dashed = (prefix: string, length: number) =>
    `${prefix}-${appName}-${environment}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, length)
      .replace(/-$/, "");
  return {
    /** Up to 24 characters. */
    vault: `${dashed("kv", 15)}-${unique}`,
    /** The data task's own, up to 24 characters. */
    dataVault: `${dashed("kd", 15)}-${unique}`,
    /** Up to 63, with `-drill` after it; what is before `unique` is the resource group's too. */
    database: `${`opscrew-${appName}-${environment}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .slice(0, DATABASE_STEM)}-${unique}-db`,
    /** Up to 60. */
    webApp: `${azureAppResourceName(appName, environment)}-${unique}`,
    /** Up to 24 letters and digits. */
    storage: `st${plain.slice(0, 14)}${unique}`,
    /** Up to 50 letters and digits. */
    registry: `cr${plain.slice(0, 38)}${unique}`,
  };
}

/** The identity the app runs as, and reads its secrets and its image with. */
export function azureRuntimeIdentityName(appName: string, environment: string): string {
  return `id-opscrew-runtime-${appName}-${environment}`;
}

/** A Key Vault's secret for the app's variable `name`: a vault takes no underscore. */
export function azureVaultSecretName(name: string): string {
  return name.replace(/[^a-zA-Z0-9-]/g, "-");
}

/** Each engine's Flexible Server API: its version that has the backups' calls, by its reference. */
const FLEXIBLE_SERVERS = {
  postgres: {
    namespace: "Microsoft.DBforPostgreSQL",
    apiVersion: "2024-08-01",
    restoreTime: "pointInTimeUTC",
  },
  mysql: {
    namespace: "Microsoft.DBforMySQL",
    apiVersion: "2024-12-30",
    restoreTime: "restorePointInTime",
  },
} as const;

/** The engine of the database `service` (`flexible-postgres`, `flexible-mysql`), and its API. */
function databaseApi(service: string) {
  const engine = service.toLowerCase().includes("mysql") ? "mysql" : "postgres";
  return { engine, ...FLEXIBLE_SERVERS[engine] } as const;
}

const VAULT_URL_RE = /^https:\/\/[a-z0-9-]+\.vault\.azure\.net$/i;
/** A secret there, or one version of it. */
const VAULT_SECRET_RE = /^https:\/\/[a-z0-9-]+\.vault\.azure\.net(?:\/[a-z0-9-]+){2,3}$/i;

/** Azure's own settings of a web app that runs a container: the app gets no variable of them. */
const WEB_APP_SETTINGS =
  /^(?:WEBSITES_PORT|WEBSITES_ENABLE_APP_SERVICE_STORAGE|DOCKER_(?:REGISTRY_SERVER_\w+|CUSTOM_IMAGE_NAME|ENABLE_CI))$/;

/** What Azure's sample, which answers until the first deploy, reads its port from. */
const SAMPLE_PORT = "ASPNETCORE_HTTP_PORTS";

type RunningApp = Omit<ManagedRunningApp, "region">;

/** A variable of the running app: its own value, or the address of the Key Vault's secret with it. */
interface AppVariable {
  readonly name: string;
  readonly value?: string;
  readonly secret?: string;
}

/** Whether both are the address of one secret: a Key Vault takes a name in any case. */
const sameSecret = (one: string | undefined, other: string) =>
  one?.toLowerCase() === other.toLowerCase();

const vaultRoleHint = (vault = "of the app") =>
  `Give the identity you run OpsCrew with the role Key Vault Secrets Officer on the Key Vault ${vault} (its page Access control (IAM) in the Azure portal), then try again. A role that was just given can take ten minutes.`;

/**
 * The Key Vault OpsCrew 0.2.17 made for the app. The next apply makes another, with a name of its
 * own, and deletes this one.
 */
function earlierVaultUrl(appName: string, environment: string): string {
  const base = `kv-${appName}-${environment}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 17)
    .replace(/-+$/, "");
  const suffix = createHash("sha256").update(`${appName}:${environment}`).digest("hex");
  return `https://${base}-${suffix.slice(0, 6)}.vault.azure.net`;
}

/** The most pages one read of the backups or of a Key Vault's names asks for. */
const MAX_PAGES = 20;

function readCredentials(env: Readonly<Record<string, string | undefined>>): AzureCredentials {
  const subscriptionId = env.AZURE_SUBSCRIPTION_ID?.trim();
  const accessToken = env.AZURE_ACCESS_TOKEN?.trim();
  const keyVaultAccessToken = env.AZURE_KEY_VAULT_ACCESS_TOKEN?.trim();
  const logAnalyticsAccessToken = env.AZURE_LOG_ANALYTICS_ACCESS_TOKEN?.trim();
  const tenantId = env.AZURE_TENANT_ID?.trim();
  const clientId = env.AZURE_CLIENT_ID?.trim();
  const clientSecret = env.AZURE_CLIENT_SECRET?.trim();
  if (!subscriptionId) {
    throw new AzureProviderError("CREDENTIALS_MISSING", "AZURE_SUBSCRIPTION_ID is not set.", {
      hint: "Export AZURE_SUBSCRIPTION_ID along with AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET (or scoped access tokens).",
    });
  }
  if (!accessToken && !(tenantId && clientId && clientSecret)) {
    throw new AzureProviderError(
      "CREDENTIALS_MISSING",
      "Azure credentials are missing: set AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET or AZURE_ACCESS_TOKEN.",
      {
        hint: "Configure service principal credentials or `az account get-access-token`; GitHub Actions deploys use keyless OIDC.",
      },
    );
  }
  return {
    subscriptionId,
    ...(tenantId ? { tenantId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(accessToken ? { accessToken } : {}),
    ...(keyVaultAccessToken ? { keyVaultAccessToken } : {}),
    ...(logAnalyticsAccessToken ? { logAnalyticsAccessToken } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const objectOf = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {});

const listOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isObject) : [];

const HOUR_MS = 3_600_000;
/** How many days back the copies' counts are read. */
const SCALING_DAYS = 7;
const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Since when every hour up to now had at least `most` copies, from each hour's lowest count (any
 * order); `undefined` when the last hours didn't, or have no figures.
 */
function atMostSince(
  hours: readonly { start: number; lowest: number }[],
  most: number,
  at: number,
): string | undefined {
  let since: number | undefined;
  for (const { start, lowest } of [...hours].sort((a, b) => b.start - a.start)) {
    // The newest hour may be the one before this one: a figure shows minutes late.
    if ((since ?? at) - start > (since === undefined ? 2 : 1) * HOUR_MS || lowest < most) break;
    since = start;
  }
  return since === undefined ? undefined : new Date(since).toISOString();
}

export function createAzureConnector(deps: ManagedCloudConnectorDeps): ManagedCloudConnector {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? DEFAULT_SLEEP;
  const maxPolls = deps.maxPollAttempts ?? 60;
  const tokenCache = new Map<string, { token: string; expiresAtMs: number }>();
  /** What Azure answered, for an error: redacted whole, then cut, so no part of a secret is left. */
  const answered = (text: string) => deps.redactor.redact(text).slice(0, 200);

  async function acquireToken(scope: string): Promise<{ token: string; subscriptionId: string }> {
    const creds = readCredentials(deps.env);
    // Support explicit per-audience static access tokens first; never blindly reuse an ARM token
    // for Key Vault or Log Analytics when service principal credentials are available.
    if (scope.startsWith("https://vault.azure.net") && creds.keyVaultAccessToken) {
      return { token: creds.keyVaultAccessToken, subscriptionId: creds.subscriptionId };
    }
    if (scope.startsWith("https://api.loganalytics.io") && creds.logAnalyticsAccessToken) {
      return { token: creds.logAnalyticsAccessToken, subscriptionId: creds.subscriptionId };
    }
    if (creds.tenantId && creds.clientId && creds.clientSecret) {
      const cached = tokenCache.get(scope);
      if (cached !== undefined && cached.expiresAtMs > now().getTime()) {
        return { token: cached.token, subscriptionId: creds.subscriptionId };
      }
      const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(creds.tenantId)}/oauth2/v2.0/token`;
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        scope,
      }).toString();
      const res = await deps.fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new AzureProviderError(
          "CREDENTIALS_INVALID",
          deps.redactor.redact(
            `Azure AD token exchange failed (HTTP ${res.status}): ${answered(text)}`,
          ),
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          "Azure AD returned non-JSON token response.",
        );
      }
      if (!isObject(parsed) || typeof parsed.access_token !== "string") {
        throw new AzureProviderError(
          "CREDENTIALS_INVALID",
          "Azure AD response omitted access_token.",
        );
      }
      const expiresInSec =
        typeof parsed.expires_in === "number" && parsed.expires_in > 120 ? parsed.expires_in : 3600;
      tokenCache.set(scope, {
        token: parsed.access_token,
        expiresAtMs: now().getTime() + (expiresInSec - 60) * 1000,
      });
      return { token: parsed.access_token, subscriptionId: creds.subscriptionId };
    }

    if (creds.accessToken) {
      if (scope.startsWith("https://vault.azure.net")) {
        throw new AzureProviderError(
          "CREDENTIALS_MISSING",
          "Key Vault requires a vault-scoped token: set AZURE_KEY_VAULT_ACCESS_TOKEN (from `az account get-access-token --resource https://vault.azure.net`) or service principal credentials.",
        );
      }
      if (scope.startsWith("https://api.loganalytics.io")) {
        throw new AzureProviderError(
          "CREDENTIALS_MISSING",
          "Log Analytics requires a Log Analytics-scoped token: set AZURE_LOG_ANALYTICS_ACCESS_TOKEN (from `az account get-access-token --resource https://api.loganalytics.io`) or service principal credentials.",
        );
      }
      return { token: creds.accessToken, subscriptionId: creds.subscriptionId };
    }

    throw new AzureProviderError(
      "CREDENTIALS_MISSING",
      `No Azure credentials available for scope ${scope}.`,
    );
  }

  async function armRequest(
    method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE",
    urlPath: string,
    payload?: unknown,
  ): Promise<{ status: number; json?: unknown; text: string; headers: Headers }> {
    const { token, subscriptionId } = await acquireToken("https://management.azure.com/.default");
    const url = `${ARM_BASE}${urlPath.replace("{subscriptionId}", encodeURIComponent(subscriptionId))}`;
    const res = await deps.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  const storageError = (what: string, res: { status: number; text: string }) =>
    new AzureProviderError(
      "COMMAND_FAILED",
      `Azure ${what} (HTTP ${res.status}): ${answered(res.text)}`,
    );

  const succeeded = (status: number) => status >= 200 && status < 300;

  /**
   * Waits for the change `started` began to finish at Azure, where its headers say: at
   * `Azure-AsyncOperation`, whose answer has a status, or else at `Location`, which answers 202
   * until then. `wait.silent` polls in a row without an answer end the wait, and so does
   * `wait.stop`. Its last answer, unless `started` was all.
   */
  async function finished(
    started: { status: number; headers: Headers },
    what: string,
    wait: { polls: number; ms: number; silent: number; stop?: AbortSignal | undefined } = {
      polls: maxPolls,
      ms: 5_000,
      silent: 1,
    },
  ) {
    const operation = started.headers.get("azure-asyncoperation");
    const link = operation ?? started.headers.get("location");
    if (started.status !== 202 && operation === null) return undefined;
    if (link === null || !link.startsWith(`${ARM_BASE}/`)) {
      // The token goes to Azure's own API alone.
      throw new AzureProviderError(
        "PROVIDER_ERROR",
        `Azure took ${what}, but didn't say where its progress is, so OpsCrew can't tell whether it is done.`,
      );
    }
    let silent = 0;
    for (let attempt = 0; attempt < wait.polls; attempt++) {
      if (wait.stop?.aborted === true) {
        throw new AzureProviderError("COMMAND_FAILED", `OpsCrew stopped waiting for ${what}.`);
      }
      const poll = await armRequest("GET", link.slice(ARM_BASE.length)).catch((error: unknown) => {
        if (silent + 1 >= wait.silent) throw error;
        return undefined;
      });
      if (poll === undefined || poll.status === 429 || poll.status >= 500) {
        silent += 1;
        if (poll === undefined || silent < wait.silent) {
          await sleep(wait.ms);
          continue;
        }
      } else {
        silent = 0;
      }
      const status = isObject(poll.json) ? poll.json.status : undefined;
      const failed = !succeeded(poll.status) || status === "Failed" || status === "Canceled";
      if (failed) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          `Azure could not finish ${what} (HTTP ${poll.status}): ${answered(poll.text)}`,
        );
      }
      if (operation === null ? poll.status !== 202 : status === "Succeeded") return poll;
      await sleep(wait.ms);
    }
    throw new AzureProviderError(
      "COMMAND_FAILED",
      `Azure is still working on ${what} after ${Math.round((wait.polls * wait.ms) / 60_000)} minutes.`,
    );
  }

  /** The names of the app's resources that its subscription is part of. */
  const uniqueNames = (appName: string, environment: string) =>
    azureUniqueNames(
      appName,
      environment,
      azureUniquePart(readCredentials(deps.env).subscriptionId, appName, environment),
    );

  /** The resource group of the app's database `server`: a long app's name is cut in the server's. */
  async function resourceGroupOf(server: string, namespace: string): Promise<string> {
    const stem = server.replace(/-[0-9a-f]{8}-db$/, "");
    if (stem.length < DATABASE_STEM) return `rg-${stem}`;
    const query = new URLSearchParams({
      "api-version": "2021-04-01",
      $filter: `resourceType eq '${namespace}/flexibleServers' and name eq '${server}'`,
    });
    const res = await armRequest("GET", `/subscriptions/{subscriptionId}/resources?${query}`);
    const [found] = isObject(res.json) && Array.isArray(res.json.value) ? res.json.value : [];
    const id = isObject(found) && typeof found.id === "string" ? found.id : "";
    const group = /\/resourceGroups\/([^/]+)\//i.exec(id)?.[1];
    if (group === undefined) {
      throw new AzureProviderError(
        "COMMAND_FAILED",
        succeeded(res.status)
          ? `Azure doesn't know the database server ${server} in this subscription.`
          : `Azure didn't say where the database server ${server} is (HTTP ${res.status}): ${answered(res.text)}`,
      );
    }
    return group;
  }

  /** The app's Key Vault: the one of the infrastructure's outputs, else by its name if it exists. */
  async function vaultUrlOf(appName: string, environment: string): Promise<string | undefined> {
    const named = deps.env.AZURE_KEY_VAULT_URL?.trim().replace(/\/+$/, "");
    if (
      named &&
      VAULT_URL_RE.test(named) &&
      named.toLowerCase() !== earlierVaultUrl(appName, environment)
    ) {
      return named;
    }
    const { vault } = uniqueNames(appName, environment);
    const rg = azureResourceGroupName(appName, environment);
    const res = await armRequest(
      "GET",
      `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.KeyVault/vaults/${encodeURIComponent(vault)}?api-version=2023-07-01`,
    );
    if (res.status === 404) return undefined;
    if (!succeeded(res.status)) {
      throw new AzureProviderError(
        "COMMAND_FAILED",
        `Azure didn't say whether the app's Key Vault ${vault} exists (HTTP ${res.status}): ${answered(res.text)}`,
      );
    }
    return `https://${vault}.vault.azure.net`;
  }

  /**
   * The error for an answer of Azure's that isn't what `what` needs. A role that is missing is
   * named by its permission, and where to give it.
   */
  function refused(what: string, res: { status: number; text: string }, group: string) {
    const action = /authorization to perform action '([^']+)'/.exec(res.text)?.[1];
    return new AzureProviderError(
      "COMMAND_FAILED",
      `${what} (HTTP ${res.status}): ${answered(res.text)}`,
      // A policy or a subscription that is turned off is a 403, too.
      res.status !== 403 || action === undefined
        ? {}
        : {
            hint: `The identity you run OpsCrew with may not do that: it needs the permission ${action}. Give it a role that has it in the Azure portal, on the page Access control (IAM) of the resource group ${group}, then run the command again. A role that was just given can take ten minutes.`,
          },
    );
  }

  /**
   * The app's workers and scheduled jobs on Container Apps, by their names in the plan, and whether
   * every worker runs. A failed run of a job is said, and doesn't make the app unhealthy.
   */
  async function readBeside(input: Parameters<ManagedCloudConnector["readStatus"]>[0]) {
    const group = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(azureResourceGroupName(input.appName, input.environment))}/providers/Microsoft.App`;
    const read = async (path: string) => {
      const res = await armRequest("GET", `${group}/${path}?api-version=2024-03-01`);
      return { ...res, properties: objectOf(objectOf(res.json).properties) };
    };
    const services: ManagedCloudStatusSummary["services"][number][] = [];
    let runs = true;
    for (const name of input.workers ?? []) {
      const { status, properties } = await read(`containerApps/${azureWorkerName(name)}`);
      const state = succeeded(status)
        ? String(properties.runningStatus ?? properties.provisioningState ?? "Unknown")
        : status === 404
          ? "MISSING"
          : `HTTP ${status}`;
      if (!/^running|^succeeded|^ready/i.test(state)) runs = false;
      const copies = objectOf(objectOf(properties.template).scale).minReplicas;
      services.push({
        name,
        service: "container-apps-worker",
        status: state,
        ...(typeof copies === "number"
          ? { detail: `${copies} ${copies === 1 ? "copy" : "copies"}` }
          : {}),
      });
    }
    for (const name of input.jobs ?? []) {
      const job = await read(`jobs/${azureJobName(name)}`);
      if (!succeeded(job.status)) {
        const state = job.status === 404 ? "MISSING" : `HTTP ${job.status}`;
        services.push({ name, service: "container-apps-job", status: state });
        continue;
      }
      const trigger = objectOf(objectOf(job.properties.configuration).scheduleTriggerConfig);
      const { json } = await read(`jobs/${azureJobName(name)}/executions`);
      const [last] = listOf(objectOf(json).value)
        .map(({ properties }) => objectOf(properties))
        .sort((a, b) => String(b.startTime).localeCompare(String(a.startTime)));
      services.push({
        name,
        service: "container-apps-job",
        status: last === undefined ? "not run yet" : `last run ${last.status}`,
        detail: `${trigger.cronExpression} UTC${last === undefined ? "" : `, started ${last.startTime}`}`,
      });
    }
    return { runs, services };
  }

  /**
   * What the app's own server says of its containers. Azure runs one script on it at a time: one of
   * a deploy's, or another, is never waited for and nothing is changed.
   */
  async function readServer(
    app: { readonly appName: string; readonly environment: string },
    question: ServerQuestion,
  ): Promise<ServerSaid> {
    const path = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(azureResourceGroupName(app.appName, app.environment))}/providers/Microsoft.Compute/virtualMachines/${encodeURIComponent(azureAppResourceName(app.appName, app.environment))}/runCommand?api-version=2024-03-01`;
    const started = await armRequest("POST", path, serverReadRequest(question));
    if (started.status === 409) {
      const off = /not running|deallocat|stopped/i.test(started.text);
      throw new AzureProviderError(
        "PHASE_PRECONDITION",
        off
          ? "The app's server is off, so nothing could be read on it. Nothing was changed."
          : "Azure runs one script at a time on the app's server, and another one runs there now, such as a deploy. Nothing was read, and nothing was changed.",
        {
          hint: off
            ? "Start the app with `opscrew start`."
            : "Run the command again in some minutes.",
        },
      );
    }
    if (!succeeded(started.status)) {
      throw refused(
        "Azure didn't read the app's server",
        started,
        azureResourceGroupName(app.appName, app.environment),
      );
    }
    // The answer itself is where `Location` says; the other header's has only a status.
    const headers = new Headers(started.headers);
    if (headers.has("location")) headers.delete("azure-asyncoperation");
    const ended = await finished({ status: started.status, headers }, "reading the app's server", {
      polls: 40,
      ms: 3_000,
      silent: 3,
    });
    const said = serverSaid((ended ?? started).json);
    if (said === undefined) {
      throw new AzureProviderError(
        "COMMAND_FAILED",
        "The app's server didn't say what its containers do: Docker may not answer there, or no deploy has run yet.",
        { hint: "Run the command again, or the app's deploy workflow." },
      );
    }
    return said;
  }

  /** The app's workers and the program that starts its jobs on its own server. */
  async function readOnServer(input: Parameters<ManagedCloudConnector["readStatus"]>[0]) {
    const parts = [
      ...(input.workers ?? []).map((name) => ({ name, service: "worker" })),
      ...((input.jobs ?? []).length === 0 ? [] : [{ name: "cron", service: "scheduled jobs" }]),
    ];
    if (parts.length === 0) return { runs: true, services: [] };
    let said: ServerSaid;
    try {
      said = await readServer(input, { names: parts.map(({ name }) => name), lines: 0 });
    } catch (error) {
      const detail = deps.redactor.redact(error instanceof Error ? error.message : String(error));
      return {
        runs: false,
        services: parts.map((part) => ({ ...part, status: "not known", detail })),
      };
    }
    let runs = true;
    const services = parts.map((part) => {
      const own = said.parts.filter((one) => one.part === part.name);
      const up = own.filter(({ running, restarting }) => running && !restarting).length;
      const restarts = own.reduce((sum, one) => sum + one.restarts, 0);
      if (own.length === 0 || up < own.length) runs = false;
      return {
        ...part,
        status: own.length === 0 ? "MISSING" : up === own.length ? "Running" : "Not running",
        detail: [
          `${up} of ${own.length} ${own.length === 1 ? "copy runs" : "copies run"}`,
          ...(restarts === 0 ? [] : [`restarted ${restarts} times since its deploy`]),
        ].join(", "),
      };
    });
    return { runs, services };
  }

  const stopTools = {
    arm: armRequest,
    refused,
    finished,
    webApp: ({ appName, environment }: ManagedRunningApp) =>
      uniqueNames(appName, environment).webApp,
    sleep,
  };

  /** A call to a service that takes a token of its own (`scope`), not Azure's management API's. */
  async function serviceCall(
    scope: string,
    method: "GET" | "PUT" | "PATCH" | "POST",
    url: string,
    payload?: unknown,
  ): Promise<{ status: number; json?: unknown; text: string }> {
    const { token } = await acquireToken(scope);
    const res = await deps.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }

  /** The value of the Key Vault's secret at `url`, hidden from then on; `undefined` without one. */
  async function secretValue(url: string, name: string): Promise<string | undefined> {
    const { token } = await acquireToken("https://vault.azure.net/.default");
    const res = await deps.fetch(`${url}?api-version=${VAULT_API_VERSION}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return undefined;
    const text = await res.text();
    if (!res.ok) {
      const vault = new URL(url).hostname.split(".")[0];
      throw new AzureProviderError(
        "COMMAND_FAILED",
        `The Key Vault ${vault} didn't give the value of ${name} (HTTP ${res.status}): ${answered(text)}`,
        res.status === 403 ? { hint: vaultRoleHint(vault) } : {},
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const value = isObject(body) ? body.value : undefined;
    if (typeof value !== "string") return undefined;
    if (value !== "") deps.redactor.addLiteral(value, name);
    return value;
  }

  /**
   * The variables of the running app on Container Apps, then those that only one of its workers has.
   * `undefined` without the app.
   */
  async function containerAppVariables(input: RunningApp): Promise<AppVariable[] | undefined> {
    const { appName, environment, workers = [] } = input;
    const web = await variablesOf(input, azureAppResourceName(appName, environment));
    if (web === undefined) return undefined;
    const all = new Map(web.map((one) => [one.name, one]));
    for (const worker of workers) {
      for (const one of (await variablesOf(input, azureWorkerName(worker))) ?? []) {
        if (!all.has(one.name)) all.set(one.name, one);
      }
    }
    return [...all.values()];
  }

  /**
   * The variables of the Container App `name`: each has its own value, or a secret of the app's,
   * which holds a value itself or says where in a Key Vault it is. `undefined` without it.
   */
  async function variablesOf(input: RunningApp, name: string): Promise<AppVariable[] | undefined> {
    const group = azureResourceGroupName(input.appName, input.environment);
    const app = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.App/containerApps/${encodeURIComponent(name)}`;
    const res = await armRequest("GET", `${app}?api-version=${CONTAINER_APPS_API_VERSION}`);
    if (res.status === 404) return undefined;
    if (!succeeded(res.status)) {
      throw refused("Azure didn't show the settings of the app's Container App", res, group);
    }
    const { template, configuration } = objectOf(objectOf(res.json).properties);
    const { containers, serviceBinds } = objectOf(template);
    const services = listOf(serviceBinds).map(({ name }) => String(name));
    if (services.length > 0) {
      throw new AzureProviderError(
        "PHASE_PRECONDITION",
        `The app's Container App has a service connected to it in Azure (${services.join(", ")}), which gives the app variables of its own. OpsCrew can't read which, and it doesn't take that connection over.`,
        {
          hint: "List each variable of that service which the app needs under app.env in opscrew/plan.yaml (name, secret: true, source: user), and set its value in this terminal. Then disconnect the service from the Container App in the Azure portal, and run the command again.",
        },
      );
    }
    const all = listOf(containers);
    const container = all.find(({ name }) => name === "app") ?? objectOf(all[0]);
    const sample = String(container.image).startsWith("mcr.microsoft.com/");
    const env = listOf(container.env).flatMap(({ name, value, secretRef }) =>
      typeof name !== "string" || (sample && name === SAMPLE_PORT)
        ? []
        : [{ name, value, secretRef }],
    );
    const vaults = new Map<unknown, unknown>(
      listOf(objectOf(configuration).secrets).map((one) => [one.name, one.keyVaultUrl]),
    );
    const inApp = new Map<unknown, unknown>();
    // The answer above has no secret's value: Azure gives them only when asked for.
    if (env.some(({ secretRef }) => typeof secretRef === "string" && !vaults.get(secretRef))) {
      const listed = await armRequest(
        "POST",
        `${app}/listSecrets?api-version=${CONTAINER_APPS_API_VERSION}`,
      );
      if (!succeeded(listed.status)) {
        throw refused("Azure didn't give the secrets of the app's Container App", listed, group);
      }
      for (const one of listOf(objectOf(listed.json).value)) {
        inApp.set(one.name, one.value);
      }
    }
    return env.map(({ name, value, secretRef }) =>
      typeof secretRef !== "string"
        ? appVariable(name, value)
        : vaults.get(secretRef)
          ? { name, secret: String(vaults.get(secretRef)) }
          : appVariable(name, inApp.get(secretRef)),
    );
  }

  /**
   * The settings of the running web app, and its connection strings as the variables Azure makes
   * of them. `undefined` without the web app, also by the name OpsCrew 0.2.17 gave it.
   */
  async function webAppVariables(input: RunningApp): Promise<AppVariable[] | undefined> {
    const { appName, environment } = input;
    const group = azureResourceGroupName(appName, environment);
    for (const name of [
      uniqueNames(appName, environment).webApp,
      azureAppResourceName(appName, environment),
    ]) {
      const list = async (config: string) => {
        const res = await armRequest(
          "POST",
          `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.Web/sites/${encodeURIComponent(name)}/config/${config}/list?api-version=2023-12-01`,
        );
        if (res.status === 404) return undefined;
        if (!succeeded(res.status)) {
          throw refused("Azure didn't show the settings of the app's web app", res, group);
        }
        return objectOf(objectOf(res.json).properties);
      };
      const settings = await list("appsettings");
      if (settings === undefined) continue;
      const strings = Object.entries((await list("connectionstrings")) ?? {}).flatMap(
        ([key, one]): [string, unknown][] => {
          if (!isObject(one)) return [];
          const type = one.type === "SQLServer" ? "SQL" : String(one.type).toUpperCase();
          return [[`${type}CONNSTR_${key}`, one.value]];
        },
      );
      const port = settings.WEBSITES_PORT;
      return [...Object.entries(settings), ...strings]
        .filter(
          ([key, value]) =>
            !WEB_APP_SETTINGS.test(key) && !(key === SAMPLE_PORT && String(value) === String(port)),
        )
        .map(([key, value]) => {
          const text = typeof value === "string" ? value : "";
          if (!/^@Microsoft\.KeyVault\(/i.test(text)) return appVariable(key, value);
          const part = (of: string) => new RegExp(`[(;]\\s*${of}=([^;)]+)`, "i").exec(text)?.[1];
          const [vault, secret, version] = [
            part("VaultName"),
            part("SecretName"),
            part("SecretVersion"),
          ];
          const url =
            part("SecretUri") ??
            `https://${vault}.vault.azure.net/secrets/${secret}${version === undefined ? "" : `/${version}`}`;
          return { name: key, secret: url };
        });
    }
    return undefined;
  }

  /** A variable with a value of its own, which is hidden from here on. */
  function appVariable(name: string, value: unknown): AppVariable {
    if (typeof value !== "string") return { name };
    if (value !== "") deps.redactor.addLiteral(value, name);
    return { name, value };
  }

  /**
   * The running app's variables that aren't empty, by the compute that runs it; `undefined` when
   * Azure has none. A reference is to a secret in a Key Vault, and to nothing else.
   */
  async function appVariables(input: RunningApp): Promise<AppVariable[] | undefined> {
    const found =
      input.computeKind === "container-apps"
        ? await containerAppVariables(input)
        : input.computeKind === "app-service"
          ? await webAppVariables(input)
          : [];
    return found
      ?.filter(({ value }) => value !== "")
      .map(({ name, value, secret }) => {
        const url = secret?.replace(/:443(?=\/)/, "").replace(/\/+$/, "");
        return url === undefined || !VAULT_SECRET_RE.test(url)
          ? { name, ...(value === undefined ? {} : { value }) }
          : { name, secret: url };
      });
  }

  /** Those of `names` whose value the app's own Key Vault has. */
  async function storedNames(
    input: RunningApp & { names: readonly string[] },
  ): Promise<readonly string[]> {
    if (input.names.length === 0) return [];
    // First, so a missing token for the vault is said before anything is planned or applied.
    const { token } = await acquireToken("https://vault.azure.net/.default");
    const vaultUrl = await vaultUrlOf(input.appName, input.environment);
    if (vaultUrl === undefined) return [];
    const there = new Set<string>();
    let next: string | undefined = `${vaultUrl}/secrets?api-version=${VAULT_API_VERSION}`;
    for (let page = 0; next !== undefined; page++) {
      // The answer has the names alone, never a value.
      const res = await deps.fetch(next, { headers: { authorization: `Bearer ${token}` } });
      const text = await res.text();
      if (!res.ok || page === MAX_PAGES) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          res.ok
            ? `The Key Vault ${vaultUrl} has more secrets than OpsCrew reads, so it can't tell which of the app's values are there.`
            : `The Key Vault ${vaultUrl} didn't list its secrets' names (HTTP ${res.status}): ${answered(text)}`,
          res.status === 403
            ? { hint: vaultRoleHint(new URL(vaultUrl).hostname.split(".")[0]) }
            : {},
        );
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const items = isObject(body) && Array.isArray(body.value) ? body.value : [];
      for (const item of items.filter(isObject)) {
        const enabled = !isObject(item.attributes) || item.attributes.enabled !== false;
        const name = typeof item.id === "string" ? item.id.split("/").at(-1) : undefined;
        if (enabled && name !== undefined) there.add(name.toLowerCase());
      }
      const link = isObject(body) && typeof body.nextLink === "string" ? body.nextLink : "";
      // The vault writes its own port into the link; the token goes to the vault alone.
      if (link !== "" && new URL(link).origin !== new URL(vaultUrl).origin) {
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          "The Key Vault's list of secrets goes on at an address that isn't the vault, so OpsCrew stopped reading it.",
        );
      }
      next = link === "" ? undefined : link;
    }
    return input.names.filter((name) => there.has(azureVaultSecretName(name).toLowerCase()));
  }

  const dumpTools = {
    fetch: deps.fetch,
    acquireToken,
    vault: {
      call: serviceCall,
      vaultRoleHint,
      redact: (text: string) => deps.redactor.redact(text),
      apiVersion: VAULT_API_VERSION,
    },
    redactor: deps.redactor,
  };

  return {
    async verifyCredentials() {
      try {
        const res = await armRequest(
          "GET",
          "/subscriptions/{subscriptionId}?api-version=2022-12-01",
        );
        if (res.status < 200 || res.status >= 300) {
          return {
            ok: false,
            error: deps.redactor.redact(
              `Azure ARM subscription check failed (HTTP ${res.status}): ${answered(res.text)}`,
            ),
          };
        }
        const subId =
          isObject(res.json) && typeof res.json.subscriptionId === "string"
            ? res.json.subscriptionId
            : deps.env.AZURE_SUBSCRIPTION_ID;
        const display =
          isObject(res.json) && typeof res.json.displayName === "string"
            ? res.json.displayName
            : undefined;
        return {
          ok: true,
          ...(subId ? { accountId: subId } : {}),
          ...(display ? { principalArn: `azure:subscription:${display}` } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          error: deps.redactor.redact(error instanceof Error ? error.message : String(error)),
        };
      }
    },

    async readStatus(input): Promise<ManagedCloudStatusSummary> {
      const rg = azureResourceGroupName(input.appName, input.environment);
      const resourceName = azureAppResourceName(input.appName, input.environment);
      const computePath =
        input.computeKind === "app-service"
          ? `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.Web/sites/${encodeURIComponent(uniqueNames(input.appName, input.environment).webApp)}?api-version=2023-12-01`
          : input.computeKind === "vm-compose"
            ? `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.Compute/virtualMachines/${encodeURIComponent(resourceName)}/instanceView?api-version=2024-03-01`
            : `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.App/containerApps/${encodeURIComponent(resourceName)}?api-version=2024-03-01`;

      const res = await armRequest("GET", computePath);
      const props =
        isObject(res.json) && isObject(res.json.properties) ? res.json.properties : undefined;

      let runningState = `HTTP ${res.status}`;
      let healthy = false;
      if (input.computeKind === "vm-compose" && res.status >= 200 && res.status < 300) {
        const statuses =
          isObject(res.json) && Array.isArray(res.json.statuses) ? res.json.statuses : [];
        const power = statuses.find(
          (s) => isObject(s) && typeof s.code === "string" && s.code.startsWith("PowerState/"),
        ) as Record<string, unknown> | undefined;
        runningState =
          typeof power?.displayStatus === "string"
            ? power.displayStatus
            : typeof power?.code === "string"
              ? power.code
              : "Unknown";
        healthy = String(power?.code ?? "").toLowerCase() === "powerstate/running";
      } else if (res.status >= 200 && res.status < 300) {
        runningState =
          typeof props?.runningStatus === "string"
            ? props.runningStatus
            : typeof props?.state === "string"
              ? props.state
              : typeof props?.provisioningState === "string"
                ? props.provisioningState
                : "Running";
        healthy = /running|succeeded|ready/i.test(runningState);
      }

      const fqdn =
        isObject(props?.configuration) &&
        isObject(props.configuration.ingress) &&
        typeof props.configuration.ingress.fqdn === "string"
          ? `https://${props.configuration.ingress.fqdn}`
          : typeof props?.defaultHostName === "string"
            ? `https://${props.defaultHostName}`
            : undefined;

      const onContainerApps = input.computeKind === "container-apps";
      const beside = onContainerApps
        ? await readBeside(input)
        : input.computeKind === "vm-compose" && healthy
          ? await readOnServer(input)
          : { runs: true, services: [] };

      return {
        healthy: healthy && beside.runs,
        region: input.region,
        ...(deps.env.AZURE_SUBSCRIPTION_ID ? { accountId: deps.env.AZURE_SUBSCRIPTION_ID } : {}),
        compute: {
          kind: input.computeKind,
          status: runningState,
          ...(fqdn ? { endpoint: fqdn } : {}),
        },
        services: beside.services,
        alarms: [],
      };
    },

    async readScaling(input): Promise<ManagedCloudScalingSummary | undefined> {
      if (input.computeKind !== "container-apps") return undefined;
      const rg = azureResourceGroupName(input.appName, input.environment);
      const app = azureAppResourceName(input.appName, input.environment);
      const end = now();
      const query = new URLSearchParams({
        "api-version": "2023-10-01",
        metricnames: "Replicas",
        aggregation: "Minimum",
        interval: "PT1H",
        timespan: `${new Date(end.getTime() - SCALING_DAYS * 24 * HOUR_MS).toISOString()}/${end.toISOString()}`,
        // Each revision has its own most (the metric's dimension, by its REST name).
        $filter: "revisionName eq '*'",
      });
      const res = await armRequest(
        "GET",
        `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.App/containerApps/${encodeURIComponent(app)}/providers/Microsoft.Insights/metrics?${query}`,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          deps.redactor.redact(
            `Azure Monitor didn't give the app's replica counts (HTTP ${res.status}): ${answered(res.text)}`,
          ),
        );
      }
      const metric =
        isObject(res.json) && Array.isArray(res.json.value) ? res.json.value[0] : undefined;
      const revisions =
        isObject(metric) && Array.isArray(metric.timeseries) ? metric.timeseries : [];
      const since = revisions
        .filter(isObject)
        .flatMap(({ data }) => {
          const hours = (Array.isArray(data) ? data : []).filter(isObject).flatMap((point) => {
            const start = Date.parse(String(point.timeStamp));
            return typeof point.minimum === "number" && !Number.isNaN(start)
              ? [{ start, lowest: point.minimum }]
              : [];
          });
          return atMostSince(hours, input.most, end.getTime()) ?? [];
        })
        .sort()[0];
      return since === undefined ? {} : { atMostSince: since };
    },

    async readLogs(input): Promise<readonly ManagedCloudLogLine[]> {
      if (input.computeKind === "vm-compose" && input.beside !== undefined) {
        const { workers = [], jobs = [] } = input.beside;
        const names = ["app", ...workers, ...(jobs.length === 0 ? [] : ["cron"])];
        const { lines } = await readServer(input.beside, {
          names: input.service === undefined ? names : [input.service],
          lines: Math.max(1, Math.min(input.limit ?? 100, 1000)),
          ...(input.since === undefined ? {} : { since: input.since }),
        });
        return lines
          .map(([timestamp, stream, text]) => ({
            timestamp,
            stream,
            message: deps.redactor.redact(text),
          }))
          .filter(
            ({ message }) =>
              input.filterPattern === undefined || message.includes(input.filterPattern),
          );
      }
      const { token } = await acquireToken("https://api.loganalytics.io/.default");
      const limit = Math.max(1, Math.min(input.limit ?? 100, 1000));
      const sinceClause =
        input.since === undefined
          ? ""
          : ` | where TimeGenerated >= datetime(${input.since.toISOString()})`;
      const filterClause =
        input.filterPattern !== undefined && input.filterPattern.length > 0
          ? ` | where Message contains ${JSON.stringify(input.filterPattern)}`
          : "";
      // Union Container Apps, App Service, and Syslog tables into a normalized projection so
      // column lookup never relies on fragile positional indexes.
      const query = `union isfuzzy=true (ContainerAppConsoleLogs_CL | project TimeGenerated, Stream=ContainerName_s, Message=Log_s), (AppServiceConsoleLogs | project TimeGenerated, Stream=Host, Message=ResultDescription), (Syslog | project TimeGenerated, Stream=ProcessName, Message=SyslogMessage)${sinceClause}${filterClause} | order by TimeGenerated desc | take ${limit}`;
      const url = `${LOG_ANALYTICS_BASE}/v1/workspaces/${encodeURIComponent(input.logGroup)}/query`;
      const res = await deps.fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          deps.redactor.redact(
            `Azure Log Analytics query failed (HTTP ${res.status}): ${answered(text)}`,
          ),
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return [];
      }
      const tables = isObject(parsed) && Array.isArray(parsed.tables) ? parsed.tables : [];
      const firstTable = isObject(tables[0]) ? tables[0] : undefined;
      const columns = Array.isArray(firstTable?.columns)
        ? firstTable.columns.map((c) => (isObject(c) && typeof c.name === "string" ? c.name : ""))
        : [];
      const idxTime = columns.indexOf("TimeGenerated");
      const idxStream = columns.indexOf("Stream");
      const idxMsg = columns.indexOf("Message");
      const rows = Array.isArray(firstTable?.rows) ? firstTable.rows : [];
      return rows
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => ({
          timestamp:
            typeof row[idxTime >= 0 ? idxTime : 0] === "string"
              ? String(row[idxTime >= 0 ? idxTime : 0])
              : now().toISOString(),
          stream:
            typeof row[idxStream >= 0 ? idxStream : 1] === "string"
              ? String(row[idxStream >= 0 ? idxStream : 1])
              : input.logGroup,
          message: deps.redactor.redact(
            String(row[idxMsg >= 0 ? idxMsg : Math.min(2, row.length - 1)] ?? ""),
          ),
        }));
    },

    async writeSecrets(input): Promise<{ readonly written: readonly string[] }> {
      const { token } = await acquireToken("https://vault.azure.net/.default");
      const vaultUrl = deps.env.AZURE_KEY_VAULT_URL?.trim().replace(/\/+$/, "");
      if (!vaultUrl || !VAULT_URL_RE.test(vaultUrl)) {
        throw new AzureProviderError(
          "PHASE_PRECONDITION",
          "AZURE_KEY_VAULT_URL must be set to a valid https://<vault>.vault.azure.net URL to write secrets out-of-band.",
        );
      }
      // Fail closed if two distinct secret names collide after Azure Key Vault name sanitization.
      const sanitizedToRaw = new Map<string, string>();
      const prepared: Array<{ kvName: string; value: string; description?: string }> = [];
      for (const secret of input.secrets) {
        const kvName = azureVaultSecretName(secret.name);
        const existing = sanitizedToRaw.get(kvName.toLowerCase());
        if (existing !== undefined && existing !== secret.name) {
          throw new AzureProviderError(
            "INVALID_INPUT",
            `Azure Key Vault secret name collision: "${existing}" and "${secret.name}" both map to "${kvName}". Rename one of the secrets.`,
          );
        }
        sanitizedToRaw.set(kvName.toLowerCase(), secret.name);
        prepared.push({
          kvName,
          value: secret.value,
          ...(secret.description === undefined ? {} : { description: secret.description }),
        });
      }

      const written: string[] = [];
      try {
        for (const item of prepared) {
          const url = `${vaultUrl}/secrets/${encodeURIComponent(item.kvName)}?api-version=${VAULT_API_VERSION}`;
          const put = () =>
            deps.fetch(url, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                value: item.value,
                ...(item.description ? { contentType: item.description } : {}),
              }),
            });
          let res = await put();
          let text = res.ok ? "" : await res.text();
          // The infrastructure gave whoever runs this the role to write a moment ago.
          for (
            let tries = 1;
            res.status === 403 && /ForbiddenByRbac/.test(text) && tries < ROLE_WAIT.tries;
            tries++
          ) {
            await sleep(ROLE_WAIT.ms);
            res = await put();
            text = res.ok ? "" : await res.text();
          }
          if (!res.ok) {
            throw new AzureProviderError(
              "COMMAND_FAILED",
              deps.redactor.redact(
                `Failed to write Key Vault secret "${item.kvName}" (HTTP ${res.status}): ${answered(text)}`,
              ),
            );
          }
          written.push(item.kvName);
        }
      } catch (error) {
        const own =
          error instanceof AzureProviderError
            ? error
            : new AzureProviderError(
                "COMMAND_FAILED",
                `The Key Vault didn't answer: ${answered(String(error))}`,
              );
        // What was written before it goes with the error.
        throw Object.assign(own, { written });
      }
      return { written };
    },

    storedSecrets: storedNames,

    async runningVariables(input) {
      const { appName, environment, settings, former } = input;
      const variables = await appVariables(input);
      if (variables === undefined) return undefined;
      const vaultUrl = await vaultUrlOf(appName, environment);
      const own = (name: string) => `${vaultUrl}/secrets/${azureVaultSecretName(name)}`;
      const others = variables.filter(({ name, secret }) => !sameSecret(secret, own(name)));
      const stored = await storedNames({ ...input, names: others.map(({ name }) => name) });
      const found: ManagedRunningVariable[] = [];
      for (const { name, value, secret } of others) {
        if (Object.hasOwn(settings, name)) {
          if (value !== settings[name]) found.push({ name, state: "differs" });
        } else if (value !== undefined && former[name]?.includes(value)) {
          found.push({ name, state: "former" });
        } else if (!stored.includes(name)) {
          found.push({ name, state: "only-there" });
        } else {
          const there = secret === undefined ? value : await secretValue(secret, name);
          const same = there === (await secretValue(own(name), name));
          found.push({ name, state: same ? "stored" : "differs" });
        }
      }
      return found;
    },

    async earlierSecrets(input) {
      const variables = (await appVariables(input)) ?? [];
      const wanted = variables.filter(({ name }) => input.names.includes(name));
      const vaultUrl =
        wanted.length === 0 ? undefined : await vaultUrlOf(input.appName, input.environment);
      const found: { name: string; value: string }[] = [];
      for (const { name, value: set, secret } of wanted) {
        if (sameSecret(secret, `${vaultUrl}/secrets/${azureVaultSecretName(name)}`)) continue;
        const value = secret === undefined ? set : await secretValue(secret, name);
        if (value !== undefined) found.push({ name, value });
      }
      return found;
    },

    async setDatabasePassword(input): Promise<void> {
      const [rg = "", engine = "", server = "", ...rest] = input.instance.split("/");
      if (rg === "" || server === "" || rest.length > 0 || !/^(postgresql|mysql)$/.test(engine)) {
        throw new AzureProviderError(
          "INVALID_INPUT",
          `"${input.instance}" names no database server of OpsCrew's on Azure.`,
        );
      }
      const { namespace, apiVersion } = databaseApi(engine);
      const serverPath = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/${namespace}/flexibleServers/${encodeURIComponent(server)}?api-version=${apiVersion}`;
      const current = await armRequest("GET", serverPath);
      const login =
        isObject(current.json) && isObject(current.json.properties)
          ? current.json.properties.administratorLogin
          : undefined;
      if (!succeeded(current.status)) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          `Azure didn't give the database server ${server} (HTTP ${current.status}): ${answered(current.text)}`,
        );
      }
      if (login !== input.user) {
        // The call below changes the administrator's password, whoever that is.
        throw new AzureProviderError(
          "PHASE_PRECONDITION",
          `The database server ${server} has ${typeof login === "string" && login !== "" ? `the administrator ${login}` : "no administrator with a password"}, not ${input.user}.`,
        );
      }
      const change = () =>
        armRequest("PATCH", serverPath, {
          properties: { administratorLoginPassword: input.password },
        });
      let res = await change();
      // Azure makes one change of a server at a time, and the apply's last one can still run.
      for (let tries = 1; res.status === 409 && tries < maxPolls; tries++) {
        await sleep(10_000);
        res = await change();
      }
      if (!succeeded(res.status)) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          `Azure refused the new password (HTTP ${res.status}): ${answered(res.text)}`,
        );
      }
      await finished(res, "the change of the password");
    },

    async readCachePassword(input): Promise<string | undefined> {
      const [rg = "", cache = ""] = input.instance.split("/");
      const res = await armRequest(
        "POST",
        `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.Cache/redisEnterprise/${encodeURIComponent(cache)}/databases/default/listKeys?api-version=${REDIS_API_VERSION}`,
      );
      // Deleted at Azure by hand: the next apply makes it again.
      if (res.status === 404) return undefined;
      const key = isObject(res.json) ? res.json.primaryKey : undefined;
      if (succeeded(res.status) && typeof key === "string" && key !== "") {
        deps.redactor.addLiteral(key, "azure-cache-key");
        return key;
      }
      throw new AzureProviderError(
        "COMMAND_FAILED",
        succeeded(res.status)
          ? `Azure gave no access key for the cache ${cache}.`
          : `Azure didn't give the access key of the cache ${cache} (HTTP ${res.status}): ${answered(res.text)}`,
      );
    },

    ...azureDatabaseCopies({
      arm: armRequest,
      api: databaseApi,
      groupOf: resourceGroupOf,
      refused,
      finished,
      deps,
      sleep,
    }),

    runDataTask: (input) =>
      runAzureDataTask(
        {
          arm: armRequest,
          call: serviceCall,
          finished,
          refused,
          vaultRoleHint,
          apiVersions: { containerApps: CONTAINER_APPS_API_VERSION, vault: VAULT_API_VERSION },
          dumpToken: (task) => azureDumpToken(dumpTools, task),
          deps,
          sleep,
        },
        input,
      ),

    stopApp: (input) => stopAzureApp(stopTools, input),
    startApp: (input) => startAzureApp(stopTools, input),
    appParts: (input) => azureAppParts(stopTools, input),

    startDumpUpload: (input) => startAzureDumpUpload(dumpTools, input),
    openDump: (input) => openAzureDump(dumpTools, input),
    deleteDump: (input) => deleteAzureDump(dumpTools, input),

    putFilesBack: (input) =>
      runAzureFilesTask(
        {
          arm: armRequest,
          call: serviceCall,
          refused,
          apiVersion: CONTAINER_APPS_API_VERSION,
          deps,
          sleep,
        },
        input,
      ),

    async bucket({ appName, environment, access, ...input }) {
      const name = input.name ?? uniqueNames(appName, environment).storage;
      const group = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(azureResourceGroupName(appName, environment))}`;
      const account = `${group}/providers/Microsoft.Storage/storageAccounts/${encodeURIComponent(name)}`;
      const its = await armRequest("GET", `${account}?api-version=${STORAGE_API_VERSION}`);
      if (its.status === 404) return undefined;
      if (its.status === 403) return { name, whose: "closed" };
      const holder = await armRequest("GET", `${group}?api-version=${GROUPS_API_VERSION}`);
      for (const res of [its, holder]) {
        if (!succeeded(res.status)) throw storageError("didn't show the app's storage", res);
      }
      const tags = objectOf(objectOf(holder.json).tags);
      const marks = [
        [tags.managed_by, "opscrew"],
        [tags.app, appName],
        [tags.environment, environment],
      ] as const;
      // Another app's or environment's mark says whose it is; one that is missing says nothing.
      const whose = marks.some(([has, wants]) => has !== undefined && has !== wants)
        ? "other"
        : marks.some(([has]) => has === undefined)
          ? "unmarked"
          : "app";
      const { location } = objectOf(its.json);
      const settings = objectOf(objectOf(its.json).properties);

      /** What `read` gives, or nothing when Azure refuses it: a part of a status, not the status. */
      const ifRead = async <T>(read: () => Promise<T>) => read().catch(() => undefined);
      const latest = async (of: string, metric: string): Promise<number | undefined> => {
        const end = now();
        const query = new URLSearchParams({
          "api-version": "2023-10-01",
          metricnames: metric,
          aggregation: "Average",
          interval: "PT1H",
          timespan: `${new Date(end.getTime() - 48 * HOUR_MS).toISOString()}/${end.toISOString()}`,
        });
        const res = await armRequest("GET", `${of}/providers/Microsoft.Insights/metrics?${query}`);
        const [found] = listOf(objectOf(res.json).value);
        const [series] = listOf(found?.timeseries);
        return listOf(series?.data)
          .flatMap(({ average }) => (typeof average === "number" ? [average] : []))
          .at(-1);
      };
      const reachable =
        access === undefined
          ? undefined
          : await ifRead(async () => {
              const query = new URLSearchParams({
                "api-version": "2022-04-01",
                $filter: `principalId eq '${access.identity}'`,
              });
              const res = await armRequest(
                "GET",
                `${account}/providers/Microsoft.Authorization/roleAssignments?${query}`,
              );
              return succeeded(res.status)
                ? listOf(objectOf(res.json).value).some(({ properties }) =>
                    String(objectOf(properties).roleDefinitionId).endsWith(BLOB_CONTRIBUTOR),
                  )
                : undefined;
            });
      const blobs = `${account}/blobServices/default`;
      const bytes = await ifRead(() => latest(blobs, "BlobCapacity"));
      const files = await ifRead(() => latest(blobs, "BlobCount"));
      return {
        name,
        whose,
        ...(typeof location === "string" && location !== "" ? { region: location } : {}),
        private:
          settings.publicNetworkAccess === "Disabled" || settings.allowBlobPublicAccess === false,
        ...(reachable === undefined ? {} : { reachable }),
        ...(bytes === undefined ? {} : { bytes }),
        ...(files === undefined ? {} : { files }),
      };
    },

    /** Azure deletes a storage account with what is in it. */
    async emptyBucket({ appName, environment, name, remove }) {
      if (!remove) return;
      const group = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(azureResourceGroupName(appName, environment))}`;
      const account = `${group}/providers/Microsoft.Storage/storageAccounts/${encodeURIComponent(name)}`;
      const gone = await armRequest("DELETE", `${account}?api-version=${STORAGE_API_VERSION}`);
      if (!succeeded(gone.status) && gone.status !== 404) {
        throw storageError(`didn't delete the storage account ${name}`, gone);
      }
      await finished(gone, `the deletion of the storage account ${name}`);
      // The group stayed for it alone: with something else in it, it stays.
      const rest = await armRequest("GET", `${group}/resources?api-version=${GROUPS_API_VERSION}`);
      if (rest.status === 404) return;
      const { value } = objectOf(rest.json);
      if (!succeeded(rest.status) || !Array.isArray(value) || value.length > 0) return;
      const removed = await armRequest("DELETE", `${group}?api-version=${GROUPS_API_VERSION}`);
      if (!succeeded(removed.status) && removed.status !== 404) {
        throw storageError("didn't delete the app's empty resource group", removed);
      }
      await finished(removed, "the deletion of the app's resource group");
    },

    async fileRules({ appName, environment, outputs }) {
      const { storage_url: url } = outputs;
      const account =
        typeof url === "string" ? /^https:\/\/([a-z0-9]{3,24})\./.exec(url)?.[1] : undefined;
      if (account === undefined) return { yours: false };
      const policy = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(azureResourceGroupName(appName, environment))}/providers/Microsoft.Storage/storageAccounts/${account}/managementPolicies/default`;
      const res = await armRequest("GET", `${policy}?api-version=${STORAGE_API_VERSION}`);
      // No policy at all, or no such storage any more.
      if (res.status === 404) return { yours: false };
      if (!succeeded(res.status)) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          `Azure didn't show the lifecycle rules of the app's storage (HTTP ${res.status}): ${answered(res.text)}`,
        );
      }
      const at = (value: unknown, name: string) => (isObject(value) ? value[name] : undefined);
      const rules = at(at(at(res.json, "properties"), "policy"), "rules");
      const yours =
        Array.isArray(rules) && rules.some((rule) => at(rule, "name") !== OLD_VERSIONS_RULE);
      return yours ? { yours } : { yours, left: account };
    },

    async listSnapshots(input): Promise<readonly ManagedCloudSnapshotEntry[]> {
      const service = input.service ?? "flexible-postgres";
      const { engine, namespace, apiVersion } = databaseApi(service);
      const rg = await resourceGroupOf(input.identifierPrefix, namespace);
      const items: unknown[] = [];
      let next: string | undefined =
        `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/${namespace}/flexibleServers/${encodeURIComponent(input.identifierPrefix)}/backups?api-version=${apiVersion}`;
      for (let page = 0; page < MAX_PAGES && next !== undefined; page++) {
        const res = await armRequest("GET", next);
        if (res.status < 200 || res.status >= 300) {
          throw new AzureProviderError(
            "COMMAND_FAILED",
            deps.redactor.redact(
              `Failed to list Azure Flexible Server backups (HTTP ${res.status}): ${answered(res.text)}`,
            ),
          );
        }
        const body = isObject(res.json) ? res.json : {};
        items.push(...(Array.isArray(body.value) ? body.value : []));
        const link = typeof body.nextLink === "string" && body.nextLink !== "" ? body.nextLink : "";
        if (link !== "" && !link.startsWith(`${ARM_BASE}/`)) {
          // The token goes to Azure's own API alone.
          throw new AzureProviderError(
            "PROVIDER_ERROR",
            "Azure's list of backups goes on at an address that isn't Azure's API, so OpsCrew stopped reading it.",
          );
        }
        next = link === "" ? undefined : link.slice(ARM_BASE.length);
      }
      if (next !== undefined) {
        deps.warn?.(
          `Azure has more backups of ${input.identifierPrefix} than the first ${MAX_PAGES} pages, where OpsCrew stops, so some may be missing. The database's Backup and restore page in the Azure portal shows them all.`,
        );
      }
      const snapshots: ManagedCloudSnapshotEntry[] = items.filter(isObject).map((item) => {
        const props = isObject(item.properties) ? item.properties : {};
        const id = typeof item.name === "string" ? item.name : "unknown";
        return {
          id,
          service,
          engine,
          createdAt:
            typeof props.completedTime === "string" ? props.completedTime : now().toISOString(),
          status:
            typeof props.completedTime !== "string"
              ? "InProgress"
              : typeof props.backupType === "string"
                ? props.backupType
                : "Available",
          // "Full" (and older "Automatic") is the server's own schedule, "Customer On-Demand" ours;
          // MySQL says "FULL" of both and puts "customer_" before the name of ours.
          ...(typeof props.backupType === "string" &&
          !/demand/i.test(props.backupType) &&
          !id.startsWith("customer_")
            ? { automatic: true }
            : {}),
        };
      });
      return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async takeSnapshot(input): Promise<ManagedCloudSnapshotEntry> {
      const { engine, namespace, apiVersion } = databaseApi(input.service);
      const rg = await resourceGroupOf(input.instanceId, namespace);
      const urlPath = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/${namespace}/flexibleServers/${encodeURIComponent(input.instanceId)}/backups/${encodeURIComponent(input.snapshotId)}?api-version=${apiVersion}`;
      const res = await armRequest("PUT", urlPath);
      if (res.status < 200 || res.status >= 300) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          deps.redactor.redact(
            `Failed to create Azure Flexible Server backup "${input.snapshotId}" (HTTP ${res.status}): ${answered(res.text)}`,
          ),
        );
      }
      return {
        id: input.snapshotId,
        service: input.service,
        engine,
        createdAt: now().toISOString(),
        status: res.status === 202 ? "InProgress" : "Completed",
      };
    },
  };
}
