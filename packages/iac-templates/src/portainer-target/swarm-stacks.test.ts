// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected contents, not JavaScript templates.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { renderSwarmStack } from "../swarm";
import { portainerTestPlan } from "./__fixtures__/plans";
import { renderPlaceholderStack, renderPortainerConnectorStack, renderUpdaterStack } from "./index";
import { renderNextConnectorStacks } from "./next-connector";

/** The plan on a Portainer Swarm environment (`target.swarm`). */
function onSwarm(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, swarm: true } });
}

type SwarmDocument = {
  version?: string;
  name?: string;
  services: Record<string, Record<string, unknown>>;
  networks?: Record<string, Record<string, unknown>>;
};

const STANDALONE_ONLY = [
  "restart",
  "mem_limit",
  "memswap_limit",
  "container_name",
  "depends_on",
  "security_opt",
] as const;

const plan = portainerTestPlan({ redeploy: "cloudflare" });
const swarm = onSwarm(plan);

describe.each([
  ["updater", "updater", "16M", () => renderUpdaterStack(swarm), () => renderUpdaterStack(plan)],
  [
    "webhook connector",
    "cloudflared",
    "32M",
    () => renderPortainerConnectorStack(swarm),
    () => renderPortainerConnectorStack(plan),
  ],
  [
    "next webhook connector",
    "cloudflared",
    "32M",
    () => renderPortainerConnectorStack(swarm, { next: true }),
    () => renderPortainerConnectorStack(plan, { next: true }),
  ],
] as const)(
  "the %s stack on a Swarm (FR-7513)",
  (_label, serviceName, memory, swarmStack, standaloneStack) => {
    const rendered = swarmStack();
    const doc = parse(rendered.content) as SwarmDocument;
    const service = doc.services[serviceName] ?? {};
    const standalone = parse(standaloneStack().content) as SwarmDocument;

    it("is a Compose 3.8 file with the standalone stack's name and service", () => {
      expect(rendered.name).toBe(standaloneStack().name);
      expect(doc.version).toBe("3.8");
      expect(doc).not.toHaveProperty("name");
      expect(Object.keys(doc.services)).toEqual([serviceName]);
    });

    it("limits memory and restarts under deploy (FR-7503), on the manager, Portainer's host", () => {
      expect(service.deploy).toEqual({
        mode: "replicated",
        replicas: 1,
        restart_policy: { condition: "any", delay: "5s" },
        resources: { limits: { memory } },
        placement: { constraints: ["node.role == manager"] },
      });
    });

    it("has none of the keys Swarm ignores (FR-7503, FR-7504)", () => {
      for (const key of STANDALONE_ONLY) expect(service, key).not.toHaveProperty(key);
    });

    it("runs on its stack's own overlay network, which is not attachable (FR-7505)", () => {
      expect(service.networks).toEqual(["edge"]);
      expect(doc.networks).toEqual({ edge: { driver: "overlay" } });
    });

    it("keeps everything else of the standalone service", () => {
      const kept = { ...standalone.services[serviceName] };
      for (const key of STANDALONE_ONLY) delete kept[key];
      const { deploy: _deploy, networks: _networks, ...rest } = service;
      expect(rest).toEqual(kept);
    });

    it("matches its snapshot", () => {
      expect(rendered.content).toMatchSnapshot();
    });
  },
);

describe("the placeholder stack on a Swarm", () => {
  const rendered = renderPlaceholderStack(swarm);
  const doc = parse(rendered.content) as SwarmDocument;
  const service = doc.services.app ?? {};
  const standalone = parse(renderPlaceholderStack(plan).content) as SwarmDocument;

  it("is a Compose 3.8 file at the deploy branch's compose.yaml, its one service named app", () => {
    expect(rendered.path).toBe("compose.yaml");
    expect(doc.version).toBe("3.8");
    expect(doc).not.toHaveProperty("name");
    expect(Object.keys(doc.services)).toEqual(["app"]);
  });

  it("restarts under deploy and has none of the keys Swarm ignores (FR-7503, FR-7504)", () => {
    expect(service.deploy).toEqual({
      mode: "replicated",
      replicas: 1,
      restart_policy: { condition: "any", delay: "5s" },
    });
    for (const key of STANDALONE_ONLY) expect(service, key).not.toHaveProperty(key);
  });

  it("declares its network as the app's Swarm stack does, which the first deploy keeps", () => {
    const app = parse(
      renderSwarmStack(
        DeployPlanSchema.parse({ ...swarm, deploy: { ...swarm.deploy, snapshots: false } }),
        testContext(),
        { configs: "external", dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a" },
      ).stack.content,
    ) as SwarmDocument;
    expect(service.networks).toEqual(["internal"]);
    expect(doc.networks).toEqual({ internal: app.networks?.internal });
  });

  it("keeps everything else of the standalone placeholder", () => {
    const kept = { ...standalone.services.app };
    for (const key of STANDALONE_ONLY) delete kept[key];
    const { deploy: _deploy, ...rest } = service;
    expect(rest).toEqual(kept);
  });

  it("matches its snapshot", () => {
    expect(rendered.content).toMatchSnapshot();
  });
});

describe("the stacks without target.swarm", () => {
  it("are the standalone stacks, unchanged", () => {
    expect(renderUpdaterStack(plan).content).toMatchSnapshot();
    expect(renderPortainerConnectorStack(plan).content).toMatchSnapshot();
    expect(renderPortainerConnectorStack(plan, { next: true }).content).toMatchSnapshot();
  });
});

describe("renderNextConnectorStacks on a Swarm", () => {
  it("refuses moving the app to another Cloudflare account, saying what to do instead", () => {
    for (const options of [
      { web: { mode: "tunnel" }, redeploy: "updater" },
      { web: { mode: "caddy" }, redeploy: "cloudflare" },
      { web: { mode: "caddy" }, redeploy: "updater" },
    ] as const) {
      expect(() => renderNextConnectorStacks(onSwarm(portainerTestPlan(options)))).toThrow(
        expect.objectContaining({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(
            /Moving an app on a Docker Swarm to another Cloudflare account isn't supported yet\..*standalone Docker environment.*DNS records by hand/s,
          ),
        }),
      );
    }
  });
});
