import type {
  FetchLike,
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformEnvironmentCapability,
  GitPlatformPipelineRun,
  GitPlatformRemote,
  GitPlatformRepoInfo,
  GitPlatformRunnerInfo,
  GitPlatformRunnerToken,
  GitPlatformSecretOptions,
  ProviderRedactor,
} from "@opscrew/contracts";
import { isUserFacingError, OpsCrewError, Redactor, tokenRefused } from "@opscrew/core";
import { z } from "zod";
import { apiBase, isAzureDevOpsServices, projectOf } from "./remote";

/** The PAT scopes OpsCrew needs, as Azure DevOps's token page names them (spec FR-5903). */
const SCOPES = {
  code: "Code (Read & write)",
  build: "Build (Read & execute)",
  groups: "Variable Groups (Read, create & manage)",
  files: "Secure Files (Read, create & manage)",
  environments: "Environment (Read & manage)",
  resources: "Pipeline Resources (Use & manage)",
  project: "Project and Team (Read & write)",
} as const;

/** Needed only for a plan with `cicd.pool`, so it isn't among {@link AZURE_DEVOPS_TOKEN_SCOPES}. */
const POOL_SCOPE = "Agent Pools (Read)";

/** Every PAT scope OpsCrew needs on Azure DevOps (spec FR-5903). */
export const AZURE_DEVOPS_TOKEN_SCOPES: readonly string[] = Object.values(SCOPES);

const API = "7.1";
// Environments are published only at 7.2-preview.1:
// https://learn.microsoft.com/en-us/rest/api/azure/devops/environments/environments/list?view=azure-devops-rest-7.2
const ENVIRONMENTS_API = "7.2-preview.1";
// Secure files are published only at 7.2-preview.1:
// https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/securefiles?view=azure-devops-rest-7.2
const SECURE_FILES_API = "7.2-preview.1";
// Pipeline permissions and checks are published at 7.1-preview.1:
// https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/pipeline-permissions/update-pipeline-permisions-for-resource?view=azure-devops-rest-7.1
// https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/check-configurations/add?view=azure-devops-rest-7.1
const CHECKS_API = "7.1-preview.1";

/**
 * What a pipeline folder's name can't hold. Microsoft Learn publishes no list for build pipeline
 * folders, whose paths are `\`-separated with a leading `\`
 * (https://learn.microsoft.com/en-us/azure/devops/pipelines/yaml-schema/resources-pipelines-pipeline,
 * `source`), so this is its rule for version control folders, `\ / : * ? " < > ;`, with `|` and
 * the control characters every Azure DevOps name refuses
 * (https://learn.microsoft.com/en-us/azure/devops/organizations/settings/naming-restrictions:
 * "General considerations", "TFVC files").
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
const NOT_IN_FOLDER = /[\\/:*?"<>;|\u0000-\u001f]/;

/**
 * The folder of a repository's pipelines, `\OpsCrew\<repository>`, which marks them as OpsCrew's
 * (D17) and keeps them apart from another repository's in the project: Azure DevOps requires a
 * pipeline's name to be unique within its folder.
 */
function pipelineFolder(remote: Pick<GitPlatformRemote, "repo">): string {
  if (NOT_IN_FOLDER.test(remote.repo)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Azure DevOps repository name ${JSON.stringify(remote.repo)} can't name OpsCrew's pipeline folder \\OpsCrew\\<repository>: a pipeline folder can't hold \\ / : * ? " < > ; | or control characters, so nothing was changed.`,
      {
        hint: "Rename the repository in Azure DevOps (Project settings > Repositories), point origin at its new address, then run the command again.",
      },
    );
  }
  return `\\OpsCrew\\${remote.repo}`;
}
/** The deploy key goes to a secure file, never a variable (D15). */
const DEPLOY_KEY_PREFIX = "-----BEGIN OPENSSH PRIVATE KEY-----";
/**
 * The Branch control check: a "Task Check" (its type id is in the Add page's "Task Check" example)
 * running the `evaluatebranchProtection` check. Microsoft Learn doesn't list that definition's id;
 * it is the one Azure DevOps's web page writes, which the live pass confirms.
 */
const TASK_CHECK = { id: "fe1de3ee-a436-41b4-bb20-f6eb4cb879a7", name: "Task Check" };
const BRANCH_CONTROL = {
  id: "86b05a0c-73e6-4f7d-b3cf-e38f3b39a75b",
  name: "evaluatebranchProtection",
  version: "0.0.1",
};
/**
 * The Exclusive lock check, which lets one run at a time use the environment, beside the pipeline's
 * `lockBehavior: sequential`
 * (https://learn.microsoft.com/en-us/azure/devops/pipelines/process/approvals#exclusive-lock).
 * Microsoft Learn doesn't list its type id; this is the one Azure DevOps's web page writes, which
 * the live pass confirms.
 */
const EXCLUSIVE_LOCK = { id: "2ef31ad6-baa0-403a-8b45-2cbc9b4e5563", name: "ExclusiveLock" };
/** The web page's default timeout for a check: 30 days, in minutes. */
const LOCK_TIMEOUT = 43_200;

/**
 * The repository's part of OpsCrew's resource names, since a project's repositories share its
 * groups, secure files and environments: the name in lower case, each run of characters other than
 * a-z and 0-9 one `-`, no `-` at either end. The renderer's `azureRepoSlug`
 * (`@opscrew/iac-templates`) is the same rule, and both tests pin the same examples. Microsoft Learn
 * publishes no length or character limit for the names of variable groups, secure files or
 * environments (their REST "Add" and "Upload" pages, and the naming restrictions page, list none);
 * these names hold only a-z, 0-9 and `-`.
 */
export function azureRepoSlug(repo: string): string {
  const slug = repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Azure DevOps repository name ${JSON.stringify(repo)} has no letter a-z or digit, so OpsCrew can't name its variable group, secure file and environment (opscrew-<repository>-<environment>).`,
      {
        hint: "Rename the repository in Azure DevOps (Project settings > Repositories) to include a letter or digit, point origin at its new address, then run the command again.",
      },
    );
  }
  return slug;
}

/**
 * The name of OpsCrew's variable group and deployment environment of `environment` (GitLab's
 * environment name, D18) in the remote's repository: `opscrew-<repository slug>-<environment>`.
 * Without one, the group of the secrets that belong to no environment:
 * `opscrew-<repository slug>_repository`. No slug or environment name holds a `_`, so it is never
 * another repository's or environment's.
 */
const groupName = (remote: Pick<GitPlatformRemote, "repo">, environment: string | undefined) =>
  `opscrew-${azureRepoSlug(remote.repo)}${environment === undefined ? "_repository" : `-${environment}`}`;
/** The environment's deploy key's secure file: `<its group's name>-ssh-key`. */
const secureFileName = (remote: Pick<GitPlatformRemote, "repo">, environment: string) =>
  `${groupName(remote, environment)}-ssh-key`;
/** What a key file's name ends with while {@link AzureDevOpsClient.setSecret} replaces it (D21). */
const NEXT_FILE = "-next";
const PREVIOUS_FILE = "-previous";
/**
 * The one non-secret variable every OpsCrew group holds: Azure DevOps refuses a group without
 * variables, and the group is created before its first secret (`ensurePipeline`).
 */
const MANAGED_VARIABLE = { OPSCREW_MANAGED: { value: "true", isSecret: false } };
/**
 * The secrets approval's line for {@link AzureDevOpsClient.ensurePipeline}: the pipeline it
 * registers and what only that pipeline, from `branch`, may use (spec 059 FR-5919).
 */
export function azurePipelineAccess(input: {
  remote: GitPlatformRemote;
  workflowFile: string;
  environment: string;
  branch: string;
  pool?: string;
}): string {
  const pool =
    input.pool === undefined
      ? ""
      : ` It lets this pipeline use the agent pool ${input.pool} too, and changes no other pipeline's access to that pool.`;
  return `Registers the pipeline ${input.workflowFile} in the folder ${pipelineFolder(input.remote)} and lets only it, and only from the branch ${input.branch}, use the variable group ${groupName(input.remote, input.environment)}, the deploy key's secure file ${secureFileName(input.remote, input.environment)} and the environment ${groupName(input.remote, input.environment)}; no other pipeline may use them. The environment runs one deploy or rollback at a time. Storing the deploy key deletes the secure file it replaces, and any ${secureFileName(input.remote, input.environment)}${NEXT_FILE} or ${PREVIOUS_FILE} that an earlier replacement left.${pool}`;
}

/** The id of the pipeline this run is of (`System.DefinitionId`), when it runs in Azure Pipelines. */
const runningDefinition = (env: Record<string, string | undefined>): string | undefined =>
  env.SYSTEM_DEFINITIONID?.trim() || undefined;

