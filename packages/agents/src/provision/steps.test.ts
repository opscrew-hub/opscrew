import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { splitPlan } from "../network/__fixtures__/plans";
import { botPlan } from "../shares/__fixtures__/first-apps";
import { createTestPhaseDeps, FakeGitHub, ownPlan, provisioned, testPlan } from "../testing";
import { withServerSecrets } from "../testing/server-secrets";
import { requireDesignedPlacement } from "./servers";
import { deploymentRecord, mergeDeploysNote, pausedMergeNote, reportPausedMerge } from "./steps";

const PINNED = {
  reason: "rollback",
  since: "2026-10-11T11:00:00.000Z",
  image: `sha256:${"ab".repeat(32)}`,
  commit: "c".repeat(40),
} as const;

describe("pausedMergeNote", () => {
  it("says nothing unless a rollback pins the environment", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    expect(await pausedMergeNote(deps, plan, undefined)).toBeUndefined();
    expect(
      await pausedMergeNote(deps, plan, { reason: "move", since: PINNED.since }),
    ).toBeUndefined();
  });

  it("names --resume --deploy for an environment that follows its branch", async () => {
    const deps = await createTestPhaseDeps();
    expect(await pausedMergeNote(deps, testPlan(), PINNED)).toBe(
      "The deploys of shop/prod are paused since 2026-10-11T11:00:00.000Z: `opscrew rollback` pinned it to ccccccc (sha256:abababababab). The merged files deploy only after `opscrew rollback --resume --deploy`.",
    );
  });

  it("says the merged files deploy only once a credential rotation's window ends", async () => {
    const deps = await createTestPhaseDeps();
    const rotation = { reason: "rotation", since: PINNED.since, hash: "a".repeat(64) } as const;
    expect(await pausedMergeNote(deps, testPlan(), rotation)).toBe(
      "The deploys of shop/prod are paused since 2026-10-11T11:00:00.000Z for a credential rotation's window, begun on another computer: `opscrew rotate` with its services, or with `--undo`, ends it there. The merged files deploy only once it ends.",
    );
  });

  it("names opscrew promote after resuming, for a promoted environment", async () => {
    const deps = await createTestPhaseDeps();
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      environment: { deploySource: { from: "promote", source: "staging" } },
    });
    expect(await pausedMergeNote(deps, plan, PINNED)).toBe(
      "The deploys of shop/prod are paused since 2026-10-11T11:00:00.000Z: `opscrew rollback` pinned it to ccccccc (sha256:abababababab). The merged files deploy only after `opscrew rollback --resume`, then `opscrew promote --to prod`.",
    );
  });
});

describe("reportPausedMerge", () => {
  const github = (api: FakeGitHub) => ({ api, owner: "acme", repo: "shop", defaultBranch: "main" });

  it("reports the note for the pause", async () => {
    const deps = await createTestPhaseDeps();
    await reportPausedMerge(deps, github(new FakeGitHub()), testPlan(), { paused: PINNED });
    expect(deps.reporter.lines).toEqual([
      { level: "info", message: await pausedMergeNote(deps, testPlan(), PINNED) },
    ]);
  });

  it("reports nothing without one", async () => {
    const deps = await createTestPhaseDeps();
    await reportPausedMerge(deps, github(new FakeGitHub()), testPlan(), {});
    await reportPausedMerge(deps, github(new FakeGitHub()), testPlan(), { paused: "unknown" });
    expect(deps.reporter.lines).toEqual([]);
  });

  it("reads the pause itself after a run that pushed nothing, and only warns when it can't", async () => {
    const deps = await createTestPhaseDeps();
    const api = new FakeGitHub();
    api.variables.set("OPSCREW_DEPLOY_PAUSED", JSON.stringify({ "shop/prod": PINNED }));
    await reportPausedMerge(deps, github(api), testPlan(), {});
    expect(deps.reporter.text()).toContain("pinned it to ccccccc");

    const silent = await createTestPhaseDeps();
    api.getRepoVariable = async () => {
      throw new OpsCrewError("COMMAND_FAILED", "GitHub answered 502.");
    };
    await reportPausedMerge(silent, github(api), testPlan(), {});
    expect(silent.reporter.lines).toEqual([
      {
        level: "warn",
        message:
          'OpsCrew could not read whether the deploys are paused (GitHub answered 502), so it says "unless its deploys are paused".',
      },
    ]);
  });
});

describe("deploymentRecord's cost times (031 US4)", () => {
  const eur = (amount: number) => ({ amount, currency: "EUR" as const });
  const server = {
    item: "Server cx23 (nbg1)",
    provider: "hetzner",
    monthly: eur(5.49),
    billing: "hourly" as const,
    hourly: eur(0.0088),
  };
  const backups = {
    item: "Automated backups (20% of the server price)",
    provider: "hetzner",
    monthly: eur(1.1),
    billing: "hourly" as const,
    hourly: eur(0.00176),
  };
  const iac = { planHash: "a".repeat(64), applied: false };

  it("keeps a running item's since on a later run and starts a new one's (backups turned on)", async () => {
    const deps = await createTestPhaseDeps();
    const base = testPlan({ deployed: true });
    const since = "2026-10-01T09:00:00.000Z";
    const plan = {
      ...base,
      cost: { ...base.cost, monthly: eur(6.59), breakdown: [{ ...server, since }, backups] },
    };
    const recorded = deploymentRecord(deps, { plan, url: undefined, iac, approvals: [] })(false);
    expect(recorded.cost.breakdown).toEqual([
      { ...server, since },
      { ...backups, since: deps.clock.now().toISOString() },
    ]);
    expect(recorded.cost.oneTime).toBeUndefined();
  });

  it("starts nothing before the deployment's first apply", async () => {
    const deps = await createTestPhaseDeps();
    const base = testPlan();
    const plan = { ...base, cost: { ...base.cost, monthly: eur(5.49), breakdown: [server] } };
    const recorded = deploymentRecord(deps, { plan, url: undefined, iac, approvals: [] })(false);
    expect(recorded.cost.breakdown).toEqual([server]);
  });
});

