/**
 * What a visitor notices when Swarm stops copies of the web app (feature 113, T11326; research R1.4),
 * on a real Swarm of two nodes: `docker service scale` from three copies to one while visitors ask
 * through the stack's Caddy, others ask the service's own address with a new connection each time,
 * and requests are open that end within the stop time or outlast it. The nodes are containers of
 * their own, never this computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import {
  APP_IMAGE,
  type DindSwarm,
  dindSwarm,
  type Load,
  type LoadResult,
  MINUTES,
  until,
} from "./__fixtures__/dind";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping Swarm's scale-in under load: ${reason}`);

const PORT = 8080;
const STACK = "opscrew-shop";
const APP = `${STACK}_app`;

describe.skipIf(Boolean(reason))("fewer copies of the web app under load on a real Swarm", () => {
  let swarm: DindSwarm;
  beforeAll(async () => {
    swarm = await dindSwarm(2);
    swarm.buildApp();
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  it(
    "takes a copy out of the service before it stops, and gives its open requests the stop time",
    async () => {
      const base = portainerTestPlan({ web: { mode: "proxy", port: PORT } });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, replicas: 3 },
        target: { ...base.target, swarm: true },
        deploy: { ...base.deploy, drainSeconds: 10, snapshots: false },
      });
      const stack = swarm.deploy(plan);
      const app = /\n {2}app:\n[\s\S]*?\n {4}stop_grace_period: (\d+)s/.exec(stack);
      const grace = Number(app?.[1]) * 1_000;
      expect(grace).toBeGreaterThanOrEqual(10_000);
      await swarm.up(APP, 3);
      await swarm.up(`${STACK}_caddy`);
      const { manager } = swarm;
      const site = `wget -qO- -T 5 http://127.0.0.1:${PORT}/`;
      await until("the site", () => manager.run(site) !== "");
      const before = swarm.containers(APP);
      expect(new Set(before.map(({ node }) => node.name)).size).toBe(2);

      // As the visitors ask, through the published port and Caddy, which keeps its connections.
      const args = (load: Load) => `${APP_IMAGE} node /load.mjs '${JSON.stringify(load)}'`;
      const visitors: Load = {
        url: `http://127.0.0.1:${PORT}/`,
        workers: 8,
        seconds: 45,
        hold: 20,
      };
      manager.run(`docker run --detach --name visitors --network host ${args(visitors)}`);
      // And straight to the service's address, from the stack's own network.
      const inside = {
        direct: { url: "http://app:3000/", workers: 8, seconds: 45, hold: 20 },
        within: { url: "http://app:3000/", workers: 12, hold: 12_000 },
        beyond: { url: "http://app:3000/", workers: 12, hold: 45_000 },
      } satisfies Record<string, Load>;
      for (const [name, load] of Object.entries(inside)) {
        manager.run(
          `docker service create --quiet --detach --name ${name} --network ${STACK}_edge --restart-condition none --constraint node.id==${manager.id} --no-resolve-image ${args(load)}`,
        );
      }
      await until("the open requests", () =>
        Object.keys(inside).every((name) => swarm.containers(name).length === 1),
      );
      await sleep(1_500);

      const scaled = Date.now();
      manager.run(`docker service scale --detach ${APP}=1`);
      await sleep(60_000);
      const now = Math.ceil(Date.now() / 1_000);
      const result = (command: string) => JSON.parse(manager.run(command)) as LoadResult;
      const seen = {
        visitors: result("docker logs visitors"),
        ...(Object.fromEntries(
          Object.keys(inside).map((name) => [name, result(`docker service logs --raw ${name}`)]),
        ) as Record<keyof typeof inside, LoadResult>),
      };

      // What each node's Docker did to the copies: a signal, and how the container ended.
      const events = swarm.nodes.flatMap((node) =>
        node
          .run(
            `docker events --since ${Math.floor(scaled / 1_000)} --until ${now} --filter type=container --filter event=kill --filter event=die --format '{{json .}}'`,
          )
          .split("\n")
          .filter((line) => line !== "")
          .map(
            (line) =>
              JSON.parse(line) as {
                Action: string;
                timeNano: number;
                Actor: { ID: string; Attributes: Record<string, string> };
              },
          )
          .filter(({ Actor }) => Actor.Attributes["com.docker.swarm.service.name"] === APP),
      );
      const kept = new Set(swarm.containers(APP).map(({ id }) => id));
      expect(kept.size).toBe(1);
      const removed = before.filter(({ id }) => !kept.has(id)).map(({ id }) => id);
      expect(removed).toHaveLength(2);

      for (const id of removed) {
        const of = (action: string, signal?: string) =>
          events.find(
            ({ Action, Actor }) =>
              Action === action &&
              Actor.ID.startsWith(id) &&
              (signal === undefined || Actor.Attributes.signal === signal),
          );
        const at = (event: ReturnType<typeof of>) => (event?.timeNano ?? Number.NaN) / 1e6;
        const term = at(of("kill", "15"));
        const killed = at(of("kill", "9"));
        const last = (load: LoadResult) => load.tasks[id]?.lastStart ?? Number.NaN;
        const cut = seen.beyond.failures.filter(({ task }) => task === id);
        console.log(
          `[scale-in] ${id}: SIGTERM ${Math.round(term - scaled)} ms after the scale; the last new connection ${Math.round(last(seen.direct) - scaled)} ms, the last request through Caddy ${Math.round(last(seen.visitors) - scaled)} ms after it; SIGKILL ${Math.round(killed - term)} ms after SIGTERM (stop time ${grace} ms), ${cut.length} open requests cut.`,
        );
        // Out of the service's address first, SIGTERM about two seconds later, SIGKILL after the
        // stop time.
        expect(last(seen.direct)).toBeLessThan(term);
        expect(term - scaled).toBeGreaterThan(1_500);
        expect(term - scaled).toBeLessThan(8_000);
        expect(killed - term).toBeGreaterThan(grace - 1_000);
        expect(killed - term).toBeLessThan(grace + 4_000);
        // A request that was open at SIGTERM and ends within the stop time is answered.
        expect(seen.within.tasks[id]?.lastEnd).toBeGreaterThan(term);
        // One that takes longer is cut when the copy is killed, not before.
        expect(cut.length).toBeGreaterThan(0);
        for (const { end } of cut) expect(end).toBeGreaterThan(killed - 1_000);
      }
      console.log(
        `[scale-in] requests: ${seen.visitors.total} through Caddy, ${seen.direct.total} straight to the service.`,
      );
      expect(seen.visitors.failures).toEqual([]);
      expect(seen.direct.failures).toEqual([]);
      expect(seen.within).toMatchObject({ total: 12, failures: [] });
      expect(seen.visitors.total).toBeGreaterThan(500);
      expect(seen.direct.total).toBeGreaterThan(500);
      // The copy that stays answers all of its own, however long.
      expect(seen.beyond.failures.every(({ task }) => removed.includes(task ?? ""))).toBe(true);
    },
    15 * MINUTES,
  );
});
