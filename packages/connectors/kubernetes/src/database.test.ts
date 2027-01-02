// Feature 125 (T12501): a database in the app's namespace. Its volume is never deleted or replaced,
// and its rights are asked for before any change.
import type { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { applyK8s } from "./apply";
import {
  deleteVolume,
  OPSCREW_DATABASE_COMPONENT,
  OPSCREW_DATABASE_LABEL,
  waitForStatefulSet,
} from "./database";
import { K8sPlanSchema } from "./hash";
import { ownerLabels } from "./ownership";
import { type PlanK8sInput, type PlanK8sResult, planK8s } from "./plan";
import {
  BOOTSTRAP_ROLE_RULES,
  DATABASE_ROLE_RULES,
  expandPolicyRules,
  renderBootstrapRbac,
} from "./rbac";
import { OPSCREW_DRILL_SCHEDULE_COMPONENT } from "./scratch";
import { createK8sClient } from "./transport";
import {
  K8S_RESOURCE_ROUTES,
  type K8sResource,
  type K8sTransport,
  OPSCREW_COMPONENT_LABEL,
} from "./types";

const OWNER = { app: "shop", environment: "prod" };
const NAMESPACE = "shop-prod";
const VALUE_KEY = new Uint8Array(32).fill(0x42);
const DB = "shop-db-db";

const labels = {
  ...ownerLabels(OWNER),
  [OPSCREW_COMPONENT_LABEL]: OPSCREW_DATABASE_COMPONENT,
  [OPSCREW_DATABASE_LABEL]: "db",
};
const object = (apiVersion: string, kind: string, name: string, rest: object = {}): K8sResource =>
  ({
    apiVersion,
    kind,
    metadata: { name, namespace: NAMESPACE, labels },
    ...rest,
  }) as K8sResource;
const claim = (storage = "10Gi", storageClassName?: string): K8sResource =>
  object("v1", "PersistentVolumeClaim", DB, {
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage } },
      ...(storageClassName !== undefined && { storageClassName }),
    },
  });
const statefulSet = (image = "postgres:17") =>
  object("apps/v1", "StatefulSet", DB, {
    spec: { template: { spec: { containers: [{ name: "database", image }] } } },
  });
const service = object("v1", "Service", DB, { spec: { clusterIP: "None" } });
const secret = object("v1", "Secret", DB, { type: "Opaque" });
const web = (): K8sResource => {
  const deployment = object("apps/v1", "Deployment", "shop-web", { spec: { replicas: 1 } });
  return { ...deployment, metadata: { ...deployment.metadata, labels: ownerLabels(OWNER) } };
};

const READY = {
  observedGeneration: 1,
  readyReplicas: 1,
  updatedReplicas: 1,
  currentRevision: "a",
  updateRevision: "a",
};

/** A namespace that keeps what is applied, and a login that `denied` takes rights from. */
function namespaceWith(
  live: readonly K8sResource[] = [],
  {
    denied = () => false,
    refuse,
    inUse = () => false,
    created = () => undefined,
  }: {
    denied?: (right: { verb: string; resource: string }) => boolean;
    refuse?: (applied: K8sResource) => { status: number; message: string } | undefined;
    inUse?: (deleted: K8sResource) => boolean;
    /** Told of each object made, such as to change another one meanwhile. */
    created?: (made: K8sResource) => void;
  } = {},
) {
  const objects = new Map(live.map((item) => [`${item.kind}/${item.metadata.name}`, item]));
  const changes: string[] = [];
  const answer = (status: number, body: unknown) => ({
    status,
    headers: {},
    body: JSON.stringify(body),
  });
  const transport: K8sTransport = {
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "a".repeat(64),
    async request({ method, path, query, body, headers }) {
      if (path.endsWith("/selfsubjectaccessreviews")) {
        const { namespace, verb, resource } = JSON.parse(body ?? "{}").spec.resourceAttributes;
        const extra = resource === "rolebindings" || resource === "serviceaccounts";
        const allowed = namespace === NAMESPACE && !extra && !denied({ verb, resource });
        return answer(201, { status: { allowed } });
      }
      const [plural, name] = path.split(`/namespaces/${NAMESPACE}/`)[1]?.split("/") ?? [];
      const route = K8S_RESOURCE_ROUTES.find((candidate) => candidate.plural === plural);
      if (route === undefined || plural === undefined) return answer(404, { reason: "NotFound" });
      const verb = method === "GET" ? (name === undefined ? "list" : "get") : method.toLowerCase();
      if (denied({ verb, resource: plural })) return answer(403, { reason: "Forbidden" });
      if (method === "POST") {
        const made = JSON.parse(body ?? "{}") as K8sResource;
        const key = `${route.kind}/${made.metadata.name}`;
        if (objects.has(key)) return answer(409, { reason: "AlreadyExists" });
        const status = { conditions: [{ type: "Complete", status: "True" }] };
        const kept = {
          ...made,
          metadata: { ...made.metadata, uid: `uid-${made.metadata.name}` },
          ...(route.kind === "Job" && { status }),
        };
        changes.push(`create ${key}`);
        objects.set(key, kept);
        created(kept);
        return answer(201, kept);
      }
      if (name === undefined) {
        const wanted = String(query?.labelSelector ?? "")
          .split(",")
          .filter((pair) => pair !== "")
          .map((pair) => pair.split("="));
        const items = [...objects.values()].filter(
          (item) =>
            item.kind === route.kind &&
            wanted.every(([label = "", value]) => item.metadata.labels?.[label] === value),
        );
        return answer(200, { items });
      }
      const key = `${route.kind}/${name}`;
      if (method === "PATCH") {
        const applied = JSON.parse(body ?? "{}") as K8sResource;
        const refused = refuse?.(applied);
        if (refused !== undefined) return answer(refused.status, { message: refused.message });
        const before = objects.get(key);
        if (headers?.["Content-Type"]?.startsWith("application/merge-patch") && before) {
          const metadata = { ...before.metadata, ...applied.metadata };
          objects.set(key, { ...before, metadata });
          changes.push(`mark ${key}`);
          return answer(200, objects.get(key));
        }
        const merged = {
          ...before,
          ...applied,
          ...(route.kind === "StatefulSet" && { status: READY }),
          ...(route.kind === "Deployment" && {
            status: {
              observedGeneration: 1,
              replicas: 1,
              updatedReplicas: 1,
              availableReplicas: 1,
            },
          }),
        };
        if (query?.dryRun === undefined) {
          changes.push(`apply ${key}`);
          objects.set(key, merged);
        }
        return answer(200, merged);
      }
      const item = objects.get(key);
      if (item === undefined) return answer(404, { reason: "NotFound" });
      if (method === "DELETE") {
        const { preconditions } = JSON.parse(body ?? "{}");
        if (preconditions?.uid !== undefined && preconditions.uid !== item.metadata.uid) {
          return answer(409, { reason: "Conflict" });
        }
        changes.push(`delete ${key}`);
        // A volume stays until no Pod uses it.
        if (inUse(item)) return answer(200, item);
        objects.delete(key);
      }
      return answer(200, item);
    },
  };
  return { client: createK8sClient(transport), objects, changes };
}

