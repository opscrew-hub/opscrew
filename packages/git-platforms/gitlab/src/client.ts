import type {
  FetchLike,
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformDeployKey,
  GitPlatformEnvironmentCapability,
  GitPlatformEnvironmentProbeOptions,
  GitPlatformPipelineJob,
  GitPlatformPipelineRun,
  GitPlatformRemote,
  GitPlatformRepoInfo,
  GitPlatformRunnerInfo,
  GitPlatformRunnerToken,
  GitPlatformSecretOptions,
  GitPlatformSetSecretResult,
  ProviderRedactor,
} from "@opscrew/contracts";
import { ensureReadKey, OpsCrewError, Redactor, tokenRefused } from "@opscrew/core";
import { z } from "zod";

const UserSchema = z.looseObject({ username: z.string().min(1) });
const ProjectSchema = z.looseObject({
  id: z.number(),
  path_with_namespace: z.string(),
  default_branch: z.string().nullable().optional(),
  visibility: z.enum(["public", "internal", "private"]).optional(),
  web_url: z.string(),
  ssh_url_to_repo: z.string().optional(),
  empty_repo: z.boolean().optional(),
});
const NamespaceSchema = z.looseObject({ id: z.number() });
const MergeRequestSchema = z.looseObject({
  iid: z.number(),
  web_url: z.string(),
  title: z.string(),
  source_branch: z.string(),
  target_branch: z.string(),
});
const EnvironmentSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
});
const BranchSchema = z.looseObject({
  protected: z.boolean(),
});
const PipelineSchema = z.looseObject({
  id: z.number(),
  status: z.string(),
  web_url: z.string(),
  ref: z.string().optional(),
  sha: z.string().optional(),
  created_at: z.string().optional(),
});
const RunnerSchema = z.looseObject({
  id: z.number(),
  description: z.string().nullable().optional(),
  online: z.boolean().optional(),
  status: z.string().optional(),
  job_execution_status: z.string().optional(),
  tag_list: z.array(z.string()).optional(),
});
const CreatedRunnerSchema = z.looseObject({
  id: z.number(),
  token: z.string().min(1),
});

const MAX_REDIRECTS = 5;

/** GitLab's largest page. */
const PAGE = 100;

/** GitLab's official masking rules (docs.gitlab.com/ee/ci/variables/#mask-a-cicd-variable). */
export function isGitLabMaskable(value: string): boolean {
  if (value.length < 8) return false;
  if (/[\r\n\s]/.test(value)) return false;
  return /^[A-Za-z0-9+/=:@.~_-]+$/.test(value);
}

const JobSchema = z.object({ name: z.string(), status: z.string() });
/** https://docs.gitlab.com/api/deploy_keys/ */
const DeployKeySchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  key: z.string(),
  can_push: z.boolean(),
});

function mapPipelineStatus(status: string): GitPlatformPipelineRun["status"] {
  switch (status) {
    case "created":
    case "waiting_for_resource":
    case "preparing":
    case "pending":
    case "manual":
    case "scheduled":
      return "queued";
    case "running":
    // Its jobs' scripts may still be at work until it is `canceled`.
    case "canceling":
      return "running";
    case "success":
      return "success";
    case "failed":
      return "failed";
    case "canceled":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      return "unknown";
  }
}

function toPipelineRun(p: z.infer<typeof PipelineSchema>): GitPlatformPipelineRun {
  return {
    id: p.id,
    status: mapPipelineStatus(p.status),
    url: p.web_url,
    ...(p.ref !== undefined ? { ref: p.ref } : {}),
    ...(p.sha !== undefined ? { sha: p.sha } : {}),
    ...(p.created_at !== undefined ? { createdAt: p.created_at } : {}),
  };
}

function toDeployKey(key: z.infer<typeof DeployKeySchema>): GitPlatformDeployKey {
  return { id: key.id, title: key.title, key: key.key, readOnly: !key.can_push };
}