/**
 * The approval's line for {@link AzureDevOpsClient.limitRepositorySecrets}: the repository's
 * variable group and who may use it.
 */
export function azureRecoveryKeyAccess(input: {
  remote: GitPlatformRemote;
  branch: string;
  env: Record<string, string | undefined>;
}): string {
  const group = groupName(input.remote, undefined);
  const id = runningDefinition(input.env);
  const who =
    id === undefined
      ? `No pipeline is added to it: allow the ones that need it yourself (Pipelines > Library > ${group} > Pipeline permissions).`
      : `Only the pipeline of this run (id ${id}) may use it.`;
  return `It goes in the variable group ${group}, which belongs to no environment, as a secret variable nobody can read back. ${who} It is limited to runs of the branch ${input.branch}.`;
}

/** Where the user finds the repository's variable group. */
export const azureRecoveryKeyPlace = (remote: Pick<GitPlatformRemote, "repo">): string =>
  `Pipelines > Library > ${groupName(remote, undefined)}`;

/**
 * OpsCrew's ownership marker, in the description of each resource it creates (D17): the resource's
 * name and the id of the repository it belongs to, since two repositories' names can give the
 * same slug.
 */
const marker = (name: string, repoId: string) =>
  `Managed by OpsCrew (${name}, repository ${repoId}); do not edit.`;

/** The repository id in `description`'s marker for `name`, or `undefined` when it has none. */
function markedRepo(description: string | null | undefined, name: string): string | undefined {
  const start = `Managed by OpsCrew (${name}, repository `;
  const end = "); do not edit.";
  const text = description ?? "";
  const at = text.indexOf(start);
  if (at < 0) return undefined;
  const rest = text.slice(at + start.length);
  const id = rest.slice(0, rest.indexOf(end));
  return rest.includes(end) && /^[^\s()]+$/.test(id) ? id : undefined;
}

const List = <T extends z.ZodType>(item: T) => z.looseObject({ value: z.array(item) });
const ConnectionSchema = z.looseObject({
  authenticatedUser: z.looseObject({
    id: z.string(),
    providerDisplayName: z.string().optional(),
    customDisplayName: z.string().optional(),
  }),
});
const RepoSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  defaultBranch: z.string().optional(),
  webUrl: z.string(),
  project: z.looseObject({
    id: z.string(),
    name: z.string(),
    visibility: z.string().optional(),
  }),
});
const PullRequestSchema = z.looseObject({
  pullRequestId: z.number(),
  title: z.string(),
  description: z.string().nullable().optional(),
  sourceRefName: z.string(),
  targetRefName: z.string(),
  repository: z.looseObject({ webUrl: z.string().optional() }).optional(),
});
const SettingsSchema = z.looseObject({ enforceSettableVar: z.boolean().optional() });
const VariableSchema = z.looseObject({
  value: z.string().nullable().optional(),
  isSecret: z.boolean().optional(),
});
const GroupSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  description: z.string().nullable().optional(),
  variables: z.record(z.string(), VariableSchema).nullable().optional(),
  variableGroupProjectReferences: z.array(z.unknown()).nullable().optional(),
});
const SecureFileSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  properties: z.record(z.string(), z.string()).nullable().optional(),
});
const EnvironmentSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  description: z.string().nullable().optional(),
});
const DefinitionSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  /** The folder it is in. */
  path: z.string().nullish(),
  repository: z.looseObject({ id: z.string() }).nullable().optional(),
  /** What it runs: 2 is a pipeline with a YAML file, 1 a classic one, whose steps are in Azure. */
  process: z
    .looseObject({ type: z.number().optional(), yamlFilename: z.string().nullish() })
    .nullish(),
  /** Those saved on the pipeline itself, beside its file: every step of a run gets them. */
  variables: z.record(z.string(), z.unknown()).nullish(),
  variableGroups: z
    .array(z.looseObject({ id: z.number().optional(), name: z.string().nullish() }))
    .nullish(),
});
const QueueSchema = z.looseObject({ id: z.number(), name: z.string() });
const PermissionsSchema = z.looseObject({
  allPipelines: z.looseObject({ authorized: z.boolean() }).nullable().optional(),
  pipelines: z
    .array(z.looseObject({ id: z.number(), authorized: z.boolean() }))
    .nullable()
    .optional(),
});
const CheckSchema = z.looseObject({
  id: z.number(),
  type: z.looseObject({ id: z.string() }).optional(),
  /** Switched off: Azure DevOps keeps the check but doesn't run it. */
  isDisabled: z.boolean().nullish(),
  settings: z
    .looseObject({
      definitionRef: z.looseObject({ id: z.string() }).optional(),
      inputs: z.looseObject({ allowedBranches: z.string().optional() }).optional(),
    })
    .nullable()
    .optional(),
});
const WebLinks = z.looseObject({ web: z.looseObject({ href: z.string() }).optional() }).optional();
const BuildSchema = z.looseObject({
  id: z.number(),
  status: z.string().optional(),
  result: z.string().nullable().optional(),
  sourceBranch: z.string().optional(),
  sourceVersion: z.string().optional(),
  queueTime: z.string().optional(),
  definition: z.looseObject({ id: z.number() }),
  templateParameters: z.record(z.string(), z.string()).nullable().optional(),
  _links: WebLinks,
});
/** What ran in a build: its stages, phases (a YAML job each), jobs and tasks. */
const TimelineSchema = z.looseObject({
  records: z
    .array(z.looseObject({ type: z.string().nullish(), result: z.string().nullish() }))
    .nullish(),
});
const RunSchema = z.looseObject({
  id: z.number(),
  state: z.string().optional(),
  result: z.string().nullable().optional(),
  createdDate: z.string().optional(),
  resources: z
    .looseObject({
      repositories: z
        .looseObject({ self: z.looseObject({ refName: z.string().optional() }).optional() })
        .optional(),
    })
    .optional(),
  _links: WebLinks,
});

type Group = z.infer<typeof GroupSchema>;
type Variable = z.infer<typeof VariableSchema>;
type Resource = {
  type: "variablegroup" | "environment" | "securefile" | "queue";
  id: string;
  name: string;
};

/**
 * A group's variables but `except`, to send back in an update, which replaces the whole group:
 * secrets go without their values, which keeps them (D16), and those this client stored earlier in
 * this run go with theirs.
 */
function kept(
  group: Group | undefined,
  written: Map<string, string>,
  except: string,
): Record<string, Variable> {
  const variables: Record<string, Variable> = {};
  for (const [key, variable] of Object.entries(group?.variables ?? {})) {
    if (key === except) continue;
    const again = written.get(key);
    if (again !== undefined) variables[key] = { value: again, isSecret: true };
    else if (variable.isSecret) variables[key] = { isSecret: true };
    else variables[key] = { value: variable.value ?? "", isSecret: false };
  }
  return variables;
}

const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");
const refOf = (branch: string) => (branch.startsWith("refs/") ? branch : `refs/heads/${branch}`);
/** The pipeline's name: the file's base name without `.yml` (D18). */
const pipelineName = (file: string) => (file.split("/").at(-1) as string).replace(/\.ya?ml$/i, "");
/** The process type of a pipeline that runs a YAML file. */
const YAML_PROCESS = 2;
/** The file's path in the repository, which Azure DevOps may write with a leading `/`. */
const pipelineFile = (file: string) => file.replace(/^\/+/, "");
/** The one variable a user may save on OpsCrew's pipeline: it only makes the logs longer. */
const HARMLESS_VARIABLE = "system.debug";