const password = () => fakeSecret("generic-password", "k8s-database");
const input = (overrides: Partial<PlanK8sInput> = {}): PlanK8sInput => ({
  action: "apply",
  ...OWNER,
  namespace: NAMESPACE,
  manifests: [claim(), statefulSet(), service, web()],
  secrets: [{ name: DB, labels, values: { POSTGRES_PASSWORD: password() } }],
  valueKey: VALUE_KEY,
  ...overrides,
});
const refusal = async (promise: Promise<unknown>): Promise<OpsCrewError> =>
  promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error) => error,
  );
const names = (refs: readonly { kind: string; name: string }[]) =>
  refs.map(({ kind, name }) => `${kind}/${name}`);

describe("the rights for a database", () => {
  it("are in the role only with one in the plan", () => {
    const rules = (databases?: boolean) =>
      parseAllDocuments(renderBootstrapRbac({ namespace: NAMESPACE, databases }))
        .map((doc) => doc.toJSON())
        .find((doc) => doc.kind === "Role").rules;
    expect(rules()).toEqual(BOOTSTRAP_ROLE_RULES);
    expect(rules(false)).toEqual(BOOTSTRAP_ROLE_RULES);
    expect(rules(true)).toEqual([...BOOTSTRAP_ROLE_RULES, ...DATABASE_ROLE_RULES]);
    expect(renderBootstrapRbac({ namespace: NAMESPACE, databases: false })).toBe(
      renderBootstrapRbac({ namespace: NAMESPACE }),
    );
    expect(renderBootstrapRbac({ namespace: NAMESPACE, databases: true })).toContain(
      "whoever takes it over can delete the database's data",
    );
  });

  it("never let OpsCrew delete a Pod or run a command in one", () => {
    const rights = expandPolicyRules([...BOOTSTRAP_ROLE_RULES, ...DATABASE_ROLE_RULES]);
    const onPods = rights.filter(({ group, resource }) => group === "" && resource === "pods");
    expect(onPods.map(({ verb, subresource }) => `${verb} ${subresource ?? ""}`.trim())).toEqual([
      "get",
      "list",
      "watch",
      "get log",
    ]);
  });

  it.each(expandPolicyRules(DATABASE_ROLE_RULES))(
    "stop the plan before any change without $verb on $resource",
    async ({ verb, resource }) => {
      const { client, changes } = namespaceWith([], {
        denied: (right) => right.verb === verb && right.resource === resource,
      });
      const error = await refusal(planK8s(client, input()));
      expect(error.message).toContain("may not run a database there yet");
      expect(error.message).toContain(`${verb} ${resource}`);
      expect(error.hint).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
      expect(changes).toEqual([]);
    },
  );

  it("aren't asked for by an app without a database", async () => {
    const { client } = namespaceWith([], {
      denied: ({ resource }) =>
        resource === "statefulsets" || resource === "persistentvolumeclaims",
    });
    const planned = await planK8s(client, input({ manifests: [web()], secrets: [] }));
    expect(planned.warnings).toEqual([]);
    expect(planned.plan.prune).toEqual([]);
  });

  it("gone while a database still runs are said, with the command that stops it", async () => {
    const { client } = namespaceWith([statefulSet(), claim(), service], {
      denied: ({ resource }) =>
        resource === "statefulsets" || resource === "persistentvolumeclaims",
    });
    const planned = await planK8s(client, input({ manifests: [web()], secrets: [] }));
    expect(names(planned.plan.prune)).toEqual([`Service/${DB}`]);
    expect(planned.warnings).toEqual([expect.stringContaining("kubectl delete statefulset")]);
  });
});

