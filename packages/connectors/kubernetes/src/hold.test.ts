// Feature 125 (T12504): the hold on an app while a restore replaces its data, and how its pods stop
// and start again.
import { describe, expect, it } from "vitest";
import {
  assertNotHeld,
  endK8sHold,
  markSetAside,
  readK8sHold,
  runningWorkloads,
  startWorkloads,
  stopWorkloads,
  takeK8sHold,
  updateK8sHold,
} from "./hold";
import { ownerLabels } from "./ownership";
import { createK8sClient } from "./transport";
import type { K8sResource } from "./types";

const NAMESPACE = "shop-prod";
const OWNER = { app: "shop", environment: "prod" };
const labels = (component: string) => ({
  ...ownerLabels(OWNER),
  "opscrew.dev/component": component,
});
const PLURALS: Record<string, string> = {
  configmaps: "ConfigMap",
  deployments: "Deployment",
  cronjobs: "CronJob",
  pods: "Pod",
  persistentvolumeclaims: "PersistentVolumeClaim",
};
const object = (kind: string, name: string, component: string, rest: object = {}) =>
  ({
    apiVersion: kind === "Deployment" ? "apps/v1" : kind === "CronJob" ? "batch/v1" : "v1",
    kind,
    ...rest,
    metadata: {
      name,
      namespace: NAMESPACE,
      labels: labels(component),
      ...(rest as { metadata?: object }).metadata,
    },
  }) as K8sResource;

/**
 * A namespace that keeps its objects and takes merge patches as Kubernetes does. `busy` is how often it
 * writes to an object itself just before its fields get another owner.
 */
function namespace(live: readonly K8sResource[], { busy = 0 } = {}) {
  const objects = new Map(live.map((each) => [`${each.kind} ${each.metadata.name}`, each]));
  const merge = (into: Record<string, unknown>, patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      const old = into[key];
      if (value === null) delete into[key];
      else if (typeof value === "object" && !Array.isArray(value)) {
        into[key] = merge({ ...(old as Record<string, unknown> | undefined) }, value as never);
      } else into[key] = value;
    }
    return into;
  };
  const answer = (status: number, body: unknown) => ({
    status,
    headers: {},
    body: JSON.stringify(body),
  });
  const client = createK8sClient({
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "a".repeat(64),
    async request({ method, path, body }) {
      const [last = "", before = ""] = path.split("/").reverse();
      const list = PLURALS[last];
      if (method === "GET" && list !== undefined) {
        return answer(200, { items: [...objects.values()].filter(({ kind }) => kind === list) });
      }
      if (method === "POST") {
        const made = JSON.parse(body ?? "") as K8sResource;
        made.metadata.uid = `uid-${objects.size}`;
        const key = `${made.kind} ${made.metadata.name}`;
        if (objects.has(key)) return answer(409, { reason: "AlreadyExists" });
        objects.set(key, made);
        return answer(201, made);
      }
      const key = `${PLURALS[before]} ${last}`;
      const found = objects.get(key);
      if (found === undefined) return answer(404, { reason: "NotFound" });
      const sent = JSON.parse(body ?? "{}") as Record<string, unknown>;
      const { uid } = ((method === "DELETE" ? sent.preconditions : sent.metadata) ?? {}) as {
        uid?: string;
      };
      if (uid !== undefined && uid !== found.metadata.uid)
        return answer(409, { reason: "Conflict" });
      const { managedFields } = (sent.metadata ?? {}) as { managedFields?: unknown };
      if (managedFields !== undefined && busy-- > 0) return answer(409, { reason: "Conflict" });
      if (method === "DELETE") {
        objects.delete(key);
        return answer(200, {});
      }
      const next = merge(structuredClone(found) as never, sent) as unknown as K8sResource;
      objects.set(key, next);
      return answer(200, next);
    },
  });
  return { client, objects };
}

