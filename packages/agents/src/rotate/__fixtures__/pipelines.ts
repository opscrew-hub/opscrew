import type {
  FetchLike,
  GitPlatformClient,
  GitPlatformPipelineJob,
  GitPlatformPipelineRun,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { GitPlatformSetup } from "../../provision/git-platform";

export const RUN_PAGE = "https://dev.azure.com/acme/Shop/_build/results?buildId=7";

/** A plan whose repository is on Azure DevOps, with its image in the user's registry. */
export const AZURE_CICD = {
  provider: "azure-pipelines",
  registry: "acr",
  registryHost: "acmeshop.azurecr.io",
  branch: "main",
  workflowPath: ".azure-pipelines/opscrew-deploy.yml",
} as DeployPlan["cicd"];

type Status = GitPlatformPipelineRun["status"];

/** A Git host's secrets and runs, as its client shows them: Azure DevOps's without an `id`. */
export class FakePipelines {
  constructor(
    private readonly id: Parameters<typeof gitPlatform>[0] = "azure-devops",
    /** Every change, in order. */
    readonly calls: string[] = [],
  ) {
    if (id === "azure-devops") {
      // A run that skipped a job is no success there.
      Object.assign(this, { listPipelineJobs: undefined, hostVersion: undefined });
      return;
    }
    if (id === "gitlab") {
      this.jobs = [
        { name: "deploy", status: "success" },
        { name: "rollback", status: "skipped" },
      ];
      Object.assign(this, { hostVersion: undefined });
    }
    if (id === "bitbucket") {
      this.jobs = [{ name: "Deploy (opscrew-production)", status: "success" }];
      Object.assign(this, { hostVersion: undefined });
    }
    // Only Azure DevOps has these two; Forgejo and Gitea keep no secret by environment.
    Object.assign(this, {
      restrictPipelineVariables: undefined,
      ensurePipeline: undefined,
      ...(id === "forgejo" || id === "gitea"
        ? { environmentCapability: async () => ({ available: false, protectedAvailable: false }) }
        : {}),
    });
  }

  readonly secrets = new Map<string, string>();
  /** What the host lists before a rotation starts a run. */
  listed: Status[] = ["success"];
  /** What each read of the started run says, the last one again and again; an error is thrown. */
  reads: (Status | Error)[] = ["queued", "running", "success"];
  /** The jobs of the run it started, where the host lists them; a good run skips some. */
  jobs: GitPlatformPipelineJob[] = [
    { name: "Build the image", status: "success" },
    { name: "Check where the image was built", status: "skipped" },
    { name: "Deploy to the server", status: "success" },
  ];
  /** The instance's version. */
  version = "16.0.1+gitea-1.22.0";
  /** The secrets whose next store fails, a name for each failure. */
  failing: string[] = [];
  /** Runs when the deploy starts: what the servers hold then. */
  onTrigger: () => Promise<void> = async () => {};

  /** Whether starting a deploy says which run it is. */
  named = true;

  get client(): GitPlatformClient {
    return this as unknown as GitPlatformClient;
  }

  setup(): GitPlatformSetup {
    if (this.id !== "azure-devops") {
      return {
        platform: gitPlatform(this.id),
        remote: { host: "git.example.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
        client: this.client,
        defaultBranch: "main",
        containerImage: "git.example.com/acme/shop",
      };
    }
    return {
      platform: gitPlatform("azure-devops"),
      remote: { host: "dev.azure.com", owner: "acme/Shop", repo: "web", fullPath: "acme/Shop/web" },
      client: this.client,
      defaultBranch: "main",
      containerImage: "acmeshop.azurecr.io/web",
    };
  }

  async getRepo() {
    return { fullPath: "acme/Shop/web", defaultBranch: "main", private: true };
  }
  async environmentCapability() {
    return { available: true, protectedAvailable: false };
  }
  async secretExists() {
    return true;
  }
  async findOpenChangeRequest() {
    return undefined;
  }
  async createChangeRequest(_remote: unknown, input: { title: string; body: string }) {
    this.calls.push(`change request ${input.title}`);
    return { number: 9, url: "https://dev.azure.com/acme/Shop/_git/web/pullrequest/9", ...input };
  }
  async restrictPipelineVariables() {
    this.calls.push("restrict");
  }
  async ensurePipeline(_remote: unknown, input: Record<string, string>) {
    this.calls.push(`pipeline ${input.workflowFile} ${input.environment} ${input.branch}`);
  }
  async setSecret(_remote: unknown, name: string, value: string, o: { environment?: string }) {
    const at = this.failing.indexOf(name);
    if (at >= 0) {
      this.failing.splice(at, 1);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${gitPlatform(this.id).displayName} answered 503.`,
      );
    }
    this.calls.push(`secret ${o.environment === undefined ? "" : `${o.environment}/`}${name}`);
    this.secrets.set(name, value);
  }
  private run(status: Status, id = 7): GitPlatformPipelineRun {
    return { id, status, url: id === 7 ? RUN_PAGE : `${RUN_PAGE}-${id}`, ref: "main" };
  }
  async listPipelineRuns() {
    return this.listed.map((status, i) => this.run(status, 90 - i));
  }
  async triggerPipeline(_remote: unknown, input: { ref: string; workflowFile?: string }) {
    this.calls.push(`run ${input.workflowFile} ${input.ref}`);
    await this.onTrigger();
    return this.named ? this.run("queued") : undefined;
  }
  async whoAmI() {
    return "dana";
  }
  async hostVersion() {
    return this.version;
  }
  async listPipelineJobs() {
    return this.jobs;
  }
  async getPipelineRun() {
    const read = this.reads.length > 1 ? this.reads.shift() : this.reads[0];
    if (read instanceof Error) throw read;
    return this.run(read as Status);
  }
}

/** A registry that asks for a token as Azure Container Registry and Docker Hub do. */
export class FakeRegistry {
  readonly asked: string[] = [];
  /** The login it takes: `user:token`. */
  login = "";
  /** What it answers to a push and to a pull. */
  push = 202;
  pull = 200;
  /** The token it hands out for a login. */
  session = "";
  challenge: string | undefined =
    'Bearer realm="https://auth.example.com/token",service="registry.example.com"';
  down = false;

  fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    this.asked.push(`${method} ${url.host}${url.pathname}${url.search}`);
    if (this.down) throw new TypeError("fetch failed");
    const basic = `Basic ${Buffer.from(this.login).toString("base64")}`;
    const reply = (status: number, headers: Record<string, string> = {}, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
    if (url.host === "auth.example.com") {
      return auth === basic ? reply(200, {}, { token: this.session }) : reply(401);
    }
    if (url.pathname === "/v2/") {
      return this.challenge === undefined
        ? reply(200)
        : reply(401, { "www-authenticate": this.challenge });
    }
    const wanted = this.challenge?.startsWith("Bearer") ? `Bearer ${this.session}` : basic;
    if (auth !== wanted) return reply(401);
    if (method === "POST") {
      return reply(this.push, { location: `${url.pathname}upload-1?state=x` });
    }
    return method === "DELETE" ? reply(204) : reply(this.pull);
  };
}