describe("a database's volume", () => {
  it.each([
    ["apply", true],
    ["destroy", true],
    // Their manifests are only what they change, so the database they leave out isn't a leftover.
    ["rotate", false],
    ["rollback", false],
  ] as const)("is never in the prune list of %s (named as kept: %s)", async (action, named) => {
    const { client } = namespaceWith([claim(), statefulSet(), service, secret, web()]);
    const planned = await planK8s(
      client,
      input({ action, manifests: action === "destroy" ? [] : [web()], secrets: [] }),
    );
    expect(names(planned.plan.prune)).not.toContain(`PersistentVolumeClaim/${DB}`);
    expect(names(planned.plan.prune)).not.toContain(`Secret/${DB}`);
    expect(names(planned.kept)).toEqual(
      named ? [`PersistentVolumeClaim/${DB}`, `Secret/${DB}`] : [],
    );
  });

  it("keeps what belongs to a Job, such as a restore drill's policy, until a destroy", async () => {
    const policy = object("networking.k8s.io/v1", "NetworkPolicy", "shop-drill", { spec: {} });
    policy.metadata.ownerReferences = [
      { apiVersion: "batch/v1", kind: "Job", name: "shop-drill-fetch", uid: "1" },
    ];
    const { client } = namespaceWith([policy, web()]);
    const pruned = async (more: Partial<PlanK8sInput>) =>
      names((await planK8s(client, input({ secrets: [], ...more }))).plan.prune);
    expect(await pruned({ manifests: [web()] })).toEqual([]);
    expect(await pruned({ action: "destroy", manifests: [] })).toContain(
      "NetworkPolicy/shop-drill",
    );
  });

  it("can't be put into a plan's prune list by hand either", async () => {
    const { client, changes } = namespaceWith([claim()]);
    const { plan } = await planK8s(client, input({ manifests: [web()], secrets: [] }));
    const tampered = {
      ...plan,
      prune: [{ apiVersion: "v1", kind: "PersistentVolumeClaim", name: DB }],
    };
    expect(K8sPlanSchema.safeParse(tampered).error?.issues[0]?.message).toBe(
      "OpsCrew never prunes a database's volume",
    );
    await refusal(
      applyK8s(client, tampered, {
        approvedHash: "0".repeat(64),
        allowDestroy: true,
        confirmPhrase: NAMESPACE,
      }),
    );
    expect(changes).toEqual([]);
  });

  it("outlives the service's removal and everything else of the database", async () => {
    const { client, objects, changes } = namespaceWith([claim(), statefulSet(), service, secret]);
    const { plan, hash } = await planK8s(client, input({ manifests: [web()], secrets: [] }));
    await applyK8s(client, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmPhrase: NAMESPACE,
    });
    expect(changes).toEqual([
      "apply Deployment/shop-web",
      `delete StatefulSet/${DB}`,
      `delete Service/${DB}`,
    ]);
    expect([...objects.keys()].sort()).toEqual([
      "Deployment/shop-web",
      `PersistentVolumeClaim/${DB}`,
      `Secret/${DB}`,
    ]);
  });

  it("of an app under another name isn't this one's to touch", async () => {
    const { client } = namespaceWith([claim(), statefulSet(), service, secret]);
    const renamed = await planK8s(client, input({ app: "store", manifests: [], secrets: [] }));
    expect(renamed.plan.prune).toEqual([]);
    expect(renamed.kept).toEqual([]);
  });

  it("starts empty beside an older one only after the plan said so", async () => {
    const { client } = namespaceWith([claim()]);
    const other = (name: string): K8sResource => ({
      ...claim(),
      metadata: { ...claim().metadata, name },
    });
    const { warnings } = await planK8s(
      client,
      input({ manifests: [other("shop-main-db")], secrets: [] }),
    );
    expect(warnings).toEqual([
      expect.stringContaining(`starts empty. Namespace "${NAMESPACE}" has another database volume`),
    ]);
    expect(warnings[0]).toContain(`${DB} (the app shop, environment prod)`);
    // The same for the volume of an app or an environment that was renamed.
    const store = (item: K8sResource): K8sResource => ({
      ...item,
      metadata: {
        ...item.metadata,
        name: item.metadata.name.replace("shop", "store"),
        labels: { ...labels, ...ownerLabels({ app: "store", environment: "prod" }) },
      },
    });
    const renamed = await planK8s(
      client,
      input({ app: "store", manifests: [store(claim())], secrets: [] }),
    );
    expect(renamed.warnings[0]).toContain(`${DB} (the app shop, environment prod)`);
    expect(renamed.kept).toEqual([]);
  });

  it("isn't made anew, empty, when it goes between the plan and the change", async () => {
    const { client, objects, changes } = namespaceWith([claim()]);
    const secrets = [{ name: DB, labels, values: { POSTGRES_PASSWORD: password() } }];
    const { plan, hash } = await planK8s(client, input({ secrets }));
    expect(plan.newVolumes).toBeUndefined();
    objects.delete(`PersistentVolumeClaim/${DB}`);
    const error = await refusal(
      applyK8s(client, plan, {
        approvedHash: hash,
        valueKey: VALUE_KEY,
        secrets: { [DB]: secrets[0]?.values ?? {} },
      }),
    );
    expect(error.message).toContain("is gone now");
    expect(error.message).toContain("Nothing was changed");
    expect(changes).toEqual([]);
  });

  it("keeps the class the cluster gave it when the plan names none", async () => {
    const { client } = namespaceWith([claim("10Gi", "local-path")]);
    const { plan } = await planK8s(client, input({ manifests: [claim(), statefulSet()] }));
    const bound = plan.manifests.find(({ kind }) => kind === "PersistentVolumeClaim");
    expect(bound?.spec).toMatchObject({ storageClassName: "local-path" });
  });

  it.each([
    ["another class", claim("10Gi", "fast"), claim("10Gi", "slow"), "can't change its class"],
    ["a smaller size", claim("1Ti"), claim("500Gi"), "can't shrink"],
    [
      "a delete someone began",
      {
        ...claim(),
        metadata: { ...claim().metadata, deletionTimestamp: "2027-01-02T10:00:00Z" },
      },
      claim(),
      "is being deleted",
    ],
  ])("stops the plan, before any change, at %s", async (_what, live, wanted, why) => {
    const { client, changes } = namespaceWith([live]);
    const manifests = [wanted, statefulSet()];
    const error = await refusal(planK8s(client, input({ manifests })));
    expect(error.message).toContain(why);
    expect(error.message).toContain("Nothing was changed");
    expect(changes).toEqual([]);
    // A command that only looks lists it instead.
    const looked = await planK8s(client, input({ manifests, notOwn: "report" }));
    expect(looked.conflicts[0]?.message).toContain(why);
  });

  it("stops the change when the volume changed after the plan", async () => {
    const { client, objects, changes } = namespaceWith([claim()]);
    const secrets = [{ name: DB, labels, values: { POSTGRES_PASSWORD: password() } }];
    const { plan, hash } = await planK8s(client, input({ secrets }));
    objects.set(`PersistentVolumeClaim/${DB}`, claim("20Gi"));
    const error = await refusal(
      applyK8s(client, plan, {
        approvedHash: hash,
        valueKey: VALUE_KEY,
        secrets: { [DB]: secrets[0]?.values ?? {} },
      }),
    );
    expect(error.message).toContain("can't shrink");
    expect(changes).toEqual([]);
  });

  it("grows where the class allows it, and says so where it doesn't", async () => {
    const manifests = [claim("20Gi"), statefulSet()];
    const { client } = namespaceWith([claim()]);
    const { diffs } = await planK8s(client, input({ manifests }));
    expect(diffs.find(({ ref }) => ref.kind === "PersistentVolumeClaim")).toMatchObject({
      change: "update",
      changedPaths: ["spec.resources.requests.storage"],
    });
    const fixed = namespaceWith([claim()], {
      refuse: ({ kind }) =>
        kind === "PersistentVolumeClaim"
          ? { status: 403, message: "only dynamically provisioned pvc can be resized" }
          : undefined,
    });
    const error = await refusal(planK8s(fixed.client, input({ manifests })));
    expect(error.message).toContain("won't grow the volume");
    expect(error.hint).toContain("set sizeGb back to 10");
  });

  it("gone while its Secret stays is said before a new, empty one is made", async () => {
    const lost = namespaceWith([secret, statefulSet()]);
    const { warnings } = await planK8s(lost.client, input());
    expect(warnings).toEqual([expect.stringContaining("starts with a new, empty one")]);
    const first = namespaceWith();
    expect((await planK8s(first.client, input())).warnings).toEqual([]);
  });
});

