/**
 * The add-ons' stacks on a real Swarm of two nodes (feature 113, T11326; research R6.7): every
 * service of each runs, and what Beszel's hub gets of a node. `docker stack deploy` ignores
 * `network_mode: host`, so each agent has a network of its own. The nodes are containers of their
 * own, never this computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type DindSwarm, dindSwarm, MINUTES, until } from "./__fixtures__/dind";
import { renderSwarmAddonStack, type SwarmAddonKind } from "./addons";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the add-ons on a Swarm: ${reason}`);

const HUB = "http://127.0.0.1:8090";
const EMAIL = "ops@example.com";

interface BeszelSystem {
  id: string;
  name: string;
  status: string;
}

/** A record's figures: percentages, and the bytes a second sent and received. */
interface BeszelStats {
  cpu: number;
  mp: number;
  dp: number;
  b?: [number, number];
}

describe.skipIf(Boolean(reason))("the add-ons on a real Swarm", () => {
  let swarm: DindSwarm;
  beforeAll(async () => {
    swarm = await dindSwarm(2);
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  const base = portainerTestPlan({ web: { mode: "caddy" }, proxied: false });
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...base,
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public", swarm: true },
    deploy: { ...base.deploy, snapshots: false },
    portainer: { enabled: true, version: "2.45.2", access: "local" },
    gitea: {
      enabled: true,
      version: "28.4.0",
      hostname: "git.example.com",
      adminEmail: "admin@example.com",
    },
    observability: {
      beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
      monitoring: {
        enabled: true,
        where: { kind: "app" },
        versions: { prometheus: "3.15.1", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.3" },
        retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 5 },
      },
      grafanaCloud: {
        enabled: true,
        version: "1.21.3",
        metrics: { url: "https://metrics.example.invalid/push", user: "1" },
        logs: { url: "https://logs.example.invalid/push", user: "2" },
      },
    },
  });

  /** Deploys the add-on's stack as provision does and answers its name. */
  function deploy(
    kind: SwarmAddonKind,
    configs: "file" | "inline",
    values: Record<string, string>,
  ): string {
    const { manager } = swarm;
    const { stackName, compose, configFiles, envKeys } = renderSwarmAddonStack(plan, kind, {
      dataNodeId: manager.id,
      configs,
    });
    expect(Object.keys(values).sort()).toEqual([...envKeys].sort());
    const dir = `/srv/${stackName}`;
    manager.run(`mkdir -p ${dir}/configs && cat > ${dir}/stack.yaml`, compose);
    for (const { path, content } of configFiles) manager.run(`cat > ${dir}/${path}`, content);
    manager.run(
      `set -e; . /dev/stdin; cd ${dir}; docker stack deploy --detach=true -c stack.yaml ${stackName}`,
      Object.entries(values)
        .map(([key, value]) => `export ${key}='${value}'\n`)
        .join(""),
    );
    return stackName;
  }
  /** What the stack's services do, with the last lines each printed. */
  const state = (stack: string) =>
    swarm.manager.run(
      `for s in $(docker stack services --format '{{.Name}}' ${stack}); do echo "== $s"; docker service ps --no-trunc --format '{{.Name}} {{.Node}} {{.CurrentState}} {{.Error}}' $s | head -n 5; docker service logs --raw --tail 15 $s 2>&1 | cut -c1-400; done`,
    );
  /** Waits until every service of the stack runs in full, without a task that failed since. */
  async function allUp(stack: string): Promise<void> {
    const counts = () =>
      swarm.manager.run(`docker stack services --format '{{.Name}} {{.Replicas}}' ${stack}`);
    const full = () =>
      counts()
        .split("\n")
        .every((line) => /(\d+)\/\1(?: |$)/.test(line));
    await until(`all of ${stack}`, full, 240, () => state(stack));
    const failed = () =>
      swarm.manager
        .run(`docker stack ps --format '{{.Name}} {{.CurrentState}} {{.Error}}' ${stack}`)
        .split("\n")
        .filter((line) => /failed|rejected/i.test(line)).length;
    const before = failed();
    await sleep(20_000);
    if (!full() || failed() !== before) throw new Error(`${stack} keeps failing:\n${state(stack)}`);
  }

  const secret = () => randomBytes(16).toString("hex");
  const addons: [SwarmAddonKind, Record<string, string>, string | undefined][] = [
    ["monitoring", { OPSCREW_GRAFANA_PASSWORD: secret() }, "http://127.0.0.1:3000/api/health"],
    [
      "gitea",
      { GITEA_ROOT_URL: "https://git.example.com/", GITEA_SECRET_KEY: secret() },
      "http://127.0.0.1:3001/api/healthz",
    ],
    ["portainer", {}, "https://127.0.0.1:9443/api/system/status"],
    ["grafana-cloud", { GRAFANA_API_KEY: secret() }, undefined],
  ];
  for (const configs of ["file", "inline"] as const) {
    it.each(addons.filter(([kind]) => configs === "file" || kind !== "portainer"))(
      `runs all of %s, and answers on the node itself (${configs} configs)`,
      async (kind, values, url) => {
        const stack = deploy(kind, configs, values);
        try {
          await allUp(stack);
          if (url !== undefined) {
            await until(
              url,
              () => swarm.manager.run(`wget -qO- -T 5 --no-check-certificate ${url}`) !== "",
              60,
              () => state(stack),
            );
          }
        } finally {
          await swarm.removeStack(stack);
        }
      },
      10 * MINUTES,
    );
  }

  it(
    "gets Beszel each node's figures, but the network's of the agent's own container",
    async () => {
      const { manager } = swarm;
      const password = secret();
      manager.run("ssh-keygen -q -t ed25519 -N '' -f /srv/hub-key");
      const values = {
        BESZEL_USER_EMAIL: EMAIL,
        BESZEL_PASSWORD: password,
        BESZEL_KEY: manager.run("cut -d' ' -f1,2 /srv/hub-key.pub"),
        BESZEL_TOKEN: secret(),
      };
      const stack = deploy("beszel", "file", values);
      await allUp(stack);
      const get = (path: string, login = "") =>
        JSON.parse(manager.run(`wget -qO- -T 10 ${login} '${HUB}${path}'`));
      await until("the hub's API", () => get("/api/health") !== undefined);
      const post = (path: string, body: object, headers = "") =>
        JSON.parse(
          manager.run(
            `wget -qO- -T 10 ${headers} --header 'Content-Type: application/json' --post-data '${JSON.stringify(body)}' ${HUB}${path}`,
          ),
        );
      const { token: session } = post("/api/collections/users/auth-with-password", {
        identity: EMAIL,
        password,
      });
      const login = `--header 'Authorization: ${session}'`;
      const systems = () => get("/api/collections/systems/records", login).items as BeszelSystem[];
      // What OpsCrew does not do on a Swarm yet: the hub takes the token for any node, and the
      // agents know the hub's own key. The nodes here are one computer, with one hardware id, so
      // each agent also gets an id of its own.
      const universal = post(
        "/api/beszel/universal-token",
        { token: values.BESZEL_TOKEN, enable: 1, permanent: 1 },
        login,
      );
      expect(universal).toMatchObject({ active: true, permanent: true });
      for (const node of swarm.nodes) {
        node.run(`mkdir -p /srv/agent && printf %s ${secret()} > /srv/agent/fingerprint`);
      }
      const { key } = get("/api/beszel/info", login) as { key: string };
      manager.run(
        `docker service update --detach=true --env-add "KEY=${key}" --mount-add type=bind,source=/srv/agent,target=/var/lib/beszel-agent ${stack}_beszel-agent`,
      );
      await until(
        "both nodes' agents",
        () => systems().filter(({ status }) => status === "up").length === 2,
        180,
        () => `${JSON.stringify(systems())}\n${state(stack)}`,
      );
      // Traffic of the node itself: about 20 MB a second from the manager to the other node.
      const [, worker] = swarm.nodes;
      if (worker === undefined) throw new Error("The Swarm has no second node.");
      const address = manager.run("hostname -i").split(/\s+/)[0];
      manager.run(
        "(while true; do dd if=/dev/zero bs=1M count=20 2>/dev/null | nc -l -p 9999; done) >/dev/null 2>&1 &",
      );
      worker.run(
        `(while true; do nc ${address} 9999 </dev/null >/dev/null; sleep 1; done) >/dev/null 2>&1 &`,
      );
      const received = () =>
        Number(worker.run("awk '/eth0:/ { print $2 }' /proc/net/dev | sed 's/^eth0://'"));
      const before = received();
      const since = Date.now();
      await sleep(150_000);
      const nodeRate = (received() - before) / ((Date.now() - since) / 1_000);
      const last = (collection: string, id: string) =>
        get(
          `/api/collections/${collection}/records?sort=-created&perPage=1&filter=system%3D%22${id}%22`,
          login,
        ).items[0].stats;
      // The hub names a node after its agent's container.
      const [agent] = swarm
        .containers(`${stack}_beszel-agent`)
        .filter(({ node }) => node === worker);
      const system = systems().find(({ name }) => agent?.id.startsWith(name));
      const stats = last("system_stats", system?.id ?? "") as BeszelStats;
      const containers = last("container_stats", system?.id ?? "") as { n: string }[];
      const [, down = 0] = stats.b ?? [];
      console.log(
        `[beszel] The node gets ${Math.round(nodeRate)} bytes a second, Beszel says ${down}. Its other figures: ${JSON.stringify(stats)}; containers: ${JSON.stringify(containers)}`,
      );
      expect(stats.cpu).toBeGreaterThan(0);
      expect(stats.mp).toBeGreaterThan(0);
      expect(stats.dp).toBeGreaterThan(0);
      const running = worker.run("docker ps --format '{{.Names}}'").split("\n");
      expect(containers.map(({ n }) => n).sort()).toEqual(running.sort());
      expect(nodeRate).toBeGreaterThan(5_000_000);
      expect(down).toBeLessThan(nodeRate / 100);
    },
    20 * MINUTES,
  );

  // Its access policy is not in the stack, and in a Portainer its image has no shell for the
  // command that writes its settings, so it stops as it starts (found here).
  it.todo("runs all of headscale, and answers on the node itself");
});