function toRepoInfo(project: z.infer<typeof ProjectSchema>): GitPlatformRepoInfo {
  // Without one nothing says the project is private, so it doesn't count as such.
  const { visibility } = project;
  return {
    id: project.id,
    fullPath: project.path_with_namespace,
    defaultBranch: project.default_branch ?? "main",
    private: visibility !== undefined && visibility !== "public",
    ...(visibility === undefined ? {} : { visibility }),
    webUrl: project.web_url,
    ...(project.ssh_url_to_repo ? { sshUrl: project.ssh_url_to_repo } : {}),
  };
}

export interface GitLabClientOptions {
  token: string;
  host?: string;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
}

/** GitLab REST API v4 client implementing {@link GitPlatformClient}. */
export class GitLabClient implements GitPlatformClient {
  readonly #token: string;
  readonly #defaultHost: string;
  readonly #fetch: FetchLike;
  readonly #redactor: ProviderRedactor;
  readonly #userAgent: string;

  constructor(options: GitLabClientOptions) {
    this.#token = options.token;
    this.#defaultHost = (options.host ?? "gitlab.com")
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
    this.#fetch = options.fetch;
    this.#redactor = options.redactor ?? new Redactor();
    this.#redactor.addLiteral(options.token, "gitlab-token");
    this.#userAgent = `opscrew/${options.version ?? "0.1.0"}`;
  }

