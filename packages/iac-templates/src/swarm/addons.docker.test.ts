/**
 * Beszel's agents without the nodes' own network (feature 113, T11326; research R6.7) on a real
 * Swarm of two nodes: `docker stack deploy` ignores `network_mode: host`, so each agent has a
 * network of its own. What the hub gets of each node is read through its API. The nodes are
 * containers of their own, never this computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type DindSwarm, dindSwarm, MINUTES, until } from "./__fixtures__/dind";
import { renderSwarmAddonStack } from "./addons";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping Beszel on a Swarm: ${reason}`);

const HUB = "http://127.0.0.1:8090";
const EMAIL = "ops@example.com";

describe.skipIf(Boolean(reason))("Beszel's agents on a real Swarm", () => {
  let swarm: DindSwarm;
  beforeAll(async () => {
    swarm = await dindSwarm(2);
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  it(
    "send each node's figures to the hub, but the network's of their own container",
    async () => {
      const { manager } = swarm;
      const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
      const plan = DeployPlanSchema.parse({
        ...base,
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          swarm: true,
        },
        deploy: { ...base.deploy, snapshots: false },
        observability: {
          beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
        },
      });
      const rendered = renderSwarmAddonStack(plan, "beszel", {
        dataNodeId: manager.id,
        configs: "file",
      });
      const password = randomBytes(12).toString("hex");
      const token = randomBytes(16).toString("hex");
      manager.run("mkdir -p /srv/beszel && ssh-keygen -q -t ed25519 -N '' -f /srv/hub-key");
      const values: Record<string, string> = {
        BESZEL_USER_EMAIL: EMAIL,
        BESZEL_PASSWORD: password,
        BESZEL_KEY: manager.run("cut -d' ' -f1,2 /srv/hub-key.pub"),
        BESZEL_TOKEN: token,
      };
      expect(Object.keys(values).sort()).toEqual([...rendered.envKeys].sort());
      manager.run("cat > /srv/beszel/stack.yaml", rendered.compose);
      for (const { path, content } of rendered.configFiles) {
        manager.run(`mkdir -p "$(dirname /srv/beszel/${path})" && cat > /srv/beszel/${path}`, content);
      }
      manager.run(
        `set -e; . /dev/stdin; cd /srv/beszel; docker stack deploy --detach=true -c stack.yaml ${rendered.stackName}`,
        Object.entries(values)
          .map(([key, value]) => `export ${key}='${value}'\n`)
          .join(""),
      );
      await swarm.up(`${rendered.stackName}_beszel`);
      await swarm.up(`${rendered.stackName}_beszel-loopback`);
      await swarm.up(`${rendered.stackName}_docker-proxy`, 2);
      const get = (path: string, login = "") =>
        JSON.parse(manager.run(`wget -qO- -T 10 ${login} '${HUB}${path}'`));
      await until("the hub's API", () => get("/api/health") !== undefined);
      const { token: session } = JSON.parse(
        manager.run(
          `wget -qO- -T 10 --header 'Content-Type: application/json' --post-data '${JSON.stringify({ identity: EMAIL, password })}' ${HUB}/api/collections/users/auth-with-password`,
        ),
      ) as { token: string };
      const login = `--header 'Authorization: ${session}'`;
      const systems = () => get("/api/collections/systems/records", login).items;
      await sleep(60_000);
      console.log("[beszel] systems:", JSON.stringify(systems()));
      console.log("[beszel] info:", JSON.stringify(get("/api/beszel/info", login)));
      for (const name of ["beszel", "beszel-agent", "docker-proxy"]) {
        console.log(
          `[beszel] ${name}:\n${manager.run(`docker service ps --no-trunc ${rendered.stackName}_${name}; docker service logs --tail 40 ${rendered.stackName}_${name} 2>&1`)}`,
        );
      }
      expect(systems()).toHaveLength(2);
    },
    20 * MINUTES,
  );
});
