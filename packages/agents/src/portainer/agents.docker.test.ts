/**
 * Portainer's agent on every node of a Swarm, live: a real Portainer CE that reaches a real,
 * throwaway Swarm of two nodes only through its agents (`tasks.agent`), which hand a call that names
 * no node to whichever of them Portainer reached. Everything OpsCrew does on one node must reach the
 * node that keeps the app's data: provision's volumes, `status` reading the snapshots, the deletion
 * of the data, and the calls about a container. Each node keeps the data in turn, since Portainer may
 * stay with one agent: a call that names none would then be right for one node and wrong for the
 * other.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import {
  applyStackPlan,
  applySwarmScheduleStack,
  inspectPortainer,
  opscrewStackNames,
  type PortainerClient,
  planStackTeardown,
  planSwarmScheduleStack,
  stackPlanHash,
} from "@opscrew/connector-portainer";
import { IMAGES } from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../addons/__fixtures__/swarm-world";
import { MINUTES, type SwarmNodes, swarmNodes } from "../provision/__fixtures__/swarm-nodes";
import { recordPortainerConnection } from "../shared";
import { portainerListing, portainerPlace } from "../snapshot/portainer";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { type RealPortainer, realPortainer } from "./__fixtures__/real";
import { swarmPlan } from "./__fixtures__/swarm";
import { recordSwarmDataNode } from "./swarm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : process.platform !== "linux"
      ? "it needs Docker on Linux"
      : undefined;
if (SKIP !== undefined) console.warn(`Skipping Portainer's agents on a Swarm: ${SKIP}.`);

const STACK = "opscrew-shop";
const VOLUMES = [`${STACK}_snapshots`, `${STACK}_cache_data`];
/** Rounds on each node: an agent picked at random would be the right one in all of them once in 4,096. */
const ROUNDS = 12;