describe("destroy with the data", () => {
  const withUid = (uid = "volume-1"): K8sResource => ({
    ...claim(),
    metadata: { ...claim().metadata, uid },
  });
  const everything = () => [withUid(), statefulSet(), service, secret, web()];
  const destroy = { action: "destroy", manifests: [], secrets: [], deleteData: true } as const;
  const approved = (hash: string) => ({
    approvedHash: hash,
    allowDestroy: true,
    confirmPhrase: NAMESPACE,
  });

  it("deletes the volume after its database, and its passwords last", async () => {
    const { client, objects, changes } = namespaceWith(everything());
    const planned = await planK8s(client, input(destroy));
    expect(planned.plan.deleteVolumes).toEqual([{ name: DB, uid: "volume-1" }]);
    expect(planned.kept).toEqual([]);
    expect(names(planned.diffs.map(({ ref }) => ref))).toContain(`PersistentVolumeClaim/${DB}`);
    const result = await applyK8s(client, planned.plan, approved(planned.hash));
    expect(result.deletedVolumes).toEqual([DB]);
    expect(changes.slice(-2)).toEqual([
      `delete PersistentVolumeClaim/${DB}`,
      `delete Secret/${DB}`,
    ]);
    expect(changes.indexOf(`delete StatefulSet/${DB}`)).toBeLessThan(
      changes.indexOf(`delete PersistentVolumeClaim/${DB}`),
    );
    expect(objects.size).toBe(0);
  });

  it("finds what an earlier destroy kept", async () => {
    const { client, objects } = namespaceWith([withUid(), secret]);
    const { plan, hash } = await planK8s(client, input(destroy));
    await applyK8s(client, plan, approved(hash));
    expect(objects.size).toBe(0);
  });

  it("is only ever part of a destroy that asked for it", async () => {
    const { client } = namespaceWith(everything());
    const kept = await planK8s(client, input({ ...destroy, deleteData: false }));
    expect(kept.plan).not.toHaveProperty("deleteVolumes");
    expect(names(kept.kept)).toEqual([`PersistentVolumeClaim/${DB}`, `Secret/${DB}`]);
    const applied = await planK8s(client, input({ deleteData: true }));
    expect(applied.plan).not.toHaveProperty("deleteVolumes");
    const tampered = { ...applied.plan, deleteVolumes: [{ name: DB, uid: "volume-1" }] };
    expect(K8sPlanSchema.safeParse(tampered).error?.issues[0]?.message).toBe(
      "only a destroy deletes a database's volume",
    );
  });

  it("changes nothing without the typed name, or once the volume is another one", async () => {
    const { client, objects, changes } = namespaceWith(everything());
    const { plan, hash } = await planK8s(client, input(destroy));
    await refusal(applyK8s(client, plan, { approvedHash: hash, allowDestroy: true }));
    objects.set(`PersistentVolumeClaim/${DB}`, withUid("volume-2"));
    const error = await refusal(applyK8s(client, plan, approved(hash)));
    expect(error.message).toContain("isn't the one this plan was made for");
    expect(changes).toEqual([]);
  });

  it("never touches another app's volume in the namespace", async () => {
    const other = withUid("volume-9");
    other.metadata = {
      ...other.metadata,
      name: "blog-db-db",
      labels: { ...labels, ...ownerLabels({ app: "blog", environment: "prod" }) },
    };
    const { client, objects } = namespaceWith([...everything(), other]);
    const { plan, hash } = await planK8s(client, input(destroy));
    expect(plan.deleteVolumes).toEqual([{ name: DB, uid: "volume-1" }]);
    await applyK8s(client, plan, approved(hash));
    expect([...objects.keys()]).toEqual(["PersistentVolumeClaim/blog-db-db"]);
  });

  it("leaves one that took its place in the same moment", async () => {
    const { client, objects, changes } = namespaceWith([withUid("volume-2")]);
    await expect(deleteVolume(client, NAMESPACE, { name: DB, uid: "volume-1" })).rejects.toThrow();
    expect(changes).toEqual([]);
    expect(objects.size).toBe(1);
  });

  it("says when the volume waits for a Pod that doesn't go", async () => {
    const { client, changes } = namespaceWith(everything(), {
      inUse: ({ kind }) => kind === "PersistentVolumeClaim",
    });
    const { plan, hash } = await planK8s(client, input(destroy));
    let clock = 0;
    const wait = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const result = await applyK8s(client, plan, { ...approved(hash), wait });
    expect(result.leavingVolumes).toEqual([DB]);
    expect(result.deletedVolumes).toEqual([]);
    expect(changes.some((change) => change.includes("Pod"))).toBe(false);
  });

  it("needs the rights of a database only where one may be", async () => {
    const denied = ({ resource }: { resource: string }) => resource === "persistentvolumeclaims";
    const without = namespaceWith([web()], { denied });
    const planned = await planK8s(without.client, input(destroy));
    expect(planned.warnings).toEqual([expect.stringContaining("may not see volumes")]);
    const left = namespaceWith([secret], { denied });
    const error = await refusal(planK8s(left.client, input(destroy)));
    expect(error.hint).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
  });
});

