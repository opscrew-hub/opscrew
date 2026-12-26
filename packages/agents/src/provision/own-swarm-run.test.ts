import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { requireServerTarget } from "../addons/settings";
import { runAdvise } from "../advise/run";
import { runDestroy } from "../destroy/run";
import { runDrift } from "../drift/run";
import { environmentDeployed, listEnvironments } from "../environments/list";
import { requireMonitoringTarget } from "../monitoring/settings";
import { recordOwnSwarmPin } from "../own/swarm";
import { rollback } from "../rollback";
import { recordOwnServer } from "../shared";
import { componentStatusReport } from "../status/run";
import {
  createProject,
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  FakeGitHub,
  FakeSwarmManager,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  ScriptedApprovalHandler,
} from "../testing";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { requireServers } from "../vpn/servers";
import { runProvision } from "./run";

const WORKFLOW = ".github/workflows/opscrew-deploy.yml";
const DIGEST = `sha256:${"a".repeat(64)}`;
const COMMIT = "c".repeat(40);

/** The image {@link DIGEST}, as the deploy workflow's run on `branch` built, tagged and recorded it. */
function built(github: FakeGitHub, branch = "main") {
  const build = { runId: 42, commit: COMMIT, environment: "prod", branch };
  github.registry.build(DIGEST, build);
  github.registry.tags.set("opscrew-prod.next", DIGEST);
}

/** A repository on GitHub whose app `plan` runs on the user's own Swarm, and every approval asked. */
async function project(plan: DeployPlan = ownSwarmPlan()) {
  const created = await createProject(plan);
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: created.root,
    env: { ...process.env, OPSCREW_HOME: join(created.root, ".home-opscrew") },
    runner: projectRunner(`ssh-ed25519 ${ED25519}`),
    approvalHandler: handler,
  });
  await recordOwnServer(deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
    serve: "dns-only",
    hostKey: ED25519_FINGERPRINT,
    swarm: true,
  });
  const github = new FakeGitHub();
  const manager = new FakeSwarmManager();
  const services = { github, own: { remote: () => manager.remote } };
  return { ...created, deps, handler, github, manager, services };
}