function resultStatus(result: string | null | undefined): GitPlatformPipelineRun["status"] {
  switch (result) {
    case "succeeded":
      return "success";
    case "failed":
    case "partiallySucceeded":
      return "failed";
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

/** A build's status, as plan "Run statuses" maps it. */
function buildStatus(status?: string, result?: string | null): GitPlatformPipelineRun["status"] {
  switch (status) {
    case "notStarted":
    case "postponed":
      return "queued";
    case "inProgress":
    // Its steps may still be at work until it is `completed`.
    case "cancelling":
      return "running";
    case "completed":
      return resultStatus(result);
    default:
      return "unknown";
  }
}

/** A pipeline run's state (the Runs API's `unknown | inProgress | canceling | completed`). */
function runStatus(state?: string, result?: string | null): GitPlatformPipelineRun["status"] {
  switch (state) {
    case "inProgress":
    case "canceling":
      return "running";
    case "completed":
      return resultStatus(result);
    default:
      return "unknown";
  }
}

export interface AzureDevOpsClientOptions {
  token: string;
  /** The repository the client is for; `whoAmI` needs its organisation (or collection). */
  remote?: GitPlatformRemote;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
}

interface Operation {
  what: string;
  scope?: string;
}

/**
 * Azure DevOps Services and Server REST client (`api-version=7.1`, a PAT as Basic auth)
 * implementing {@link GitPlatformClient}. Secrets live in one OpsCrew-owned variable group per
 * environment, the deploy key in a secure file; only OpsCrew's pipeline, from the deploy branch,
 * may use them (plan "The client"). A secret that belongs to no environment lives in a group of the
 * repository's ({@link limitRepositorySecrets}).
 */
export class AzureDevOpsClient implements GitPlatformClient {
  readonly #authorization: string;
  readonly #remote: GitPlatformRemote | undefined;
  readonly #fetch: FetchLike;
  readonly #redactor: ProviderRedactor;
  readonly #userAgent: string;
  /** Secret values this client stored, per group, re-sent with every later update (D16). */
  readonly #written = new Map<string, Map<string, string>>();
  /** Each remote's repository id, read once: every marker names it. */
  readonly #repoIds = new Map<string, Promise<string>>();

  constructor(options: AzureDevOpsClientOptions) {
    this.#authorization = `Basic ${Buffer.from(`:${options.token}`).toString("base64")}`;
    this.#remote = options.remote;
    this.#fetch = options.fetch;
    this.#redactor = options.redactor ?? new Redactor();
    this.#redactor.addLiteral(options.token, "azure-devops-token");
    this.#userAgent = `opscrew/${options.version ?? "0.1.0"}`;
  }

  #url(
    remote: GitPlatformRemote,
    path: string,
    version: string,
    query: Record<string, string> = {},
  ): string {
    const params = new URLSearchParams({ ...query, "api-version": version });
    return `${apiBase(remote)}/${encodeURIComponent(projectOf(remote))}/_apis/${path}?${params}`;
  }

  #orgUrl(remote: GitPlatformRemote, path: string): string {
    return `${apiBase(remote)}/_apis/${path}?api-version=${API}`;
  }

  #refused(what: string): OpsCrewError {
    return new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Azure DevOps refused the token in AZURE_DEVOPS_TOKEN while OpsCrew tried to ${what}; it may have expired.`,
      {
        hint: `Create a new organisation-scoped personal access token with a short lifetime and these scopes: ${AZURE_DEVOPS_TOKEN_SCOPES.join(", ")}. Set it as AZURE_DEVOPS_TOKEN, then run the command again.`,
      },
    );
  }

  async #request(
    method: string,
    url: string,
    op: Operation,
    options: { body?: unknown; file?: string; ok?: readonly number[] } = {},
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {
      Authorization: this.#authorization,
      "User-Agent": this.#userAgent,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (options.file !== undefined) {
      headers["Content-Type"] = "application/octet-stream";
      init.body = options.file;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, init);
      text = await response.text();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        this.#redactor.redact(
          `OpsCrew lost the connection to Azure DevOps (${why}) while it tried to ${op.what}, so that may or may not have happened.`,
        ),
        { hint: "Check your network connection, then run the command again.", cause: error },
      );
    }
    let json: unknown;
    let isJson = true;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        isJson = false;
      }
    }
    if (response.status !== 203 && (options.ok?.includes(response.status) ?? false)) {
      return { status: response.status, json };
    }
    // A bad PAT is a 401, or a 203 or 200 with the HTML sign-in page instead of JSON.
    if (response.status === 401 || response.status === 203 || (response.ok && !isJson)) {
      throw this.#refused(op.what);
    }
    if (response.ok) return { status: response.status, json };
    const detail = this.#redactor.redact(
      typeof json === "object" && json !== null && "message" in json
        ? String((json as { message: unknown }).message)
        : `HTTP ${response.status}`,
    );
    if (response.status === 403) {
      throw tokenRefused(response.status, `Azure DevOps refused to ${op.what}: ${detail}.`, {
        hint: `Give AZURE_DEVOPS_TOKEN the ${op.scope ?? AZURE_DEVOPS_TOKEN_SCOPES.join(", ")} scope (a new organisation-scoped token with a short lifetime), and check that your account may do this in the project, then run the command again.`,
      });
    }
    throw new OpsCrewError("PROVIDER_ERROR", `Azure DevOps could not ${op.what}: ${detail}.`);
  }

  #parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
    const parsed = schema.safeParse(json);
    if (parsed.success) return parsed.data;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Azure DevOps sent an unexpected response while OpsCrew tried to ${what}.`,
    );
  }

  async #get<T>(url: string, op: Operation, schema: z.ZodType<T>): Promise<T> {
    const { json } = await this.#request("GET", url, op);
    return this.#parse(schema, json, op.what);
  }

  #foreign(kind: string, name: string, remote: GitPlatformRemote, where: string): OpsCrewError {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${kind} ${name} in ${remote.owner} was not created by OpsCrew (its description lacks "Managed by OpsCrew"), so OpsCrew left it unchanged.`,
      { hint: `Rename or delete it in ${where}, then run \`opscrew provision\` again.` },
    );
  }

  #environmentOf(options: { environment?: string } | undefined, what: string): string {
    if (options?.environment) return options.environment;
    throw new OpsCrewError(
      "INTERNAL",
      `Azure DevOps keeps OpsCrew's secrets per environment, so OpsCrew needs the environment to ${what}.`,
    );
  }

  #repoId(remote: GitPlatformRemote): Promise<string> {
    const key = `${remote.host}/${remote.fullPath}`;
    let id = this.#repoIds.get(key);
    if (!id) {
      id = this.#repo(remote).then((repo) => repo.id);
      this.#repoIds.set(key, id);
    }
    return id;
  }

  /**
   * Whether `description` marks the resource `name` as this repository's: `false` without
   * OpsCrew's marker (the user's), and refused when the marker names another repository, whose
   * name gives the same slug.
   */
  async #isOurs(
    remote: GitPlatformRemote,
    kind: string,
    name: string,
    description: string | null | undefined,
  ): Promise<boolean> {
    const owner = markedRepo(description, name);
    if (owner === undefined) return false;
    if (owner.toLowerCase() === (await this.#repoId(remote)).toLowerCase()) return true;
    const { status, json } = await this.#request(
      "GET",
      this.#url(remote, `git/repositories/${encodeURIComponent(owner)}`, API),
      { what: `read the repository of ${kind} ${name}`, scope: SCOPES.code },
      { ok: [404] },
    );
    const other = status === 404 ? undefined : RepoSchema.safeParse(json).data?.name;
    const theirs = other === undefined ? `another repository (id ${owner})` : JSON.stringify(other);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${kind} ${name} in ${remote.owner} belongs to ${theirs}, whose name gives the same slug, ${azureRepoSlug(remote.repo)}, as ${JSON.stringify(remote.repo)}: OpsCrew's resources of both would share names, so nothing was changed.`,
      {
        hint: "Rename one of them in Azure DevOps (Project settings > Repositories) so their names differ in a letter or digit, point origin at the new address, then run `opscrew provision` again.",
      },
    );
  }

  async #repo(remote: GitPlatformRemote) {
    return this.#get(
      this.#url(remote, `git/repositories/${encodeURIComponent(remote.repo)}`, API),
      { what: `read ${remote.fullPath}`, scope: SCOPES.code },
      RepoSchema,
    );
  }

  async whoAmI(): Promise<string> {
    const remote = this.#remote;
    if (remote === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "OpsCrew needs the repository's Azure DevOps organisation to check AZURE_DEVOPS_TOKEN.",
        { hint: "Run the command in a clone whose origin is an Azure DevOps repository." },
      );
    }
    // connectionData answers the signed-in identity (`authenticatedUser`, a trimmed Identity:
    // https://learn.microsoft.com/en-us/javascript/api/azure-devops-extension-api/connectiondata).
    const reply = await this.#get(
      `${apiBase(remote)}/_apis/connectionData`,
      { what: "check your Azure DevOps token" },
      ConnectionSchema,
    );
    const user = reply.authenticatedUser;
    return user.customDisplayName || user.providerDisplayName || user.id;
  }

  async getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo> {
    const repo = await this.#repo(remote);
    // Public projects are retired (research R3); only an explicit "public" is public.
    const visibility = repo.project.visibility === "public" ? "public" : "private";
    return {
      id: repo.id,
      fullPath: `${remote.owner}/${repo.name}`,
      defaultBranch: repo.defaultBranch ? branchOf(repo.defaultBranch) : "main",
      private: visibility !== "public",
      visibility,
      webUrl: repo.webUrl,
    };
  }

  async #changeRequest(
    remote: GitPlatformRemote,
    pr: z.infer<typeof PullRequestSchema>,
  ): Promise<GitPlatformChangeRequest> {
    const webUrl = pr.repository?.webUrl ?? (await this.#repo(remote)).webUrl;
    return {
      number: pr.pullRequestId,
      url: `${webUrl}/pullrequest/${pr.pullRequestId}`,
      title: pr.title,
      head: branchOf(pr.sourceRefName),
      base: branchOf(pr.targetRefName),
    };
  }

  #pullRequests(
    remote: GitPlatformRemote,
    suffix = "",
    query: Record<string, string> = {},
  ): string {
    return this.#url(
      remote,
      `git/repositories/${encodeURIComponent(remote.repo)}/pullrequests${suffix}`,
      API,
      query,
    );
  }

  async findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined> {
    const url = this.#pullRequests(remote, "", {
      "searchCriteria.status": "active",
      "searchCriteria.sourceRefName": refOf(head),
      ...(base !== undefined ? { "searchCriteria.targetRefName": refOf(base) } : {}),
      $top: "1",
    });
    const op = { what: "look for an open pull request", scope: SCOPES.code };
    const first = (await this.#get(url, op, List(PullRequestSchema))).value[0];
    if (first === undefined) return undefined;
    const body = await this.#wholeDescription(remote, first.pullRequestId);
    return {
      ...(await this.#changeRequest(remote, first)),
      ...(body !== undefined ? { body } : {}),
    };
  }

  /**
   * The whole description of pull request `id`. A list has only its start ("will be truncated up to
   * 400 symbols in the result", without saying where:
   * https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests), so
   * it comes from the pull request itself. `undefined` when that can't be read.
   */
  async #wholeDescription(remote: GitPlatformRemote, id: number): Promise<string | undefined> {
    const op = { what: `read pull request ${id}`, scope: SCOPES.code };
    try {
      const pull = await this.#get(this.#pullRequests(remote, `/${id}`), op, PullRequestSchema);
      // An empty description is left out of the answer.
      return pull.description ?? "";
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      return undefined;
    }
  }

  async createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    const op = { what: "open a pull request", scope: SCOPES.code };
    const { json } = await this.#request("POST", this.#pullRequests(remote), op, {
      body: {
        sourceRefName: refOf(input.head),
        targetRefName: refOf(input.base),
        title: input.title,
        description: input.body,
      },
    });
    return this.#changeRequest(remote, this.#parse(PullRequestSchema, json, op.what));
  }

  async updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest> {
    const op = { what: `update pull request ${number}`, scope: SCOPES.code };
    const { json } = await this.#request("PATCH", this.#pullRequests(remote, `/${number}`), op, {
      body: { title: input.title, description: input.body },
    });
    return this.#changeRequest(remote, this.#parse(PullRequestSchema, json, op.what));
  }

  async environmentCapability(
    remote: GitPlatformRemote,
  ): Promise<GitPlatformEnvironmentCapability> {
    if (isAzureDevOpsServices(remote)) return { available: true, protectedAvailable: true };
    const { status } = await this.#request(
      "GET",
      this.#url(remote, "pipelines/environments", ENVIRONMENTS_API, { $top: "1" }),
      { what: "check pipeline environments", scope: SCOPES.environments },
      { ok: [400, 404] },
    );
    if (status === 400 || status === 404) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The Azure DevOps Server of ${remote.owner} has no pipeline environments API (REST ${ENVIRONMENTS_API}), which OpsCrew's deploy needs for its branch check, so nothing was changed. OpsCrew needs Azure DevOps Server, the release in support since December 2025, or a later one.`,
        {
          hint: "Update to the current Azure DevOps Server, then run `opscrew provision` again.",
        },
      );
    }
    return { available: true, protectedAvailable: true };
  }

  async #environment(remote: GitPlatformRemote, name: string) {
    const url = this.#url(remote, "pipelines/environments", ENVIRONMENTS_API, { name });
    const op = { what: `find environment ${name}`, scope: SCOPES.environments };
    return (await this.#get(url, op, List(EnvironmentSchema))).value.find((e) => e.name === name);
  }

  /**
   * OpsCrew's environment `name`, or `undefined` when there is none. One without OpsCrew's marker
   * is the user's: OpsCrew limits its environment to its own pipeline, which would lock the user's
   * other pipelines out, so it stops before any change (D17).
   */
  async #ownEnvironment(remote: GitPlatformRemote, name: string) {
    const existing = await this.#environment(remote, name);
    if (existing && !(await this.#isOurs(remote, "environment", name, existing.description))) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Azure DevOps already has an environment named "${name}" in ${remote.owner} that OpsCrew didn't create. OpsCrew limits its environment to its own pipeline, which would stop your other pipelines from using it, so nothing was changed.`,
        {
          hint: "Rename yours, or delete it so OpsCrew can create its own (Pipelines > Environments), then run `opscrew provision` again.",
        },
      );
    }
    return existing;
  }

  async #ensureEnvironment(remote: GitPlatformRemote, name: string) {
    const existing = await this.#ownEnvironment(remote, name);
    if (existing) return existing;
    // Created by API before the first run: Azure DevOps fails a run that would create it from a
    // file pushed from outside its web page (research R5).
    const op = { what: `create environment ${name}`, scope: SCOPES.environments };
    const { json } = await this.#request(
      "POST",
      this.#url(remote, "pipelines/environments", ENVIRONMENTS_API),
      op,
      { body: { name, description: marker(name, await this.#repoId(remote)) } },
    );
    return this.#parse(EnvironmentSchema, json, op.what);
  }

  /** Ensures OpsCrew's deployment environment of `environment`, named as its group. */
  async ensureEnvironment(remote: GitPlatformRemote, environment: string): Promise<void> {
    await this.#ensureEnvironment(remote, groupName(remote, environment));
  }

  async deleteEnvironment(remote: GitPlatformRemote, environment: string): Promise<void> {
    const name = groupName(remote, environment);
    const existing = await this.#ownEnvironment(remote, name);
    if (!existing) return;
    await this.#request(
      "DELETE",
      this.#url(remote, `pipelines/environments/${existing.id}`, ENVIRONMENTS_API),
      { what: `delete environment ${name}`, scope: SCOPES.environments },
      { ok: [404] },
    );
  }

  /**
   * OpsCrew's variable group of `environment` (absent: the repository's), refused when it lacks
   * OpsCrew's marker (D17).
   */
  async #group(
    remote: GitPlatformRemote,
    environment: string | undefined,
  ): Promise<Group | undefined> {
    const name = groupName(remote, environment);
    const url = this.#url(remote, "distributedtask/variablegroups", API, { groupName: name });
    const op = { what: `find variable group ${name}`, scope: SCOPES.groups };
    const group = (await this.#get(url, op, List(GroupSchema))).value.find((g) => g.name === name);
    if (group && !(await this.#isOurs(remote, "variable group", name, group.description))) {
      throw this.#foreign("variable group", name, remote, "Pipelines > Library");
    }
    return group;
  }

  async #saveGroup(
    remote: GitPlatformRemote,
    environment: string | undefined,
    group: Group | undefined,
    variables: Record<string, Variable>,
  ): Promise<Group> {
    const name = groupName(remote, environment);
    const description = marker(name, await this.#repoId(remote));
    const references =
      group?.variableGroupProjectReferences ??
      (await this.#repo(remote).then((repo) => [
        {
          name,
          description,
          projectReference: { id: repo.project.id, name: repo.project.name },
        },
      ]));
    const body = {
      name,
      description,
      type: "Vsts",
      variables: { ...variables, ...MANAGED_VARIABLE },
      variableGroupProjectReferences: references,
    };
    const op = {
      what: `${group ? "update" : "create"} variable group ${name}`,
      scope: SCOPES.groups,
    };
    const url = group
      ? this.#orgUrl(remote, `distributedtask/variablegroups/${group.id}`)
      : this.#orgUrl(remote, "distributedtask/variablegroups");
    const { json } = await this.#request(group ? "PUT" : "POST", url, op, { body });
    return this.#parse(GroupSchema, json, op.what);
  }

  #writtenFor(remote: GitPlatformRemote, environment: string | undefined): Map<string, string> {
    const key = `${remote.host}/${remote.owner}/${groupName(remote, environment)}`;
    let written = this.#written.get(key);
    if (!written) {
      written = new Map();
      this.#written.set(key, written);
    }
    return written;
  }

  /**
   * OpsCrew's secure file of `environment` (the deploy key), refused without the marker (D17).
   * With `swap`, the one a replacement that stopped halfway left beside it (D21), which has the
   * key file's own marker.
   */
  async #secureFile(
    remote: GitPlatformRemote,
    environment: string,
    swap: "" | typeof NEXT_FILE | typeof PREVIOUS_FILE = "",
  ) {
    const own = secureFileName(remote, environment);
    const name = `${own}${swap}`;
    const url = this.#url(remote, "distributedtask/securefiles", SECURE_FILES_API, {
      namePattern: name,
    });
    const op = { what: `find secure file ${name}`, scope: SCOPES.files };
    const file = (await this.#get(url, op, List(SecureFileSchema))).value.find(
      (f) => f.name === name,
    );
    const description = file?.properties?.description;
    if (file && !(await this.#isOurs(remote, "secure file", own, description))) {
      throw this.#foreign("secure file", name, remote, "Pipelines > Library > Secure files");
    }
    return file;
  }

  /**
   * OpsCrew's variable group, environment and secure file of `environment` (each `undefined` when
   * missing), refused when any of them lacks OpsCrew's marker (D17): read before any change.
   */
  async #owned(remote: GitPlatformRemote, environment: string) {
    return {
      group: await this.#group(remote, environment),
      environment: await this.#ownEnvironment(remote, groupName(remote, environment)),
      file: await this.#secureFile(remote, environment),
    };
  }

  async setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    options?: GitPlatformSecretOptions,
  ): Promise<void> {
    this.#redactor.addLiteral(value, name);
    const environment = options?.environment;
    if (value.startsWith(DEPLOY_KEY_PREFIX)) {
      const env = this.#environmentOf(options, `store ${name}`);
      await this.#storeKeyFile(remote, name, value, env);
      return;
    }
    const group = await this.#group(remote, environment);
    if (environment === undefined && group === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        `OpsCrew has to limit who may use the variable group ${groupName(remote, undefined)} before it stores ${name} there.`,
      );
    }
    const written = this.#writtenFor(remote, environment);
    written.set(name, value);
    const variables = kept(group, written, name);
    variables[name] = { value, isSecret: true };
    await this.#saveGroup(remote, environment, group, variables);
  }

  /**
   * Puts `value` in the environment's secure file. A file's content can't be changed, only its name
   * and properties, so a file that is there is swapped (D21): the new one is uploaded beside it and
   * limited first, then the two change names, then the old one goes. Until the names change, and
   * again when that fails, the pipeline finds the old file.
   */
  async #storeKeyFile(remote: GitPlatformRemote, name: string, value: string, env: string) {
    const fileName = secureFileName(remote, env);
    const existing = await this.#secureFile(remote, env);
    const leftNext = await this.#secureFile(remote, env, NEXT_FILE);
    const leftPrevious = await this.#secureFile(remote, env, PREVIOUS_FILE);
    if (leftNext) await this.#deleteFile(remote, leftNext.id, leftNext.name);
    const uploadName = existing ? `${fileName}${NEXT_FILE}` : fileName;
    const upload = { what: `upload secure file ${uploadName}`, scope: SCOPES.files };
    const { json } = await this.#request(
      "POST",
      this.#url(remote, "distributedtask/securefiles", SECURE_FILES_API, { name: uploadName }),
      upload,
      { file: value.endsWith("\n") ? value : `${value}\n` },
    );
    const file = this.#parse(SecureFileSchema, json, upload.what);
    const properties = {
      description: marker(fileName, await this.#repoId(remote)),
      secret: name,
    };
    try {
      await this.#updateFile(
        remote,
        { id: file.id, name: uploadName, properties },
        `mark secure file ${uploadName} as OpsCrew's`,
      );
      await this.#limitKeyFile(remote, env, { type: "securefile", id: file.id, name: uploadName });
    } catch (error) {
      // Unmarked, the next run would take it for the user's and stop: it goes again. What stopped
      // this matters more than a file that stays, which nothing uses.
      await this.#deleteFile(remote, file.id, uploadName).catch(() => undefined);
      throw error;
    }
    if (leftPrevious) await this.#deleteFile(remote, leftPrevious.id, leftPrevious.name);
    if (!existing) return;
    const old = { id: existing.id, properties: existing.properties ?? {} };
    const previousName = `${fileName}${PREVIOUS_FILE}`;
    // An error doesn't say that nothing was renamed: the answer may be what got lost.
    try {
      await this.#updateFile(
        remote,
        { ...old, name: previousName },
        `rename secure file ${fileName} to ${previousName}`,
      );
      await this.#updateFile(
        remote,
        { id: file.id, name: fileName, properties },
        `rename secure file ${uploadName} to ${fileName}`,
      );
    } catch (error) {
      const back = `rename secure file ${previousName} back to ${fileName}`;
      try {
        await this.#updateFile(remote, { ...old, name: fileName }, back);
      } catch {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `OpsCrew could not put the new deploy key's secure file in place, nor ${back}: while no file has that name, a deploy finds no key.`,
          {
            hint: `Run the command again, which puts the new key there. Or, if Pipelines > Library > Secure files shows no ${fileName}, rename ${previousName} to ${fileName} yourself.`,
            cause: error,
          },
        );
      }
      await this.#deleteFile(remote, file.id, uploadName).catch(() => undefined);
      throw error;
    }
    await this.#deleteFile(remote, existing.id, previousName);
  }

  /** Changes a secure file's name and properties, which replace those it has; its id stays. */
  async #updateFile(
    remote: GitPlatformRemote,
    file: { id: string; name: string; properties: Record<string, string> },
    what: string,
  ) {
    await this.#request(
      "PATCH",
      this.#url(
        remote,
        `distributedtask/securefiles/${encodeURIComponent(file.id)}`,
        SECURE_FILES_API,
      ),
      { what, scope: SCOPES.files },
      { body: file },
    );
  }

  /** A new secure file has no permissions: it gets the group's branch check, then its pipeline. */
  async #limitKeyFile(remote: GitPlatformRemote, env: string, resource: Resource) {
    const group = await this.#group(remote, env);
    if (!group) return;
    const groupResource: Resource = {
      type: "variablegroup",
      id: String(group.id),
      name: group.name,
    };
    const pipelines = (await this.#permissions(remote, groupResource)).pipelines
      ?.filter((p) => p.authorized)
      .map((p) => p.id);
    // The newest is the current branch's: ensurePipeline adds it before deleting the others.
    const checks = await this.#branchChecks(remote, groupResource);
    const current = checks.findLast((c) => c.enabled) ?? checks.at(-1);
    // Without a branch check to copy, no pipeline is let in: a run then waits for a permission.
    if (current === undefined) return;
    await this.#ensureBranchCheck(remote, resource, current.branches);
    if (pipelines && pipelines.length > 0) await this.#authorise(remote, resource, pipelines);
  }

  async #deleteFile(remote: GitPlatformRemote, id: string, name: string) {
    await this.#request(
      "DELETE",
      this.#url(remote, `distributedtask/securefiles/${encodeURIComponent(id)}`, SECURE_FILES_API),
      { what: `delete secure file ${name}`, scope: SCOPES.files },
      { ok: [404] },
    );
  }

  async secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<boolean> {
    if (options?.environment === undefined) {
      return (await this.#group(remote, undefined))?.variables?.[name] !== undefined;
    }
    // Every read checks all three, so provision refuses a resource that isn't OpsCrew's before it
    // changes anything (it reads before the infrastructure is applied).
    const { group, file } = await this.#owned(remote, options.environment);
    return group?.variables?.[name] !== undefined || file?.properties?.secret === name;
  }

  async readVariable(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<string | undefined> {
    const variable = (await this.#group(remote, options?.environment))?.variables?.[name];
    if (variable === undefined) return undefined;
    if (variable.isSecret !== true) return variable.value ?? "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Azure DevOps hides the value of the variable ${name}, which is marked secret, so OpsCrew can't check it.`,
      {
        hint: `In Pipelines > Library, unlock ${name} in the group ${groupName(remote, options?.environment)} and enter its value again: it is no secret.`,
      },
    );
  }

  async deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void> {
    const environment = options?.environment;
    const written = this.#writtenFor(remote, environment);
    written.delete(name);
    const group = await this.#group(remote, environment);
    if (group?.variables?.[name] !== undefined) {
      await this.#saveGroup(remote, environment, group, kept(group, written, name));
      return;
    }
    if (environment === undefined) return;
    const file = await this.#secureFile(remote, environment);
    // And the ones a replacement that stopped halfway left.
    const all = [
      file,
      await this.#secureFile(remote, environment, NEXT_FILE),
      await this.#secureFile(remote, environment, PREVIOUS_FILE),
    ];
    for (const f of all) {
      if (f?.properties?.secret === name) await this.#deleteFile(remote, f.id, f.name);
    }
  }

  /**
   * Turns on the project's "Limit variables that can be set at queue time"
   * (`PATCH {project}/_apis/build/generalsettings` with `enforceSettableVar: true`:
   * https://learn.microsoft.com/en-us/rest/api/azure/devops/build/general-settings/update?view=azure-devops-rest-7.1),
   * so no one queueing a run can set a variable OpsCrew's pipeline reads. A refused change reads
   * the setting back and goes on when it is already on (the organisation enforces it).
   */
  async restrictPipelineVariables(remote: GitPlatformRemote): Promise<void> {
    const url = this.#url(remote, "build/generalsettings", API);
    const what = "limit the variables that can be set at queue time";
    const setting =
      'Project settings > Pipelines > Settings > "Limit variables that can be set at queue time"';
    const { status, json } = await this.#request(
      "PATCH",
      url,
      { what, scope: SCOPES.project },
      { body: { enforceSettableVar: true }, ok: [401, 403] },
    );
    if (status === 401 || status === 403) {
      const now = await this.#get(
        url,
        { what: `read ${setting}`, scope: SCOPES.project },
        SettingsSchema,
      );
      if (now.enforceSettableVar === true) return;
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `Azure DevOps refused to turn on ${setting} for ${remote.owner}, so no deploy secrets were stored: without it, anyone who can queue a run could set variables OpsCrew's pipeline reads.`,
        {
          hint: `Use an AZURE_DEVOPS_TOKEN of a Project Administrator of ${projectOf(remote)} with the ${SCOPES.project} scope, or turn the setting on yourself, then run \`opscrew provision\` again.`,
        },
      );
    }
    const reply = this.#parse(SettingsSchema, json, what);
    if (reply.enforceSettableVar !== true) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps kept queue-time variables allowed on ${remote.owner}, so no deploy secrets were stored.`,
        { hint: `Turn on ${setting}, then run \`opscrew provision\` again.` },
      );
    }
  }

  /**
   * The id of this repository's pipeline for `workflowFile`, found by its name in its folder
   * (https://learn.microsoft.com/en-us/rest/api/azure/devops/build/definitions/list?view=azure-devops-rest-7.1),
   * filtered by the repository (Azure Repos Git is `TfsGit` there), then read in full
   * (https://learn.microsoft.com/en-us/rest/api/azure/devops/build/definitions/get?view=azure-devops-rest-7.1).
   * Refused when it is another repository's, runs anything but that file, or has variables or
   * variable groups of its own, and when Azure DevOps doesn't say what it runs.
   */
  async #findDefinition(
    remote: GitPlatformRemote,
    repo: { id: string },
    workflowFile: string,
  ): Promise<number | undefined> {
    const name = pipelineName(workflowFile);
    const folder = pipelineFolder(remote);
    const url = this.#url(remote, "build/definitions", API, {
      name,
      path: folder,
      repositoryId: repo.id,
      repositoryType: "TfsGit",
    });
    const op = { what: `find pipeline ${name}`, scope: SCOPES.build };
    // In any letter case, so one that differs only in that gets the checks below.
    const listed = (await this.#get(url, op, List(DefinitionSchema))).value.find(
      (d) => d.name.toLowerCase() === name.toLowerCase(),
    );
    if (listed === undefined) return undefined;
    const found = await this.#get(
      this.#url(remote, `build/definitions/${listed.id}`, API),
      { what: `read pipeline ${name}`, scope: SCOPES.build },
      DefinitionSchema,
    );
    // Where Azure DevOps says it is: the list may also reach into folders inside OpsCrew's.
    const title = `${(found.path ?? folder).replace(/\\+$/, "")}\\${found.name}`;
    const file = pipelineFile(workflowFile);
    const { type, yamlFilename } = found.process ?? {};
    const runs = yamlFilename ? pipelineFile(yamlFilename) : undefined;
    if (!found.repository || type === undefined || (type === YAML_PROCESS && !runs)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps doesn't say what the pipeline ${title} runs, so OpsCrew stopped before using it now.`,
        {
          hint: `In Azure DevOps (Pipelines > All), open that pipeline and choose Edit. If it isn't the file ${file} of the repository ${remote.repo}, or you didn't expect it, delete the pipeline. Then run \`opscrew provision\` again. If this message comes back, report it to OpsCrew.`,
        },
      );
    }
    if (found.repository.id.toLowerCase() !== repo.id.toLowerCase()) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps returned the pipeline ${title} of another repository for ${remote.fullPath}, so OpsCrew stopped before using it: it would build the wrong repository.`,
        {
          hint: `Move or rename that pipeline in Azure DevOps (Pipelines > All), then run \`opscrew provision\` again.`,
        },
      );
    }
    // An earlier OpsCrew didn't check these, so the pipeline may have the secrets already.
    const exposed =
      "If an earlier `opscrew provision` succeeded with it, that pipeline could read the app's secrets: give them new values, and replace the deploy key with `opscrew rotate deploy-key` and the registry token with `opscrew rotate registry-token`.";
    if (type !== YAML_PROCESS || runs !== file) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The pipeline ${title} in Azure DevOps doesn't run OpsCrew's file ${file} (${type === YAML_PROCESS ? `it runs ${yamlFilename}` : "its steps come from somewhere else"}), so OpsCrew stopped before using it now.`,
        {
          hint: `Delete it in Azure DevOps (Pipelines > All; renamed, it would keep any access it has), then run \`opscrew provision\` again: OpsCrew registers its own. ${exposed}`,
        },
      );
    }
    const added = [
      ...Object.keys(found.variables ?? {})
        .filter((key) => key.toLowerCase() !== HARMLESS_VARIABLE)
        .map((key) => `the variable ${key}`),
      ...(found.variableGroups ?? []).map(
        (group) => `the variable group ${group.name ?? group.id}`,
      ),
    ];
    if (added.length > 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The pipeline ${title} in Azure DevOps has variables of its own, which can change what its steps do with the app's secrets (${added.join(", ")}). OpsCrew stopped before using it now.`,
        {
          hint: `Remove them in Azure DevOps (open the pipeline, Edit > Variables), then run \`opscrew provision\` again. If nobody on your team added them, delete the pipeline instead: OpsCrew registers its own. ${exposed}`,
        },
      );
    }
    return found.id;
  }

  async #permissions(remote: GitPlatformRemote, resource: Resource) {
    return this.#get(
      this.#url(
        remote,
        `pipelines/pipelinepermissions/${resource.type}/${encodeURIComponent(resource.id)}`,
        CHECKS_API,
      ),
      { what: `read who may use ${resource.name}`, scope: SCOPES.resources },
      PermissionsSchema,
    );
  }

  /**
   * Lets only `pipelines` (`who` names them) use `resource`: no open access, every other pipeline
   * off.
   */
  async #authorise(
    remote: GitPlatformRemote,
    resource: Resource,
    pipelines: number[],
    who = "OpsCrew's pipeline",
  ) {
    const current = await this.#permissions(remote, resource);
    const others = (current.pipelines ?? []).filter(
      (p) => p.authorized && !pipelines.includes(p.id),
    );
    const op = {
      what: `let only ${who} use ${resource.name}`,
      scope: SCOPES.resources,
    };
    const { json } = await this.#request(
      "PATCH",
      this.#url(
        remote,
        `pipelines/pipelinepermissions/${resource.type}/${encodeURIComponent(resource.id)}`,
        CHECKS_API,
      ),
      op,
      {
        body: {
          resource: { type: resource.type, id: resource.id },
          allPipelines: { authorized: false },
          pipelines: [
            ...pipelines.map((id) => ({ id, authorized: true })),
            ...others.map((p) => ({ id: p.id, authorized: false })),
          ],
        },
      },
    );
    const reply = this.#parse(PermissionsSchema, json, op.what);
    const allowed = (reply.pipelines ?? []).filter((p) => p.authorized).map((p) => p.id);
    if (
      reply.allPipelines?.authorized === true ||
      allowed.some((id) => !pipelines.includes(id)) ||
      pipelines.some((id) => !allowed.includes(id))
    ) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps did not limit ${resource.name} to ${who}, so OpsCrew stopped before storing more secrets.`,
        {
          hint: `Open ${resource.name}'s Pipeline permissions in Azure DevOps, turn off open access and allow only ${who}, then run \`opscrew provision\` again.`,
        },
      );
    }
  }

  /** The checks on `resource`, with their settings. */
  async #checks(remote: GitPlatformRemote, resource: Resource) {
    const url = this.#url(remote, "pipelines/checks/configurations", CHECKS_API, {
      resourceType: resource.type,
      resourceId: resource.id,
      $expand: "settings",
    });
    const op = { what: `read the checks on ${resource.name}`, scope: SCOPES.resources };
    return (await this.#get(url, op, List(CheckSchema))).value;
  }

  /** Each Branch control check on `resource`, oldest first, with the branches it allows. */
  async #branchChecks(remote: GitPlatformRemote, resource: Resource) {
    return (await this.#checks(remote, resource))
      .filter(
        (c) => c.type?.id === TASK_CHECK.id && c.settings?.definitionRef?.id === BRANCH_CONTROL.id,
      )
      .sort((a, b) => a.id - b.id)
      .map((c) => ({
        id: c.id,
        branches: c.settings?.inputs?.allowedBranches ?? "",
        enabled: c.isDisabled !== true,
      }));
  }

  /**
   * Leaves exactly one Branch control check on `resource`, allowing only `branches`: it adds that
   * check unless it is there and enabled, then deletes the others, which are disabled or which an
   * earlier deploy branch left (the resource is OpsCrew's, so they are too). Adding first, the
   * resource is never without one.
   */
  async #ensureBranchCheck(remote: GitPlatformRemote, resource: Resource, branches: string) {
    const checks = await this.#branchChecks(remote, resource);
    const right = (c: (typeof checks)[number]) => c.enabled && c.branches === branches;
    if (!checks.some(right)) await this.#addBranchCheck(remote, resource, branches);
    for (const stale of checks.filter((c) => !right(c)))
      await this.#deleteCheck(remote, resource, stale.id, "old branch check");
  }

  async #deleteCheck(remote: GitPlatformRemote, resource: Resource, id: number, what: string) {
    await this.#request(
      "DELETE",
      this.#url(remote, `pipelines/checks/configurations/${id}`, CHECKS_API),
      { what: `remove the ${what} from ${resource.name}`, scope: SCOPES.resources },
      { ok: [404] },
    );
  }

  async #addBranchCheck(remote: GitPlatformRemote, resource: Resource, branches: string) {
    const op = { what: `add a branch check to ${resource.name}`, scope: SCOPES.resources };
    const { json } = await this.#request(
      "POST",
      this.#url(remote, "pipelines/checks/configurations", CHECKS_API),
      op,
      {
        body: {
          type: TASK_CHECK,
          settings: {
            displayName: "Branch control",
            definitionRef: BRANCH_CONTROL,
            inputs: {
              allowedBranches: branches,
              ensureProtectionOfBranch: "false",
              allowUnknownStatusBranch: "false",
            },
            retryInterval: 5,
          },
          timeout: 1440,
          resource: { type: resource.type, id: resource.id, name: resource.name },
        },
      },
    );
    this.#parse(CheckSchema, json, op.what);
  }

  /**
   * Adds an Exclusive lock check to the environment, unless it has an enabled one, so two deploys,
   * or a deploy and a rollback, never run at once. A disabled one locks nothing, so it goes first.
   * Refuses unless the reply shows the lock.
   */
  async #ensureExclusiveLock(remote: GitPlatformRemote, environment: Resource) {
    const locks = (await this.#checks(remote, environment)).filter(
      (c) => c.type?.id === EXCLUSIVE_LOCK.id,
    );
    if (locks.some((c) => c.isDisabled !== true)) return;
    for (const lock of locks)
      await this.#deleteCheck(remote, environment, lock.id, "disabled exclusive lock");
    const op = {
      what: `add an exclusive lock to environment ${environment.name}`,
      scope: SCOPES.resources,
    };
    const { json } = await this.#request(
      "POST",
      this.#url(remote, "pipelines/checks/configurations", CHECKS_API),
      op,
      {
        body: {
          type: EXCLUSIVE_LOCK,
          settings: {},
          timeout: LOCK_TIMEOUT,
          resource: { type: environment.type, id: environment.id, name: environment.name },
        },
      },
    );
    if (this.#parse(CheckSchema, json, op.what).type?.id !== EXCLUSIVE_LOCK.id) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps did not add an exclusive lock to environment ${environment.name}, so OpsCrew stopped before registering the pipeline: without it, two deploys could run at once.`,
        {
          hint: `Add an Exclusive lock check to ${environment.name} (Pipelines > Environments > Approvals and checks), then run \`opscrew provision\` again.`,
        },
      );
    }
  }

  /**
   * Registers `workflowFile` as the pipeline `\OpsCrew\<repository>\<file's base name>` (Azure
   * DevOps runs no file without one), creates the environment's variable group and environment
   * when they are missing, and lets only that pipeline, from `branch` only, use the group and the deployment
   * environment: open access off, every other pipeline off, one Branch control check on each, for
   * `branch`. The deploy key's secure file gets the same when `setSecret` uploads it. The
   * environment gets its Exclusive lock before any other change here, so the pipeline's
   * `lockBehavior: sequential` runs one deploy or rollback at a time.
   */
  async ensurePipeline(
    remote: GitPlatformRemote,
    input: { workflowFile: string; environment: string; branch: string },
  ): Promise<void> {
    const env = input.environment;
    // Every refusal (a repository name no folder holds, another repository's pipeline, a group,
    // environment or secure file that isn't OpsCrew's) comes before any change.
    const folder = pipelineFolder(remote);
    const resourceName = groupName(remote, env);
    const name = pipelineName(input.workflowFile);
    const repo = await this.#repo(remote);
    let pipeline = await this.#findDefinition(remote, repo, input.workflowFile);
    const owned = await this.#owned(remote, env);
    const environment = owned.environment ?? (await this.#ensureEnvironment(remote, resourceName));
    const environmentResource: Resource = {
      type: "environment",
      id: String(environment.id),
      name: environment.name,
    };
    await this.#ensureExclusiveLock(remote, environmentResource);
    if (pipeline === undefined) {
      const op = { what: `register pipeline ${name}`, scope: SCOPES.build };
      const { json } = await this.#request("POST", this.#url(remote, "pipelines", API), op, {
        body: {
          name,
          folder,
          configuration: {
            type: "yaml",
            path: pipelineFile(input.workflowFile),
            repository: { id: repo.id, type: "azureReposGit" },
          },
        },
      });
      pipeline = this.#parse(DefinitionSchema, json, op.what).id;
    }
    const group = owned.group ?? (await this.#saveGroup(remote, env, undefined, {}));
    // Not the deploy key's secure file: setSecret replaces it after this, and the new one gets the
    // group's pipeline and branch check then.
    const resources: Resource[] = [
      { type: "variablegroup", id: String(group.id), name: group.name },
      environmentResource,
    ];
    for (const resource of resources) {
      // The branch check first, so the pipeline never has access from another branch.
      await this.#ensureBranchCheck(remote, resource, refOf(input.branch));
      await this.#authorise(remote, resource, [pipeline]);
    }
  }

  /**
   * Lets `workflowFile`'s pipeline use the agent pool `pool`
   * (https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/pipeline-permissions/update-pipeline-permisions-for-resource?view=azure-devops-rest-7.1),
   * by the project's queue of that pool
   * (https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/queues/get-agent-queues-by-names?view=azure-devops-rest-7.1).
   * The pool is the user's: only this pipeline is added, no other's access changes, and one open to
   * every pipeline stays as it is.
   * @throws OpsCrewError saying what to do in Azure DevOps, whatever stopped it.
   */
  async authorisePool(
    remote: GitPlatformRemote,
    input: { workflowFile: string; pool: string },
  ): Promise<void> {
    const { pool } = input;
    const name = pipelineName(input.workflowFile);
    try {
      const pipeline = await this.#pipelineFor(remote, input.workflowFile);
      const url = this.#url(remote, "distributedtask/queues", API, { queueNames: pool });
      const op = { what: `find the agent pool ${pool}`, scope: POOL_SCOPE };
      const queue = (await this.#get(url, op, List(QueueSchema))).value.find(
        (q) => q.name.toLowerCase() === pool.toLowerCase(),
      );
      if (queue === undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `the project ${projectOf(remote)} has no agent pool of that name that the token can see`,
        );
      }
      const resource: Resource = { type: "queue", id: String(queue.id), name: `pool ${pool}` };
      const allowed = (p: z.infer<typeof PermissionsSchema>) =>
        p.allPipelines?.authorized === true ||
        (p.pipelines ?? []).some(({ id, authorized }) => id === pipeline && authorized);
      if (allowed(await this.#permissions(remote, resource))) return;
      const what = `let the pipeline ${name} use the agent pool ${pool}`;
      const { json } = await this.#request(
        "PATCH",
        this.#url(remote, `pipelines/pipelinepermissions/queue/${queue.id}`, CHECKS_API),
        { what, scope: SCOPES.resources },
        { body: { pipelines: [{ id: pipeline, authorized: true }] } },
      );
      if (!allowed(this.#parse(PermissionsSchema, json, what))) {
        throw new OpsCrewError("PROVIDER_ERROR", "Azure DevOps's reply doesn't show it allowed");
      }
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      throw new OpsCrewError(
        error.code,
        `OpsCrew could not let the pipeline ${name} use the agent pool ${pool}: ${error.message.replace(/\.$/, "")}. Until it may, its runs wait for that permission.`,
        {
          hint: `In Azure DevOps, open Project settings > Agent pools > ${pool} > Security and add the pipeline ${name} under Pipeline permissions, or choose View > Permit on its first waiting run. If the pool isn't listed, add it to the project first. For OpsCrew to do it, AZURE_DEVOPS_TOKEN also needs the ${POOL_SCOPE} scope, and your account the Administrator role on the pool.`,
        },
      );
    }
  }

  /**
   * The pipeline this run is of, when it runs in Azure Pipelines (`System.DefinitionId` and
   * `System.TeamProjectId`,
   * https://learn.microsoft.com/en-us/azure/devops/pipelines/build/variables?view=azure-devops),
   * refused unless it is one of this repository's own.
   */
  async #runningPipeline(
    remote: GitPlatformRemote,
    env: Record<string, string | undefined>,
  ): Promise<number | undefined> {
    const id = runningDefinition(env);
    if (id === undefined) return undefined;
    const repo = await this.#repo(remote);
    const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
    let found: z.infer<typeof DefinitionSchema> | undefined;
    if (/^\d+$/.test(id) && same(env.SYSTEM_TEAMPROJECTID?.trim(), repo.project.id)) {
      const op = { what: `read pipeline ${id}`, scope: SCOPES.build };
      const url = this.#url(remote, `build/definitions/${id}`, API);
      const { status, json } = await this.#request("GET", url, op, { ok: [404] });
      if (status !== 404) found = this.#parse(DefinitionSchema, json, op.what);
    }
    if (found === undefined || !same(found.repository?.id, repo.id)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This run's pipeline (id ${id}) isn't one of ${remote.fullPath}'s own, so OpsCrew didn't give it the repository's secrets and stored none.`,
        {
          hint: `Run OpsCrew in a pipeline whose YAML file is in ${remote.fullPath}, or in a terminal.`,
        },
      );
    }
    return found.id;
  }

  /**
   * Creates the repository's variable group when it is missing, and limits it before a secret goes
   * in: open access off, only the pipeline this run is of, and one Branch control check for
   * `branch`. Outside a run the pipelines the user allowed on it stay, and none is added.
   */
  async limitRepositorySecrets(
    remote: GitPlatformRemote,
    input: { branch: string; env: Record<string, string | undefined> },
  ): Promise<void> {
    const pipeline = await this.#runningPipeline(remote, input.env);
    const group =
      (await this.#group(remote, undefined)) ??
      (await this.#saveGroup(remote, undefined, undefined, {}));
    const resource: Resource = { type: "variablegroup", id: String(group.id), name: group.name };
    await this.#ensureBranchCheck(remote, resource, refOf(input.branch));
    if (pipeline === undefined) {
      const { pipelines } = await this.#permissions(remote, resource);
      const kept = (pipelines ?? []).filter((p) => p.authorized).map((p) => p.id);
      await this.#authorise(remote, resource, kept, "the pipelines you allowed");
    } else {
      await this.#authorise(remote, resource, [pipeline], "this run's pipeline");
    }
  }

  async #pipelineFor(remote: GitPlatformRemote, workflowFile: string | undefined): Promise<number> {
    if (workflowFile === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        "OpsCrew needs the pipeline file to start it on Azure DevOps.",
      );
    }
    const name = pipelineName(workflowFile);
    const id = await this.#findDefinition(remote, await this.#repo(remote), workflowFile);
    if (id === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The pipeline ${name} is not registered in Azure DevOps for ${remote.fullPath}.`,
        { hint: "Run `opscrew provision`, which registers it, then try again." },
      );
    }
    return id;
  }

  async #run(
    remote: GitPlatformRemote,
    pipeline: number,
    ref: string,
    parameters: Record<string, string>,
  ): Promise<GitPlatformPipelineRun> {
    const op = { what: `start pipeline ${pipeline} on ${branchOf(ref)}`, scope: SCOPES.build };
    // Runtime parameters only, never `variables`, which the project refuses (research R4).
    const { json } = await this.#request(
      "POST",
      this.#url(remote, `pipelines/${pipeline}/runs`, API),
      op,
      {
        body: {
          resources: { repositories: { self: { refName: refOf(ref) } } },
          templateParameters: parameters,
        },
      },
    );
    const run = this.#parse(RunSchema, json, op.what);
    const refName = run.resources?.repositories?.self?.refName ?? refOf(ref);
    return {
      id: run.id,
      status: runStatus(run.state, run.result),
      url: run._links?.web?.href ?? this.#buildUrl(remote, run.id),
      ref: branchOf(refName),
      ...(run.createdDate !== undefined ? { createdAt: run.createdDate } : {}),
    };
  }

  #buildUrl(remote: GitPlatformRemote, id: number): string {
    return `${apiBase(remote)}/${encodeURIComponent(projectOf(remote))}/_build/results?buildId=${id}`;
  }

  #toRun(remote: GitPlatformRemote, build: z.infer<typeof BuildSchema>): GitPlatformPipelineRun {
    return {
      id: build.id,
      status: buildStatus(build.status, build.result),
      url: build._links?.web?.href ?? this.#buildUrl(remote, build.id),
      ...(build.sourceBranch !== undefined ? { ref: branchOf(build.sourceBranch) } : {}),
      ...(build.sourceVersion !== undefined ? { sha: build.sourceVersion } : {}),
      ...(build.queueTime !== undefined ? { createdAt: build.queueTime } : {}),
    };
  }

  async #build(remote: GitPlatformRemote, runId: number) {
    return this.#get(
      this.#url(remote, `build/builds/${runId}`, API),
      { what: `read run ${runId}`, scope: SCOPES.build },
      BuildSchema,
    );
  }

  async triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined> {
    const pipeline = await this.#pipelineFor(remote, input.workflowFile);
    return this.#run(remote, pipeline, input.ref, input.inputs ?? {});
  }

  async listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]> {
    let definition: number | undefined;
    if (options?.workflowFile !== undefined) {
      definition = await this.#findDefinition(
        remote,
        await this.#repo(remote),
        options.workflowFile,
      );
      if (definition === undefined) return [];
    }
    const url = this.#url(remote, "build/builds", API, {
      ...(definition !== undefined ? { definitions: String(definition) } : {}),
      ...(options?.ref !== undefined ? { branchName: refOf(options.ref) } : {}),
      $top: String(options?.limit ?? 5),
      queryOrder: "queueTimeDescending",
    });
    const op = { what: "list pipeline runs", scope: SCOPES.build };
    return (await this.#get(url, op, List(BuildSchema))).value.map((b) => this.#toRun(remote, b));
  }

  /**
   * One run. A run whose jobs' conditions were all false (another branch, a variable that could
   * run commands) still ends as succeeded, so a succeeded one is `skipped` unless its timeline
   * shows that every stage and job of it ran (D22:
   * https://learn.microsoft.com/en-us/rest/api/azure/devops/build/timeline/get?view=azure-devops-rest-7.1).
   */
  async getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun> {
    const run = this.#toRun(remote, await this.#build(remote, runId));
    if (run.status !== "success") return run;
    const { records } = await this.#get(
      this.#url(remote, `build/builds/${runId}/timeline`, API),
      { what: `read what ran in run ${runId}`, scope: SCOPES.build },
      TimelineSchema,
    );
    const jobs = (records ?? []).filter((r) => r.type === "Job");
    const skipped = (records ?? []).some(
      (r) => ["Stage", "Phase", "Job"].includes(r.type ?? "") && r.result === "skipped",
    );
    return jobs.length > 0 && !skipped ? run : { ...run, status: "skipped" };
  }

  /** Azure Pipelines has no rerun: this starts a new run on the old run's branch and parameters. */
  async retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void> {
    const old = await this.#build(remote, runId);
    if (old.sourceBranch === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Azure DevOps did not say which branch run ${runId} ran on, so OpsCrew did not start it again.`,
      );
    }
    await this.#run(remote, old.definition.id, old.sourceBranch, old.templateParameters ?? {});
  }

  async listRunners(): Promise<GitPlatformRunnerInfo[]> {
    return [];
  }

  #noRunners(): OpsCrewError {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      "Azure DevOps has no short-lived agent registration token, so OpsCrew would have to put a personal access token on the server; it deploys from Microsoft-hosted agents over SSH instead.",
      {
        hint: "Remove `environment.runner` from opscrew/plan.yaml (or, on Azure DevOps Server, name an agent pool you already run in `cicd.pool`).",
      },
    );
  }

  async createRunnerToken(): Promise<GitPlatformRunnerToken> {
    throw this.#noRunners();
  }

  async deleteRunner(): Promise<void> {
    throw this.#noRunners();
  }
}