describe.skipIf(SKIP !== undefined)("a Swarm behind Portainer's agent on every node", () => {
  let nodes: SwarmNodes;
  let portainer: RealPortainer;
  let client: PortainerClient;
  let environmentId = 0;
  const ids = new Map<string, string>();

  /** The app's volumes on `node`, each with the stack it is labelled with. */
  const volumesOn = (node: string) =>
    nodes
      .shell(
        node,
        `docker volume ls --filter name=${STACK}_ --format '{{.Name}} {{.Label "com.docker.stack.namespace"}}'`,
      )
      .split("\n")
      .filter((line) => line !== "")
      .sort();

  beforeAll(async () => {
    nodes = await swarmNodes();
    portainer = await realPortainer(nodes, { agents: true });
    client = portainer.client(portainer.endpoint, portainer.token, {});
    ({ environmentId } = portainer);
    for (const line of nodes
      .onManager("node", "ls", "--format", "{{.Hostname}} {{.ID}}")
      .split("\n")) {
      const [name = "", id = ""] = line.split(" ");
      ids.set(name, id);
    }
    // The agents find each other after they start.
    await waitFor("both agents", async () => {
      const seen = (await client.listContainers(environmentId)).map(({ nodeName }) => nodeName);
      return nodes.names.every((name) => seen.includes(name)) ? true : undefined;
    });
  }, 20 * MINUTES);
  afterAll(async () => {
    portainer?.remove();
    await nodes?.remove();
  }, 5 * MINUTES);

  it.each([0, 1])(
    "creates, reads and deletes the app's volumes on the node that keeps its data (node %i)",
    {
      timeout: 25 * MINUTES,
    },
    async (at) => {
      const data = nodes.names[at] as string;
      const other = nodes.names[1 - at] as string;
      const dataNodeId = ids.get(data) as string;
      const node = await client.swarmNodeName(environmentId, dataNodeId);
      expect(node).toBe(data);

      // Another node's volume of the same name, which is none of the app's.
      const decoy = `${VOLUMES[0]} theirs`;
      nodes.shell(
        other,
        `docker volume create --label com.docker.stack.namespace=theirs ${VOLUMES[0]}`,
      );
      const deps = await createTestPhaseDeps({
        env: { PORTAINER_API_KEY: portainer.token },
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const plan = swarmPlan({ environmentId });
      await recordPortainerConnection(deps.paths, {
        url: portainer.endpoint.url,
        certFingerprint: portainer.endpoint.certFingerprint,
        environmentId,
        environmentName: "swarm",
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "tunnel" },
        swarm: true,
      });
      await recordSwarmDataNode(deps.paths, dataNodeId);

      const compose = `# OpsCrew-Managed: swarm-snapshot-schedule
services:
  loop:
    image: ${IMAGES.busybox.ref}
    deploy:
      placement:
        constraints: ["node.id == ${dataNodeId}"]
`;
      // The schedule's stack itself changes nothing here: only what comes before it is looked at.
      const withoutStack: Parameters<typeof applySwarmScheduleStack>[0] = {
        listVolumes: client.listVolumes,
        createStackVolume: client.createStackVolume,
        removeStack: client.removeStack,
        updateStringStack: client.updateStringStack,
        createSwarmStringStack: async () =>
          ({ id: 1 }) as Awaited<ReturnType<PortainerClient["createSwarmStringStack"]>>,
      };
      for (let round = 1; round <= ROUNDS; round++) {
        const what = `round ${round}`;
        // Provision.
        const schedule = planSwarmScheduleStack(
          { stacks: [] },
          {
            app: "shop",
            environmentId,
            swarmId: "swarm",
            action: "install",
            compose,
            volumes: { names: VOLUMES, node },
          },
        );
        const approvedHash = stackPlanHash(schedule);
        await applySwarmScheduleStack(withoutStack, schedule, { approvedHash, compose });
        expect(volumesOn(data), what).toEqual(VOLUMES.map((name) => `${name} ${STACK}`).sort());
        expect(volumesOn(other), what).toEqual([decoy]);

        // `opscrew status` and `opscrew snapshot list`, as on another run.
        const id = `20261015T${String(round).padStart(2, "0")}0000Z`;
        const about = {
          id,
          kind: "scheduled",
          taken: "2026-10-15T00:00:00Z",
          version: "",
          services: [{ name: "cache", kind: "valkey", file: "cache.rdb", size: 5 }],
        };
        nodes.shell(
          data,
          `cd "$(docker volume inspect --format '{{.Mountpoint}}' ${VOLUMES[0]})" && mkdir ${id} && cat > ${id}/about.json`,
          JSON.stringify(about),
        );
        const place = await portainerPlace({
          deps,
          plan,
          environment: "prod",
          flags: "",
          services: { portainer: { client: portainer.client } },
        });
        expect(
          (await portainerListing(place)).abouts.map((snapshot) => snapshot.id),
          what,
        ).toEqual([id]);

        // `opscrew destroy --delete-data`.
        const facts = await inspectPortainer(client, {
          environmentId,
          names: opscrewStackNames("shop"),
          allowSwarm: true,
        });
        const teardown = planStackTeardown(
          facts,
          { stacks: [], volumes: VOLUMES },
          { app: "shop", deleteData: true, node },
        );
        expect(teardown.changes.find((change) => change.id === "volumes")?.state, what).toBe(
          "change",
        );
        const gone = await applyStackPlan(client, teardown, {
          approvedHash: stackPlanHash(teardown),
          secrets: { env: {} },
          valueKey: new Uint8Array(32).fill(7),
        });
        expect(gone.record.volumes, what).toEqual([]);
        expect(volumesOn(data), what).toEqual([]);
        expect(volumesOn(other), what).toEqual([decoy]);
      }
      nodes.shell(other, `docker volume rm ${VOLUMES[0]}`);
    },
  );

  it("hands a call that names no node to an agent that may be another node's", {
    timeout: 5 * MINUTES,
  }, async () => {
    const landed = { manager: 0, worker: 0 };
    const nowhere = client.dockerProxyTransport(environmentId, undefined);
    for (let n = 1; n <= ROUNDS; n++) {
      const name = `${STACK}_anywhere${n}`;
      const made = await nowhere.request({
        method: "POST",
        path: "/volumes/create",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Name: name }),
      });
      made.body.resume();
      const [manager, worker] = nodes.names.map((node) =>
        volumesOn(node).some((line) => line.startsWith(name)),
      );
      if (manager) landed.manager += 1;
      if (worker) landed.worker += 1;
    }
    for (const node of nodes.names) {
      nodes.shell(
        node,
        `docker volume ls -q --filter name=${STACK}_anywhere | xargs -r docker volume rm`,
      );
    }
    console.log("Where calls that name no node went:", JSON.stringify(landed));
    // Whichever way they went, at least one of the two nodes was missed.
    expect(landed.manager + landed.worker).toBe(ROUNDS);
  });

  it("reaches a container on either node, its commands, logs and figures", {
    timeout: 10 * MINUTES,
  }, async () => {
    nodes.onManager(
      ...["service", "create", "--quiet", "--name", `${STACK}_db`, "--mode", "global"],
      ...["--label", `com.docker.stack.namespace=${STACK}`],
      ...["--container-label", `com.docker.stack.namespace=${STACK}`, IMAGES.busybox.ref],
      ...["sh", "-c", 'echo "on $(cat /etc/hostname)"; exec sleep 3600'],
    );
    const tasks = await waitFor("a task on each node", async () => {
      const found = (await client.listContainers(environmentId)).filter(
        ({ swarm, running }) => running && swarm?.service === `${STACK}_db`,
      );
      return found.length === 2 ? found : undefined;
    });
    expect(tasks.map(({ nodeName }) => nodeName).sort()).toEqual([...nodes.names].sort());
    for (const { id, nodeName, swarm } of tasks) {
      expect(ids.get(nodeName ?? "")).toBe(swarm?.node);
      for (let round = 1; round <= ROUNDS; round++) {
        const said = await client.containerExecOutput(environmentId, id, {
          command: ["cat", "/etc/hostname"],
          node: nodeName,
        });
        expect(said).toEqual({ exitCode: 0, output: expect.stringContaining(id.slice(0, 12)) });
        const inspected = await client.containerInspect(environmentId, id, nodeName);
        expect(inspected.state).toBe("running");
        const [line] = await client.containerLogs(environmentId, id, { tail: 1, node: nodeName });
        expect(line?.line).toBe(`on ${id.slice(0, 12)}`);
      }
      expect(
        (await client.containerStats(environmentId, id, nodeName)).memoryUsedBytes,
      ).toBeGreaterThan(0);
    }
    nodes.onManager("service", "rm", `${STACK}_db`);
  });
});
