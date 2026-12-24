/**
 * First apps without a website, each on a server OpsCrew created for it (Hetzner's unless named;
 * feature 108): a bot with no public port, a bot or Docker game with one, and a native game.
 */
import { type CloudProvider, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { provisioned, testPlan } from "../../testing";

/**
 * A bot `name` with no website, and the public UDP `ports` when given; its last provision opened
 * the web ports to everyone.
 */
export function botPlan(
  name = "shop",
  ports: readonly number[] = [],
  provider: CloudProvider = "hetzner",
): DeployPlan {
  const base = testPlan({ deployed: true, postgres: false, provider });
  const plan = DeployPlanSchema.parse({
    ...base,
    app: {
      name,
      healthCheck: { kind: "process" },
      env: [],
      ...(ports.length === 0
        ? {}
        : { publicPorts: ports.map((port) => ({ port, protocol: "udp" })) }),
    },
    deploy: { ...base.deploy, strategy: "recreate" },
  });
  return provisioned(plan);
}

/** A native Valheim world `name`, reached on 2456 and 2457/udp. */
export function gamePlan(name = "shop", provider?: CloudProvider): DeployPlan {
  const base = botPlan(name, [2456, 2457], provider);
  return DeployPlanSchema.parse({
    ...base,
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: [
          { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
          { name: "query", protocol: "udp", default: 2457, set: "derived" },
        ],
      },
    },
  });
}