  #base(host?: string): string {
    return `https://${host ?? this.#defaultHost}/api/v4`;
  }

  #project(remote: GitPlatformRemote): string {
    return encodeURIComponent(remote.fullPath);
  }

  /**
   * Sends one request. `fetch` alone would follow a redirect to another host with GitLab's own
   * token header, so only a read's redirects within the same origin are followed.
   */
  async #send(url: string, init: RequestInit, what: string): Promise<Response> {
    let at = url;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const response = await this.#fetch(at, { ...init, redirect: "manual" });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status > 399 || location === null) return response;
      const next = URL.canParse(location, at) ? new URL(location, at) : undefined;
      if (init.method !== "GET" || next?.origin !== new URL(url).origin) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `GitLab could not ${what}: ${new URL(url).host} answered with a redirect${next === undefined ? "" : ` to ${next.host}`}, which OpsCrew doesn't follow.`,
          {
            hint: "If your GitLab or the project has moved, give your Git remote its new address (`git remote set-url`), then run the command again.",
          },
        );
      }
      at = next.href;
    }
    throw new OpsCrewError("PROVIDER_ERROR", `GitLab could not ${what}: too many redirects.`);
  }

  async #request(
    method: string,
    path: string,
    what: string,
    options: { host?: string; body?: unknown; ok?: readonly number[] } = {},
  ): Promise<{ status: number; json: unknown }> {
    if (options.host !== undefined && options.host !== this.#defaultHost) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The GitLab client is configured for ${this.#defaultHost}, not ${options.host}.`,
        { hint: `Set GITLAB_HOST=${options.host} and a token of that GitLab, then try again.` },
      );
    }
    const url = `${this.#base(options.host)}${path}`;
    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": this.#token,
      "User-Agent": this.#userAgent,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const response = await this.#send(url, init, what);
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
    const detail = this.#redactor.redact(
      typeof json === "object" && json !== null && "message" in json
        ? String((json as { message: unknown }).message)
        : `HTTP ${response.status}`,
    );
    if (response.status === 401 || response.status === 403) {
      throw tokenRefused(response.status, `GitLab refused to ${what}: ${detail}.`, {
        // A plan only reads: its hint must not ask for a token that may do more.
        hint:
          method === "GET"
            ? "Check GITLAB_TOKEN and your project role. `opscrew provision --plan-only` needs only the read_api scope and the Reporter role (Maintainer when the plan reads the project's runners). Everything else needs the api scope, or create_runner for self-hosted runners, and Maintainer or Owner."
            : "Check GITLAB_TOKEN (needs api scope, or create_runner for self-hosted runners) and your project role (Maintainer or Owner).",
      });
    }
    throw new OpsCrewError("PROVIDER_ERROR", `GitLab could not ${what}: ${detail}.`);
  }

  #parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
    const parsed = schema.safeParse(json);
    if (parsed.success) return parsed.data;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `GitLab sent an unexpected response while trying to ${what}.`,
    );
  }

  async whoAmI(): Promise<string> {
    const { json } = await this.#request("GET", "/user", "check your GitLab token");
    return this.#parse(UserSchema, json, "check your GitLab token").username;
  }

  async getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo> {
    const what = `read ${remote.fullPath}`;
    const { json } = await this.#request("GET", `/projects/${this.#project(remote)}`, what, {
      host: remote.host,
    });
    return toRepoInfo(this.#parse(ProjectSchema, json, what));
  }

  async createRepository(input: { owner?: string; name: string }): Promise<GitPlatformRepoInfo> {
    const { owner, name } = input;
    const what = `create the project ${owner === undefined ? name : `${owner}/${name}`}`;
    let namespace: { namespace_id?: number } = {};
    if (owner !== undefined) {
      const found = await this.#request("GET", `/namespaces/${encodeURIComponent(owner)}`, what, {
        ok: [404],
      });
      if (found.status === 404) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `GitLab has no group ${owner} that your token can see, so no project was created.`,
          { hint: "Check --owner: a group's full path, such as group/subgroup. Then try again." },
        );
      }
      namespace = { namespace_id: this.#parse(NamespaceSchema, found.json, what).id };
    }
    const { status, json } = await this.#request("POST", "/projects", what, {
      body: {
        name,
        path: name,
        ...namespace,
        visibility: "private",
        initialize_with_readme: false,
      },
      ok: [400, 403],
    });
    if (status === 400) {
      const reason = this.#redactor.redact(JSON.stringify(json));
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        reason.includes("has already been taken")
          ? `GitLab could not ${what}: that name is already taken.`
          : `GitLab could not ${what}: ${reason}.`,
        {
          hint: "If the project already exists, give the token access to it; otherwise choose another name with --name. Then run the command again.",
        },
      );
    }
    if (status === 403) {
      throw new OpsCrewError("CREDENTIALS_INVALID", `GitLab refused to ${what} (HTTP 403).`, {
        hint: `Give GITLAB_TOKEN the api scope, and check that you may create projects${owner === undefined ? "" : ` in ${owner}`}. Then run the command again.`,
      });
    }
    return toRepoInfo(this.#parse(ProjectSchema, json, what));
  }

  async repositoryIsEmpty(remote: GitPlatformRemote): Promise<boolean | undefined> {
    const what = `check whether ${remote.fullPath} is empty`;
    const { status, json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}`,
      what,
      { host: remote.host, ok: [404] },
    );
    // Without the field nothing says it is empty, so it counts as holding commits.
    return status === 404 ? undefined : this.#parse(ProjectSchema, json, what).empty_repo === true;
  }

  async findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined> {
    const what = "look for an open merge request";
    const query = new URLSearchParams({
      state: "opened",
      source_branch: head,
      per_page: "1",
      ...(base !== undefined ? { target_branch: base } : {}),
    });
    const { json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/merge_requests?${query}`,
      what,
      { host: remote.host },
    );
    const first = this.#parse(z.array(MergeRequestSchema), json, what)[0];
    if (!first) return undefined;
    return {
      number: first.iid,
      url: first.web_url,
      title: first.title,
      head: first.source_branch,
      base: first.target_branch,
    };
  }

  async createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    const what = "open a merge request";
    const { json } = await this.#request(
      "POST",
      `/projects/${this.#project(remote)}/merge_requests`,
      what,
      {
        host: remote.host,
        body: {
          title: input.title,
          description: input.body,
          source_branch: input.head,
          target_branch: input.base,
        },
      },
    );
    const mr = this.#parse(MergeRequestSchema, json, what);
    return {
      number: mr.iid,
      url: mr.web_url,
      title: mr.title,
      head: mr.source_branch,
      base: mr.target_branch,
    };
  }

  async updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest> {
    const what = `update merge request !${number}`;
    const { json } = await this.#request(
      "PUT",
      `/projects/${this.#project(remote)}/merge_requests/${number}`,
      what,
      {
        host: remote.host,
        body: { title: input.title, description: input.body },
      },
    );
    const mr = this.#parse(MergeRequestSchema, json, what);
    return {
      number: mr.iid,
      url: mr.web_url,
      title: mr.title,
      head: mr.source_branch,
      base: mr.target_branch,
    };
  }

  async environmentCapability(
    remote: GitPlatformRemote,
    options?: GitPlatformEnvironmentProbeOptions,
  ): Promise<GitPlatformEnvironmentCapability> {
    const project = this.#project(remote);
    const { status } = await this.#request(
      "GET",
      `/projects/${project}/protected_environments`,
      "check protected environments support",
      { host: remote.host, ok: [403, 404] },
    );
    let branchProtected: boolean | undefined;
    if (options?.branch !== undefined) {
      const encodedBranch = encodeURIComponent(options.branch);
      const branchRes = await this.#request(
        "GET",
        `/projects/${project}/repository/branches/${encodedBranch}`,
        `check whether branch ${options.branch} is protected`,
        { host: remote.host, ok: [404] },
      );
      if (branchRes.status === 200) {
        branchProtected = this.#parse(
          BranchSchema,
          branchRes.json,
          `read protection status of branch ${options.branch}`,
        ).protected;
      } else {
        const ruleRes = await this.#request(
          "GET",
          `/projects/${project}/protected_branches/${encodedBranch}`,
          `check protected branch rule for ${options.branch}`,
          { host: remote.host, ok: [404] },
        );
        branchProtected = ruleRes.status !== 404;
      }
    }
    const branchField = branchProtected === undefined ? {} : { branchProtected };
    if (status === 403 || status === 404) {
      return {
        available: true,
        protectedAvailable: false,
        ...branchField,
        reason:
          "Protected environments require GitLab Premium or Ultimate; project-level environment_scope CI/CD variables still work on GitLab Free.",
      };
    }
    return { available: true, protectedAvailable: true, ...branchField };
  }

  async ensureEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    const query = new URLSearchParams({ name });
    const { json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/environments?${query}`,
      `list environment ${name}`,
      { host: remote.host },
    );
    const existing = this.#parse(z.array(EnvironmentSchema), json, "list environments").find(
      (e) => e.name === name,
    );
    if (existing) return;
    await this.#request(
      "POST",
      `/projects/${this.#project(remote)}/environments`,
      `create environment ${name}`,
      { host: remote.host, body: { name } },
    );
  }

  async deleteEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    const query = new URLSearchParams({ name });
    const { json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/environments?${query}`,
      `find environment ${name}`,
      { host: remote.host },
    );
    const existing = this.#parse(z.array(EnvironmentSchema), json, "find environment").find(
      (e) => e.name === name,
    );
    if (!existing) return;
    await this.#request(
      "POST",
      `/projects/${this.#project(remote)}/environments/${existing.id}/stop`,
      `stop environment ${name}`,
      { host: remote.host, ok: [400, 404] },
    );
    await this.#request(
      "DELETE",
      `/projects/${this.#project(remote)}/environments/${existing.id}`,
      `delete environment ${name}`,
      { host: remote.host, ok: [404] },
    );
  }

  async setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    options?: GitPlatformSecretOptions,
  ): Promise<GitPlatformSetSecretResult> {
    const scope = options?.environment ?? "*";
    const asFile = /[\r\n]/.test(value);
    const storedValue = asFile && !value.endsWith("\n") ? `${value}\n` : value;
    this.#redactor.addLiteral(storedValue, `secret:${name}`);
    const masked = !asFile && isGitLabMaskable(storedValue);
    // GitLab 17.4+ (OpsCrew requires 17.11+) supports `masked_and_hidden: true` on creation so
    // single-line maskable secrets are both masked in job logs and permanently hidden in the UI.
    // On PUT, GitLab forbids changing a non-hidden variable to hidden (and preserves hidden status
    // on already-hidden variables), so only POST includes `masked_and_hidden`.
    const updatePayload = {
      key: name,
      value: storedValue,
      variable_type: asFile ? "file" : "env_var",
      protected: options?.protected ?? false,
      masked,
      raw: true,
      environment_scope: scope,
    };
    const createPayload = masked ? { ...updatePayload, masked_and_hidden: true } : updatePayload;
    const filter = new URLSearchParams({ "filter[environment_scope]": scope });
    const { status } = await this.#request(
      "PUT",
      `/projects/${this.#project(remote)}/variables/${encodeURIComponent(name)}?${filter}`,
      `update CI/CD variable ${name}`,
      { host: remote.host, body: updatePayload, ok: [404] },
    );
    if (status === 404) {
      await this.#request(
        "POST",
        `/projects/${this.#project(remote)}/variables`,
        `create CI/CD variable ${name}`,
        { host: remote.host, body: createPayload },
      );
    }
    return asFile ? {} : { masked };
  }

  async secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment"> & { sure?: boolean },
  ): Promise<boolean> {
    const what = `check CI/CD variable ${name}`;
    return (await this.#variable(remote, name, options, what)) !== undefined;
  }

  async readVariable(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<string | undefined> {
    const what = `read CI/CD variable ${name}`;
    const json = await this.#variable(remote, name, { ...options, sure: true }, what);
    if (json === undefined) return undefined;
    const { value } = this.#parse(z.object({ value: z.string().nullish() }), json, what);
    if (typeof value === "string") return value;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `GitLab hides the value of the CI/CD variable ${name}, so OpsCrew can't check it.`,
      { hint: `Delete ${name} there and add it again with visibility Visible: it is no secret.` },
    );
  }

  /** GitLab's answer about the variable `name`; `undefined` when it isn't there. */
  async #variable(
    remote: GitPlatformRemote,
    name: string,
    options: (Pick<GitPlatformSecretOptions, "environment"> & { sure?: boolean }) | undefined,
    what: string,
  ): Promise<unknown> {
    const scope = options?.environment ?? "*";
    const filter = new URLSearchParams({ "filter[environment_scope]": scope });
    const { status, json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/variables/${encodeURIComponent(name)}?${filter}`,
      what,
      { host: remote.host, ok: [404] },
    );
    if (status !== 404) return json ?? {};
    // "404 Project Not Found": this token can't see the project, so it says nothing of a variable.
    if (options?.sure === true && /project not found/i.test(JSON.stringify(json ?? ""))) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `GitLab could not ${what}: it found no project ${remote.fullPath} with this token.`,
        { hint: "Check GITLAB_TOKEN and that its user is a member of the project." },
      );
    }
    return undefined;
  }

  async deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void> {
    const scope = options?.environment ?? "*";
    const filter = new URLSearchParams({ "filter[environment_scope]": scope });
    await this.#request(
      "DELETE",
      `/projects/${this.#project(remote)}/variables/${encodeURIComponent(name)}?${filter}`,
      `delete CI/CD variable ${name}`,
      { host: remote.host, ok: [404] },
    );
  }

  /**
   * Sets the project's minimum role to use pipeline variables to no one
   * (`ci_pipeline_variables_minimum_override_role: no_one_allowed`, PUT /projects/:id:
   * https://docs.gitlab.com/api/projects/ and
   * https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables): a pipeline variable
   * overrides every other variable, GitLab's predefined ones too, and OpsCrew's pipelines take
   * inputs. Changing it needs the Maintainer role (Owner when it is `owner` or `no_one_allowed`).
   * GitLab 17.1 to 17.7 apply it only with `restrict_user_defined_variables` on, so both go in one
   * request, and a reply showing that flag off is refused (only Owners and admins see the flag).
   */
  async restrictPipelineVariables(remote: GitPlatformRemote): Promise<void> {
    const setting = "Settings > CI/CD > Variables > Minimum role to use pipeline variables";
    const { status, json } = await this.#request(
      "PUT",
      `/projects/${this.#project(remote)}`,
      "turn off pipeline variables",
      {
        host: remote.host,
        body: {
          restrict_user_defined_variables: true,
          ci_pipeline_variables_minimum_override_role: "no_one_allowed",
        },
        // GitLab answers 400 when the setting is locked to a role above the token's.
        ok: [400, 401, 403],
      },
    );
    if (status === 400 || status === 401 || status === 403) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `GitLab refused to set ${setting} to "No one allowed" on ${remote.fullPath}, so no new deploy secrets were stored: with pipeline variables, anyone who can start a pipeline could change what OpsCrew's deploy runs.`,
        {
          hint: `Use a GITLAB_TOKEN of a Maintainer of ${remote.fullPath} (an Owner when the setting is Owner or No one allowed), or set it to "No one allowed" yourself, then run \`opscrew provision\` again. Check the project's CI/CD variables for any an earlier run stored.`,
        },
      );
    }
    const reply = this.#parse(
      z.looseObject({
        ci_pipeline_variables_minimum_override_role: z.string().optional(),
        restrict_user_defined_variables: z.boolean().optional(),
      }),
      json,
      "turn off pipeline variables",
    );
    if (
      reply.ci_pipeline_variables_minimum_override_role !== "no_one_allowed" ||
      reply.restrict_user_defined_variables === false
    ) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `GitLab kept pipeline variables allowed on ${remote.fullPath}, so no new deploy secrets were stored. OpsCrew's pipelines need GitLab 17.11 or later.`,
        {
          hint: `Update GitLab, or set ${setting} to "No one allowed", then run \`opscrew provision\` again.`,
        },
      );
    }
  }

  async triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined> {
    const what = `start a pipeline on ${input.ref}`;
    // The pipeline's inputs (`.gitlab-ci.yml`'s spec:inputs, https://docs.gitlab.com/ci/inputs/),
    // never pipeline variables, which new GitLab.com projects refuse by default since GitLab 17.7
    // (https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables).
    const inputs = input.inputs ?? {};
    const { json } = await this.#request(
      "POST",
      `/projects/${this.#project(remote)}/pipeline`,
      what,
      {
        host: remote.host,
        body: { ref: input.ref, ...(Object.keys(inputs).length > 0 ? { inputs } : {}) },
      },
    );
    return toPipelineRun(this.#parse(PipelineSchema, json, what));
  }

  async listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]> {
    const what = "list pipelines";
    const query = new URLSearchParams({
      per_page: String(options?.limit ?? 5),
      ...(options?.ref !== undefined ? { ref: options.ref } : {}),
    });
    const { json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/pipelines?${query}`,
      what,
      { host: remote.host },
    );
    return this.#parse(z.array(PipelineSchema), json, what).map(toPipelineRun);
  }

  async getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun> {
    const what = `read pipeline #${runId}`;
    const { json } = await this.#request(
      "GET",
      `/projects/${this.#project(remote)}/pipelines/${runId}`,
      what,
      { host: remote.host },
    );
    return toPipelineRun(this.#parse(PipelineSchema, json, what));
  }

  /**
   * The jobs of a pipeline, the last try of each. GitLab calls a pipeline a success also when jobs of
   * it were skipped, wait for someone to start them, or may fail
   * (https://docs.gitlab.com/api/jobs/#list-all-jobs-by-pipeline).
   */
  async listPipelineJobs(
    remote: GitPlatformRemote,
    runId: number,
  ): Promise<GitPlatformPipelineJob[]> {
    const what = `read the jobs of pipeline #${runId}`;
    const jobs: z.infer<typeof JobSchema>[] = [];
    for (let page = 1; ; page += 1) {
      const { json } = await this.#request(
        "GET",
        `/projects/${this.#project(remote)}/pipelines/${runId}/jobs?per_page=${PAGE}&page=${page}`,
        what,
        { host: remote.host },
      );
      const found = this.#parse(z.array(JobSchema), json, what);
      jobs.push(...found);
      if (found.length < PAGE) break;
    }
    return jobs.map(({ name, status }) => ({
      name,
      // Nobody started it, and the pipeline doesn't wait for it.
      status: status === "manual" ? "skipped" : mapPipelineStatus(status),
    }));
  }

  async retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void> {
    await this.#request(
      "POST",
      `/projects/${this.#project(remote)}/pipelines/${runId}/retry`,
      `retry pipeline #${runId}`,
      { host: remote.host },
    );
  }

  async listRunners(remote: GitPlatformRemote): Promise<GitPlatformRunnerInfo[]> {
    const what = "list project runners";
    const runners: z.infer<typeof RunnerSchema>[] = [];
    for (let page = 1; ; page += 1) {
      const { json } = await this.#request(
        "GET",
        `/projects/${this.#project(remote)}/runners?type=project_type&per_page=${PAGE}&page=${page}`,
        what,
        { host: remote.host },
      );
      const found = this.#parse(z.array(RunnerSchema), json, what);
      runners.push(...found);
      if (found.length < PAGE) break;
    }
    return runners.map((runner) => ({
      id: runner.id,
      name: runner.description ?? `runner-${runner.id}`,
      online: runner.online === true || runner.status === "online",
      busy: runner.job_execution_status === "active",
      labels: runner.tag_list ?? [],
    }));
  }

  async createRunnerToken(
    remote: GitPlatformRemote,
    options?: { description?: string; labels?: readonly string[] },
  ): Promise<GitPlatformRunnerToken> {
    const repo = await this.getRepo(remote);
    const what = "create a GitLab project runner";
    const { json } = await this.#request("POST", "/user/runners", what, {
      host: remote.host,
      body: {
        runner_type: "project_type",
        project_id: repo.id,
        description: options?.description ?? `OpsCrew runner (${remote.fullPath})`,
        ...(options?.labels && options.labels.length > 0 ? { tag_list: [...options.labels] } : {}),
        run_untagged: false,
        locked: true,
        // Only a job of a protected branch or tag runs on it, never one of another branch.
        access_level: "ref_protected",
      },
    });
    const created = this.#parse(CreatedRunnerSchema, json, what);
    this.#redactor.addLiteral(created.token, "gitlab-runner-token");
    return { token: created.token, runnerId: created.id };
  }

  async deleteRunner(remote: GitPlatformRemote, id: number): Promise<void> {
    await this.#request("DELETE", `/runners/${id}`, `delete runner ${id}`, {
      host: remote.host,
      ok: [404],
    });
  }

  async deployKeys(remote: GitPlatformRemote): Promise<GitPlatformDeployKey[]> {
    const what = `list the deploy keys of ${remote.fullPath}`;
    const keys: GitPlatformDeployKey[] = [];
    for (let page = 1; ; page += 1) {
      const { json } = await this.#request(
        "GET",
        `/projects/${this.#project(remote)}/deploy_keys?per_page=${PAGE}&page=${page}`,
        what,
        { host: remote.host },
      );
      const found = this.#parse(z.array(DeployKeySchema), json, what);
      keys.push(...found.map(toDeployKey));
      if (found.length < PAGE) return keys;
    }
  }

  async addReadKey(
    remote: GitPlatformRemote,
    input: { title: string; publicKey: string },
  ): Promise<GitPlatformDeployKey> {
    return ensureReadKey(input.publicKey, {
      platform: "GitLab",
      repository: remote.fullPath,
      list: () => this.deployKeys(remote),
      add: async () => {
        const what = `add a deploy key to ${remote.fullPath}`;
        const { json } = await this.#request(
          "POST",
          `/projects/${this.#project(remote)}/deploy_keys`,
          what,
          {
            host: remote.host,
            body: { title: input.title, key: input.publicKey, can_push: false },
          },
        );
        return toDeployKey(this.#parse(DeployKeySchema, json, what));
      },
      remove: (id) => this.removeDeployKey(remote, id),
    });
  }

  async removeDeployKey(remote: GitPlatformRemote, id: number): Promise<void> {
    await this.#request(
      "DELETE",
      `/projects/${this.#project(remote)}/deploy_keys/${id}`,
      `remove the deploy key ${id} of ${remote.fullPath}`,
      { host: remote.host, ok: [404] },
    );
  }
}
