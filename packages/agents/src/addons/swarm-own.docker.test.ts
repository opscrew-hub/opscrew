/**
 * The add-ons on the user's own Docker Swarm, live: a real, throwaway one of two nodes, through
 * `opscrew addon enable` and what `opscrew provision` runs there. Portainer's own add-on, which only
 * this Swarm can have, is part of the first deploy. See `__fixtures__/swarm-story.ts`.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMPANION,
  COMPANIONS,
  MINUTES,
  type SwarmNodes,
  swarmNodes,
  until,
} from "../provision/__fixtures__/swarm-nodes";
import { provisionOwnSwarm } from "../provision/own-swarm";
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
import { addonStory } from "./__fixtures__/swarm-story";
import { type SwarmWorld, swarmWorld, withoutDatabase } from "./__fixtures__/swarm-world";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the add-ons on an own Swarm: ${SKIP}.`);

const STACK = "opscrew-shop";

describe.skipIf(SKIP !== undefined)("the add-ons on the user's own Swarm", () => {
  const base = ownSwarmPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, dependsOn: [COMPANION] },
    companions: COMPANIONS,
  });
  let nodes: SwarmNodes;
  let deps: TestPhaseDeps;
  let world: SwarmWorld;
  let image = "";

  const provision = async () => {
    const own = { remote: () => nodes.manager };
    await provisionOwnSwarm(
      deps,
      await world.saved(),
      { services: { own } },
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
  };

  beforeAll(async () => {
    nodes = await swarmNodes();
    nodes.login();
    image = nodes.build("v0");
    deps = await createTestPhaseDeps({ runner: projectRunner(`ssh-ed25519 ${ED25519}`) });
    await writeArtifact("plan", deps.paths.files.plan, withoutDatabase(plan));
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
    world = await swarmWorld({
      nodes,
      deps,
      stack: STACK,
      provision,
      services: { own: { remote: () => nodes.manager } },
      stackFile: async (name) =>
        nodes.shell(
          nodes.managerName,
          name === STACK
            ? "cat /srv/apps/shop/swarm-stack.yaml"
            : `cat $(find /srv/apps/_addons/${name.slice("opscrew-".length)} -type f)`,
        ),
    });
  }, 20 * MINUTES);
  afterAll(async () => {
    await world?.remove();
    await nodes?.remove();
  }, 5 * MINUTES);

  addonStory(() => ({
    world,
    deps,
    provision,
    // Its image is part of each `opscrew provision` here, so a new one is another run.
    deployApp: async (version) => {
      if (version !== "v0") {
        image = nodes.build(version);
        await provision();
      }
      await until(`the site at ${version}`, () => (nodes.site() === version ? true : undefined));
    },
    withDatabase: plan,
  }));

  it("runs Portainer for the Swarm, on the data node alone", {
    timeout: 15 * MINUTES,
  }, async () => {
    const saved = await world.saved();
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...saved,
        portainer: { enabled: true, version: "2.45.2", access: "local" },
      }),
    );
    await provision();
    await world.allUp("opscrew-portainer");
    const status = await until("Portainer's API", () =>
      nodes.shell(
        nodes.managerName,
        "wget -qO- -T 5 --no-check-certificate https://127.0.0.1:9443/api/system/status",
      ),
    );
    expect(JSON.parse(status)).toMatchObject({ Version: "2.45.2" });
  });
});
