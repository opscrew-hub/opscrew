/**
 * Which server takes a push in a move of an app with `runner: server` (#774, T12210): GitHub gives
 * the deploy job to a runner with the label, so it is on one runner at most, whatever step stops.
 */
import type {
  ApplyOptions,
  ApplyResult,
  HostPlan,
  RunnerFact,
  RunnerFacts,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeCloudRunnerHost } from "../runners/__fixtures__/cloud-host";
import {
  cliAnswer,
  FakeHostServer,
  FakeRunnerGitHub,
  listedRunner,
  OLD_IPV4,
  preparedServerFacts,
} from "../testing";
import { NEW_IPV4, type PairOptions, pairHarness } from "./__fixtures__/pairs";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { moveRunnerLabel } from "./runner";
import { moveOf } from "./session";
import { moveSide } from "./sides";
import { deployStep, prepareStep } from "./steps";

const LABEL = "opscrew-shop-prod";
const nameOn = (host: string) => `${sha256Hex(host).slice(0, 8)}-shop-prod`;
const OLD_RUNNER = nameOn(OLD_IPV4);
const NEW_RUNNER = nameOn(NEW_IPV4);

/** GitHub with the runners: `servers` is who takes a push, after each change of the runners. */
class JobGitHub extends FakeRunnerGitHub {
  /** `old`, `new`, or `nobody` while a push waits; never more than one. */
  readonly servers: string[] = ["old"];
  override runners = [listedRunner(1, OLD_RUNNER, LABEL)];
  /** Thrown by a deletion. */
  refuses: Error | undefined;