describe("provision onto the user's own Swarm, from the repository to the stack (#619)", () => {
  it("first opens the workflow's pull request, then deploys the image it built", async () => {
    const s = await project();
    const first = await runProvision(s.deps, { services: s.services });
    expect(first).toMatchObject({ applied: false, stackApplied: false, published: true });
    expect(s.manager.inputs("swarm-deploy")).toEqual([]);
    expect(s.handler.requests.map(({ kind }) => kind)).toEqual([
      "repo-write",
      "git-push",
      "pull-request",
    ]);
    // GitHub gets the workflow and no way to reach the Swarm.
    expect([...s.github.secrets.keys()]).toEqual([]);
    const branch = first.branch ?? "";
    const changed = await s.git(s.root, "diff", "--name-only", "main", branch);
    expect(changed.split("\n")).toContain(WORKFLOW);
    expect(changed).not.toContain("compose");
    const body = s.github.pulls[0]?.body ?? "";
    expect(body).toContain("**Merging this pull request does not deploy the app; it builds the");
    expect(body).toContain("`opscrew provision`");
    expect(body).not.toContain(OWN_IPV4);
    expect(s.deps.reporter.text()).toContain("Nothing runs on your Swarm yet");

    // The user merges it, and the workflow builds and tags the image.
    await s.git(s.root, "checkout", "main");
    await s.git(s.root, "merge", branch);
    await s.git(s.root, "push", "origin", "main");
    built(s.github);
    s.handler.requests.length = 0;
    const second = await runProvision(s.deps, { services: s.services });
    expect(second).toMatchObject({ applied: true, stackApplied: true });
    const deploy = s.handler.requests.find(({ kind }) => kind === "host-apply");
    expect(deploy?.planHash).toBe(second.swarmPlanHash);
    expect(deploy?.details).toContain(`ghcr.io/acme/shop@${DIGEST}`);
    // Whose build it is, as the image's own record says.
    expect(deploy?.details).toContain(`built from commit ${COMMIT} on main`);
    expect(deploy?.details).toContain("https://github.com/acme/shop/actions/runs/42/attempts/1");
    const [stack] = s.manager.inputs("swarm-write-file");
    expect(stack).toContain(`image: ghcr.io/acme/shop@${DIGEST}`);
    expect(s.manager.inputs("swarm-deploy")).toHaveLength(1);
  });

  /** The app live on the Swarm, with its workflow on main. */
  async function live() {
    const s = await project();
    const { branch = "" } = await runProvision(s.deps, { services: s.services });
    await s.git(s.root, "checkout", "main");
    await s.git(s.root, "merge", branch);
    await s.git(s.root, "push", "origin", "main");
    built(s.github);
    const deployed = await runProvision(s.deps, { services: s.services });
    const plan = () => readArtifact("plan", s.deps.paths.files.plan);
    return { ...s, deployed, plan };
  }

  it("records the apply, so nothing takes the running app for one never deployed", async () => {
    const s = await live();
    const plan = await s.plan();
    expect(plan.deployment).toMatchObject({
      lastApplyAt: expect.any(String),
      lastPlanHash: s.deployed.swarmPlanHash,
    });
    expect(plan.approvals.map(({ planHash }) => planHash)).toContain(s.deployed.swarmPlanHash);
    expect(await environmentDeployed(s.deps.paths, plan)).toBe(true);
    expect(await listEnvironments(s.deps.paths)).toEqual([
      expect.objectContaining({ name: "prod", deployed: true }),
    ]);
    // A deploy of a new version proposes no change of the plan: its record goes with the next one.
    expect(s.github.pulls).toHaveLength(1);
    expect(s.deps.reporter.text()).toContain("Only the plan's records changed");
    // Read-only commands work on it now.
    const own = { remote: () => s.manager.remote };
    expect(await runDrift(s.deps, { services: { own } })).toMatchObject({ clean: true });
    const read = await componentStatusReport(s.deps, plan, { services: s.services });
    const status = read.lines.join("\n");
    expect(status).toContain(`Running: sha256:${"a".repeat(12)}`);
    expect(status).toContain("A push deploys nothing by itself");
  });

  it("counts an apply that was cut before its record as deployed", async () => {
    const s = await project();
    await recordOwnSwarmPin(s.deps.paths, {
      clusterId: "cluster-11111111111111111",
      dataNodeId: "a".repeat(25),
    });
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.lastApplyAt).toBeUndefined();
    expect(await environmentDeployed(s.deps.paths, plan)).toBe(true);
  });

  it("says how to go back to an earlier version, and leaves what needs Docker Compose alone", async () => {
    const s = await live();
    const refusal = async (run: Promise<unknown>) => (await run.catch((e) => e)) as OpsCrewError;
    const back = await refusal(rollback(s.deps, {}));
    expect(back).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(back.message).toContain("on your own Docker Swarm");
    expect(back.message).not.toContain("not provisioned");
    expect(back.hint).toContain("git revert <commit>");
    expect(back.hint).toContain("has built the image, then run `opscrew provision");
    const plan = await s.plan();
    for (const refuse of [
      () => requireServerTarget(plan, "beszel", "opscrew addon enable beszel"),
      () => requireMonitoringTarget(plan, "opscrew addon enable monitoring"),
      () => requireServers(plan),
    ]) {
      expect(refuse).toThrow(/on your own Docker Swarm/);
    }
    expect((await refusal(runAdvise(s.deps, plan))).message).toContain("on your own Docker Swarm");
  });

  it("deploys only an image the workflow built from the environment's branch", async () => {
    const s = await project();
    const refused = async () =>
      (await runProvision(s.deps, { services: s.services }).catch((e) => e)) as OpsCrewError;
    // Tagged by something else than the workflow: the image has no record of a build.
    s.github.registry.tags.set("opscrew-prod.next", DIGEST);
    const unknown = await refused();
    expect(unknown).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(unknown.message).toContain("carries no SLSA build provenance");
    expect(unknown.message).toContain("Nothing on your Docker Swarm was changed.");
    expect(unknown.hint).toContain("Run the deploy workflow on main in GitHub Actions");
    expect(unknown.hint).not.toContain("romote");
    built(s.github, "feature");
    const branch = await refused();
    expect(branch.message).toContain("built from the branch feature, not from main");
    expect(branch.message).not.toContain("promoted");
    expect(s.handler.requests).toEqual([]);
    expect(s.manager.calls).toEqual([]);
  });

  it("sees that Swarm went back to the version before, though every copy runs", async () => {
    const s = await live();
    const own = { remote: () => s.manager.remote };
    const plan = await s.plan();
    const stack = async () =>
      (await verifyOwnSwarmStack(s.deps, plan, { own })).find(({ id }) => id === "swarm-version");
    const drift = async () => {
      const { host } = await runDrift(s.deps, { services: { own } });
      return host?.differences.map(({ detail }) => detail).join("\n") ?? "";
    };
    expect(await stack()).toMatchObject({ status: "pass" });
    expect(await drift()).toBe("");
    const app = s.manager.services.get("app");
    if (app === undefined) throw new Error("no app service");
    const approved = app.image;
    app.image = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
    app.update = "rollback_completed";
    const back = await stack();
    expect(back).toMatchObject({ status: "fail" });
    expect(back?.message).toContain(
      "app runs sha256:bbbbbbbbbbbb, not the approved sha256:aaaaaaaaaaaa",
    );
    expect(back?.message).toContain("Swarm went back to the version before");
    expect(await drift()).toContain("app runs sha256:bbbbbbbbbbbb");
    // The right image, half-way: also not what was approved.
    app.image = approved;
    app.update = "paused";
    expect(await stack()).toMatchObject({ status: "fail" });
    expect(await drift()).toContain("stopped half-way");
    app.update = "updating";
    expect(await stack()).toMatchObject({ status: "warn" });
    app.update = "completed";
    expect(await stack()).toMatchObject({ status: "pass" });
  });

  it("doesn't say that nothing runs while the stack is there and only its image's tag is gone", async () => {
    const s = await live();
    s.github.registry.tags.delete("opscrew-prod.next");
    const before = s.deps.reporter.text().length;
    const again = await runProvision(s.deps, { services: s.services });
    expect(again).toMatchObject({ applied: false });
    const said = s.deps.reporter.text().slice(before);
    expect(said).not.toContain("Nothing runs on your Swarm yet");
    expect(said).toContain("Your Swarm goes on running the version it has");
  });

  it("says once that the scheduled check doesn't run there", async () => {
    const plan = ownSwarmPlan();
    const s = await project({
      ...plan,
      observability: { ...plan.observability, check: { enabled: true } },
    } as DeployPlan);
    await runProvision(s.deps, { services: s.services });
    const said = s.deps.reporter.text();
    expect(said.split("The scheduled check does NOT run")).toHaveLength(2);
    expect(said).toContain("on your own Docker Swarm yet");
  });

  it("records the destroy", async () => {
    const s = await live();
    const own = { remote: () => s.manager.remote };
    const { remaining } = await runDestroy(s.deps, { services: { own } });
    expect(remaining.join("\n")).toContain(`${WORKFLOW}: it goes on building an image`);
    const plan = await s.plan();
    expect(plan.deployment.destroyedAt).toBeDefined();
    expect(await environmentDeployed(s.deps.paths, plan)).toBe(false);
    // And the next provision deploys it again.
    await runProvision(s.deps, { services: s.services });
    expect((await s.plan()).deployment.destroyedAt).toBeUndefined();
  });

  it("stores only the values the image's build needs in GitHub", async () => {
    const plan = ownSwarmPlan();
    const s = await project({
      ...plan,
      app: {
        ...plan.app,
        env: [...plan.app.env, { name: "VITE_SITE_NAME", secret: false, source: "user" }],
      },
    } as DeployPlan);
    s.deps.env.OPSCREW_APP_ENV_FILE = "production.env";
    await writeFile(join(s.root, "production.env"), "VITE_SITE_NAME=Shop\n");
    const first = await runProvision(s.deps, { services: s.services });
    const stored = [...s.github.secrets.keys()].sort();
    expect(stored).toEqual(["OPSCREW_BUILD_ENV", "OPSCREW_BUILD_SECRETS"]);
    expect(s.github.secrets.get("OPSCREW_BUILD_ENV")).not.toContain("SESSION_SECRET");

    // A changed value alone changes no file, so nothing would build an image with it.
    await s.git(s.root, "checkout", "main");
    await s.git(s.root, "merge", first.branch ?? "");
    await s.git(s.root, "push", "origin", "main");
    built(s.github);
    await runProvision(s.deps, { services: s.services });
    await s.git(s.root, "checkout", "main");
    await writeFile(join(s.root, "production.env"), "VITE_SITE_NAME=New shop\n");
    const before = s.deps.reporter.text().length;
    await runProvision(s.deps, { services: s.services });
    expect(s.deps.reporter.text().slice(before)).toContain(
      "run opscrew-deploy.yml on main in GitHub Actions",
    );

    // And destroy names what stays in GitHub.
    const own = { remote: () => s.manager.remote };
    const { remaining } = await runDestroy(s.deps, { services: { own } });
    expect(remaining.join("\n")).toContain("OPSCREW_BUILD_ENV, OPSCREW_BUILD_SECRETS");
  });

  it("stops before anything changes when the manager can't pull the image", async () => {
    const s = await project();
    built(s.github);
    s.manager.access = "denied";
    const error = (await runProvision(s.deps, { services: s.services }).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error.hint).toContain("docker login ghcr.io");
    expect(s.handler.requests).toEqual([]);
    expect(s.github.pulls).toEqual([]);
    await expect(readFile(join(s.root, WORKFLOW), "utf8")).rejects.toThrow();
  });
});
