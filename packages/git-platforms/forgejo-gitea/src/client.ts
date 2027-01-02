import type {
  FetchLike,
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformDeployKey,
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
import { ensureReadKey, OpsCrewError, Redactor, tokenRefused } from "@opscrew/core";
import { z } from "zod";
import { type ForgeFlavor, normalizeForgeHost } from "./remote";

export interface ForgejoGiteaClientOptions {
  flavor: ForgeFlavor;
  token: string;
  host: string;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
}

const UserSchema = z.object({ login: z.string().min(1) });
const RepoSchema = z.object({
  id: z.number(),
  full_name: z.string().min(1),
  default_branch: z.string().min(1),
  private: z.boolean(),
  html_url: z.string().min(1),
  ssh_url: z.string().optional(),
  empty: z.boolean().optional(),
});
const PullSchema = z.object({
  number: z.number(),
  html_url: z.string().min(1),
  title: z.string(),
  head: z.object({ ref: z.string().optional(), label: z.string().optional() }).optional(),
  base: z.object({ ref: z.string().optional() }).optional(),
});
const SecretItemSchema = z.object({ name: z.string() });
/** An Actions variable: its value is in `data`. */
const VariableItemSchema = z.object({ data: z.string() });
const RegistrationTokenSchema = z.object({ token: z.string().min(1) });
const RegisteredRunnerSchema = z.object({
  id: z.number(),
  uuid: z.string().min(1),
  token: z.string().min(1),
});
const VersionSchema = z.object({ version: z.string().min(1) });
/** Both hosts' default largest page. */
const PAGE = 50;
const RunnerLabelSchema = z.union([z.string(), z.object({ name: z.string() })]);
const RunnerSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string().optional(),
  busy: z.boolean().optional(),
  labels: z.array(RunnerLabelSchema).optional(),
});
const RunnersResponseSchema = z.union([
  z.array(RunnerSchema),
  z.object({ runners: z.array(RunnerSchema).optional() }),
]);
/** `DeployKey`, the same in https://code.forgejo.org/swagger.v1.json and Gitea's v1_json.tmpl. */
const DeployKeySchema = z.object({
  id: z.number(),
  title: z.string(),
  key: z.string(),
  read_only: z.boolean(),
});
const RunItemSchema = z.object({
  id: z.number(),
  status: z.string().optional(),
  conclusion: z.string().optional(),
  html_url: z.string().optional(),
  url: z.string().optional(),
  prettyref: z.string().optional(),
  head_branch: z.string().optional(),
  commit_sha: z.string().optional(),
  head_sha: z.string().optional(),
  created: z.string().optional(),
  created_at: z.string().optional(),
  workflow_id: z.string().optional(),
  path: z.string().optional(),
  index_in_repo: z.number().optional(),
  run_number: z.number().optional(),
});
const RunsListSchema = z.object({
  workflow_runs: z.array(RunItemSchema).optional(),
});
const RunJobSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string().optional(),
  conclusion: z.string().nullish(),
});
const RunJobsSchema = z.union([
  z.array(RunJobSchema),
  z.object({ jobs: z.array(RunJobSchema).nullish() }),
]);
const DispatchRunSchema = z.object({
  id: z.number().optional(),
  run_id: z.number().optional(),
  // Gitea's (`RunDetails` in its API).
  workflow_run_id: z.number().optional(),
  run_number: z.number().optional(),
  html_url: z.string().optional(),
});

function normalizeRunStatus(
  status?: string,
  conclusion?: string,
): GitPlatformPipelineRun["status"] {
  const value = (conclusion || status || "").toLowerCase();
  if (value === "success" || value === "completed") return "success";
  if (value === "failure" || value === "failed" || value === "timed_out") return "failed";
  if (value === "cancelled" || value === "canceled") return "cancelled";
  if (value === "skipped") return "skipped";
  if (value === "running" || value === "in_progress") return "running";
  if (value === "waiting" || value === "queued" || value === "pending" || value === "blocked") {
    return "queued";
  }
  return "unknown";
}

function repoBase(remote: GitPlatformRemote): string {
  return `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;
}

function toRepoInfo(repo: z.infer<typeof RepoSchema>): GitPlatformRepoInfo {
  return {
    id: repo.id,
    fullPath: repo.full_name,
    defaultBranch: repo.default_branch,
    private: repo.private,
    visibility: repo.private ? "private" : "public",
    webUrl: repo.html_url,
    ...(repo.ssh_url ? { sshUrl: repo.ssh_url } : {}),
  };
}

function toDeployKey(key: z.infer<typeof DeployKeySchema>): GitPlatformDeployKey {
  return { id: key.id, title: key.title, key: key.key, readOnly: key.read_only };
}

function repoWebUrl(remote: GitPlatformRemote): string {
  return `https://${remote.host}/${remote.fullPath}`;
}