describe("deploymentRecord's webPortsOpenTo (108)", () => {
  it("is what the last apply left the firewall at, whatever the plan asks now", async () => {
    const deps = await createTestPhaseDeps();
    const recorded = (plan: DeployPlan) =>
      deploymentRecord(deps, {
        plan,
        url: undefined,
        iac: { planHash: "a".repeat(64), applied: true },
        approvals: [],
      })(false).deployment;
    const bot = botPlan();
    expect(recorded(bot)).toMatchObject({ webPortsOpenTo: "any" });
    expect(recorded(provisioned(bot, "cloudflare"))).toMatchObject({
      webPortsOpenTo: "cloudflare",
    });
    // The deployment's record invents none: only an apply says it (`withAppliedWebPorts`).
    expect(recorded(testPlan({ deployed: true }))).not.toHaveProperty("webPortsOpenTo");
    // A server of the user's has no firewall of OpsCrew's at a provider.
    const own = { ...bot, target: ownPlan().target } as DeployPlan;
    expect(recorded(own)).not.toHaveProperty("webPortsOpenTo");
  });
});

describe("deploymentRecord's placement", () => {
  const applied = { planHash: "a".repeat(64), applied: true };

  it("records where each service runs at the deployment's first apply, so the run after it plans no move", async () => {
    const deps = await createTestPhaseDeps();
    const plan = splitPlan() as DeployPlan;
    const recorded = deploymentRecord(deps, { plan, url: undefined, iac: applied, approvals: [] })(
      false,
    );
    expect(recorded.deployment.placement).toEqual({ db: "data" });
    expect(() => requireDesignedPlacement(recorded, "opscrew provision")).not.toThrow();
  });

  it("keeps a deployed app's placement as it is on a later apply", async () => {
    const deps = await createTestPhaseDeps();
    const base = splitPlan() as DeployPlan;
    const plan = { ...base, deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" } };
    const recorded = deploymentRecord(deps, { plan, url: undefined, iac: applied, approvals: [] })(
      false,
    );
    expect(recorded.deployment.placement).toBeUndefined();
  });
});

describe("deploymentRecord after later steps changed the plan", () => {
  it("keeps their changes, and adds each approval once", async () => {
    const deps = await createTestPhaseDeps();
    const plan = splitPlan() as DeployPlan;
    const approvals = [
      { planHash: "b".repeat(64), approver: "you", at: "2026-10-12T08:00:00.000Z", kind: "host" },
    ];
    const record = deploymentRecord(deps, {
      plan,
      url: undefined,
      iac: { planHash: "a".repeat(64), applied: true },
      approvals,
    });
    const first = record(false);
    const changed = { ...first, dns: { ...first.dns, domain: "later.example.com" } };
    const again = record(true, changed);
    expect(again.dns.domain).toBe("later.example.com");
    expect(again.approvals).toEqual([...plan.approvals, ...approvals]);
    expect(again.deployment).toEqual(first.deployment);
  });
});

describe("mergeDeploysNote", () => {
  const plan = testPlan();
  const pr = "https://github.com/acme/shop/pull/7";
  const opened = { branch: "opscrew/deploy-setup", base: "main", published: true, pushed: true };
  const filter = ["**", "!opscrew/**", "opscrew/runtime/compose.yaml"];

  it("says merging deploys when the pull request changes a file the deploy reads", () => {
    const published = { ...opened, prUrl: pr, changed: ["opscrew/runtime/compose.yaml"] };
    expect(mergeDeploysNote(plan, published, true, { pushPaths: filter })).toBe(
      `Merging ${pr} deploys the app.`,
    );
    // Without the workflow's filter, or the pull request's files, every merge counts.
    expect(mergeDeploysNote(plan, published, true)).toBe(`Merging ${pr} deploys the app.`);
    const unknown = { ...opened, prUrl: pr };
    expect(mergeDeploysNote(plan, unknown, true, { pushPaths: filter })).toBe(
      `Merging ${pr} deploys the app.`,
    );
  });

  it("says a merge of only what the deploy doesn't read starts none, and how the change reaches the app", () => {
    const published = { ...opened, prUrl: pr, changed: ["opscrew/plan.yaml"] };
    expect(mergeDeploysNote(plan, published, true, { pushPaths: filter })).toBe(
      `Merging ${pr} records the change but starts no deploy, since it changes none of the files the deploy reads. The app gets it at the next deploy: run opscrew-deploy.yml on main in GitHub Actions, or wait for the next push.`,
    );
  });

  it("names where the secrets were stored again", () => {
    const nothing = { branch: "main", base: "main", published: false, pushed: false };
    expect(mergeDeploysNote(plan, nothing, true)).toContain(
      "OpsCrew stored the deploy secrets in GitHub Actions again.",
    );
    expect(mergeDeploysNote(withServerSecrets(ownPlan()), nothing, true)).toContain(
      "OpsCrew stored the deploy secrets on the app's own server again.",
    );
  });
});
