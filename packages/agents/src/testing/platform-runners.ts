/**
 * A Git platform other than GitHub as the runner tests answer it (feature 102): the repository's
 * visibility, the host's version and the registrations, and what the `platform-runner` step does
 * with them on a fake server. Nothing reaches a network.
 */
import type { ApplyOptions, HostPlan, HostStep, RunnerFacts } from "@opscrew/connector-ssh-host";
import type { GitPlatformClient, GitPlatformRunnerInfo } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";

type RunnerFact = RunnerFacts["runners"][number];

/** A fake {@link GitPlatformClient} that records every runner call and secret's name. */
export class FakeGitPlatform {
  visibility: "public" | "private" | "internal" = "private";
  version = "99.0.0";
  branchProtected: boolean | undefined;
  runners: GitPlatformRunnerInfo[] = [];
  readonly calls: string[] = [];
  /** Every runner token handed out, in order. */
  readonly tokens: string[] = [];
  private nextId = 41;

  /** `upFront`: the platform registers a runner itself (GitLab, Forgejo), so its id is known. */
  constructor(readonly upFront = true) {}

  get client(): GitPlatformClient {
    return this as unknown as GitPlatformClient;
  }

  async getRepo(remote: { fullPath: string; host: string }) {
    return {
      id: 1,
      fullPath: remote.fullPath,
      defaultBranch: "main",
      private: this.visibility === "private",
      visibility: this.visibility,
      webUrl: `https://${remote.host}/${remote.fullPath}`,
    };
  }
  async hostVersion() {
    return this.version;
  }
  async environmentCapability() {
    return {
      available: true,
      protectedAvailable: false,
      ...(this.branchProtected === undefined ? {} : { branchProtected: this.branchProtected }),
    };
  }
  async listRunners() {
    return this.runners;
  }
  async createRunnerToken(
    remote: { fullPath: string },
    options: { description?: string; labels?: readonly string[] } = {},
  ) {
    const { description = "", labels = [] } = options;
    this.calls.push(`register ${remote.fullPath} ${description} ${labels.join(",")}`);
    const token = fakeSecret("hcloud-token", `platform-runner-${this.tokens.length}`);
    this.tokens.push(token);
    const id = this.nextId++;
    this.runners = [...this.runners, listedPlatformRunner(id, description, { labels })];
    return { token, ...(this.upFront ? { runnerId: id } : {}) };
  }
  async deleteRunner(remote: { fullPath: string }, id: number) {
    this.calls.push(`delete ${remote.fullPath} ${id}`);
    this.runners = this.runners.filter((runner) => runner.id !== id);
  }

  // What the rest of a provision asks the platform.
  async ensureEnvironment() {}
  async setSecret(_remote: unknown, name: string) {
    this.calls.push(`secret ${name}`);
  }
  async secretExists() {
    return false;
  }
  async deleteSecret() {}
  async findOpenChangeRequest() {
    return undefined;
  }
  async createChangeRequest(
    remote: { fullPath: string; host: string },
    input: { title: string; head: string; base: string },
  ) {
    return { number: 9, url: `https://${remote.host}/${remote.fullPath}/pulls/9`, ...input };
  }
  async triggerPipeline() {
    return undefined;
  }
}

/** A runner the platform lists; GitLab's list has no labels. */
export function listedPlatformRunner(
  id: number,
  name: string,
  o: Partial<GitPlatformRunnerInfo> = {},
): GitPlatformRunnerInfo {
  return { id, name, online: true, busy: false, labels: [], ...o };
}

/** The changing `platform-runner` steps of `plan`. */
const platformSteps = (plan: HostPlan): HostStep[] =>
  plan.steps.filter((step) => step.id === "platform-runner" && step.state === "change");

/** The server's `runners` after `plan`'s `platform-runner` steps, each with its platform call. */
export async function applyPlatformRunners(
  runners: readonly RunnerFact[],
  plan: HostPlan,
  options: ApplyOptions,
): Promise<RunnerFact[]> {
  let left = [...runners];
  for (const { params } of platformSteps(plan)) {
    const calls = options.platformRunner;
    if (calls === undefined) throw new Error("no platform runner calls");
    const app = String(params.app);
    const id = params.id === undefined ? {} : { id: Number(params.id) };
    if (params.remove === true) {
      await calls.remove({ app, ...id });
      left = left.filter((runner) => runner.app !== app);
      continue;
    }
    const made = await calls.register({
      app,
      name: String(params.name),
      label: String(params.label),
      ...id,
    });
    left = [
      ...left.filter((runner) => runner.app !== app),
      {
        app,
        platform: params.platform as NonNullable<RunnerFact["platform"]>,
        registered: true,
        active: true,
        unitCurrent: true,
        version: String(params.version),
        label: String(params.label),
        repositoryUrl: String(params.repositoryUrl),
        ...(made.id === undefined ? {} : { id: made.id }),
      },
    ];
  }
  return left;
}
