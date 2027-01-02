import type {
  ApplyOptions,
  ApplyResult,
  HostPlan,
  HostStep,
  RunnerFact,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { FakeHostServer } from "../../testing";

/**
 * The host adapter over a fake server that runs the `github-runner` step as the real one does: it
 * asks for the runner's token only then, keeps the runner installed, and reports a registration
 * GitHub kept after a removal when `keepsRegistration`.
 */
export class RunnerHost extends FakeHostServer {
  readonly tokens: string[] = [];
  keepsRegistration = false;

  override async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions) {
    const step = plan.steps.find((s: HostStep) => s.id === "github-runner" && s.state === "change");
    const removes = step?.params.remove === true;
    if (step !== undefined) {
      if (options.runnerToken === undefined) throw new Error("no runner token callback");
      this.tokens.push(await options.runnerToken(removes ? "remove" : "registration"));
    }
    const result: ApplyResult = await super.apply(remote, plan, options);
    if (step === undefined) return result;
    const app = String(step.params.app);
    const others = this.facts.runners.filter((runner) => runner.app !== app);
    const installed: RunnerFact = {
      app,
      registered: true,
      active: true,
      unitCurrent: true,
      version: String(step.params.version),
      label: String(step.params.label),
      repositoryUrl: String(step.params.repositoryUrl),
    };
    this.facts = { ...this.facts, runners: removes ? others : [...others, installed] };
    return removes && this.keepsRegistration ? { ...result, stillRegistered: [app] } : result;
  }
}
