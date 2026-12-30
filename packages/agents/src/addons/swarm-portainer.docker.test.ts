/**
 * The add-ons on a Docker Swarm in the user's Portainer, live: a real Portainer CE on a real,
 * throwaway Swarm of two nodes, through `opscrew addon enable` and `opscrew provision` itself, which
 * reaches it as it reaches the user's. Only GitHub is played, by a repository served here. See
 * `__fixtures__/swarm-story.ts`.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe } from "vitest";
import {
  deployImage,
  type PortainerProject,
  portainerProject,
  WEBHOOK_UUID,
} from "../drift/__fixtures__/portainer-project";
import { type RealPortainer, realPortainer } from "../portainer/__fixtures__/real";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import {
  COMPANION,
  COMPANIONS,
  MINUTES,
  type SwarmNodes,
  swarmNodes,
  until,
} from "../provision/__fixtures__/swarm-nodes";
import { runProvision } from "../provision/run";
import { addonStory } from "./__fixtures__/swarm-story";
import { type SwarmWorld, swarmWorld, waitFor, withoutDatabase } from "./__fixtures__/swarm-world";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : process.platform !== "linux"
      ? "it needs Docker on Linux"
      : undefined;
if (SKIP !== undefined) console.warn(`Skipping the add-ons on a Portainer Swarm: ${SKIP}.`);

const STACK = "opscrew-shop";

describe.skipIf(SKIP !== undefined)("the add-ons on a Swarm in the user's Portainer", () => {
  let nodes: SwarmNodes;
  let portainer: RealPortainer;
  let s: PortainerProject;
  let world: SwarmWorld;
  let plan: PortainerProject["plan"];

  const stacks = () =>
    portainer.client(portainer.endpoint, portainer.token, {}).listStacks(portainer.environmentId);
  /**
   * Portainer answers before it deploys an add-on: waits for each (3 is deploying). An error (4) is
   * only shown: it says so of Headscale too, which starts again until its settings are written.
   * Whether an add-on runs is what the story checks.
   */
  const deployed = async () => {
    const done = await waitFor("Portainer's deploys", async () => {
      const found = (await stacks()).filter(({ name }) => name !== STACK);
      return found.some(({ status }) => status === 3) ? undefined : found;
    });
    for (const { name, status, deploymentStatus } of done) {
      if (status === 4) console.log(`Portainer on ${name}: ${deploymentStatus.at(-1)?.message}`);
    }
  };
  const provision = async () => {
    await runProvision(s.deps, { services: s.services });
    await deployed();
    s.github.openPull = { number: 7, url: "https://github.com/acme/shop/pull/7" };
  };

  beforeAll(async () => {
    nodes = await swarmNodes();
    portainer = await realPortainer(nodes);
    const base = swarmPlan({
      web: { mode: "proxy", port: 80 },
      domain: null,
      environmentId: portainer.environmentId,
    });
    plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, dependsOn: [COMPANION] },
      companions: COMPANIONS,
    });
    s = await portainerProject({
      plan: withoutDatabase(plan),
      swarm: true,
      env: { PORTAINER_API_KEY: portainer.token },
      connection: {
        url: portainer.endpoint.url,
        certFingerprint: portainer.endpoint.certFingerprint,
        environmentId: portainer.environmentId,
      },
    });
    await portainer.serveRepository(s.bare, s.secrets.repositoryToken);
    s.services.portainer = { client: portainer.client, randomUUID: () => WEBHOOK_UUID };
    s.services.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    world = await swarmWorld({
      nodes,
      deps: s.deps,
      stack: STACK,
      provision,
      services: s.services,
      stackFile: async (name) => {
        const client = portainer.client(portainer.endpoint, portainer.token, {});
        const found = (await stacks()).find((stack) => stack.name === name);
        if (found === undefined) throw new Error(`Portainer has no stack ${name}.`);
        return client.getStackFile(found.id);
      },
    });
  }, 20 * MINUTES);
  afterAll(async () => {
    portainer?.remove();
    await world?.remove();
    await nodes?.remove();
  }, 5 * MINUTES);

  addonStory(() => ({
    world,
    deps: s.deps,
    provision,
    // What the deploy job does after its build: the image in the branch's file, then the webhook.
    deployApp: async (version) => {
      const image = nodes.build(version);
      nodes.pull(image);
      await deployImage({ ...s, plan: await world.saved() }, image);
      await portainer.webhook(WEBHOOK_UUID);
      await until(`the site at ${version}`, () => (nodes.site() === version ? true : undefined));
    },
    withDatabase: plan,
  }));
});
