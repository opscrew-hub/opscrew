import type {
  FetchLike,
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformEnvironmentCapability,
  GitPlatformPipelineJob,
  GitPlatformPipelineRun,
  GitPlatformRemote,
  GitPlatformRepoInfo,
  GitPlatformRunnerInfo,
  GitPlatformRunnerToken,
  GitPlatformSecretOptions,
  ProviderRedactor,
} from "@opscrew/contracts";
import { OpsCrewError, Redactor, tokenRefused } from "@opscrew/core";
import { z } from "zod";
import { BITBUCKET_CLOUD_HOST } from "./remote";

/** Minimum Bitbucket Cloud token scopes required by OpsCrew. */
export const BITBUCKET_TOKEN_SCOPES = [
  "repository:read and repository:write (clone, branch push, deploy keys)",
  "pullrequest:write (open and update pull requests)",
  "pipeline, pipeline:write and pipeline:variable (trigger pipelines, manage deployment environments and secured variables)",
  "runner:write (only when registering a self-hosted Bitbucket Pipelines runner)",
] as const;

/**
 * What a refused start of a pipeline says to do. Since 2026-10-28 Bitbucket starts one only for an
 * access token with both scopes; before, `pipeline` was enough
 * (https://www.atlassian.com/blog/bitbucket/more-control-over-permissions-in-bitbucket-pipelines-new-features-and-upcoming-changes).
 */
const START_SCOPES_HINT =
  "The likely reason is a missing scope: since 2026-10-28 Bitbucket starts a pipeline only for an access token with both `pipeline` and `pipeline:write`. Create a new Repository Access Token with Read and Write for Pipelines, set BITBUCKET_TOKEN to it, and run the command again.";

/** A Bitbucket Cloud repository deploy/access key. */
export interface BitbucketDeployKey {
  id: number;
  label: string;
  key: string;
}

/** Prefix marking Bitbucket Cloud deployment environments owned by OpsCrew. */
export const BITBUCKET_ENVIRONMENT_PREFIX = "opscrew-";

export interface BitbucketClientOptions {
  /** Bitbucket Cloud Repository Access Token (`ATCTT…`, Bearer auth). */
  token: string;
  /** Optional remote used by `whoAmI()` to verify repository-scoped access tokens that cannot read `/2.0/user`. */
  remote?: GitPlatformRemote;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
}

const BITBUCKET_API_BASE = "https://api.bitbucket.org/2.0";

const UserSchema = z.looseObject({
  username: z.string().optional(),
  nickname: z.string().optional(),
  display_name: z.string().optional(),
});

const RepoSchema = z.looseObject({
  uuid: z.string().min(1),
  full_name: z.string().min(1),
  is_private: z.boolean().optional(),
  mainbranch: z
    .looseObject({ name: z.string().min(1) })
    .nullable()
    .optional(),
  links: z
    .looseObject({
      html: z.looseObject({ href: z.string().min(1) }).optional(),
    })
    .optional(),
});

const PullRequestSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  description: z.string().nullable().optional(),
  links: z
    .looseObject({
      html: z.looseObject({ href: z.string().min(1) }).optional(),
    })
    .optional(),
  source: z
    .looseObject({
      branch: z.looseObject({ name: z.string() }).optional(),
    })
    .optional(),
  destination: z
    .looseObject({
      branch: z.looseObject({ name: z.string() }).optional(),
    })
    .optional(),
});

const EnvironmentSchema = z.looseObject({
  uuid: z.string().min(1),
  name: z.string().min(1),
});

const VariableSchema = z.looseObject({
  uuid: z.string().min(1),
  key: z.string().min(1),
  secured: z.boolean().optional(),
});

const DeployKeySchema = z.looseObject({
  id: z.number(),
  label: z.string().optional(),
  key: z.string().min(1),
});

