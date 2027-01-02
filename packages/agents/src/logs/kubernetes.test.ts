/*
 * `opscrew logs` of a database in the app's namespace and of its snapshots (feature 125): which
 * container of a Pod it reads. The app's own pods are in `../kubernetes/ops.test.ts`.
 */
import { OPSCREW_DATABASE_LABEL } from "@opscrew/connector-kubernetes";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, FakeK8sCluster, testKubernetesPlan } from "../testing";
import { kubernetesLogs } from "./kubernetes";

const plan = testKubernetesPlan({ database: { sizeGb: 1 }, deployed: true });

const pod = (
  name: string,
  component: string,
  containers: string[],
  initContainers: string[] = [],
  labels: Record<string, string> = {},
) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: {
    name,
    namespace: "shop-prod",
    labels: {
      "opscrew.dev/app": "shop",
      "opscrew.dev/env": "prod",
      "opscrew.dev/component": component,
      ...labels,
    },
  },
  spec: {
    containers: containers.map((container) => ({ name: container })),
    initContainers: initContainers.map((container) => ({ name: container })),
  },
});

const PODS = [
  pod("shop-web-1", "web", ["web"], ["wait-db"]),
  pod("shop-db-db-0", "database", ["database", "setup"], [], { [OPSCREW_DATABASE_LABEL]: "db" }),
  pod("shop-snapshot-1-x", "snapshot", ["upload"], ["wait-db", "dump-db"]),
];

async function read(service: string | undefined, logs: Record<string, string>, previous?: true) {
  const deps = await createTestPhaseDeps();
  const cluster = new FakeK8sCluster({
    namespace: "shop-prod",
    liveObjects: PODS,
    containerLogs: logs,
  });
  const got = await kubernetesLogs(deps, plan, {
    tail: 20,
    ...(service !== undefined && { service }),
    ...(previous !== undefined && { previous }),
    kubernetes: { client: cluster.createClient(deps.redactor) },
  });
  const lines: string[] = [];
  for await (const line of got) lines.push(`${line.service}: ${line.text}`);
  return { lines, asked: cluster.logRequests.map(({ query }) => query?.container) };
}

describe("the container `opscrew logs` reads in a cluster", () => {
  it("is the app's own, not the one that waited for the database", async () => {
    const { lines, asked } = await read(undefined, {
      "shop-web-1/web": "2027-01-02T10:00:00Z listening\n",
    });
    expect(lines).toEqual(["web: listening"]);
    expect(asked).toEqual(["web"]);
  });

  it("is the database's and its setup's for the service's name", async () => {
    const { lines } = await read("db", {
      "shop-db-db-0/database": "2027-01-02T10:00:01Z ready to accept connections\n",
      "shop-db-db-0/setup": "2027-01-02T10:00:02Z could not create the extension\n",
    });
    expect(lines).toEqual([
      "db: ready to accept connections",
      "db/setup: could not create the extension",
    ]);
  });

  it("shows the database's earlier log though its setup never stopped", async () => {
    const { lines } = await read(
      "db",
      { "shop-db-db-0/database": "2027-01-02T10:00:01Z out of memory\n" },
      true,
    );
    expect(lines).toEqual(["db: out of memory"]);
  });

  it("is each dump and the upload for a snapshot, also before the upload began", async () => {
    const { lines } = await read("snapshot", {
      "shop-snapshot-1-x/dump-db": "2027-01-02T10:00:01Z the dump of db failed\n",
    });
    expect(lines).toEqual(["snapshot/dump-db: the dump of db failed"]);
  });

  it("says what the cluster says when no container has a log", async () => {
    await expect(read("db", {})).rejects.toThrow(/has no log yet/);
  });

  it("lists the databases among the names to choose from", async () => {
    await expect(read("nope", {})).rejects.toMatchObject({
      hint: expect.stringMatching(/\bdb\b.*\bsnapshot\b/),
    });
  });
});
