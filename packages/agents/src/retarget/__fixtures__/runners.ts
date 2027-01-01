/**
 * A move of an app whose deploys run on its own server (`runner: server`, #774): GitHub with both
 * servers' runners, and the host adapters that register one there.
 */
import type {
  ApplyOptions,
  ApplyResult,
  HostPlan,
  RunnerFact,
  RunnerFacts,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { expect } from "vitest";
import { FakeCloudRunnerHost } from "../../runners/__fixtures__/cloud-host";
import {
  FakeHostServer,
  FakeRunnerGitHub,
  listedRunner,
  OLD_IPV4,
  preparedServerFacts,
} from "../../testing";
import { NEW_IPV4, type PairOptions, pairHarness } from "./pairs";

export const LABEL = "opscrew-shop-prod";
export const nameOn = (host: string) => `${sha256Hex(host).slice(0, 8)}-shop-prod`;
export const OLD_RUNNER = nameOn(OLD_IPV4);
export const NEW_RUNNER = nameOn(NEW_IPV4);

/** GitHub with the runners: `servers` is who takes a push, after each change of the runners. */
export class JobGitHub extends FakeRunnerGitHub {
  /** `old`, `new`, or `nobody` while a push waits; never more than one. */
  readonly servers: string[] = ["old"];
  override runners = [listedRunner(1, OLD_RUNNER, LABEL)];
  /** The new server's runner (default: of {@link pairHarness}'s). */
  newRunner = NEW_RUNNER;
  /** Thrown by a deletion. */
  refuses: Error | undefined;

  who(): string {
    const taking = this.runners.filter((runner) => runner.labels.includes(LABEL));
    expect(taking.length).toBeLessThanOrEqual(1);
    const name = taking[0]?.name;
    return name === undefined ? "nobody" : name === this.newRunner ? "new" : "old";
  }
  note(): void {
    if (this.servers.at(-1) !== this.who()) this.servers.push(this.who());
  }
  override async addRunnerLabel(owner: string, repo: string, id: number, label: string) {
    await super.addRunnerLabel(owner, repo, id, label);
    this.note();
  }
  override async removeRunnerLabel(owner: string, repo: string, id: number, label: string) {
    await super.removeRunnerLabel(owner, repo, id, label);
    this.note();
  }
  override async deleteRunner(owner: string, repo: string, id: number) {
    if (this.refuses !== undefined) throw this.refuses;
    await super.deleteRunner(owner, repo, id);
    this.note();
  }
  /** What a runner's step did: registered under its name, with the label, or gone. */
  applied(plan: HostPlan): RunnerFact[] | undefined {
    const step = plan.steps.find((s) => s.id === "github-runner" && s.state === "change");
    if (step === undefined) return undefined;
    const { name, label, app, version, repositoryUrl, remove } = step.params;
    if (remove === true) return [];
    // The server's own earlier registration is replaced.
    const others = this.runners.filter((runner) => runner.name !== name);
    this.runners = [...others, listedRunner(2, String(name), String(label))];
    this.note();
    return [
      {
        app: String(app),
        registered: true,
        active: true,
        unitCurrent: true,
        version: String(version),
        label: String(label),
        repositoryUrl: String(repositoryUrl),
      },
    ];
  }
}

/** The user's own server, whose host plan registers the runner at GitHub. */
export class OwnHost extends FakeHostServer {
  constructor(
    readonly api: JobGitHub,
    projectId: string,
  ) {
    super(preparedServerFacts(projectId));
  }
  override async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions) {
    const result: ApplyResult = await super.apply(remote, plan, options);
    const runners = this.api.applied(plan);
    if (runners !== undefined) this.facts = { ...this.facts, runners };
    return result;
  }
}

/** A server OpsCrew created, the same way. */
export class CloudHost extends FakeCloudRunnerHost {
  constructor(readonly api: JobGitHub) {
    super();
    const apply = this.apply;
    this.apply = async (remote, plan, options) => {
      const result = await apply(remote, plan, options);
      this.api.applied(plan);
      const keyed = plan.steps.some(({ id, state }) => id === "runner-sops" && state === "change");
      return keyed ? { ...result, applied: [...result.applied, "runner-sops"] } : result;
    };
  }
  override inspect = async (): Promise<RunnerFacts> => this.facts;
}

export type Kinds = ["hetzner", "own"] | ["own", "hetzner"];

/** A move of an app whose deploys run on its server, at step `created` unless said otherwise. */
export async function runnerMove([from, to]: Kinds, options: PairOptions = {}) {
  const h = await pairHarness(from, to, {
    step: "created",
    environment: { runner: "server" },
    ...options,
  });
  const api = new JobGitHub();
  const own = new OwnHost(api, h.paths.projectId);
  const cloud = new CloudHost(api);
  Object.assign(h.services, {
    own: { ...h.services.own, host: own },
    runnerHost: cloud,
    runnerGitHub: api,
  });
  h.session.services = h.services;
  h.github.runsOn = () => {
    const who = api.who();
    if (who === "nobody") throw new Error("the deploy waits: no runner has its label");
    return who === "new" ? NEW_IPV4 : OLD_IPV4;
  };
  /** The public age key of the new server's runner, as its `age.pub` has it. */
  const newKey: { age?: string } = {};
  const { remote } = h.services;
  if (remote === undefined) throw new Error("the harness has no shells");
  h.services.remote = (address, ...rest) => {
    const shell = remote(address, ...rest);
    if (address !== NEW_IPV4) return shell;
    const run: RemoteExec["run"] = async (command, runOptions) =>
      command.includes("/.sops/age.pub")
        ? { exitCode: 0, stdout: `runner.ageRecipient=${newKey.age ?? ""}\n`, stderr: "" }
        : shell.run(command, runOptions);
    return { ...shell, host: shell.host, run };
  };
  return { ...h, api, own, cloud, to, newKey };
}
export type RunnerMove = Awaited<ReturnType<typeof runnerMove>>;