const PipelineSchema = z.looseObject({
  // What the run was started with. The API's schema has it; a secured one comes without its value.
  variables: z
    .array(z.looseObject({ key: z.string() }))
    .optional()
    .catch(undefined),
  uuid: z.string().min(1),
  build_number: z.number(),
  created_on: z.string().optional(),
  state: z
    .looseObject({
      name: z.string().optional(),
      result: z.looseObject({ name: z.string().optional() }).nullable().optional(),
    })
    .optional(),
  target: z
    .looseObject({
      type: z.string().optional(),
      ref_type: z.string().optional(),
      ref_name: z.string().optional(),
      selector: z
        .looseObject({
          type: z.string().optional(),
          pattern: z.string().optional(),
        })
        .optional(),
      commit: z.looseObject({ hash: z.string().optional() }).optional(),
    })
    .optional(),
});

const RunnerSchema = z.looseObject({
  uuid: z.string().min(1),
  name: z.string().min(1),
  labels: z.array(z.string()).optional(),
  state: z
    .looseObject({
      status: z.string().optional(),
    })
    .optional(),
  oauth_client: z
    .looseObject({
      id: z.string().optional(),
      secret: z.string().optional(),
    })
    .optional(),
});

/** A pipeline's step, which ends with a result of its own (`NOT_RUN` for one that never ran). */
const StepSchema = z.looseObject({
  name: z.string().optional(),
  state: z
    .looseObject({
      name: z.string().optional(),
      result: z.looseObject({ name: z.string().optional() }).optional(),
    })
    .optional(),
});

function pagedSchema<T extends z.ZodTypeAny>(item: T) {
  return z.looseObject({
    values: z.array(item).default([]),
    next: z.string().optional(),
  });
}

function repoPath(remote: GitPlatformRemote): string {
  return `/repositories/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;
}

function repoWebUrl(remote: GitPlatformRemote): string {
  return `https://${BITBUCKET_CLOUD_HOST}/${remote.fullPath}`;
}

export function environmentTypeName(name: string): "Production" | "Staging" | "Test" {
  const stripped = name.toLowerCase().replace(/^opscrew-/, "");
  const segments = stripped.split(/[-_]+/).filter(Boolean);
  if (segments.some((s) => s === "prod" || s === "production")) return "Production";
  if (segments.some((s) => s === "staging" || s === "stage")) return "Staging";
  return "Test";
}

function mapPipelineStatus(
  stateName?: string,
  resultName?: string,
): GitPlatformPipelineRun["status"] {
  const state = (stateName ?? "").toUpperCase();
  const result = (resultName ?? "").toUpperCase();
  if (state === "PENDING" || state === "BUILDING") return "queued";
  if (state === "IN_PROGRESS") return "running";
  if (state === "COMPLETED") {
    if (result === "SUCCESSFUL") return "success";
    if (result === "FAILED" || result === "ERROR" || result === "EXPIRED") return "failed";
    if (result === "STOPPED") return "cancelled";
    return "unknown";
  }
  if (state === "PAUSED" || state === "HALTED") return "queued";
  return "unknown";
}

/** A step's states are a pipeline's, with two of its own: ready to start, and never run. */
function mapStepStatus(stateName?: string, resultName?: string): GitPlatformPipelineRun["status"] {
  if (stateName?.toUpperCase() === "READY") return "queued";
  if (resultName?.toUpperCase() === "NOT_RUN") return "skipped";
  return mapPipelineStatus(stateName, resultName);
}

function toPipelineRun(
  remote: GitPlatformRemote,
  raw: z.infer<typeof PipelineSchema>,
): GitPlatformPipelineRun {
  return {
    id: raw.build_number,
    status: mapPipelineStatus(raw.state?.name, raw.state?.result?.name),
    url: `${repoWebUrl(remote)}/pipelines/results/${raw.build_number}`,
    ...(raw.target?.ref_name !== undefined ? { ref: raw.target.ref_name } : {}),
    ...(raw.target?.commit?.hash !== undefined ? { sha: raw.target.commit.hash } : {}),
    ...(raw.created_on !== undefined ? { createdAt: raw.created_on } : {}),
    uuid: raw.uuid,
    ...(raw.variables !== undefined ? { variableNames: raw.variables.map(({ key }) => key) } : {}),
  };
}

