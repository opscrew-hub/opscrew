/**
 * What crosses from one node to another with and without `target.overlayEncrypted` (feature 113,
 * T11326; research R2.3), on a real Swarm of two nodes: packet counters on the second node tell
 * IPsec's packets (ESP, IP protocol 50) from plain VXLAN ones, then its firewall drops ESP as one
 * that knows only TCP and UDP does. The nodes are containers on one Docker network of this
 * computer, so what a cloud's firewall or a router's NAT does with ESP is not shown here. Runs only
 * with `OPSCREW_DOCKER_TESTS=1`.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type DindNode, type DindSwarm, dindSwarm, MINUTES } from "./__fixtures__/dind";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping Swarm's encrypted networks: ${reason}`);

const STACK = "opscrew-shop";
const APP = `${STACK}_app`;
/** What arrives on a node from the others, by the outermost packet: only that shows what was sent. */
const COUNTED = {
  esp: "-p esp",
  plainVxlan: "-p udp --dport 4789 -m policy --dir in --pol none",
  natTraversal: "-p udp --dport 4500",
};

describe.skipIf(Boolean(reason))("an encrypted overlay network on a real Swarm", () => {
  let swarm: DindSwarm;
  beforeAll(async () => {
    swarm = await dindSwarm(2);
    swarm.buildApp();
    for (const [name, match] of Object.entries(COUNTED)) {
      swarm.nodes[1]?.run(
        `iptables -t mangle -A PREROUTING ${match} -m comment --comment count-${name}`,
      );
    }
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  function plan(encrypted: boolean): DeployPlan {
    const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
    return DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, replicas: 2 },
      target: {
        ...base.target,
        swarm: true,
        ...(encrypted ? { overlayEncrypted: true } : {}),
      },
      deploy: { ...base.deploy, snapshots: false },
    });
  }
  const second = () => swarm.nodes[1] as DindNode;
  function counted(): Record<keyof typeof COUNTED, number> {
    const table = second().run("iptables -t mangle -vnxL PREROUTING");
    const count = (name: string) =>
      Number(new RegExp(`^\\s*(\\d+) .*count-${name} `, "m").exec(table)?.[1]);
    return {
      esp: count("esp"),
      plainVxlan: count("plainVxlan"),
      natTraversal: count("natTraversal"),
    };
  }
  /** The app's copy on the first node asks the one on the second by its address, `times` times. */
  function across(times = 1): number {
    const copies = swarm.containers(APP);
    const [here, there] = [swarm.manager, second()].map((node) =>
      copies.find((copy) => copy.node.name === node.name),
    );
    if (here === undefined || there === undefined) throw new Error("Not one copy on each node.");
    const address = there.node.run(
      `docker inspect --format '{{(index .NetworkSettings.Networks "${STACK}_edge").IPAddress}}' ${there.id}`,
    );
    return Number(
      here.node.run(
        `docker exec ${here.id} sh -c 'ok=0; for i in $(seq ${times}); do wget -qO- -T 3 http://${address}:3000/ >/dev/null 2>&1 && ok=$((ok+1)); done; echo $ok'`,
      ),
    );
  }
  const mtu = () => {
    const copy = swarm.containers(APP).find(({ node }) => node.name === swarm.manager.name);
    return swarm.manager.run(
      `docker exec ${copy?.id} sh -c 'for i in $(ip -o -4 addr | grep "inet 10\\." | cut -d" " -f2 | sort -u); do cat /sys/class/net/$i/mtu; done | sort -u'`,
    );
  };
  const option = () =>
    swarm.manager.run(
      `docker network inspect --format '{{index .Options "encrypted"}}' ${STACK}_edge ${STACK}_internal ${STACK}_status`,
    );
  const block = (rule: "-I" | "-D") => second().run(`iptables ${rule} INPUT -p esp -j DROP`);

  it(
    "sends ESP only, and a firewall that drops ESP cuts the nodes off with every copy shown healthy",
    async () => {
      swarm.deploy(plan(true));
      await swarm.up(APP, 2);
      expect(option()).toBe("true\ntrue\ntrue");
      const before = counted();
      expect(across(10)).toBe(10);
      const after = counted();
      console.log(
        `[overlay] encrypted: ESP ${before.esp} -> ${after.esp}, plain VXLAN ${before.plainVxlan} -> ${after.plainVxlan}, UDP 4500 ${after.natTraversal}; the containers' MTU ${mtu()}.`,
      );
      expect(after.esp).toBeGreaterThan(before.esp);
      expect(after.plainVxlan).toBe(before.plainVxlan);
      expect(mtu()).toBe("1424");

      block("-I");
      try {
        expect(across(3)).toBe(0);
        // Nothing else takes over: no plain VXLAN, no ESP inside UDP.
        expect(counted()).toMatchObject({ plainVxlan: after.plainVxlan, natTraversal: 0 });
        // Swarm doesn't notice: each copy's own check asks only itself.
        await swarm.up(APP, 2);
      } finally {
        block("-D");
      }
      expect(across(3)).toBe(3);
    },
    15 * MINUTES,
  );

  it(
    "stays encrypted when the plan drops the option, until the stack is removed",
    async () => {
      swarm.deploy(plan(false));
      expect(option()).toBe("true\ntrue\ntrue");
      await swarm.removeStack(STACK);
      swarm.deploy(plan(false));
      await swarm.up(APP, 2);
      expect(option()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "sends plain VXLAN without the option, which a firewall that drops ESP lets through",
    () => {
      const before = counted();
      block("-I");
      try {
        expect(across(10)).toBe(10);
      } finally {
        block("-D");
      }
      const after = counted();
      console.log(
        `[overlay] not encrypted: ESP ${before.esp} -> ${after.esp}, plain VXLAN ${before.plainVxlan} -> ${after.plainVxlan}; the containers' MTU ${mtu()}.`,
      );
      expect(after.plainVxlan).toBeGreaterThan(before.plainVxlan);
      expect(after.esp).toBe(before.esp);
      expect(mtu()).toBe("1450");
    },
    5 * MINUTES,
  );
});