describe("the hold on an app in a cluster", () => {
  const hold = { name: "shop-hold", labels: labels("hold"), held: "restore", data: { run: "1" } };

  it("is one at a time, says who has it, and ends only as the same one", async () => {
    const { client, objects } = namespace([]);
    await assertNotHeld(client, NAMESPACE, OWNER);
    const taken = await takeK8sHold(client, NAMESPACE, OWNER, hold);
    await expect(assertNotHeld(client, NAMESPACE, OWNER, "nothing was deployed")).rejects.toThrow(
      /^A restore holds shop \(prod\) .* so nothing was deployed\.$/,
    );
    await expect(takeK8sHold(client, NAMESPACE, OWNER, hold)).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew restore --undo"),
    });
    await expect(assertNotHeld(client, NAMESPACE, OWNER)).rejects.toMatchObject({
      hint: expect.stringContaining("`opscrew restore --undo --env prod`"),
    });
    await updateK8sHold(client, NAMESPACE, taken, { phase: "loaded" });
    const live = await readK8sHold(client, NAMESPACE, OWNER);
    expect(live).toMatchObject({ uid: taken.uid, data: { run: "1", phase: "loaded" } });

    // Another restore's hold stays.
    const old = { ...taken, uid: "uid-old" };
    await expect(updateK8sHold(client, NAMESPACE, old, { phase: "loading" })).rejects.toThrow();
    await endK8sHold(client, NAMESPACE, old).catch(() => undefined);
    expect(objects.size).toBe(1);
    await endK8sHold(client, NAMESPACE, taken);
    expect(await readK8sHold(client, NAMESPACE, OWNER)).toBeUndefined();
  });

  it("marks a volume that may hold data set aside, and takes only that mark away", async () => {
    const claim = object("PersistentVolumeClaim", "shop-db-db", "database", {
      metadata: { annotations: { "example.com/owner": "team" } },
    });
    const { client, objects } = namespace([claim]);
    const annotations = () =>
      objects.get("PersistentVolumeClaim shop-db-db")?.metadata.annotations ?? {};
    await markSetAside(client, NAMESPACE, "shop-db-db", "before_1");
    expect(annotations()).toEqual({
      "example.com/owner": "team",
      "opscrew.dev/set-aside": "before_1",
    });
    await markSetAside(client, NAMESPACE, "shop-db-db", undefined);
    expect(annotations()).toEqual({ "example.com/owner": "team" });
  });
});

describe("the app's pods while it is held", () => {
  const fields = (manager: string, operation: string, spec: object) => ({
    manager,
    operation,
    fieldsV1: { "f:spec": spec },
  });
  const app = (options = {}) =>
    namespace(
      [
        object("Deployment", "shop-web", "web", {
          spec: { replicas: 3 },
          metadata: {
            managedFields: [fields("opscrew", "Apply", { "f:replicas": {}, "f:template": {} })],
          },
        }),
        object("Deployment", "shop-worker", "worker", { spec: { replicas: 0 } }),
        object("Deployment", "shop-tunnel", "tunnel", { spec: { replicas: 1 } }),
        object("CronJob", "shop-nightly", "cron", { spec: { schedule: "0 0 * * *" } }),
        object("CronJob", "shop-off", "cron", { spec: { suspend: true } }),
        object("Pod", "shop-db-db-0", "database", { status: { phase: "Running" } }),
        object("Pod", "shop-drill-1", "drill", { status: { phase: "Running" } }),
        object("Pod", "shop-drill-check-1", "drill-check", { status: { phase: "Running" } }),
        object("Pod", "shop-done", "cron", { status: { phase: "Succeeded" } }),
      ],
      options,
    );
  const spec = (objects: Map<string, K8sResource>, key: string) => objects.get(key)?.spec;

  it("stop, without the database's and the tunnel's, and start as they were", async () => {
    // The cluster writes a Deployment's status while its pods start.
    const { client, objects } = app({ busy: 3 });
    const before = await runningWorkloads(client, NAMESPACE, OWNER);
    expect(before).toEqual([
      { kind: "Deployment", name: "shop-web", replicas: 3, owned: true },
      { kind: "CronJob", name: "shop-nightly" },
    ]);
    await stopWorkloads(client, NAMESPACE, OWNER, before);
    expect(spec(objects, "Deployment shop-web")).toMatchObject({ replicas: 0 });
    expect(spec(objects, "Deployment shop-tunnel")).toMatchObject({ replicas: 1 });
    expect(spec(objects, "CronJob shop-nightly")).toMatchObject({ suspend: true });

    // As Kubernetes has it then: the number of pods is the hold's field now.
    const web = objects.get("Deployment shop-web") as K8sResource;
    web.metadata.managedFields = [
      fields("opscrew", "Apply", { "f:template": {} }),
      fields("opscrew-hold", "Update", { "f:replicas": {} }),
    ];
    await startWorkloads(client, NAMESPACE, before);
    expect(spec(objects, "Deployment shop-web")).toMatchObject({ replicas: 3 });
    expect(objects.get("Deployment shop-web")?.metadata.managedFields).toEqual([
      fields("opscrew", "Apply", { "f:template": {}, "f:replicas": {} }),
    ]);
    expect(spec(objects, "CronJob shop-nightly")).toEqual({ schedule: "0 0 * * *" });
    expect(spec(objects, "Deployment shop-worker")).toMatchObject({ replicas: 0 });
  });

  it("are waited for, and named when one doesn't end", async () => {
    const { client, objects } = app();
    objects.set("Pod stuck", object("Pod", "stuck", "web", { status: { phase: "Running" } }));
    let now = 0;
    const options = (ends: number) => ({
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
        if (now >= ends) objects.delete("Pod stuck");
      },
    });
    await expect(stopWorkloads(client, NAMESPACE, OWNER, [], options(1e9))).rejects.toThrow(
      /these pods still run in namespace "shop-prod": stuck\./,
    );
    expect(now).toBe(5 * 60_000);
    await stopWorkloads(client, NAMESPACE, OWNER, [], options(now + 10_000));
  });
});