  who(): string {
    const taking = this.runners.filter((runner) => runner.labels.includes(LABEL));
    expect(taking.length).toBeLessThanOrEqual(1);
    const name = taking[0]?.name;
    return name === undefined ? "nobody" : name === NEW_RUNNER ? "new" : "old";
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
    this.runners = [...this.runners, listedRunner(2, String(name), String(label))];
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
class OwnHost extends FakeHostServer {
  ageKey: string | undefined;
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
    return runners?.length === 1 && this.ageKey !== undefined
      ? { ...result, runnerAgeRecipients: { shop: this.ageKey } }
      : result;
  }
}

/** A server OpsCrew created, the same way. */
class CloudHost extends FakeCloudRunnerHost {
  constructor(readonly api: JobGitHub) {
    super();
    const apply = this.apply;
    this.apply = async (remote, plan, options) => {
      const result = await apply(remote, plan, options);
      this.api.applied(plan);
      return result;
    };
  }
  override inspect = async (): Promise<RunnerFacts> => this.facts;
}

type Kinds = ["hetzner", "own"] | ["own", "hetzner"];

/** A move of an app whose deploys run on its server, at step `created` unless said otherwise. */
async function runnerMove([from, to]: Kinds, options: PairOptions = {}) {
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
  return { ...h, api, own, cloud, to };
}
type RunnerMove = Awaited<ReturnType<typeof runnerMove>>;

/** The host plans applied on the new server. */
const applies = (h: RunnerMove) => (h.to === "own" ? h.own.applies : h.cloud.applies);
/** The whole deploy step of the new side. */
async function deployed(h: RunnerMove) {
  expect(await deployStep(h.session, {})).toBeUndefined();
}
const abort = (h: RunnerMove) =>
  abortRetarget(h.deps, { services: h.services, confirm: async () => true });
/** Whether the GitHub secrets were written for a side (the values alone may be the same). */
const secretsAsked = (h: RunnerMove) =>
  h.events.some((e) => e.type === "approval" && e.kind === "github-secrets");
const labelAsks = (h: RunnerMove) =>
  h.handler.requests.filter((request) => request.kind === "github-settings");

describe.skipIf(!findExecutable("git"))("the server's runner in a move (#774)", () => {
  for (const kinds of [
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as Kinds[]) {
    describe(`from ${kinds[0]} to ${kinds[1]}`, () => {
      let h: RunnerMove;
      beforeEach(async () => {
        h = await runnerMove(kinds);
      });

      it("the label comes off the old server's, then the new one is installed and takes the deploys", async () => {
        await deployed(h);
        expect(moveOf(h.session).step).toBe("deployed");
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
        expect(h.github.runs).toHaveLength(1);
        // The old server's runner stays there, idle, for an abort.
        expect(h.api.runners.map(({ name }) => name)).toEqual([OLD_RUNNER, NEW_RUNNER]);
        // One approval, which says who is meant and what a push does.
        expect(labelAsks(h)).toHaveLength(1);
        const [asked] = labelAsks(h);
        for (const part of [OLD_RUNNER, NEW_RUNNER, LABEL, "waits at GitHub", "24 hours"]) {
          expect(asked?.details).toContain(part);
        }
        for (const address of [OLD_IPV4, NEW_IPV4]) expect(asked?.details).not.toContain(address);
      });

      it("the app's marker is there before the runner, and the secrets change after it", async () => {
        const order: string[] = [];
        const note = h.api.note.bind(h.api);
        h.api.note = () => {
          note();
          const marked = h.events.some((e) => e.type === "remote" && e.op === "mark waiting");
          order.push(`${h.api.who()} ${marked} ${secretsAsked(h)}`);
        };
        await deployed(h);
        expect(order).toEqual(["nobody true false", "new true false"]);
      });

      it("a second run asks and changes nothing", async () => {
        await deployStep(h.session, {});
        const before = [labelAsks(h).length, applies(h).length, h.api.servers.length];
        await deployStep(h.session, {});
        expect([labelAsks(h).length, applies(h).length, h.api.servers.length]).toEqual(before);
      });

      it("a refused change of the label leaves the deploys on the old server", async () => {
        h.handler.answer = (request) => request.kind !== "github-settings";
        await expect(deployStep(h.session, {})).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.servers).toEqual(["old"]);
        expect(applies(h)).toEqual([]);
        expect(secretsAsked(h)).toBe(false);
      });

      it("a refused host plan leaves a push waiting, and says so; another run or an abort ends it", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        await expect(deployStep(h.session, {})).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.who()).toBe("nobody");
        expect(h.reporter.text()).toContain("a push waits at GitHub for up to 24 hours");
        h.handler.answer = () => true;
        await deployStep(h.session, {});
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
        expect(labelAsks(h)).toHaveLength(1);
      });

      it("an abort while no runner has it gives it back to the old server's", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        await expect(deployStep(h.session, {})).rejects.toThrow();
        h.handler.answer = () => true;
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(h.api.servers).toEqual(["old", "nobody", "old"]);
      });

      it("an abort after the new runner took the deploys: off it, back to the old, then it goes", async () => {
        await deployed(h);
        h.events.length = 0;
        // The secrets name the old side again before any runner changes: a push queued from then on
        // may wait, and deploys there with the right values.
        const note = h.api.note.bind(h.api);
        const secretsFirst: boolean[] = [];
        h.api.note = () => {
          note();
          secretsFirst.push(secretsAsked(h));
        };
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(secretsFirst.slice(0, 2)).toEqual([true, true]);
        expect(h.api.servers).toEqual(["old", "nobody", "new", "nobody", "old"]);
        // Its registration goes by its name: it has no label any more.
        expect(h.api.runners.map(({ name }) => name)).toEqual([OLD_RUNNER]);
      });

      it("an abort before the deploy step changes nothing at GitHub", async () => {
        expect(await abort(h)).toMatchObject({ step: "aborted" });
        expect(h.api.servers).toEqual(["old"]);
        expect(labelAsks(h)).toEqual([]);
      });

      it("an abort whose label change is refused changes no secret, and the next one ends it", async () => {
        await deployed(h);
        h.events.length = 0;
        h.handler.answer = (request) => request.kind !== "github-settings";
        await expect(abort(h)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.who()).toBe("new");
        expect(secretsAsked(h)).toBe(false);
        h.handler.answer = () => true;
        expect(await abort(h)).toMatchObject({ step: "aborted" });
        expect(h.api.who()).toBe("old");
      });

      it("an abort after a failed first deploy, stopped between the two label calls, goes on", async () => {
        h.github.conclusion = "failure";
        await expect(deployStep(h.session, {})).rejects.toThrow();
        expect(h.api.who()).toBe("new");
        const give = h.api.addRunnerLabel.bind(h.api);
        h.api.addRunnerLabel = async () => {
          throw new Error("GitHub is down");
        };
        await expect(abort(h)).rejects.toThrow("GitHub is down");
        expect(h.api.who()).toBe("nobody");
        h.api.addRunnerLabel = give;
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(h.api.servers).toEqual(["old", "nobody", "new", "nobody", "old"]);
      });

      it("a script stops at the host plan's hash with the label where it was", async () => {
        Object.assign(h.deps, { interactive: false });
        h.handler.answer = cliAnswer(() => h.cli);
        const stop = await deployStep(h.session, {});
        expect(stop?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(h.api.servers).toEqual(["old"]);
        h.cli.approve = stop?.pendingPlanHash ?? "";
        h.session.approve = h.cli.approve;
        await deployStep(h.session, {});
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
      });
    });
  }