describe("applyK8s with a database", () => {
  it("has it ready before the app changes", async () => {
    const { client, changes } = namespaceWith([web()]);
    const secrets = [{ name: DB, labels, values: { POSTGRES_PASSWORD: password() } }];
    const { plan, hash } = await planK8s(client, input({ secrets }));
    await applyK8s(client, plan, {
      approvedHash: hash,
      valueKey: VALUE_KEY,
      secrets: { [DB]: secrets[0]?.values ?? {} },
    });
    expect(changes).toEqual([
      `apply Secret/${DB}`,
      `apply PersistentVolumeClaim/${DB}`,
      `apply Service/${DB}`,
      `apply StatefulSet/${DB}`,
      // That it was ready, and with what image.
      `mark PersistentVolumeClaim/${DB}`,
      "apply Deployment/shop-web",
    ]);
  });

  it("changes the setup before the Pod that reads it, also over a run that was cut", async () => {
    const steps = (data: string) => object("v1", "ConfigMap", DB, { data: { "setup.sh": data } });
    const pod = (hash: string) =>
      object("apps/v1", "StatefulSet", DB, { spec: { template: { metadata: { hash } } } });
    let cut = true;
    const { client, objects, changes } = namespaceWith([claim(), steps("old"), pod("old")], {
      refuse: ({ kind }) =>
        cut && kind === "StatefulSet"
          ? { status: 500, message: "the connection was cut" }
          : undefined,
    });
    const again = async () => {
      cut = false;
      const planned = await planK8s(
        client,
        input({ manifests: [claim(), pod("new"), steps("new")], secrets: [] }),
      );
      return {
        ...planned,
        apply: () => applyK8s(client, planned.plan, { approvedHash: planned.hash }),
      };
    };
    const first = await again();
    cut = true;
    await refusal(first.apply());
    expect(changes).toContain(`apply ConfigMap/${DB}`);
    expect(objects.get(`StatefulSet/${DB}`)).toMatchObject(pod("old"));

    const second = await again();
    expect(second.diffs.find(({ ref }) => ref.kind === "StatefulSet")?.change).toBe("update");
    await second.apply();
    expect(objects.get(`StatefulSet/${DB}`)).toMatchObject(pod("new"));
  });
});