function workflowFileName(workflowFile: string): string {
  const trimmed = workflowFile.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Shared typed REST v1 client for Forgejo and Gitea (Feature 043).
 *
 * Parameterized by `flavor: "forgejo" | "gitea"` for the three verified protocol divergences:
 * 1. Forgejo registers a runner through its API and returns the runner's id, UUID and token; Gitea
 *    returns a registration token the runner registers itself with.
 * 2. Workflow dispatch requests run metadata via JSON body `return_run_info: true` on Forgejo
 *    vs query `?return_run_details=true` on Gitea.
 * 3. Workflow run listing filters by `ref` on Forgejo vs `branch` on Gitea, and normalizes both
 *    `ActionRun` (`prettyref`/`commit_sha`/`created`) and `ActionWorkflowRun`
 *    (`head_branch`/`head_sha`/`created_at`/`conclusion`).
 */
export class ForgejoGiteaClient implements GitPlatformClient {
  readonly flavor: ForgeFlavor;
  private readonly host: string;
  private readonly apiBase: string;
  private readonly token: string;
  private readonly fetch: FetchLike;
  private readonly redactor: ProviderRedactor;
  private readonly userAgent: string;
  private readonly displayName: string;

  constructor(options: ForgejoGiteaClientOptions) {
    this.flavor = options.flavor;
    this.displayName = options.flavor === "forgejo" ? "Forgejo" : "Gitea";
    this.host =
      normalizeForgeHost(options.host) ??
      options.host
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .toLowerCase();
    this.apiBase = `https://${this.host}/api/v1`;
    this.token = options.token;
    this.fetch = options.fetch;
    this.redactor = options.redactor ?? new Redactor();
    this.redactor.addLiteral(options.token, `${options.flavor}-token`);
    this.userAgent = `opscrew/${options.version ?? "0.0.0"}`;
  }

  /**
   * Ensures a caller never sends a token configured for one Forgejo/Gitea host to a remote on
   * another host.
   */
  private assertHost(remote: GitPlatformRemote): void {
    const remoteHost = normalizeForgeHost(remote.host);
    if (remoteHost !== this.host) {
      const hostEnv = this.flavor === "forgejo" ? "FORGEJO_HOST" : "GITEA_HOST";
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${this.displayName} client is configured for ${this.host}, not ${remote.host}.`,
        {
          hint: `Set ${hostEnv}=${remote.host} (or cicd.host in opscrew/plan.yaml) so OpsCrew uses a token scoped to ${remote.host}.`,
        },
      );
    }
  }

  /** Parses an API payload with `schema.safeParse`, throwing a redacted `PROVIDER_ERROR` on failure. */
  private parsePayload<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
    const result = schema.safeParse(data);
    if (result.success) return result.data;
    const summary = result.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${path}${issue.message}`;
      })
      .join("; ");
    const safeSummary = this.redactor.redact(summary || "invalid response shape");
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${this.displayName} returned an unexpected ${what} response: ${safeSummary}`,
      {
        hint: `Check that https://${this.host} is a supported ${this.displayName} instance and try again.`,
      },
    );
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    allowStatus: readonly number[] = [],
  ): Promise<{ status: number; data: unknown }> {
    const url = `${this.apiBase}${path}`;
    const headers: Record<string, string> = {
      Authorization: `token ${this.token}`,
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await this.fetch(url, init);
    } catch (error) {
      const detail = this.redactor.redact(error instanceof Error ? error.message : String(error));
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not reach ${this.displayName} at ${this.host}: ${detail}`,
        { hint: `Check your network connection and that https://${this.host} is reachable.` },
      );
    }
    const text = await response.text();
    let data: unknown;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (response.ok || allowStatus.includes(response.status)) {
      return { status: response.status, data };
    }
    const apiMessage =
      typeof data === "object" && data !== null && "message" in data
        ? String((data as { message?: unknown }).message ?? "")
        : // Redacted before the cut, so a cut can never split a secret.
          this.redactor.redact(text).slice(0, 200);
    const safeMsg = this.redactor.redact(apiMessage || `HTTP ${response.status}`);
    if (response.status === 401 || response.status === 403) {
      throw tokenRefused(
        response.status,
        `${this.displayName} rejected the token (${response.status}): ${safeMsg}`,
        {
          hint: `Check ${this.flavor === "forgejo" ? "FORGEJO_TOKEN" : "GITEA_TOKEN"} permissions (repository write and package read/write) on ${this.host}.`,
        },
      );
    }
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${this.displayName} API ${method} ${path} failed (${response.status}): ${safeMsg}`,
    );
  }

  async whoAmI(): Promise<string> {
    const { data } = await this.request("GET", "/user");
    return this.parsePayload(UserSchema, data, "user").login;
  }

  async getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo> {
    this.assertHost(remote);
    const { data } = await this.request("GET", repoBase(remote));
    return toRepoInfo(this.parsePayload(RepoSchema, data, "repository"));
  }

  async createRepository(input: { owner?: string; name: string }): Promise<GitPlatformRepoInfo> {
    const { owner, name } = input;
    const label = owner === undefined ? name : `${owner}/${name}`;
    const { status, data } = await this.request(
      "POST",
      owner === undefined ? "/user/repos" : `/orgs/${encodeURIComponent(owner)}/repos`,
      { name, private: true, auto_init: false },
      [403, 404, 409],
    );
    if (status === 409) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${this.displayName} could not create the repository ${label}: that name is already taken.`,
        {
          hint: "If the repository already exists, give the token access to it; otherwise choose another name with --name. Then run the command again.",
        },
      );
    }
    if (status === 404) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${this.displayName} has no organisation ${owner ?? ""} that your token can see, so no repository was created.`,
        { hint: "Check --owner, then run the command again." },
      );
    }
    if (status === 403) {
      const scope = owner === undefined ? "write:user" : "write:organization";
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `${this.displayName} refused to create the repository ${label} (HTTP 403).`,
        {
          hint: `Give ${this.flavor === "forgejo" ? "FORGEJO_TOKEN" : "GITEA_TOKEN"} the scopes ${scope} and write:repository${owner === undefined ? "" : `, and check that you may create repositories in ${owner}`}. Then run the command again.`,
        },
      );
    }
    return toRepoInfo(this.parsePayload(RepoSchema, data, "repository"));
  }

  async repositoryIsEmpty(remote: GitPlatformRemote): Promise<boolean | undefined> {
    this.assertHost(remote);
    const { status, data } = await this.request("GET", repoBase(remote), undefined, [404]);
    // Without the field nothing says it is empty, so it counts as holding commits.
    return status === 404
      ? undefined
      : this.parsePayload(RepoSchema, data, "repository").empty === true;
  }

  async findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined> {
    this.assertHost(remote);
    const params = new URLSearchParams({ state: "open", limit: "50" });
    if (base) {
      params.set(this.flavor === "forgejo" ? "base" : "base_branch", base);
    }
    const { data } = await this.request("GET", `${repoBase(remote)}/pulls?${params.toString()}`);
    const list = this.parsePayload(z.array(PullSchema), data, "pull request list");
    const match = list.find((pr) => {
      const headRef = pr.head?.ref ?? pr.head?.label;
      const headOk = headRef === head || headRef === `${remote.owner}:${head}`;
      const baseOk = base === undefined || pr.base?.ref === base;
      return headOk && baseOk;
    });
    if (!match) return undefined;
    return {
      number: match.number,
      url: match.html_url,
      title: match.title,
      head: match.head?.ref ?? head,
      base: match.base?.ref ?? base ?? "",
    };
  }

  async createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    this.assertHost(remote);
    const { data } = await this.request("POST", `${repoBase(remote)}/pulls`, {
      title: input.title,
      body: input.body,
      head: input.head,
      base: input.base,
    });
    const pr = this.parsePayload(PullSchema, data, "pull request");
    return {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      head: pr.head?.ref ?? input.head,
      base: pr.base?.ref ?? input.base,
    };
  }

  async updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest> {
    this.assertHost(remote);
    const { data } = await this.request("PATCH", `${repoBase(remote)}/pulls/${number}`, {
      title: input.title,
      body: input.body,
    });
    const pr = this.parsePayload(PullSchema, data, "pull request");
    return {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      head: pr.head?.ref ?? "",
      base: pr.base?.ref ?? "",
    };
  }

  async environmentCapability(
    remote: GitPlatformRemote,
  ): Promise<GitPlatformEnvironmentCapability> {
    this.assertHost(remote);
    return {
      available: false,
      protectedAvailable: false,
      reason: `${this.displayName} does not support deployment environments; OpsCrew stores secrets at repository scope with per-environment prefixes.`,
    };
  }

  async ensureEnvironment(remote: GitPlatformRemote, _name: string): Promise<void> {
    this.assertHost(remote);
    // No-op: neither Forgejo nor Gitea has a deployment environments API.
  }

  async deleteEnvironment(remote: GitPlatformRemote, _name: string): Promise<void> {
    this.assertHost(remote);
    // No-op: neither Forgejo nor Gitea has a deployment environments API.
  }

  async setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    _options?: GitPlatformSecretOptions,
  ): Promise<void> {
    this.assertHost(remote);
    this.redactor.addLiteral(value, `secret:${name}`);
    await this.request("PUT", `${repoBase(remote)}/actions/secrets/${encodeURIComponent(name)}`, {
      data: value,
    });
  }

  async secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment"> & { sure?: boolean },
  ): Promise<boolean> {
    this.assertHost(remote);
    const target = name.toUpperCase();
    const seen = new Set<string>();
    for (let page = 1; page <= 10; page++) {
      const { status, data } = await this.request(
        "GET",
        `${repoBase(remote)}/actions/secrets?page=${page}&limit=50`,
        undefined,
        [404],
      );
      // Forgejo before 8.0 and Gitea before 1.22 store secrets but have no list of them.
      if (status === 404) {
        if (options?.sure !== true) return false;
        const first = this.flavor === "forgejo" ? "8.0" : "1.22";
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `This ${this.displayName} server doesn't list the secrets of ${remote.fullPath}. Most likely it is older than ${this.displayName} ${first}, or Actions are turned off for the repository.`,
          {
            hint: `Update the server to ${this.displayName} ${first} or later and check that Actions are on for the repository, then run the command again. Or give your own age key with \`--recipient <age1…>\`: no key is then stored on ${this.displayName}.`,
          },
        );
      }
      const list = this.parsePayload(z.array(SecretItemSchema), data, "secrets list");
      if (list.some((item) => item.name.toUpperCase() === target)) return true;
      // An instance may lower the page size, so only a page with nothing new is the last one.
      const before = seen.size;
      for (const item of list) seen.add(item.name);
      if (seen.size === before) return false;
    }
    if (options?.sure !== true) return false;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${remote.fullPath} has more secrets on ${this.displayName} than OpsCrew reads, so it can't tell whether ${name} is there.`,
      { hint: "Delete the secrets you no longer use, then run the command again." },
    );
  }

  /** `GET /repos/{owner}/{repo}/actions/variables/{name}`, on Forgejo and Gitea alike. */
  async readVariable(
    remote: GitPlatformRemote,
    name: string,
    _options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<string | undefined> {
    this.assertHost(remote);
    const { status, data } = await this.request(
      "GET",
      `${repoBase(remote)}/actions/variables/${encodeURIComponent(name)}`,
      undefined,
      [404],
    );
    if (status === 404) return undefined;
    return this.parsePayload(VariableItemSchema, data, `variable ${name}`).data;
  }

  async deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    _options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void> {
    this.assertHost(remote);
    await this.request(
      "DELETE",
      `${repoBase(remote)}/actions/secrets/${encodeURIComponent(name)}`,
      undefined,
      [404],
    );
  }

  private mapRun(
    remote: GitPlatformRemote,
    raw: z.infer<typeof RunItemSchema>,
  ): GitPlatformPipelineRun {
    const runUrl =
      raw.html_url ||
      raw.url ||
      `${repoWebUrl(remote)}/actions/runs/${raw.index_in_repo ?? raw.run_number ?? raw.id}`;
    return {
      id: raw.id,
      status: normalizeRunStatus(raw.status, raw.conclusion),
      url: runUrl,
      ...((raw.head_branch ?? raw.prettyref) ? { ref: raw.head_branch ?? raw.prettyref } : {}),
      ...((raw.head_sha ?? raw.commit_sha) ? { sha: raw.head_sha ?? raw.commit_sha } : {}),
      ...((raw.created_at ?? raw.created) ? { createdAt: raw.created_at ?? raw.created } : {}),
    };
  }

  async triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined> {
    this.assertHost(remote);
    if (!input.workflowFile?.trim()) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${this.displayName} workflowFile is required to dispatch a workflow run.`,
      );
    }
    const workflow = encodeURIComponent(workflowFileName(input.workflowFile));
    const isForgejo = this.flavor === "forgejo";
    const query = isForgejo ? "" : "?return_run_details=true";
    const body = isForgejo
      ? {
          ref: input.ref,
          ...(input.inputs ? { inputs: input.inputs } : {}),
          return_run_info: true,
        }
      : {
          ref: input.ref,
          ...(input.inputs ? { inputs: input.inputs } : {}),
        };
    const { status, data } = await this.request(
      "POST",
      `${repoBase(remote)}/actions/workflows/${workflow}/dispatches${query}`,
      body,
    );
    if (status === 204 || !data || typeof data !== "object") return undefined;
    const parsed = DispatchRunSchema.safeParse(data);
    if (!parsed.success) return undefined;
    const id = parsed.data.id ?? parsed.data.run_id ?? parsed.data.workflow_run_id;
    if (id === undefined) return undefined;
    return {
      id,
      status: "queued",
      url:
        parsed.data.html_url ??
        `${repoWebUrl(remote)}/actions/runs/${parsed.data.run_number ?? id}`,
      ref: input.ref,
    };
  }

  async listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]> {
    this.assertHost(remote);
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.ref) {
      params.set(this.flavor === "forgejo" ? "ref" : "branch", options.ref);
    }
    if (options?.workflowFile && this.flavor === "forgejo") {
      params.set("workflow_id", workflowFileName(options.workflowFile));
    }
    const qs = params.toString();
    const { status, data } = await this.request(
      "GET",
      `${repoBase(remote)}/actions/runs${qs ? `?${qs}` : ""}`,
      undefined,
      [404],
    );
    let rawRuns: z.infer<typeof RunItemSchema>[] = [];
    if (status === 404) {
      const fallback = await this.request(
        "GET",
        `${repoBase(remote)}/actions/tasks${options?.limit ? `?limit=${options.limit}` : ""}`,
      );
      rawRuns =
        this.parsePayload(RunsListSchema, fallback.data, "workflow runs").workflow_runs ?? [];
    } else {
      rawRuns = this.parsePayload(RunsListSchema, data, "workflow runs").workflow_runs ?? [];
    }
    const wantedWorkflow = options?.workflowFile
      ? workflowFileName(options.workflowFile)
      : undefined;
    const filtered = rawRuns.filter((run) => {
      if (wantedWorkflow) {
        // Gitea's `path` is `<file>@<ref>` (its services/convert, ToActionWorkflowRun).
        const wf = (run.workflow_id ?? run.path ?? "").replace(/@.*$/, "");
        if (wf && !wf.endsWith(wantedWorkflow)) return false;
      }
      if (options?.ref) {
        const runRef = run.head_branch ?? run.prettyref;
        if (runRef && runRef !== options.ref && runRef !== `refs/heads/${options.ref}`) {
          return false;
        }
      }
      return true;
    });
    return filtered.map((run) => this.mapRun(remote, run));
  }

  async getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun> {
    this.assertHost(remote);
    const { data } = await this.request("GET", `${repoBase(remote)}/actions/runs/${runId}`);
    return this.mapRun(remote, this.parsePayload(RunItemSchema, data, "workflow run"));
  }

  /**
   * `GET /repos/{owner}/{repo}/actions/runs/{run}/jobs`: in Forgejo since 16.0, which answers with a
   * list (https://codeberg.org/forgejo/forgejo/src/tag/v16.0.0/templates/swagger/v1_json.tmpl), and
   * in Gitea since 1.25, in pages
   * (https://github.com/go-gitea/gitea/blob/v1.25.0/templates/swagger/v1_json.tmpl). Before those,
   * the host answers 404.
   */
  async listPipelineJobs(
    remote: GitPlatformRemote,
    runId: number,
  ): Promise<GitPlatformPipelineJob[]> {
    this.assertHost(remote);
    const jobs = new Map<number, z.infer<typeof RunJobSchema>>();
    // Forgejo has no pages, so its second answer has nothing new.
    for (let page = 1; ; page += 1) {
      const { data } = await this.request(
        "GET",
        `${repoBase(remote)}/actions/runs/${runId}/jobs?page=${page}&limit=${PAGE}`,
      );
      const parsed = this.parsePayload(RunJobsSchema, data, "jobs of a workflow run");
      const before = jobs.size;
      for (const job of Array.isArray(parsed) ? parsed : (parsed.jobs ?? [])) jobs.set(job.id, job);
      if (jobs.size === before) break;
    }
    return [...jobs.values()].map(({ name, status, conclusion }) => ({
      name,
      status: normalizeRunStatus(status, conclusion ?? undefined),
    }));
  }

  async retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void> {
    this.assertHost(remote);
    await this.request("POST", `${repoBase(remote)}/actions/runs/${runId}/rerun`);
  }

  async hostVersion(remote: GitPlatformRemote): Promise<string> {
    this.assertHost(remote);
    const { data } = await this.request("GET", "/version");
    return this.parsePayload(VersionSchema, data, "version").version;
  }

  async listRunners(remote: GitPlatformRemote): Promise<GitPlatformRunnerInfo[]> {
    this.assertHost(remote);
    const items = new Map<number, z.infer<typeof RunnerSchema>>();
    // An instance may lower the page size, so only a page with nothing new is the last one.
    for (let page = 1; ; page += 1) {
      const { data } = await this.request(
        "GET",
        `${repoBase(remote)}/actions/runners?page=${page}&limit=${PAGE}`,
      );
      const parsed = this.parsePayload(RunnersResponseSchema, data, "runners list");
      const before = items.size;
      for (const runner of Array.isArray(parsed) ? parsed : (parsed.runners ?? [])) {
        items.set(runner.id, runner);
      }
      if (items.size === before) break;
    }
    return [...items.values()].map((r) => {
      const status = (r.status ?? "").toLowerCase();
      return {
        id: r.id,
        name: r.name,
        online: status === "idle" || status === "active" || status === "online",
        busy: r.busy ?? status === "active",
        labels: (r.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
      };
    });
  }

  async createRunnerToken(
    remote: GitPlatformRemote,
    options?: { description?: string; labels?: readonly string[] },
  ): Promise<GitPlatformRunnerToken> {
    this.assertHost(remote);
    if (this.flavor === "forgejo") {
      const { data } = await this.request("POST", `${repoBase(remote)}/actions/runners`, {
        name: options?.description ?? "opscrew",
        description: "Installed by OpsCrew",
      });
      const runner = this.parsePayload(RegisteredRunnerSchema, data, "new runner");
      this.redactor.addLiteral(runner.token, "forgejo-runner-token");
      return { token: runner.token, runnerId: runner.id, runnerUuid: runner.uuid };
    }
    const { data } = await this.request(
      "POST",
      `${repoBase(remote)}/actions/runners/registration-token`,
    );
    const { token } = this.parsePayload(RegistrationTokenSchema, data, "runner registration token");
    this.redactor.addLiteral(token, `${this.flavor}-runner-token`);
    return { token };
  }

  async deleteRunner(remote: GitPlatformRemote, id: number): Promise<void> {
    this.assertHost(remote);
    await this.request("DELETE", `${repoBase(remote)}/actions/runners/${id}`, undefined, [404]);
  }

  async deployKeys(remote: GitPlatformRemote): Promise<GitPlatformDeployKey[]> {
    this.assertHost(remote);
    const keys = new Map<number, GitPlatformDeployKey>();
    // An instance may lower the page size, so only a page with nothing new is the last one.
    for (let page = 1; ; page += 1) {
      const { data } = await this.request(
        "GET",
        `${repoBase(remote)}/keys?page=${page}&limit=${PAGE}`,
      );
      const before = keys.size;
      for (const key of this.parsePayload(z.array(DeployKeySchema), data, "deploy keys list")) {
        keys.set(key.id, toDeployKey(key));
      }
      if (keys.size === before) return [...keys.values()];
    }
  }

  async addReadKey(
    remote: GitPlatformRemote,
    input: { title: string; publicKey: string },
  ): Promise<GitPlatformDeployKey> {
    return ensureReadKey(input.publicKey, {
      platform: this.displayName,
      repository: remote.fullPath,
      list: () => this.deployKeys(remote),
      add: async () => {
        const { data } = await this.request("POST", `${repoBase(remote)}/keys`, {
          title: input.title,
          key: input.publicKey,
          read_only: true,
        });
        return toDeployKey(this.parsePayload(DeployKeySchema, data, "new deploy key"));
      },
      remove: (id) => this.removeDeployKey(remote, id),
    });
  }

  async removeDeployKey(remote: GitPlatformRemote, id: number): Promise<void> {
    this.assertHost(remote);
    await this.request("DELETE", `${repoBase(remote)}/keys/${id}`, undefined, [404]);
  }
}