/** Stable numeric hash for Bitbucket runner UUIDs where `GitPlatformRunnerInfo.id` is numeric. */
function runnerNumericId(uuid: string): number {
  let acc = 0;
  for (let i = 0; i < uuid.length; i++) {
    acc = (acc * 31 + uuid.charCodeAt(i)) >>> 0;
  }
  return acc || 1;
}

/**
 * Typed Bitbucket Cloud REST API 2.0 client implementing {@link GitPlatformClient} (Feature 062).
 *
 * Uses Bearer authentication with a Bitbucket Cloud Repository Access Token (`ATCTT…`).
 * Legacy App Passwords and user API tokens are not used in v1.
 */
export class BitbucketClient implements GitPlatformClient {
  readonly #authHeader: string;
  readonly #remote: GitPlatformRemote | undefined;
  readonly #fetch: FetchLike;
  readonly #redactor: ProviderRedactor;
  readonly #userAgent: string;
  readonly #runnerUuids = new Map<number, string>();

  constructor(options: BitbucketClientOptions) {
    this.#fetch = options.fetch;
    this.#remote = options.remote;
    this.#redactor = options.redactor ?? new Redactor();
    this.#redactor.addLiteral(options.token, "bitbucket-token");
    this.#userAgent = `opscrew/${options.version ?? "0.1.0"}`;
    this.#authHeader = `Bearer ${options.token}`;
  }