describe("applyK8s with new passwords of a database", () => {
  const PASSWORDS = "shop-passwords";
  const of = (component: string) => ({
    ...ownerLabels(OWNER),
    [OPSCREW_COMPONENT_LABEL]: component,
  });
  const job = (component = "passwords", name = PASSWORDS): K8sResource => ({
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, namespace: NAMESPACE, labels: of(component) },
    spec: { activeDeadlineSeconds: 600 },
  });
  const stored = (version: string): K8sResource => ({
    ...secret,
    metadata: { ...secret.metadata, resourceVersion: version },
  });
  const changing = async (namespace: ReturnType<typeof namespaceWith>) => {
    const values = { POSTGRES_PASSWORD: password() };
    const both = { "db.TO_POSTGRES_PASSWORD": password() };
    const planned = await planK8s(
      namespace.client,
      input({
        action: "rotate",
        manifests: [web()],
        secrets: [{ name: DB, labels, values }],
        passwords: {
          job: job(),
          secret: { name: PASSWORDS, labels: of("passwords"), values: both },
        },
      }),
    );
    return () =>
      applyK8s(namespace.client, planned.plan, {
        approvedHash: planned.hash,
        valueKey: VALUE_KEY,
        secrets: { [DB]: values, [PASSWORDS]: both },
        seen: planned.seen,
      });
  };

  it("makes the Job before its Secret, and deletes both once the namespace has the new ones", async () => {
    const namespace = namespaceWith([stored("1"), web()]);
    await (await changing(namespace))();
    expect(namespace.changes).toEqual([
      `create Job/${PASSWORDS}`,
      `create Secret/${PASSWORDS}`,
      `apply Secret/${DB}`,
      `delete Secret/${PASSWORDS}`,
      `delete Job/${PASSWORDS}`,
      "apply Deployment/shop-web",
    ]);
  });

  it("writes no Secret that changed while the Job ran, and keeps the Job's own", async () => {
    const namespace = namespaceWith([stored("1"), web()], {
      created: ({ kind }) => {
        if (kind === "Secret") namespace.objects.set(`Secret/${DB}`, stored("2"));
      },
    });
    const error = await refusal((await changing(namespace))());
    expect(error.message).toContain(`Secret "${DB}"`);
    expect(error.message).toContain("The database has its new passwords, and no Secret was");
    expect(namespace.changes).toEqual([`create Job/${PASSWORDS}`, `create Secret/${PASSWORDS}`]);
  });

  it("sends the version it saw, so a Secret that changes in that moment isn't written over", async () => {
    let sent: string | undefined;
    const namespace = namespaceWith([stored("1"), web()], {
      refuse: ({ kind, metadata }) => {
        if (kind !== "Secret") return undefined;
        sent = metadata.resourceVersion;
        return { status: 409, message: "the object has been modified" };
      },
    });
    const error = await refusal((await changing(namespace))());
    expect(sent).toBe("1");
    expect(error.message).toContain("It was not written.");
  });

  it("changes nothing when another rotation left its Secret after the plan", async () => {
    const namespace = namespaceWith([stored("1"), web()]);
    const apply = await changing(namespace);
    const theirs = { ...secret, metadata: { ...job().metadata, resourceVersion: "9" } };
    namespace.objects.set(`Secret/${PASSWORDS}`, theirs);
    expect((await refusal(apply())).message).toContain("Nothing was changed.");
    expect(namespace.changes).toEqual([]);
  });

  it.each(["passwords", "release", "snapshot", "restore"])(
    "doesn't start beside a Job of the app's %s that runs",
    async (component) => {
      const namespace = namespaceWith([stored("1"), web()]);
      const apply = await changing(namespace);
      const other = { ...job(component, "shop-other"), status: { active: 1 } };
      namespace.objects.set("Job/shop-other", other);
      const error = await refusal(apply());
      expect(error.message).toContain('The Job "shop-other" of the app works with the database');
      expect(namespace.changes).toEqual([]);
    },
  );

  it("never prunes what an unfinished one left, unless the data goes too", async () => {
    const left = { ...secret, metadata: job().metadata };
    const { client } = namespaceWith([left, job(), web()]);
    const pruned = async (more: Partial<PlanK8sInput>) =>
      names((await planK8s(client, input({ manifests: [], secrets: [], ...more }))).plan.prune);
    expect(await pruned({})).toEqual(["Deployment/shop-web"]);
    expect(await pruned({ action: "destroy" })).toEqual(["Deployment/shop-web"]);
    const all = await pruned({ action: "destroy", deleteData: true });
    expect(all).toEqual(expect.arrayContaining([`Secret/${PASSWORDS}`, `Job/${PASSWORDS}`]));
  });
});

