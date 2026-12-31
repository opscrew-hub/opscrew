import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { requireServerTarget } from "../addons/settings";
import { runAdvise } from "../advise/run";
import { targetRefusal } from "../app-control/plan";
import { controlApp } from "../app-control/run";
import { plansOnly } from "../destroy/__fixtures__/plan-only";
import { runDestroy } from "../destroy/run";
import type { DestroyOptions, DestroyPreview } from "../destroy/types";
import { runDrift } from "../drift/run";
import { environmentDeployed, listEnvironments } from "../environments/list";
import { requireMonitoringTarget } from "../monitoring/settings";
import { readOwnSwarmPin, recordOwnSwarmPin } from "../own/swarm";
import { rollback } from "../rollback";
import { rotateDeviceLogin } from "../rotate/server";
import { recordOwnServer } from "../shared";
import { componentStatusReport } from "../status/run";
import {
  createProject,
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  FakeGitHub,
  FakeSwarmManager,
  type FakeSwarmService,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  ScriptedApprovalHandler,
} from "../testing";
import { verifyOwnSwarm, verifyOwnSwarmStack } from "../verify/own-swarm";
import { requireServers } from "../vpn/servers";
import { followingPlans } from "./more-plans";
import { provisionOwnSwarm } from "./own-swarm";
import { pendingPlans } from "./pending-plans";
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
async function project(
  plan: DeployPlan = ownSwarmPlan(),
  answer: (request: ApprovalRequest) => boolean = () => true,
) {
  const created = await createProject(plan);
  const handler = new ScriptedApprovalHandler(answer);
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
  const services = {
    github,
    own: { remote: () => manager.remote },
    sleep: async () => undefined,
  };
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
  async function live(answer?: (request: ApprovalRequest) => boolean) {
    const s = await project(undefined, answer);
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
    // Monitoring and Beszel add-ons now run on Own Swarm as dedicated stacks (T11313, FR-11318).
    expect(() => requireServerTarget(plan, "beszel", "opscrew addon enable beszel")).not.toThrow();
    expect(() => requireMonitoringTarget(plan, "opscrew addon enable monitoring")).not.toThrow();
    expect(() => requireServers(plan)).toThrow(/on your own Docker Swarm/);
    expect((await refusal(runAdvise(s.deps, plan))).message).toContain("on your own Docker Swarm");

    // Both would look for a Compose project on the manager, and stop would find the app "stopped".
    s.manager.calls.length = 0;
    const { github } = s;
    const git = { github, repo: { owner: "acme", repo: "shop" }, api: github };
    const device = { device: "laptop", service: plan.services[0] };
    const login = await refusal(
      rotateDeviceLogin(s.deps, plan, device as never, { github: git } as never),
    );
    expect(login).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(login.message).toContain("on your own Docker Swarm");
    for (const [verb, way] of [
      ["stop", "docker service scale opscrew-shop_app=0`"],
      ["start", "docker service scale opscrew-shop_app=1`"],
      ["restart", "docker service update --force opscrew-shop_app`"],
    ] as const) {
      const control = await refusal(controlApp(s.deps, { verb, services: { github } }));
      expect(control).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(control.message).toContain("on your own Docker Swarm, nothing was changed");
      expect(control.hint).toContain(way);
    }
    expect(s.manager.calls).toEqual([]);
  });

  it("names each worker with its own count, and cron, to stop and start the app by hand", () => {
    const plan = ownSwarmPlan();
    const processes = {
      ...plan.processes,
      workers: [{ name: "mail", command: "node mail.js", count: 2, source: "user" }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "node night.js" }],
    };
    const full = DeployPlanSchema.parse({ ...plan, processes });
    const hint = (verb: "stop" | "start" | "restart") => targetRefusal(full, verb)?.hint;
    const scaled = (app: number, mail: number, cron: number) =>
      `\`docker service scale opscrew-shop_app=${app} opscrew-shop_mail=${mail} opscrew-shop_cron=${cron}\``;
    expect(hint("stop")).toContain(`${scaled(0, 0, 0)} stops the app with its workers and cron`);
    expect(hint("start")).toContain(`${scaled(1, 2, 1)} starts them again`);
    expect(hint("restart")).toContain("docker service update --force opscrew-shop_cron");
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

  it("asks a visitor's address whether Cloudflare Access is in front of the stack (#756)", async () => {
    const s = await live();
    const own = { remote: () => s.manager.remote };
    const plan = await s.plan();
    const access = { cloudflareAccess: { allowedEmails: ["ops@example.com"] } };
    const behind = DeployPlanSchema.parse({
      ...plan,
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
      },
      security: { ...plan.security, httpAllowedFrom: "edge", ...access },
    });
    const url = "https://shop.example.com/";
    const asked = async (answer: () => Response, of = behind) => {
      const urls: string[] = [];
      const fetch = async (input: string | URL | Request) => {
        urls.push(String(input));
        return answer();
      };
      const { checks, passed } = await verifyOwnSwarm(s.deps, of, { own, fetch });
      const check = checks.find(({ id }) => id === "cloudflare-access");
      return { urls, status: check?.status, passed };
    };
    const location = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com";
    const login = () => new Response(null, { status: 302, headers: { location } });
    expect(await asked(login)).toEqual({ urls: [url], status: "pass", passed: true });
    expect(await asked(() => new Response("shop"))).toEqual({
      urls: [url],
      status: "fail",
      passed: false,
    });
    expect(await asked(login, plan)).toEqual({ urls: [], status: undefined, passed: true });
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

  it("isn't done while a container ends and starts again, also without a health check", async () => {
    const s = await live();
    s.manager.restarting.add("app");
    const error = (await runProvision(s.deps, { services: s.services }).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error).toMatchObject({ code: "COMMAND_FAILED" });
    expect(error.message).toContain(
      "app: its container starts, but doesn't stay up for 30 seconds.",
    );
    expect(s.deps.reporter.text().split("Deployed Swarm stack")).toHaveLength(2);
    s.manager.restarting.clear();
    await runProvision(s.deps, { services: s.services });
    expect(s.deps.reporter.text().split("Deployed Swarm stack")).toHaveLength(3);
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

  it("destroy removes the timers and the autoscaler each by its own approval, and asks again for one that stays", async () => {
    let refuses = (_request: ApprovalRequest) => false;
    const s = await live((request) => !refuses(request));
    const autoscale = { hasTimer: true, hasDropIn: true, hasHelper: true };
    s.manager.autoscale = { ...autoscale, installedRecipeSha256: "b".repeat(64) };
    s.manager.schedule = true;
    const destroy = async (options: DestroyOptions = {}) => {
      s.handler.requests.length = 0;
      return runDestroy(s.deps, { services: s.services, ...options });
    };
    const asked = () => s.handler.requests.map((one) => [one.planHash, one.confirmPhrase]);
    const changes = () =>
      s.manager.calls.filter(({ command }) => /swarm-remove|systemctl disable/.test(command));

    // `--plan-only` shows each with its hash and name, and changes nothing here or there.
    const previews: DestroyPreview[] = [];
    const confirm = async (preview: DestroyPreview) => {
      previews.push(preview);
      return false;
    };
    await expect(destroy({ planOnly: true, confirm })).rejects.toThrow("Nothing was changed");
    const shown = asked();
    expect(shown.map(([, phrase]) => phrase)).toEqual([
      "opscrew-shop",
      "opscrew-shop",
      "shop-prod",
    ]);
    expect(new Set(shown.map(([hash]) => hash)).size).toBe(3);
    expect(previews[0]?.hostSteps).toHaveLength(3);
    expect(changes()).toEqual([]);
    expect((await s.plan()).deployment.destroyedAt).toBeUndefined();
    expect(await readOwnSwarmPin(s.deps.paths)).toBeDefined();

    // Refusing the app's leaves everything.
    refuses = ({ title }) => title.includes("Docker Swarm stack");
    await expect(destroy()).rejects.toThrow("Nothing was changed");
    expect(changes()).toEqual([]);

    // Refusing the autoscaler's leaves only that, and says so.
    refuses = ({ title }) => title.includes("autoscaler");
    const first = await destroy();
    expect(asked()).toEqual(shown);
    expect(s.manager.services.size).toBe(0);
    expect(s.manager.schedule).toBe(false);
    expect(s.manager.autoscale.hasTimer).toBe(true);
    expect(s.deps.reporter.text()).toMatch(
      /The removal of the autoscaler \(opscrew-swarm-autoscale@shop\.timer\) was not approved.*, so it stays on your server/,
    );
    expect(first.remaining.join("\n")).toContain("opscrew-swarm-autoscale@shop.timer");
    expect(first.destroyed.map(({ name }) => name)).not.toContain("opscrew-swarm-autoscale@shop");
    const recorded = (await s.plan()).approvals.map(({ planHash }) => planHash);
    expect(recorded).toEqual(expect.arrayContaining([shown[0]?.[0], shown[1]?.[0]]));
    expect(recorded).not.toContain(shown[2]?.[0]);

    // The app is gone: only the autoscaler is asked for, again, until it is approved.
    await expect(destroy()).rejects.toThrow("Nothing was changed");
    expect(s.manager.autoscale.hasTimer).toBe(true);
    refuses = () => false;
    const last = await destroy();
    expect(asked()).toEqual([shown[2]]);
    expect(s.manager.autoscale.hasTimer).toBe(false);
    expect(last.destroyed.map(({ name }) => name)).toContain("opscrew-swarm-autoscale@shop");
  });

  it("finishes a destroy that was cut off after the stack went, while a timer stays", async () => {
    let refuse = "timers";
    const s = await live(({ title }) => !title.includes(refuse));
    s.manager.schedule = true;
    s.manager.services.clear();
    const { remaining } = await runDestroy(s.deps, { services: s.services });
    expect(s.manager.schedule).toBe(true);
    expect(remaining.join("\n")).toContain(
      "On your server, the timers of the scheduled snapshots and restore drills (opscrew-swarm-snapshot-shop.timer",
    );
    expect((await s.plan()).deployment.destroyedAt).toBeDefined();
    expect(await readOwnSwarmPin(s.deps.paths)).toBeUndefined();

    // Nothing else is left to finish now, so a refusal changes nothing, and an approval ends it.
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toThrow(
      "Nothing was changed",
    );
    expect(s.manager.schedule).toBe(true);
    refuse = "nothing";
    await runDestroy(s.deps, { services: s.services });
    expect(s.manager.schedule).toBe(false);
  });

  it("destroy --plan-only changes and records nothing, whatever is left there", async () => {
    // Each question is answered yes: the run stops by itself.
    const s = await live();
    s.manager.schedule = true;
    const changes = () =>
      s.manager.calls.filter(({ command }) =>
        /swarm-(addon-)?remove|systemctl disable|rm -f '?\/srv/.test(command),
      ).length;
    const planned = async (options: DestroyOptions = {}) => {
      const before = changes();
      const said = s.deps.reporter.text().length;
      await plansOnly(s.root, () =>
        runDestroy(s.deps, {
          services: s.services,
          confirm: async () => true,
          ...options,
          planOnly: true,
        }),
      );
      expect(changes()).toBe(before);
      return s.deps.reporter.text().slice(said);
    };
    await planned();
    await planned({ deleteData: true });
    // The server's key is known only by what the user passes now: checked, and not pinned.
    const file = join(s.root, ".opscrew", "server.json");
    const pinned = await readFile(file, "utf8");
    const { own, ...others } = JSON.parse(pinned);
    const { hostKey: _hostKey, ...unpinned } = own;
    await writeFile(file, JSON.stringify({ ...others, own: unpinned }));
    expect(await planned({ hostKey: ED25519_FINGERPRINT })).not.toContain("Pinned");
    await writeFile(file, pinned);

    // Cut off after the stack went: the timers are left, then nothing is.
    s.manager.services.clear();
    expect(await planned()).not.toContain("Nothing is left to delete");
    s.manager.schedule = false;
    expect(await planned()).toContain(
      "Nothing is left to delete. Without --plan-only, `opscrew destroy` only clears",
    );
    expect((await s.plan()).deployment.destroyedAt).toBeUndefined();
    expect(await readOwnSwarmPin(s.deps.paths)).toBeDefined();

    // Finished, and run once more.
    await runDestroy(s.deps, { services: s.services });
    expect(await planned()).toContain("Nothing is left to delete");
  });

  it("destroy stops before anything changes when it can't read what else it set up", async () => {
    const s = await live();
    const { run } = s.manager.remote;
    const remote = {
      ...s.manager.remote,
      run: async (...[command, options]: Parameters<typeof run>) =>
        command.includes("---SWARM---")
          ? { exitCode: 1, stdout: "", stderr: "", timedOut: false }
          : run(command, options),
    };
    s.handler.requests.length = 0;
    await expect(
      runDestroy(s.deps, { services: { ...s.services, own: { remote: () => remote } } }),
    ).rejects.toThrow("Could not inspect Own Swarm autoscaler");
    expect(s.handler.requests).toEqual([]);
    expect(s.manager.services.size).toBeGreaterThan(0);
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

  describe("with a one-time setup and a release command", () => {
    /** `ownSwarmPlan()` whose database has its two logins, and the app a release command. */
    const releasing = () => {
      const plan = ownSwarmPlan();
      return DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, releaseCommand: "node migrate.js" },
        services: plan.services.map((service) =>
          service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
        ),
      });
    };
    /** The app's repository with its workflow merged and an image built, and nothing on the Swarm. */
    async function ready(plan = releasing()) {
      const s = await project(plan);
      const { services } = s;
      const { branch = "" } = await runProvision(s.deps, { services });
      await s.git(s.root, "checkout", "main");
      await s.git(s.root, "merge", branch);
      await s.git(s.root, "push", "origin", "main");
      built(s.github);
      s.handler.requests.length = 0;
      const provision = () => runProvision(s.deps, { services });
      const deploys = () =>
        s.manager.calls
          .map(({ command }) =>
            /^STACK_FILE='[^']*\/([^']+)'$/m.exec(command.replaceAll("'\\''", "'")),
          )
          .flatMap((match) => (match?.[1] === undefined ? [] : [match[1]]));
      return { ...s, provision, deploys };
    }

    it("runs the setup, then the release command with the owner's login, then starts the app", async () => {
      const s = await ready();
      expect(await s.provision()).toMatchObject({ stackApplied: true });
      expect(s.deploys()).toEqual([
        "swarm-stack.before.yaml",
        "swarm-stack.release.yaml",
        "swarm-stack.yaml",
      ]);
      const file = (name: string) => {
        const text = s.manager.files.get(`/srv/apps/shop/${name}`) ?? "";
        return Object.entries(
          (parse(text) as { services: Record<string, { environment?: object }> }).services,
        );
      };
      const names = (name: string) => file(name).map(([service]) => service);
      expect(names("swarm-stack.before.yaml")).toEqual(["db", "db-init", "release"]);
      expect(names("swarm-stack.release.yaml")).toEqual(["release"]);
      // Only the running command has the owner's login; at rest, and in the app, nothing has.
      const holders = ["swarm-stack.before.yaml", "swarm-stack.release.yaml", "swarm-stack.yaml"]
        .flatMap((name) =>
          file(name).map(([service, spec]) => ({ at: `${name} ${service}`, spec })),
        )
        .filter(({ spec }) => JSON.stringify(spec).includes("app_owner"))
        .map(({ at }) => at)
        .filter((at) => !at.includes(" db"));
      expect(holders).toEqual(["swarm-stack.release.yaml release"]);
      // The approval names every file and what runs with which login.
      const asked = s.handler.requests.find(({ kind }) => kind === "host-apply")?.details ?? "";
      expect(asked).toContain(
        "the release command `node migrate.js` runs once in the new image, with the login that owns the database (app_owner)",
      );
      expect(asked).toContain("/srv/apps/shop/swarm-stack.release.yaml");
      // The next deploy's run is a new one, so both run again.
      expect(s.manager.services.get("db-init")?.env.OPSCREW_RUN).toBe("1");
      await s.provision();
      expect(s.manager.services.get("db-init")?.env.OPSCREW_RUN).toBe("2");
      const checks = await verifyOwnSwarmStack(s.deps, releasing(), { own: s.services.own });
      expect(checks.filter(({ status }) => status !== "pass")).toEqual([]);
    });

    describe("that needs a companion (app.dependsOn)", () => {
      const dependent = () => {
        const plan = releasing();
        const image = {
          repository: "example/search",
          tag: "1",
          digest: `sha256:${"b".repeat(64)}`,
        };
        return DeployPlanSchema.parse({
          ...plan,
          app: {
            ...plan.app,
            dependsOn: ["search"],
            build: {
              builder: "own-dockerfile",
              chosen: "auto",
              reason: "test",
              runtime: { language: "node", version: "22" },
              probe: "none",
              workdir: "/app",
            },
          },
          deploy: { ...plan.deploy, strategy: "recreate" },
          storage: { volumes: [{ name: "index", dir: "index" }] },
          companions: [
            {
              name: "search",
              image,
              memoryMb: 128,
              volumes: [{ volume: "index", target: "/index" }],
            },
            { name: "idle", image, memoryMb: 64 },
          ],
        });
      };
      const failure = async (run: Promise<unknown>) =>
        (await run.catch((e: unknown) => e)) as OpsCrewError;
      /** The services of the file that goes before the release command. */
      const before = (manager: FakeSwarmManager) =>
        Object.keys(
          parse(manager.files.get("/srv/apps/shop/swarm-stack.before.yaml") ?? "").services,
        );

      it("starts it first, and changes one a version uses only after the command", async () => {
        const s = await ready(dependent());
        const marked: unknown[] = [];
        s.manager.onDeploy = () => {
          marked.push(s.manager.services.get("search")?.labels);
          return undefined;
        };
        await s.provision();
        expect(s.deploys()).toEqual([
          "swarm-stack.before.yaml",
          "swarm-stack.release.yaml",
          "swarm-stack.yaml",
        ]);
        expect(before(s.manager)).toEqual(expect.arrayContaining(["db", "search", "release"]));
        expect(before(s.manager)).not.toContain("idle");
        expect(marked).toEqual([["opscrew.companion.new"], ["opscrew.companion.new"], []]);
        const asked = s.handler.requests.find(({ kind }) => kind === "host-apply")?.details ?? "";
        expect(asked).toContain(
          "the companions the release command needs (search) start when they are missing or stopped",
        );
        await s.provision();
        expect(before(s.manager)).not.toContain("search");
        // One that someone stopped starts with this version's settings.
        const search = s.manager.services.get("search");
        if (search === undefined) throw new Error("no companion");
        search.replicas = "0/0";
        await s.provision();
        expect(before(s.manager)).toContain("search");
        expect(s.manager.services.get("search")?.replicas).toBe("1/1");
      });

      it("stops before the command and names one that doesn't stay up", async () => {
        const s = await ready(dependent());
        s.manager.restarting.add("search");
        const first = await failure(s.provision());
        expect(first.message).toContain(
          "search: its container starts, but doesn't stay up for 30 seconds.",
        );
        expect(first.hint).not.toContain("docker service scale");
        expect(s.deploys()).toEqual(["swarm-stack.before.yaml"]);
        // No version uses it yet, so the fix reaches it before the command.
        s.manager.restarting.clear();
        await s.provision();
        expect(before(s.manager)).toContain("search");
        s.manager.restarting.add("search");
        const later = await failure(s.provision());
        expect(later.message).toContain("search: its container starts");
        expect(before(s.manager)).not.toContain("search");
        expect(later.hint).toContain("`docker service scale opscrew-shop_search=0`");
      });

      it("leaves it running when the command fails, and says so", async () => {
        const s = await ready(dependent());
        s.manager.ends.set("release", { state: "failed", exit: 3 });
        const error = await failure(s.provision());
        expect(error.message).toContain(
          "The companions it needs (search) go on running, also after a first deploy",
        );
        expect(s.manager.services.get("search")?.replicas).toBe("1/1");
      });

      it("goes on after a first deploy that was cut while its release command ran", async () => {
        const s = await ready(dependent());
        const held: (FakeSwarmService | undefined)[] = [];
        s.manager.onDeploy = (file) => {
          if (file === "swarm-stack.release.yaml") held.push(s.manager.services.get("release"));
          if (held.length > 0) throw new Error("the connection is gone");
          return undefined;
        };
        await failure(s.provision());
        s.manager.onDeploy = undefined;
        // Nothing put it back to rest: it ended with the app's image and folders, and no `app` runs.
        const [release] = held;
        if (release === undefined) throw new Error("no release command ran");
        s.manager.services.set("release", release);
        expect(release.writes).toEqual(["vol_index"]);
        expect(s.manager.services.has("app")).toBe(false);
        expect(await s.provision()).toMatchObject({ stackApplied: true });
        expect(s.manager.services.has("app")).toBe(true);
      });

      it("refuses one under a new name while the old one still writes to its folder", async () => {
        const s = await ready(dependent());
        await s.provision();
        const search = s.manager.services.get("search");
        if (search === undefined) throw new Error("no companion");
        s.manager.services.delete("search");
        s.manager.services.set("finder", search);
        s.manager.calls.length = 0;
        s.handler.requests.length = 0;
        const error = await failure(s.provision());
        expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
        expect(error.message).toContain(
          "The companion search writes to the folder index, where finder of the version before still runs.",
        );
        expect(error.hint).toContain("`docker service scale opscrew-shop_finder=0`");
        expect(s.deploys()).toEqual([]);
        expect(s.handler.requests).toEqual([]);
        // Stopped first, as the hint says.
        search.replicas = "0/0";
        expect(await s.provision()).toMatchObject({ stackApplied: true });
        expect(s.manager.services.has("finder")).toBe(false);
      });
    });

    it("starts no new version when the release command fails, and shows its output without secrets", async () => {
      const s = await ready();
      await s.provision();
      const before = s.manager.services.get("app");
      const password = s.manager.services.get("db")?.env.OPSCREW_OWNER_PASSWORD ?? "";
      expect(password).not.toBe("");
      s.manager.ends.set("release", { state: "failed", exit: 3 });
      const started = "./server -adminpassword sesame1";
      s.manager.output.set(
        "release",
        `could not log in with ${password}\ncolumn exists\n${started}`,
      );
      s.manager.calls.length = 0;
      const error = (await s.provision().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.message).toContain(
        "The release command `node migrate.js` failed with exit code 3.",
      );
      expect(error.message).toContain("the previous one keeps serving");
      expect(error.message).toContain("column exists");
      expect(error.message).not.toContain(password);
      // A game's start parameters go too, whatever the app.
      expect(error.message).toContain("./server -adminpassword [REDACTED]");
      expect(error.message).not.toContain("sesame1");
      // The stack rests again without the owner's login, and the app wasn't touched.
      expect(s.deploys()).toEqual([
        "swarm-stack.before.yaml",
        "swarm-stack.release.yaml",
        "swarm-stack.before.yaml",
      ]);
      expect(s.manager.services.get("release")?.env).toMatchObject({ OPSCREW_RELEASE: "skip" });
      expect(s.manager.services.get("app")).toBe(before);
      const drift = await runDrift(s.deps, { services: { own: s.services.own } });
      expect(JSON.stringify(drift)).toContain("stopped before the app's new version");
    });

    it("stops a release command that doesn't end, and says so", async () => {
      const s = await ready();
      s.manager.ends.set("release", { state: "running", exit: 0 });
      const error = (await s.provision().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.message).toContain("didn't finish within 60 minutes, so it was stopped");
      expect(error.message).toContain("The app was not started.");
      expect(s.manager.services.has("app")).toBe(false);
    });

    it("gives the release command the plan's own time, which the approval says (#664)", async () => {
      const plan = releasing();
      const s = await ready({ ...plan, deploy: { ...plan.deploy, releaseTimeoutMinutes: 240 } });
      s.manager.ends.set("release", { state: "running", exit: 0 });
      const error = (await s.provision().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.message).toContain("didn't finish within 240 minutes, so it was stopped");
      const asked = s.handler.requests.find(({ kind }) => kind === "host-apply")?.details ?? "";
      expect(asked).toContain("It is stopped after 240 minutes.");
      expect(s.deps.reporter.text()).toContain("(at most 240 minutes)");
    });

    it("runs no release command when the one-time setup fails", async () => {
      const s = await ready();
      s.manager.ends.set("db-init", { state: "failed", exit: 1 });
      s.manager.output.set("db-init", "db has event triggers");
      await expect(s.provision()).rejects.toThrow(
        /The one-time setup of db failed.*The app was not started\.[\s\S]*event triggers/,
      );
      expect(s.deploys()).toEqual(["swarm-stack.before.yaml"]);
    });

    const failure = async (run: Promise<unknown>) =>
      (await run.then(
        () => new Error("it went on"),
        (e: unknown) => e,
      )) as OpsCrewError;

    it("never takes another deploy's idle `release` for its own finished command", async () => {
      const s = await ready();
      s.manager.ends.set("release", { state: "running", exit: 0 });
      // Another deploy that planned the same run puts `release` at rest while this one's runs.
      s.manager.onDeploy = (file) => {
        const release = s.manager.services.get("release");
        if (file !== "swarm-stack.release.yaml" || release === undefined) return undefined;
        release.env = { OPSCREW_RELEASE: "skip", OPSCREW_RUN: release.env.OPSCREW_RUN ?? "" };
        release.ended = { state: "complete", exit: 0 };
        return undefined;
      };
      const error = await failure(s.provision());
      expect(error.message).toContain("Another deploy of this app to your Docker Swarm started");
      expect(s.deploys()).toEqual(["swarm-stack.before.yaml", "swarm-stack.release.yaml"]);
      expect(s.manager.services.has("app")).toBe(false);
    });

    it("changes nothing when another deploy began while its approval waited", async () => {
      const s = await ready();
      await s.provision();
      const pinned = await readOwnSwarmPin(s.deps.paths);
      s.manager.calls.length = 0;
      const ask = s.handler.request.bind(s.handler);
      s.handler.request = async (request) => {
        const setup = s.manager.services.get("db-init");
        if (request.kind === "host-apply" && setup !== undefined) setup.env.OPSCREW_RUN = "2";
        return ask(request);
      };
      const error = await failure(s.provision());
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(error.message).toContain("Another deploy of this app to your Docker Swarm started");
      expect(s.manager.inputs("swarm-write-file")).toEqual([]);
      expect(s.deploys()).toEqual([]);
      expect(await readOwnSwarmPin(s.deps.paths)).toEqual(pinned);
    });

    it("never stops the release command of another deploy that still runs", async () => {
      const s = await ready();
      await s.provision();
      const release = s.manager.services.get("release");
      if (release === undefined) throw new Error("no release service");
      release.env.OPSCREW_RELEASE = "run";
      release.ended = { state: "running", exit: 0 };
      s.manager.calls.length = 0;
      const error = await failure(s.provision());
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(error.message).toContain(
        "The release command of another deploy of this app still runs",
      );
      expect(error.hint).toContain("docker service scale opscrew-shop_release=0");
      expect(s.deploys()).toEqual([]);
      expect(s.manager.services.get("release")).toBe(release);
    });

    it("puts `release` back to rest when sending its command was cut, or says that it couldn't", async () => {
      const s = await ready();
      s.manager.onDeploy = (file) =>
        file === "swarm-stack.release.yaml" ? "connection lost" : undefined;
      const cut = await failure(s.provision());
      expect(cut).toMatchObject({ code: "COMMAND_FAILED" });
      expect(cut.message).toContain("could not start the release command `node migrate.js`");
      expect(cut.message).toContain("The app was not started.");
      expect(s.deploys()).toEqual([
        "swarm-stack.before.yaml",
        "swarm-stack.release.yaml",
        "swarm-stack.before.yaml",
      ]);
      expect(s.manager.services.get("release")?.env.OPSCREW_RELEASE).toBe("skip");

      let sent = 0;
      s.manager.onDeploy = () => {
        sent += 1;
        return sent > 1 ? "connection lost" : undefined;
      };
      const left = await failure(s.provision());
      expect(left.message).toContain("could not put the service `release` back to rest");
      expect(left.hint).toContain("docker service scale opscrew-shop_release=0");
    });

    it("shows what failed on the Swarm, also when publishing fails after it", async () => {
      const s = await ready();
      s.manager.output.set("release", "column exists");
      const run = () =>
        failure(
          provisionOwnSwarm(
            s.deps,
            releasing(),
            { services: { own: s.services.own, sleep: async () => undefined } },
            {
              image: `ghcr.io/acme/shop@${DIGEST}`,
              build: undefined,
              private: false,
              write: async () => undefined,
              publish: async () => {
                throw new OpsCrewError("COMMAND_FAILED", "GitHub is down.");
              },
            },
          ),
        );
      s.manager.ends.set("release", { state: "failed", exit: 3 });
      const release = await run();
      expect(release.message).toContain("failed with exit code 3");
      expect(release.message).toContain("column exists");
      expect(s.deps.reporter.text().split("GitHub is down.")).toHaveLength(2);

      s.manager.ends.clear();
      s.manager.onDeploy = (file) => {
        const app = s.manager.services.get("app");
        if (file === "swarm-stack.yaml" && app !== undefined) app.update = "rollback_completed";
        return undefined;
      };
      const back = (await run()).message;
      expect(back).toContain("it doesn't run as it should");
      expect(back).toContain("so Swarm went back to the version before. That version runs now.");
      expect(s.deps.reporter.text().split("GitHub is down.")).toHaveLength(3);
    });

    it("names a first deploy that stopped between its stages in status and drift", async () => {
      const s = await ready();
      s.manager.ends.set("release", { state: "failed", exit: 3 });
      await failure(s.provision());
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.deployment.lastApplyAt).toBeUndefined();
      const read = await componentStatusReport(s.deps, plan, { services: s.services });
      expect(read.lines.join("\n")).toContain("stopped before the app's new version");
      const drift = await runDrift(s.deps, { services: { own: s.services.own } });
      expect(JSON.stringify(drift)).toContain("stopped before the app's new version");
    });
  });

  it("warns once when the server-agent token is set and goes on normally (#667)", async () => {
    const s = await project();
    s.github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
    const first = await runProvision(s.deps, { services: s.services });
    expect(first).toMatchObject({ applied: false, stackApplied: false, published: true });
    const warnings = s.deps.reporter.lines.filter(
      (line) =>
        line.level === "warn" &&
        line.message.includes("so OpsCrew installs none on your own Docker Swarm."),
    );
    expect(warnings).toHaveLength(1);
  });

  it("provisions, preserves replicas, detects drift, and removes Own Swarm autoscaler on plan removal and destroy (B2, B4, B5, L3)", async () => {
    const base = ownSwarmPlan();
    const withAutoscale = DeployPlanSchema.parse({
      ...base,
      observability: { check: { enabled: true, intervalMinutes: 5 } },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 5,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
        },
      },
    });

    // B5: refuses when alert path is absent
    const noAlertPlan = DeployPlanSchema.parse({
      ...withAutoscale,
      observability: { check: { enabled: false } },
    });
    const sNoAlert = await project(noAlertPlan);
    built(sNoAlert.github);
    await expect(
      runProvision(sNoAlert.deps, { planOnly: true, services: sNoAlert.services }),
    ).rejects.toThrow(/alert path/i);

    // B5: refuses when manager is shared with PR previews
    const sPreview = await project(withAutoscale);
    sPreview.manager.extraStacks.push({ name: "opscrew-preview-edge", services: 1 });
    built(sPreview.github);
    await expect(
      runProvision(sPreview.deps, { planOnly: true, services: sPreview.services }),
    ).rejects.toThrow(/pull-request previews/i);

    // B2: --plan-only succeeds without crashing on ${OPSCREW_APP_REPLICAS}
    const s = await project(withAutoscale);
    built(s.github);
    const planOnly = await runProvision(s.deps, { planOnly: true, services: s.services });
    expect(planOnly.applied).toBe(false);

    // B2 + B1: live provision deploys stack with OPSCREW_APP_REPLICAS and installs autoscaler
    const live = await runProvision(s.deps, { services: s.services });
    expect(live.applied).toBe(true);
    expect(s.manager.autoscale.hasTimer).toBe(true);
    expect(s.manager.autoscale.hasDropIn).toBe(true);
    expect(s.manager.autoscale.hasHelper).toBe(true);
    expect(s.manager.autoscale.installedRecipeSha256).toMatch(/^[0-9a-f]{64}$/);
    const deployEnv = s.manager.services.get("app")?.env;
    expect(deployEnv).toBeDefined();

    // B4: drift is clean when installed recipe matches
    const cleanDrift = await runDrift(s.deps, { services: { own: s.services.own } });
    expect(cleanDrift.host?.differences.filter((d) => d.title.includes("autoscaler"))).toEqual([]);

    // B4: drift detects recipe mismatch
    s.manager.autoscale.installedRecipeSha256 = "0".repeat(64);
    const mismatchDrift = await runDrift(s.deps, { services: { own: s.services.own } });
    expect(
      mismatchDrift.host?.differences.some((d) => d.title.includes("Swarm autoscaler recipe")),
    ).toBe(true);

    // B4: removing scaling.swarmAutoscale from plan.yaml triggers drift and removal on provision
    await s.git(s.root, "checkout", "main");
    const { writeArtifact } = await import("@opscrew/plan-schema");
    await writeArtifact("plan", s.deps.paths.files.plan, base);
    await s.git(s.root, "add", "opscrew/plan.yaml");
    await s.git(s.root, "commit", "-m", "remove swarmAutoscale");
    const staleDrift = await runDrift(s.deps, { services: { own: s.services.own } });
    expect(
      staleDrift.host?.differences.some((d) => d.detail.includes("removed from plan.yaml")),
    ).toBe(true);

    await runProvision(s.deps, { services: s.services });
    expect(s.manager.autoscale.hasTimer).toBe(false);
    expect(s.manager.autoscale.hasDropIn).toBe(false);

    // B4: destroyOwnSwarm also removes installed autoscaler cleanly
    s.manager.autoscale = {
      hasTimer: true,
      hasDropIn: true,
      hasHelper: true,
      installedRecipeSha256: "b".repeat(64),
    };
    const destroyed = await runDestroy(s.deps, { services: s.services });
    expect(s.manager.autoscale.hasTimer).toBe(false);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-autoscale@${base.app.name}`,
      ),
    ).toBe(true);
  });

  it("names with --plan-only every plan the run that applies asks for, installs and removals", async () => {
    const base = ownSwarmPlan();
    const on = DeployPlanSchema.parse({
      ...base,
      observability: {
        check: { enabled: true, intervalMinutes: 5 },
        beszel: {
          enabled: true,
          version: "0.21.1",
          mode: "hub",
          access: "local",
          memoryMb: { hub: 192, agent: 64 },
        },
      },
      snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 5,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
          },
        },
      },
    });
    /** What a `--plan-only` run names, once the run that applies asked for exactly those plans. */
    const named = async (s: Awaited<ReturnType<typeof project>>, plan: DeployPlan) => {
      s.handler.requests.length = 0;
      const planned = await runProvision(s.deps, { planOnly: true, services: s.services });
      expect(s.handler.requests).toEqual([]);
      const pending = await pendingPlans(s.deps.paths, plan, planned, {
        host: "",
        stack: "",
        local: "",
      });
      const text = s.deps.reporter.text();
      const [stack, ...beside] = pending;
      expect(text).toContain(`--approve ${stack?.hash}\``);
      // Each command works alone: it approves the stack's plan too, which is asked for first.
      for (const { hash, confirm } of beside) {
        const names = confirm.map((name) => ` --confirm ${name}`).join("");
        expect(text).toContain(`--approve ${stack?.hash} --approve ${hash}${names}\``);
      }
      await runProvision(s.deps, { services: s.services });
      const asked = s.handler.requests.flatMap(({ planHash, confirmPhrase }) =>
        planHash === undefined ? [] : [[planHash, confirmPhrase ?? ""]],
      );
      expect(pending.map(({ hash, confirm }) => [hash, confirm.join(" ")])).toEqual(asked);
      return pending.map(({ label, deletes }) => [label, deletes === true]);
    };

    const s = await project(on);
    built(s.github);
    expect(await named(s, on)).toEqual([
      ["plan for your Docker Swarm", false],
      ["scheduled snapshots on your Docker Swarm", false],
      ["add-on stack opscrew-beszel", false],
      ["autoscaler on your Docker Swarm", false],
    ]);

    // Now all of it is on the Swarm, and the plan has none of it any more.
    let refuses = false;
    const gone = await project(
      base,
      ({ confirmPhrase }) => !refuses || confirmPhrase === undefined,
    );
    built(gone.github);
    const { branch } = await runProvision(gone.deps, { services: gone.services });
    await gone.git(gone.root, "checkout", "main");
    if (branch !== undefined) {
      await gone.git(gone.root, "merge", branch);
      await gone.git(gone.root, "push", "origin", "main");
    }
    gone.manager.autoscale = { hasTimer: true, hasDropIn: true, hasHelper: true };
    gone.manager.extraStacks.push({ name: "opscrew-beszel", services: 2 });
    const { remote } = gone.manager;
    const answers: [string, string][] = [
      ["HAS_SNAPSHOT=1", "HAS_SNAPSHOT=1\nHAS_DRILL=1\n"],
      [
        "swarm-addon-users",
        "opscrew-shop dev.opscrew.addon.beszel=true\nopscrew-beszel dev.opscrew.addon-stack=beszel",
      ],
    ];
    gone.services.own.remote = () => ({
      ...remote,
      run: async (command, options) => {
        const stdout = answers.find(([script]) => command.includes(script))?.[1];
        return stdout === undefined
          ? remote.run(command, options)
          : { exitCode: 0, stdout, stderr: "", timedOut: false };
      },
    });
    // The stack's plan is asked for first again, so a refused removal has no command of its own.
    refuses = true;
    await runProvision(gone.deps, { services: gone.services });
    refuses = false;
    const refused = gone.deps.reporter.text();
    expect(
      refused.match(/was not approved\. Run `[^`]* --plan-only` for the command/g),
    ).toHaveLength(3);
    expect(refused).not.toMatch(/was not approved.*--approve/);
    expect(await named(gone, base)).toEqual([
      ["plan for your Docker Swarm", false],
      ["removal of the scheduled snapshots from your Docker Swarm", true],
      ["removal of the add-on stack opscrew-beszel", true],
      ["removal of the autoscaler from your Docker Swarm", true],
    ]);
  });

  it("says with --plan-only that the plans beside the stack come with the image", async () => {
    const base = ownSwarmPlan();
    const snapshots = { schedule: { every: "daily" as const, keep: 4 } };
    const later = async (plan: DeployPlan) => {
      const s = await project(plan);
      const planned = await runProvision(s.deps, { planOnly: true, services: s.services });
      return followingPlans(planned).map(({ plan: what, certain }) => [what, certain]);
    };
    const image = ["the plan that deploys the app's image to your Swarm", true];
    expect(await later(base)).toEqual([image]);
    expect(await later(DeployPlanSchema.parse({ ...base, snapshots }))).toEqual([
      image,
      ["the plans for what goes with the app's stack", false],
    ]);
  });
});