  #assertCloudHost(remote: GitPlatformRemote): void {
    if (remote.host.toLowerCase() !== BITBUCKET_CLOUD_HOST) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Bitbucket adapter only supports Bitbucket Cloud (${BITBUCKET_CLOUD_HOST}), not ${remote.host}.`,
        {
          hint: "Bitbucket Data Center does not include native Pipelines. Point origin to bitbucket.org or use a supported Git host.",
        },
      );
    }
  }

  async #request(
    method: string,
    pathOrUrl: string,
    what: string,
    options: { body?: unknown; ok?: readonly number[]; refusedHint?: string } = {},
  ): Promise<{ status: number; json: unknown }> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${BITBUCKET_API_BASE}${pathOrUrl}`;
    const headers: Record<string, string> = {
      Authorization: this.#authHeader,
      Accept: "application/json",
      "User-Agent": this.#userAgent,
    };
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      const detail = this.#redactor.redact(error instanceof Error ? error.message : String(error));
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not reach Bitbucket Cloud to ${what}: ${detail}.`,
        { hint: "Check your network connection and try again." },
      );
    }
    const text = await response.text();
    let json: unknown;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    if (response.ok || (options.ok?.includes(response.status) ?? false)) {
      return { status: response.status, json };
    }
    const rawDetail =
      typeof json === "object" && json !== null && "error" in json
        ? String(
            (json as { error?: { message?: unknown } }).error?.message ?? `HTTP ${response.status}`,
          )
        : `HTTP ${response.status}`;
    const detail = this.#redactor.redact(rawDetail);
    if (response.status === 401 || response.status === 403) {
      throw tokenRefused(response.status, `Bitbucket refused to ${what}: ${detail}.`, {
        hint:
          (response.status === 403 ? options.refusedHint : undefined) ??
          "Check BITBUCKET_TOKEN (use a Bitbucket Repository Access Token with Bearer auth) and its scopes.",
      });
    }
    throw new OpsCrewError("PROVIDER_ERROR", `Bitbucket could not ${what}: ${detail}.`);
  }

  #parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
    const parsed = schema.safeParse(json);
    if (parsed.success) return parsed.data;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Bitbucket sent an unexpected response while trying to ${what}.`,
    );
  }

  async #listAll<T extends z.ZodTypeAny>(
    path: string,
    itemSchema: T,
    what: string,
    maxPages = 10,
  ): Promise<Array<z.infer<T>>> {
    const items: Array<z.infer<T>> = [];
    let nextUrl: string | undefined = path;
    for (let page = 0; page < maxPages && nextUrl !== undefined; page++) {
      const { status, json } = await this.#request("GET", nextUrl, what, { ok: [404] });
      if (status === 404) return items;
      const parsed = this.#parse(pagedSchema(itemSchema), json, what);
      items.push(...parsed.values);
      if (parsed.next !== undefined && !parsed.next.startsWith(`${BITBUCKET_API_BASE}/`)) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Bitbucket sent an unexpected response while trying to ${what}: its next page isn't at Bitbucket's API.`,
          { hint: "Run the command again in a few minutes." },
        );
      }
      nextUrl = parsed.next;
    }
    return items;
  }

  async whoAmI(): Promise<string> {
    const { status, json } = await this.#request("GET", "/user", "check your Bitbucket token", {
      ok: [403],
    });
    if (status === 403 && this.#remote !== undefined) {
      // Repository/project access tokens cannot read /2.0/user; verify directly against the repo.
      const repo = await this.getRepo(this.#remote);
      return `repo-token:${repo.fullPath}`;
    }
    if (status === 403) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        "Bitbucket refused to check your Bitbucket token: HTTP 403.",
        {
          hint: "Check BITBUCKET_TOKEN scopes (or run inside a repository with a Bitbucket origin so a repository access token can be verified against it).",
        },
      );
    }
    const user = this.#parse(UserSchema, json, "check your Bitbucket token");
    const identity = user.username || user.nickname || user.display_name;
    if (!identity) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Bitbucket sent an unexpected user profile without a username.",
      );
    }
    return identity;
  }

  async getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo> {
    this.#assertCloudHost(remote);
    const what = `read ${remote.fullPath}`;
    const { json } = await this.#request("GET", repoPath(remote), what);
    const repo = this.#parse(RepoSchema, json, what);
    // An answer that doesn't say is not taken as private: secrets and own runners rely on it.
    const isPrivate = repo.is_private === true;
    return {
      id: repo.uuid,
      fullPath: repo.full_name,
      defaultBranch: repo.mainbranch?.name ?? "main",
      private: isPrivate,
      visibility: isPrivate ? "private" : "public",
      webUrl: repo.links?.html?.href ?? repoWebUrl(remote),
    };
  }

  async findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined> {
    this.#assertCloudHost(remote);
    const what = "look for an open pull request";
    const pulls = await this.#listAll(
      `${repoPath(remote)}/pullrequests?state=OPEN&pagelen=50`,
      PullRequestSchema,
      what,
      5,
    );
    const match = pulls.find(
      (pr) =>
        pr.source?.branch?.name === head &&
        (base === undefined || pr.destination?.branch?.name === base),
    );
    if (!match) return undefined;
    return {
      number: match.id,
      url: match.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${match.id}`,
      title: match.title,
      head: match.source?.branch?.name ?? head,
      base: match.destination?.branch?.name ?? base ?? "",
      ...(match.description !== undefined ? { body: match.description ?? "" } : {}),
    };
  }

  async createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    this.#assertCloudHost(remote);
    const what = "open a pull request";
    const { json } = await this.#request("POST", `${repoPath(remote)}/pullrequests`, what, {
      body: {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.head } },
        destination: { branch: { name: input.base } },
      },
    });
    const pr = this.#parse(PullRequestSchema, json, what);
    return {
      number: pr.id,
      url: pr.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${pr.id}`,
      title: pr.title,
      head: pr.source?.branch?.name ?? input.head,
      base: pr.destination?.branch?.name ?? input.base,
    };
  }

  async updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest> {
    this.#assertCloudHost(remote);
    const what = `update pull request #${number}`;
    const { json } = await this.#request(
      "PUT",
      `${repoPath(remote)}/pullrequests/${number}`,
      what,
      {
        body: { title: input.title, description: input.body },
      },
    );
    const pr = this.#parse(PullRequestSchema, json, what);
    return {
      number: pr.id,
      url: pr.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${pr.id}`,
      title: pr.title,
      head: pr.source?.branch?.name ?? "",
      base: pr.destination?.branch?.name ?? "",
    };
  }

  async environmentCapability(
    remote: GitPlatformRemote,
  ): Promise<GitPlatformEnvironmentCapability> {
    this.#assertCloudHost(remote);
    return {
      available: true,
      protectedAvailable: false,
      reason:
        "Deployment environment branch and user restrictions require Bitbucket Cloud Premium; secured deployment environment variables work on all Bitbucket Cloud plans.",
    };
  }

  #assertOpsCrewEnvironment(name: string): void {
    if (!name.startsWith(BITBUCKET_ENVIRONMENT_PREFIX)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Refusing to use Bitbucket deployment environment "${name}": OpsCrew only manages its own environments named "${BITBUCKET_ENVIRONMENT_PREFIX}<env>" so it never adopts or modifies a user-created environment.`,
        {
          hint: `Use an OpsCrew-owned environment name such as "${BITBUCKET_ENVIRONMENT_PREFIX}production".`,
        },
      );
    }
  }

  async #findEnvironment(
    remote: GitPlatformRemote,
    name: string,
  ): Promise<z.infer<typeof EnvironmentSchema> | undefined> {
    this.#assertOpsCrewEnvironment(name);
    const envs = await this.#listAll(
      `${repoPath(remote)}/environments`,
      EnvironmentSchema,
      `list deployment environments`,
    );
    const exact = envs.find((env) => env.name === name);
    if (exact !== undefined) return exact;
    const caseClash = envs.find((env) => env.name.toLowerCase() === name.toLowerCase());
    if (caseClash !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Bitbucket already has a deployment environment named "${caseClash.name}" that OpsCrew did not create (case differs from "${name}"). Refusing to adopt it.`,
        {
          hint: `Rename or remove "${caseClash.name}" in Bitbucket Repository settings > Deployments, then re-run.`,
        },
      );
    }
    return undefined;
  }

  async ensureEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    this.#assertCloudHost(remote);
    const existing = await this.#findEnvironment(remote, name);
    if (existing) return;
    await this.#request(
      "POST",
      `${repoPath(remote)}/environments`,
      `create deployment environment ${name}`,
      {
        body: {
          name,
          environment_type: { name: environmentTypeName(name) },
        },
      },
    );
  }

  async deleteEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    this.#assertCloudHost(remote);
    const existing = await this.#findEnvironment(remote, name);
    if (!existing) return;
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/environments/${encodeURIComponent(existing.uuid)}`,
      `delete deployment environment ${name}`,
      { ok: [404] },
    );
  }

  async #variablesBasePath(
    remote: GitPlatformRemote,
    environment?: string,
  ): Promise<string | undefined> {
    if (environment === undefined) {
      return `${repoPath(remote)}/pipelines_config/variables/`;
    }
    const env = await this.#findEnvironment(remote, environment);
    if (!env) return undefined;
    return `${repoPath(remote)}/deployments_config/environments/${encodeURIComponent(env.uuid)}/variables`;
  }

  async setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    options?: GitPlatformSecretOptions,
  ): Promise<void> {
    this.#assertCloudHost(remote);
    this.#redactor.addLiteral(value, `secret:${name}`);
    if (options?.environment !== undefined) {
      await this.ensureEnvironment(remote, options.environment);
    }
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Bitbucket deployment environment "${options?.environment}" was not found after creation.`,
      );
    }
    const existing = (await this.#listAll(base, VariableSchema, `list pipeline variables`)).find(
      (v) => v.key === name,
    );
    const payload = { key: name, value, secured: true };
    if (existing) {
      const normalizedBase = base.replace(/\/+$/, "");
      await this.#request(
        "PUT",
        `${normalizedBase}/${encodeURIComponent(existing.uuid)}`,
        `update secured variable ${name}`,
        { body: payload },
      );
    } else {
      await this.#request("POST", base, `create secured variable ${name}`, { body: payload });
    }
  }

  async secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<boolean> {
    this.#assertCloudHost(remote);
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) return false;
    const vars = await this.#listAll(base, VariableSchema, `check pipeline variable ${name}`);
    return vars.some((v) => v.key === name);
  }

  async deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void> {
    this.#assertCloudHost(remote);
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) return;
    const existing = (
      await this.#listAll(base, VariableSchema, `find pipeline variable ${name}`)
    ).find((v) => v.key === name);
    if (!existing) return;
    const normalizedBase = base.replace(/\/+$/, "");
    await this.#request(
      "DELETE",
      `${normalizedBase}/${encodeURIComponent(existing.uuid)}`,
      `delete pipeline variable ${name}`,
      { ok: [404] },
    );
  }

  /** Lists Bitbucket repository access / deploy keys (`/deploy-keys`). */
  async listDeployKeys(remote: GitPlatformRemote): Promise<BitbucketDeployKey[]> {
    this.#assertCloudHost(remote);
    const keys = await this.#listAll(
      `${repoPath(remote)}/deploy-keys`,
      DeployKeySchema,
      "list deploy keys",
    );
    return keys.map((k) => ({ id: k.id, label: k.label ?? "", key: k.key }));
  }

  /** Adds a read-only SSH access / deploy key to the Bitbucket repository. */
  async addDeployKey(
    remote: GitPlatformRemote,
    publicKey: string,
    label: string,
  ): Promise<BitbucketDeployKey> {
    this.#assertCloudHost(remote);
    const what = `add deploy key "${label}"`;
    const { json } = await this.#request("POST", `${repoPath(remote)}/deploy-keys`, what, {
      body: { key: publicKey.trim(), label },
    });
    const created = this.#parse(DeployKeySchema, json, what);
    return { id: created.id, label: created.label ?? label, key: created.key };
  }

  /** Removes a Bitbucket repository deploy key by its numeric ID. */
  async deleteDeployKey(remote: GitPlatformRemote, id: number): Promise<void> {
    this.#assertCloudHost(remote);
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/deploy-keys/${id}`,
      `delete deploy key ${id}`,
      {
        ok: [404],
      },
    );
  }

  async triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined> {
    this.#assertCloudHost(remote);
    const what = `start a pipeline on ${input.ref}`;
    const customPattern = input.inputs?.pipeline?.trim();
    const variables = Object.entries(input.inputs ?? {})
      .filter(([key]) => key !== "pipeline")
      .map(([key, value]) => ({ key, value, secured: false }));
    const body = {
      target: {
        type: "pipeline_ref_target",
        ref_type: "branch",
        ref_name: input.ref,
        ...(customPattern ? { selector: { type: "custom", pattern: customPattern } } : {}),
      },
      ...(variables.length > 0 ? { variables } : {}),
    };
    const { json } = await this.#request("POST", `${repoPath(remote)}/pipelines`, what, {
      body,
      refusedHint: START_SCOPES_HINT,
    });
    return toPipelineRun(remote, this.#parse(PipelineSchema, json, what));
  }

  async listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]> {
    this.#assertCloudHost(remote);
    const limit = Math.min(Math.max(options?.limit ?? 5, 1), 100);
    const what = "list pipelines";
    const { json } = await this.#request(
      "GET",
      `${repoPath(remote)}/pipelines/?sort=-created_on&pagelen=${limit}`,
      what,
    );
    const parsed = this.#parse(pagedSchema(PipelineSchema), json, what);
    const runs = parsed.values.map((p) => toPipelineRun(remote, p));
    return options?.ref ? runs.filter((r) => r.ref === options.ref) : runs;
  }

  async getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun> {
    this.#assertCloudHost(remote);
    const what = `read pipeline #${runId}`;
    const { json } = await this.#request("GET", `${repoPath(remote)}/pipelines/${runId}`, what);
    return toPipelineRun(remote, this.#parse(PipelineSchema, json, what));
  }

  /**
   * The pipeline's steps
   * (https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pipelines/#api-repositories-workspace-repo-slug-pipelines-pipeline-uuid-steps-get).
   */
  async listPipelineJobs(
    remote: GitPlatformRemote,
    runId: number,
  ): Promise<GitPlatformPipelineJob[]> {
    const { uuid = "" } = await this.getPipelineRun(remote, runId);
    const steps = await this.#listAll(
      `${repoPath(remote)}/pipelines/${encodeURIComponent(uuid)}/steps`,
      StepSchema,
      `read the steps of pipeline #${runId}`,
    );
    return steps.map(({ name = "", state }) => ({
      name,
      status: mapStepStatus(state?.name, state?.result?.name),
    }));
  }

  async retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void> {
    this.#assertCloudHost(remote);
    const what = `read pipeline #${runId}`;
    const { json } = await this.#request("GET", `${repoPath(remote)}/pipelines/${runId}`, what);
    const raw = this.#parse(PipelineSchema, json, what);
    const refName = raw.target?.ref_name;
    if (!refName) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Bitbucket pipeline #${runId} has no branch reference to re-run.`,
      );
    }
    const selector = raw.target?.selector;
    if (selector?.type === "custom" && selector.pattern === "rollback") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Bitbucket pipeline #${runId} was a custom rollback run, and Bitbucket's API does not expose its original runtime variables. Refusing to trigger a normal branch deploy instead.`,
        {
          hint: "Run `opscrew rollback` again to start a fresh rollback with the target image digest.",
        },
      );
    }
    const target = {
      type: raw.target?.type ?? "pipeline_ref_target",
      ref_type: raw.target?.ref_type ?? "branch",
      ref_name: refName,
      ...(selector?.type && selector.pattern
        ? { selector: { type: selector.type, pattern: selector.pattern } }
        : {}),
    };
    await this.#request("POST", `${repoPath(remote)}/pipelines`, `retry pipeline #${runId}`, {
      body: { target },
      refusedHint: START_SCOPES_HINT,
    });
  }

  async listRunners(remote: GitPlatformRemote): Promise<GitPlatformRunnerInfo[]> {
    this.#assertCloudHost(remote);
    const runners = await this.#listAll(
      `${repoPath(remote)}/pipelines-config/runners`,
      RunnerSchema,
      "list self-hosted runners",
    );
    return runners.map((r) => {
      const id = runnerNumericId(r.uuid);
      this.#runnerUuids.set(id, r.uuid);
      const status = (r.state?.status ?? "").toUpperCase();
      return {
        id,
        name: r.name,
        online: status === "ONLINE" || status === "IN_USE",
        busy: status === "IN_USE",
        labels: r.labels ?? [],
      };
    });
  }

  async createRunnerToken(
    remote: GitPlatformRemote,
    options?: { description?: string; labels?: readonly string[] },
  ): Promise<GitPlatformRunnerToken> {
    this.#assertCloudHost(remote);
    const what = "create a Bitbucket self-hosted runner";
    const labels = [...new Set(["self.hosted", "linux", ...(options?.labels ?? [])])];
    const { json } = await this.#request(
      "POST",
      `${repoPath(remote)}/pipelines-config/runners`,
      what,
      {
        body: {
          name: options?.description ?? `opscrew-${remote.repo}`,
          labels,
        },
      },
    );
    const created = this.#parse(RunnerSchema, json, what);
    const id = runnerNumericId(created.uuid);
    this.#runnerUuids.set(id, created.uuid);
    const clientSecret = created.oauth_client?.secret ?? "";
    const clientId = created.oauth_client?.id ?? "";
    if (!clientSecret) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Bitbucket created the runner but did not return its OAuth client secret.",
      );
    }
    this.#redactor.addLiteral(clientSecret, "bitbucket-runner-secret");
    const token = clientId ? `${clientId}:${clientSecret}` : clientSecret;
    this.#redactor.addLiteral(token, "bitbucket-runner-token");
    return { token, runnerId: id };
  }

  async deleteRunner(remote: GitPlatformRemote, id: number): Promise<void> {
    this.#assertCloudHost(remote);
    let uuid = this.#runnerUuids.get(id);
    if (!uuid) {
      await this.listRunners(remote);
      uuid = this.#runnerUuids.get(id);
    }
    if (!uuid) return;
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/pipelines-config/runners/${encodeURIComponent(uuid)}`,
      `delete runner ${uuid}`,
      { ok: [404] },
    );
    this.#runnerUuids.delete(id);
  }
}