describe("waitForStatefulSet", () => {
  const WAITING = { observedGeneration: 1, updateRevision: "b", currentRevision: "a" };
  const pod = (status: object, revision = "b") => {
    const item = object("v1", "Pod", `${DB}-0`, { status });
    item.metadata.labels = { ...labels, "controller-revision-hash": revision };
    return item;
  };
  /** Waits on a clock of its own, and returns the refusal with how long it took. */
  const failure = async (status: object, revision?: string) => {
    const { client } = namespaceWith([
      object("apps/v1", "StatefulSet", DB, { status: WAITING }),
      pod(status, revision),
    ]);
    let clock = 0;
    const error = await refusal(
      waitForStatefulSet(client, NAMESPACE, DB, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    );
    return { message: error.message, hint: error.hint, seconds: clock / 1000 };
  };

  it.each([
    [
      "an image that can't be pulled",
      { state: { waiting: { reason: "ImagePullBackOff", message: "not found" } }, image: "pg:0" },
      "its image pg:0 can't be pulled (not found)",
    ],
    [
      "a container that keeps stopping",
      {
        state: { waiting: { reason: "CrashLoopBackOff" } },
        lastState: { terminated: { exitCode: 1, message: "one\ntwo\nthree\nthe disk is full\n" } },
      },
      'its container "database" keeps stopping, last with exit code 1 (two\nthree\nthe disk is full)',
    ],
    [
      "too little memory",
      {
        state: { waiting: { reason: "CrashLoopBackOff" } },
        lastState: { terminated: { exitCode: 137, reason: "OOMKilled" } },
      },
      "needs more memory than the plan gives it",
    ],
  ])("names %s after two minutes, and how to go back", async (_what, container, why) => {
    const { message, hint, seconds } = await failure({
      containerStatuses: [{ name: "database", ready: false, ...container }],
    });
    expect(message).toContain(why);
    expect(message).toContain("Its volume is untouched");
    expect(hint).toContain("take that change back and run `opscrew provision` again");
    expect(seconds).toBe(120);
  });

  it("gives a node that has no room, and a start that is slow, the whole time", async () => {
    const unscheduled = await failure({
      conditions: [{ type: "PodScheduled", status: "False", message: "0/1 nodes are available" }],
    });
    expect(unscheduled.message).toContain("no node can take its Pod (0/1 nodes are available)");
    expect(unscheduled.seconds).toBe(600);
    const slow = await failure({ containerStatuses: [{ name: "database", ready: false }] });
    expect(slow.message).toContain('its container "database" runs but isn\'t ready');
    expect(slow.seconds).toBe(600);
  });

  it("doesn't blame the new version for the Pod of the one before", async () => {
    const { message } = await failure(
      {
        containerStatuses: [
          { name: "database", ready: false, state: { waiting: { reason: "CrashLoopBackOff" } } },
        ],
      },
      "a",
    );
    expect(message).toContain("its Pod isn't ready");
  });
});

describe("the scratch volume of scheduled restore drills", () => {
  const SCRATCH = "shop-drill-scratch-0a1b2c3d";
  const scratch = (name = SCRATCH, more: Record<string, string> = {}): K8sResource => ({
    ...claim(),
    metadata: {
      name,
      namespace: NAMESPACE,
      uid: `uid-${name}`,
      labels: {
        ...ownerLabels(OWNER),
        [OPSCREW_COMPONENT_LABEL]: OPSCREW_DRILL_SCHEDULE_COMPONENT,
        ...more,
      },
    },
  });
  const apply = (client: Parameters<typeof applyK8s>[0], planned: PlanK8sResult) =>
    applyK8s(client, planned.plan, {
      approvedHash: planned.hash,
      allowDestroy: true,
      confirmPhrase: NAMESPACE,
    });
  const off = input({ manifests: [web()], secrets: [] });

  it("goes with the schedule, by its name and uid in the approved plan", async () => {
    const { client, objects, changes } = namespaceWith([scratch(), web()]);
    const planned = await planK8s(client, off);
    expect(planned.plan.deleteScratch).toEqual([{ name: SCRATCH, uid: `uid-${SCRATCH}` }]);
    expect(planned.hasDestroy).toBe(true);
    expect(planned.diffs).toContainEqual(
      expect.objectContaining({
        ref: expect.objectContaining({ kind: "PersistentVolumeClaim", name: SCRATCH }),
        change: "delete",
      }),
    );
    await expect(applyK8s(client, planned.plan, { approvedHash: planned.hash })).rejects.toThrow();
    expect(changes).toEqual([]);
    await apply(client, planned);
    expect([...objects.keys()]).toEqual(["Deployment/shop-web"]);
  });

  it("goes with a destroy that keeps the data, and stays while the plan has it", async () => {
    const { client } = namespaceWith([scratch(), claim(), secret, web()]);
    const destroy = await planK8s(client, input({ action: "destroy", manifests: [], secrets: [] }));
    expect(destroy.plan.deleteScratch?.map(({ name }) => name)).toEqual([SCRATCH]);
    expect(destroy.plan.deleteVolumes).toBeUndefined();
    const same = await planK8s(client, { ...off, manifests: [web(), scratch()] });
    expect(same.plan.deleteScratch).toBeUndefined();
    for (const action of ["rotate", "rollback"] as const) {
      expect((await planK8s(client, { ...off, action })).plan.deleteScratch).toBeUndefined();
    }
  });

  const policy = object("networking.k8s.io/v1", "NetworkPolicy", "shop-drill-load", {
    spec: { podSelector: { matchLabels: { "app.kubernetes.io/component": "drill-load" } } },
  });
  const cron = object("batch/v1", "CronJob", "shop-drill-load", { spec: {} });
  for (const one of [policy, cron]) one.metadata.labels = scratch().metadata.labels;
  const job = object("batch/v1", "Job", "shop-drill-load-1", { spec: {} });
  job.metadata.labels = scratch().metadata.labels;
  const pod = (phase: string) => {
    const made = object("v1", "Pod", "shop-drill-load-1-x", { status: { phase } });
    made.metadata.labels = {
      ...ownerLabels(OWNER),
      "app.kubernetes.io/component": "drill-load",
    };
    return made;
  };
  const waited = (objects: Map<string, K8sResource>, ends: boolean) => {
    let at = 0;
    return {
      now: () => at,
      sleep: async (ms: number) => {
        at += ms;
        if (ends && at > 10_000) objects.delete("Pod/shop-drill-load-1-x");
      },
    };
  };

  it.each(["apply", "destroy"] as const)(
    "goes, in an %s, after a drill that runs has ended, and its network policy with it",
    async (action) => {
      const { client, objects, changes } = namespaceWith([
        scratch(),
        web(),
        policy,
        cron,
        job,
        pod("Running"),
      ]);
      const planned = await planK8s(
        client,
        action === "apply" ? off : input({ action, manifests: [], secrets: [] }),
      );
      const wait = waited(objects, true);
      const sleep = async (ms: number) => {
        // While a pod may have the data open, nothing but the schedule is gone.
        expect(changes).toEqual(["delete CronJob/shop-drill-load", "delete Job/shop-drill-load-1"]);
        await wait.sleep(ms);
      };
      await applyK8s(client, planned.plan, {
        approvedHash: planned.hash,
        allowDestroy: true,
        confirmPhrase: NAMESPACE,
        wait: { ...wait, sleep },
      });
      expect(changes).toContain("delete NetworkPolicy/shop-drill-load");
      expect(changes.filter((change) => change === "delete CronJob/shop-drill-load")).toHaveLength(
        1,
      );
      expect(objects.has(`PersistentVolumeClaim/${SCRATCH}`)).toBe(false);
    },
  );

  it("stays with its network policy while a drill's pod doesn't end", async () => {
    const { client, objects } = namespaceWith([scratch(), web(), policy, cron, pod("Unknown")]);
    const planned = await planK8s(client, off);
    const { message, hint } = await refusal(
      applyK8s(client, planned.plan, {
        approvedHash: planned.hash,
        allowDestroy: true,
        confirmPhrase: NAMESPACE,
        wait: waited(objects, false),
      }),
    );
    expect(message).toContain("its pod shop-drill-load-1-x may still run");
    expect(hint).toContain("kubectl get nodes");
    expect([...objects.keys()]).toEqual(
      expect.arrayContaining([
        "NetworkPolicy/shop-drill-load",
        `PersistentVolumeClaim/${SCRATCH}`,
        "Pod/shop-drill-load-1-x",
      ]),
    );
    // One whose pods have ended goes at once.
    objects.set("Pod/shop-drill-load-1-x", pod("Succeeded"));
    await apply(client, await planK8s(client, off));
    expect([...objects.keys()]).not.toContain("NetworkPolicy/shop-drill-load");
  });

  it("is new without a word about a database that starts empty", async () => {
    const { client } = namespaceWith([claim(), web()]);
    const planned = await planK8s(client, { ...off, manifests: [web(), scratch()] });
    expect(planned.warnings).toEqual([]);
  });

  /** A database's volume with the labels, and even the name, of a drill's. */
  it.each([
    ["has a database's label", [scratch(SCRATCH, { [OPSCREW_DATABASE_LABEL]: "db" })]],
    ["has another name", [scratch(DB)]],
    ["has a name that only looks like one", [scratch("shop-drill-scratch-db")]],
    [
      "is used by a StatefulSet",
      [
        scratch(),
        object("apps/v1", "StatefulSet", DB, {
          spec: {
            template: {
              spec: { volumes: [{ name: "data", persistentVolumeClaim: { claimName: SCRATCH } }] },
            },
          },
        }),
      ],
    ],
    ["is another app's", [scratch(SCRATCH, ownerLabels({ app: "store", environment: "prod" }))]],
    [
      "is another environment's",
      [scratch(SCRATCH, ownerLabels({ app: "shop", environment: "staging" }))],
    ],
  ])("is none that %s", async (_why, live) => {
    const { client, objects } = namespaceWith([...live, web()]);
    const planned = await planK8s(client, off);
    expect(planned.plan.deleteScratch).toBeUndefined();

    // Nor when a plan that was made for another one says so: it is refused, or finds none of that name.
    const { plan, hash } = await planK8s(namespaceWith([scratch(), web()]).client, off);
    await apply(client, { plan, hash } as PlanK8sResult).catch(() => undefined);
    for (const item of live) {
      expect([...objects.keys()]).toContain(`${item.kind}/${item.metadata.name}`);
    }
  });

  it("stays when another one has its name by now", async () => {
    const { client, objects } = namespaceWith([scratch(), web()]);
    const planned = await planK8s(client, off);
    const other = scratch();
    other.metadata.uid = "another";
    objects.set(`PersistentVolumeClaim/${SCRATCH}`, other);
    const { message } = await refusal(apply(client, planned));
    expect(message).toContain("isn't the drills' scratch volume this plan was made for");
    expect([...objects.keys()]).toContain(`PersistentVolumeClaim/${SCRATCH}`);
  });

  it("can't be a database's volume in a plan either, nor go with a rollback", async () => {
    const { plan } = await planK8s(namespaceWith([scratch(), web()]).client, off);
    const valid = (more: object) => K8sPlanSchema.safeParse({ ...plan, ...more }).success;
    expect(valid({})).toBe(true);
    expect(valid({ deleteScratch: [{ name: DB, uid: "1" }] })).toBe(false);
    expect(valid({ deleteScratch: [{ name: SCRATCH, uid: "" }] })).toBe(false);
    expect(valid({ action: "rollback" })).toBe(false);
  });
});
