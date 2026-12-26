import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared";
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
import { runProvision } from "./run";

const WORKFLOW = ".github/workflows/opscrew-deploy.yml";
const DIGEST = `sha256:${"a".repeat(64)}`;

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
    s.github.registry.tags.set("opscrew-prod.next", DIGEST);
    s.handler.requests.length = 0;
    const second = await runProvision(s.deps, { services: s.services });
    expect(second).toMatchObject({ applied: true, stackApplied: true });
    const deploy = s.handler.requests.find(({ kind }) => kind === "host-apply");
    expect(deploy?.planHash).toBe(second.swarmPlanHash);
    expect(deploy?.details).toContain(`ghcr.io/acme/shop@${DIGEST}`);
    const [stack] = s.manager.inputs("swarm-write-file");
    expect(stack).toContain(`image: ghcr.io/acme/shop@${DIGEST}`);
    expect(s.manager.inputs("swarm-deploy")).toHaveLength(1);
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
    await runProvision(s.deps, { services: s.services });
    const stored = [...s.github.secrets.keys()].sort();
    expect(stored).toEqual(["OPSCREW_BUILD_ENV", "OPSCREW_BUILD_SECRETS"]);
    expect(s.github.secrets.get("OPSCREW_BUILD_ENV")).not.toContain("SESSION_SECRET");
  });

  it("stops before anything changes when the manager can't pull the image", async () => {
    const s = await project();
    s.github.registry.tags.set("opscrew-prod.next", DIGEST);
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
