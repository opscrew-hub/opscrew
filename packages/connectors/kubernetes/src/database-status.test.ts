// Feature 125 (T12506, D5, D11): what `opscrew status` and the scheduled check see of a database in
// the namespace. A Pod on a lost node is reported, and nothing ever deletes one.
import { describe, expect, it } from "vitest";
import { observeNamespaceStatus } from "./observe";
import { podProblem } from "./pod-problem";
import { createK8sClient } from "./transport";
import { K8S_RESOURCE_ROUTES, type K8sResource, type K8sTransport } from "./types";

const NAMESPACE = "shop-prod";
const DB = "shop-db-db";
const NOW = Date.parse("2027-01-02T12:00:00Z");
const labels = {
  "opscrew.dev/app": "shop",
  "opscrew.dev/env": "prod",
  "opscrew.dev/component": "database",
  "opscrew.dev/database": "db",
};
const object = (
  apiVersion: string,
  kind: string,
  name: string,
  rest: object = {},
  metadata: object = {},
): K8sResource => ({
  apiVersion,
  kind,
  metadata: { name, namespace: NAMESPACE, labels, ...metadata },
  ...rest,
});
const READY = {
  observedGeneration: 1,
  readyReplicas: 1,
  updatedReplicas: 1,
  currentRevision: "a",
  updateRevision: "a",
};
const set = (status: object = READY, replicas = 1) =>
  object("apps/v1", "StatefulSet", DB, {
    spec: {
      replicas,
      template: { spec: { containers: [{ name: "database", image: "postgres:17.12-alpine" }] } },
    },
    status,
  });
const claim = (status: object = { phase: "Bound" }, metadata: object = {}) =>
  object(
    "v1",
    "PersistentVolumeClaim",
    DB,
    {
      spec: { storageClassName: "fast", resources: { requests: { storage: "10Gi" } } },
      status,
    },
    metadata,
  );
const pod = (status: object, metadata: object = {}, nodeName: string | undefined = "node-1") =>
  object("v1", "Pod", `${DB}-0`, { spec: { nodeName }, status }, metadata);
const running = (ready: boolean) => ({
  phase: "Running",
  conditions: [{ type: "Ready", status: ready ? "True" : "False" }],
  containerStatuses: [{ name: "database", ready: true, state: { running: {} } }],
});
const DOWN = { ...READY, readyReplicas: 0 };

async function observed(live: readonly K8sResource[], denied: readonly string[] = []) {
  const methods: string[] = [];
  const transport: K8sTransport = {
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "a".repeat(64),
    async request({ method, path }) {
      methods.push(method);
      const plural = path.split("/").at(-1) ?? "";
      const kind = K8S_RESOURCE_ROUTES.find((route) => route.plural === plural)?.kind;
      return denied.includes(plural)
        ? { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) }
        : {
            status: 200,
            headers: {},
            body: JSON.stringify({ items: live.filter((item) => item.kind === kind) }),
          };
    },
  };
  const { databases } = await observeNamespaceStatus(
    createK8sClient(transport),
    NAMESPACE,
    { app: "shop", environment: "prod" },
    () => NOW,
  );
  expect(new Set(methods)).toEqual(new Set(["GET"]));
  return databases;
}
const problem = async (...live: K8sResource[]) => (await observed(live))?.[0]?.problem;

describe("a database in the namespace", () => {
  it("is ready, with its image, node and volume", async () => {
    expect(
      await observed([
        set(),
        claim({ phase: "Bound", capacity: { storage: "20Gi" } }),
        pod(running(true)),
      ]),
    ).toEqual([
      {
        database: "db",
        name: DB,
        state: "ready",
        image: "postgres:17.12-alpine",
        node: "node-1",
        volume: { size: "20Gi", storageClassName: "fast" },
      },
    ]);
  });

  it("is only a kept volume once the plan dropped it", async () => {
    expect(await observed([claim()])).toEqual([
      expect.objectContaining({ database: "db", state: "kept" }),
    ]);
    expect(await observed([])).toEqual([]);
  });

  it("is unknown to a login from before the plan had one", async () => {
    expect(await observed([set(), claim()], ["statefulsets"])).toBeUndefined();
    expect(await observed([set(), claim()], ["persistentvolumeclaims"])).toBeUndefined();
  });

  it.each([
    ["the cluster calls it not ready, though its node last said it is", running(false), {}],
    ["its phase is unknown", { phase: "Unknown" }, {}],
    [
      "the Pod the cluster deletes never goes",
      running(true),
      { deletionTimestamp: "2027-01-02T11:50:00Z" },
    ],
  ])("is on a lost node when %s", async (_what, status, metadata) => {
    const found = await problem(set(DOWN), claim(), pod(status, metadata));
    expect(found?.text).toContain("its node doesn't answer");
    // The name may say an address, so it isn't in the words the scheduled check repeats.
    expect(found?.text).not.toContain("node-1");
    expect(found?.detail).toBe("node node-1");
    expect(found?.hint).toContain("kubectl get node node-1");
    expect(found?.hint).toContain("OpsCrew never deletes the Pod by force");
  });

  it("isn't on a lost node while its Pod still has time to stop", async () => {
    const stopping = pod(running(true), { deletionTimestamp: "2027-01-02T11:59:30Z" });
    expect(podProblem(stopping, NOW)).toBeUndefined();
    expect((await problem(set(DOWN), claim(), stopping))?.text).toBe("it is starting");
  });

  it("says what a drained node with its volume needs", async () => {
    const found = await problem(
      set(DOWN),
      claim(),
      pod(
        {
          phase: "Pending",
          conditions: [
            { type: "PodScheduled", status: "False", message: "1 node(s) were unschedulable" },
          ],
        },
        {},
        undefined,
      ),
    );
    expect(found?.text).toBe("no node can take its Pod");
    expect(found?.detail).toBe("1 node(s) were unschedulable");
    expect(found?.hint).toContain("kubectl uncordon");
  });

  it("says when its volume is gone, going or without a disk", async () => {
    expect((await problem(set(DOWN)))?.text).toContain("isn't in the namespace");
    expect((await problem(set(), claim({ phase: "Lost" })))?.text).toContain("lost its disk");
    const going = claim({ phase: "Bound" }, { deletionTimestamp: "2027-01-02T11:00:00Z" });
    expect((await problem(set(), going, pod(running(true))))?.text).toContain(
      "to delete its volume",
    );
  });

  it("says when someone stopped it", async () => {
    const found = await problem(set({ observedGeneration: 1 }, 0), claim());
    expect(found?.text).toContain("scaled to no Pods");
    expect(found?.hint).toContain("--replicas=1");
  });

  it("keeps what its log said apart from OpsCrew's own words", async () => {
    const found = await problem(
      set(DOWN),
      claim(),
      pod({
        containerStatuses: [
          {
            name: "database",
            ready: false,
            state: { waiting: { reason: "CrashLoopBackOff" } },
            lastState: { terminated: { exitCode: 1, message: "a row of the app's" } },
          },
        ],
      }),
    );
    expect(found?.text).toBe('its container "database" keeps stopping, last with exit code 1');
    expect(found?.detail).toBe("a row of the app's");
  });
});
