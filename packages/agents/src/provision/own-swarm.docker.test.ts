/**
 * An app on the user's own Docker Swarm, on a real, throwaway Swarm of two nodes (`swarmNodes`):
 * what an earlier OpsCrew left there is repaired, a private image needs the manager's own registry
 * login, and each run of provision puts the image the workflow built last live (#619).
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import {
  applySwarmPlan,
  inspectSwarmHost,
  planSwarmDeploy,
  swarmPlanHash,
} from "@opscrew/connector-ssh-host";
import type { OpsCrewError } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ownSwarmStack, ownSwarmStackEnv, recordOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  type TestPhaseDeps,
} from "../testing";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { MINUTES, type SwarmNodes, swarmNodes, until } from "./__fixtures__/swarm-nodes";
import { provisionOwnSwarm } from "./own-swarm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the user's own Swarm: ${SKIP}.`);

const STACK = "opscrew-shop";

describe.skipIf(SKIP !== undefined)("an app on the user's own Swarm", () => {
  let nodes: SwarmNodes;
  let deps: TestPhaseDeps;
  const plan = ownSwarmPlan();
  /** Provisions the app with `image`, as after the workflow built it. */
  const provision = (image: string) =>
    provisionOwnSwarm(
      deps,
      plan,
      { services: { own: { remote: () => nodes.manager } } },
      {
        image,
        build: undefined,
        private: true,
        write: async () => undefined,
        publish: async () => ({
          branch: "main",
          base: "main",
          published: false,
          pushed: false,
          storedNow: false,
        }),
      },
    );
  /** The state of the last update of the app's service. */
  const state = () =>
    nodes.onManager("service", "inspect", "--format", "{{.UpdateStatus.State}}", `${STACK}_app`);
  const answers = (version: string) =>
    until(`the site of ${version}`, () => (nodes.site() === version ? true : undefined));

  beforeAll(async () => {
    nodes = await swarmNodes();
    deps = await createTestPhaseDeps({ runner: projectRunner(`ssh-ed25519 ${ED25519}`) });
    await writeArtifact("plan", deps.paths.files.plan, plan);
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
  }, 15 * MINUTES);
  afterAll(async () => nodes?.remove(), 5 * MINUTES);

  it("repairs what an earlier OpsCrew left, once the manager can pull the image", {
    timeout: 15 * MINUTES,
  }, async () => {
    // An earlier OpsCrew sent the stack with the image's placeholder, which Docker refuses.
    const facts = await inspectSwarmHost(nodes.manager);
    const pin = { clusterId: facts.clusterId ?? "", dataNodeId: facts.nodeId ?? "" };
    const old = ownSwarmStack(plan, {}, pin.dataNodeId);
    const oldPlan = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: old.rendered.stack.content,
      configFiles: old.configFiles,
      ports: old.ports,
      ownedByOpsCrew: false,
    });
    const env = ownSwarmStackEnv(old.rendered, {
      app: { DATABASE_URL: "x", SESSION_SECRET: "x" },
      appNames: [],
      opscrew: {
        OPSCREW_DB_USER: "shop",
        OPSCREW_DB_NAME: "shop",
        OPSCREW_DB_PASSWORD: "the-old-one",
      },
    });
    await expect(
      applySwarmPlan(nodes.manager, oldPlan, {
        approvedHash: swarmPlanHash(oldPlan),
        stackContent: old.rendered.stack.content,
        configFiles: old.configFiles,
        env,
      }),
    ).rejects.toThrow(/Failed to deploy Swarm stack/);
    await recordOwnSwarmPin(deps.paths, pin);

    const image = nodes.build("v1");
    const refused = (await provision(image).then(
      () => new Error(`it went on: ${deps.reporter.text()}`),
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(refused.message).toContain("can't pull ghcr.io/acme/shop");
    expect(nodes.onManager("stack", "ls", "--format", "{{.Name}}")).not.toContain(STACK);

    nodes.login();
    expect(await provision(image)).toMatchObject({ stackApplied: true });
    await answers("v1");
    expect(nodes.query(STACK, "select kind, version from starts")).toContain("web|v1");
  });

  it("pulls the private image on the other node too, and puts the next version live", {
    timeout: 15 * MINUTES,
  }, async () => {
    // One task on each node: the worker has no login of its own.
    nodes.onManager("service", "scale", "--detach", `${STACK}_app=2`);
    await until("a task on the worker", () =>
      new Set(nodes.nodesOf(`${STACK}_app`)).size === 2 &&
      nodes.onManager(
        "service",
        "ls",
        "--filter",
        `name=${STACK}_app`,
        "--format",
        "{{.Replicas}}",
      ) === "2/2"
        ? true
        : undefined,
    );
    expect(await provision(nodes.build("v2"))).toMatchObject({ stackApplied: true });
    await answers("v2");
    // The data and its password stayed.
    expect(nodes.query(STACK, "select distinct version from starts order by 1")).toBe("v1\nv2");
  });

  it("sees that Swarm went back when a version doesn't start, though every copy runs", {
    timeout: 15 * MINUTES,
  }, async () => {
    const version = async () => {
      const checks = await verifyOwnSwarmStack(deps, plan, {
        own: { remote: () => nodes.manager },
      });
      return checks.find(({ id }) => id === "swarm-version");
    };
    await until("v2's update to end", () => (state() === "completed" ? true : undefined));
    expect(await version()).toMatchObject({ status: "pass" });
    await expect(provision(nodes.build("broken"))).rejects.toThrow(
      /it doesn't run as it should\. app: its last update failed, so Swarm went back/,
    );
    await until("Swarm to go back", () => (state() === "rollback_completed" ? true : undefined), 8);
    const back = await version();
    expect(back).toMatchObject({ status: "fail" });
    expect(back?.message).toMatch(/app runs sha256:\w{12}, not the approved sha256:\w{12}/);
    expect(nodes.site()).toBe("v2");
  });
});
