/**
 * Whether Nginx and OpenLiteSpeed in front of the app keep reaching it (feature 113, T11326;
 * research R6.8) on a real Swarm: over an update, which leaves the app's service its address, and
 * after the service was removed and deployed again, which gives it another. The Swarm is a container
 * of its own, never this computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { portainerImageVersion } from "../portainer-target/stack";
import { skipReason } from "../workflow/__fixtures__/sh";
import { APP_IMAGE, type DindSwarm, dindSwarm, MINUTES, until } from "./__fixtures__/dind";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the app's address behind an edge: ${reason}`);

const PORT = 8080;
const STACK = "opscrew-shop";
const APP = `${STACK}_app`;

describe.skipIf(Boolean(reason)).each(["nginx", "openlitespeed"] as const)(
  "the app's address behind %s on a real Swarm",
  (edge) => {
    let swarm: DindSwarm;
    const service = `${STACK}_${edge}`;
    beforeAll(async () => {
      swarm = await dindSwarm();
      swarm.buildApp();
    }, 10 * MINUTES);
    afterAll(() => swarm?.remove());

    const base = portainerTestPlan({ web: { mode: "proxy", port: PORT } });
    const plan: DeployPlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true, edge },
      deploy: { ...base.deploy, snapshots: false },
    });
    /** The id of the app's container that answered through the edge, or how it failed. */
    const site = () =>
      swarm.manager.run(
        `wget -qO- -T 5 --header 'Host: shop.example.com' http://127.0.0.1:${PORT}/ 2>&1 || true`,
      );
    /** The version the edge serves. */
    const version = () =>
      swarm.manager.run(
        `wget -qO- -T 5 --header 'Host: shop.example.com' http://127.0.0.1:${PORT}/.well-known/opscrew-version 2>/dev/null || true`,
      );
    const answers = () => swarm.containers(APP).some(({ id }) => site().startsWith(id));
    /** The address of the app's service on the network it shares with the edge. */
    const address = () => {
      const network = swarm.manager.run(`docker network inspect --format '{{.Id}}' ${STACK}_edge`);
      const addresses = JSON.parse(
        swarm.manager.run(`docker service inspect --format '{{json .Endpoint.VirtualIPs}}' ${APP}`),
      ) as { NetworkID: string; Addr: string }[];
      return addresses.find(({ NetworkID }) => NetworkID === network)?.Addr;
    };
    const edgeContainer = () => swarm.containers(service)[0]?.id;

    it(
      "reaches the app over an update, and after the service was made again",
      async () => {
        // One `docker stack deploy` on an empty Swarm: the web server starts beside the app, before
        // the stack's `stamp` wrote the version it serves.
        const digest = swarm.push();
        const deploy = () => swarm.deploy(plan, {}, { digest });
        deploy();
        await swarm.up(APP);
        await swarm.up(service);
        await until("the site", answers);
        const expected = portainerImageVersion(`ghcr.io/acme/shop@${digest}`);
        await until("the version", () => version() === expected, 60);
        const tasks = swarm.manager.run(
          `docker service ps --format '{{.CurrentState}} {{.Error}}' ${service}`,
        );
        console.log(`[edge address] ${edge}'s tasks since the first deploy: ${tasks}`);
        expect(tasks.split("\n")).toEqual([expect.stringMatching(/^Running /)]);
        const [first, edgeBefore] = [address(), edgeContainer()];

        const old = swarm.containers(APP)[0]?.id;
        swarm.manager.run(`docker service update --quiet --force ${APP}`);
        await until("the new copy", () => {
          const copies = swarm.containers(APP);
          return copies.length === 1 && copies[0]?.id !== old;
        });
        await until("the site after an update", answers, 30);
        expect(address()).toBe(first);

        // The app's service alone is removed. Another service takes its address before the next deploy.
        swarm.manager.run(`docker service rm ${APP}`);
        await until("the app is gone", () => swarm.containers(APP).length === 0);
        swarm.manager.run(
          `docker service create --quiet --detach --name other --network ${STACK}_edge --no-resolve-image ${APP_IMAGE} sleep 3600`,
        );
        await swarm.up("other");
        deploy();
        await swarm.up(APP);
        expect(address()).not.toBe(first);
        expect(edgeContainer()).toBe(edgeBefore);

        const made = Date.now();
        let back: number | undefined;
        while (back === undefined && Date.now() - made < 2 * MINUTES) {
          if (answers()) back = Math.round((Date.now() - made) / 1_000);
          else await sleep(2_000);
        }
        console.log(
          `[edge address] ${edge}: ${first} -> ${address()}; ${back === undefined ? `not reached in 2 minutes: ${site().slice(0, 300)}` : `reached after ${back} s`}.`,
        );
        if (edge === "nginx") {
          expect(back).toBeLessThan(30);
          return;
        }
        // OpenLiteSpeed looks the name up only when it starts (ADR 0031): a restart brings it back.
        expect(back).toBeUndefined();
        swarm.manager.run(`docker service update --quiet --force ${service}`);
        await until("the site after the web server's restart", answers, 90);
      },
      20 * MINUTES,
    );
  },
);