  it("the own server's first host plan has no runner, so it can take no push yet", async () => {
    const h = await runnerMove(["hetzner", "own"], { step: "renamed" });
    expect(await prepareStep(h.session, {})).toBeUndefined();
    expect(moveOf(h.session).step).toBe("created");
    expect(h.api.servers).toEqual(["old"]);
    expect(h.own.applies.flatMap(({ plan }) => plan.steps.map(({ id }) => id))).not.toContain(
      "github-runner",
    );
  });

  it("finds the old runner whose name was made from a private address", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    const other = nameOn("10.0.0.2");
    h.api.runners = [listedRunner(1, other, LABEL)];
    await deployed(h);
    expect(labelAsks(h)[0]?.details).toContain(other);
    await abort(h);
    expect(h.api.runners).toMatchObject([{ name: other }]);
    expect(h.api.who()).toBe("old");
  });

  it("without the old runner at GitHub, an abort says what brings it back", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    h.api.runners = [];
    await deployed(h);
    expect(labelAsks(h)).toEqual([]);
    await abort(h);
    expect(h.api.who()).toBe("nobody");
    expect(h.reporter.text()).toContain("`opscrew provision` installs the runner again");
  });

  it("warns on an abort when a push may have waited for the new runner with its secrets", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    await deployed(h);
    h.api.runners = h.api.runners.map((runner) =>
      runner.name === NEW_RUNNER ? { ...runner, status: "offline" } : runner,
    );
    await abort(h);
    expect(h.reporter.text()).toContain("was queued with the secrets of");
  });

  it("the finish deletes the old runner's registration, or names it when GitHub refuses", async () => {
    for (const refuses of [undefined, new Error("GitHub said no")]) {
      const h = await runnerMove(["hetzner", "own"], { step: "switched", dns: "none" });
      h.hosts.host(NEW_IPV4).caddy = true;
      h.api.refuses = refuses;
      h.api.runners = [
        { ...listedRunner(1, OLD_RUNNER, LABEL), labels: ["self-hosted"] },
        listedRunner(2, NEW_RUNNER, LABEL),
      ];
      const result = await finishRetarget(h.deps, {
        services: h.services,
        confirm: async () => true,
      });
      expect(result).toMatchObject({ step: "finished" });
      expect(h.api.runners.some(({ name }) => name === OLD_RUNNER)).toBe(refuses !== undefined);
      expect(h.reporter.text().includes(`The self-hosted runner ${OLD_RUNNER}`)).toBe(
        refuses !== undefined,
      );
      expect(h.api.who()).toBe("new");
    }
  });

  it("stops once with the new runner's age key when the app's values are in an encrypted file", async () => {
    const h = await runnerMove(["hetzner", "own"], {
      environment: { runner: "server", encryptedEnvFile: "secrets/production.env" },
    });
    h.own.ageKey = `age1${"q".repeat(58)}`;
    const stop = await deployStep(h.session, {});
    expect(stop).toMatchObject({ step: "created", done: false });
    expect(stop?.next.join(" ")).toContain(h.own.ageKey);
    expect(stop?.next.join(" ")).toContain("sops updatekeys secrets/production.env");
    expect(h.github.runs).toEqual([]);
    // The next run finds the runner there and goes on.
    expect(await moveRunnerLabel(h.session, moveSide(h.session, "new"))).toBeUndefined();
  });

  it("with `runner: github` no runner is read, asked for or installed", async () => {
    const h = await runnerMove(["hetzner", "own"], { environment: { runner: "github" } });
    h.github.runsOn = undefined;
    await deployed(h);
    await abort(h);
    expect(h.api.calls).toEqual([]);
    expect(labelAsks(h)).toEqual([]);
  });
});
