/*
 * A database in the app's namespace (feature 125, T12502): what is rendered for it, and that
 * nothing changes for an app without one. How it runs is `kubernetes-databases.docker.test.ts` in
 * `@opscrew/agents`.
 */
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, type PostgresExtension } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan, testServices } from "../__fixtures__/plans";
import { appVariables, releaseVariables, renderContext } from "../catalog";
import { IMAGES } from "../pins";
import {
  K8S_LABELS,
  type K8sObject,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sDatabaseSecret,
  k8sReleaseSecretName,
  renderKubernetesDatabases,
  renderKubernetesManifests,
} from "./index";

const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

function clusterPlan(
  o: {
    database?: boolean;
    name?: string;
    extensions?: PostgresExtension[];
    networkPolicy?: boolean;
    storageClassName?: string;
    releaseCommand?: string;
  } = {},
): DeployPlan {
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  const { snapshots: _, ...deploy } = base.deploy;
  const database = o.database !== false;
  const options = {
    logins: "separate",
    ...(o.extensions === undefined ? {} : { extensions: o.extensions }),
  };
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    app: {
      ...base.app,
      ...(o.name === undefined ? {} : { name: o.name }),
      releaseCommand: o.releaseCommand ?? "npm run migrate",
    },
    services: database ? testServices({ postgres: true }).map((s) => ({ ...s, options })) : [],
    externalServices: database ? [] : ["postgres"],
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop-prod",
      clusterKind: "k3s",
      ...(o.networkPolicy === undefined ? {} : { networkPolicy: o.networkPolicy }),
      ...(database
        ? {
            databaseVolumes: {
              db: {
                sizeGb: 20,
                ...(o.storageClassName === undefined
                  ? {}
                  : { storageClassName: o.storageClassName }),
              },
            },
          }
        : {}),
    },
  });
}

const databaseOf = (plan: DeployPlan) => {
  const service = plan.services[0];
  if (service === undefined) throw new Error("the plan has no database");
  return service;
};

/** One object of the plan's database, by its kind. */
function objectOf(plan: DeployPlan, kind: string): K8sObject {
  const found = renderKubernetesDatabases(plan)[0]?.objects.find((object) => object.kind === kind);
  if (found === undefined) throw new Error(`no ${kind}`);
  return found;
}

interface Container {
  name: string;
  image: string;
  command?: string[];
  env: { name: string; value: string }[];
  envFrom: unknown[];
  resources: { requests: Record<string, string>; limits: Record<string, string> };
  securityContext: Record<string, unknown>;
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
}
interface PodTemplate {
  metadata: { labels: Record<string, string>; annotations?: Record<string, string> };
  spec: Record<string, unknown> & { containers: Container[]; volumes: Record<string, unknown>[] };
}
const podOf = (plan: DeployPlan) =>
  (objectOf(plan, "StatefulSet").spec as { template: PodTemplate }).template;

describe("a database in the app's namespace", () => {
  it("is always one Pod that a reverted plan can replace (D1, D3)", () => {
    for (const plan of [clusterPlan(), clusterPlan({ extensions: ["postgis"] })]) {
      const spec = objectOf(plan, "StatefulSet").spec as Record<string, unknown>;
      expect(spec.replicas).toBe(1);
      expect(spec.podManagementPolicy).toBe("Parallel");
      expect(spec).not.toHaveProperty("volumeClaimTemplates");
    }
  });

  it("keeps its data on a volume of its own, which the Pod only names (D2)", () => {
    const plan = clusterPlan({ storageClassName: "fast" });
    const claim = objectOf(plan, "PersistentVolumeClaim");
    expect(claim.metadata.labels["opscrew.dev/component"]).toBe("database");
    expect(claim.metadata.labels["opscrew.dev/database"]).toBe("db");
    expect(claim.spec).toEqual({
      accessModes: ["ReadWriteOnce"],
      storageClassName: "fast",
      resources: { requests: { storage: "20Gi" } },
    });
    expect(objectOf(clusterPlan(), "PersistentVolumeClaim").spec).not.toHaveProperty(
      "storageClassName",
    );
    expect(podOf(plan).spec.volumes).toContainEqual({
      name: "data",
      persistentVolumeClaim: { claimName: claim.metadata.name },
    });
  });

  it("meets the restricted Pod Security profile as its image's user, on a read-only disk (D4)", () => {
    const { spec } = podOf(clusterPlan());
    expect(spec.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 70,
      runAsGroup: 70,
      fsGroup: 70,
      fsGroupChangePolicy: "OnRootMismatch",
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.terminationGracePeriodSeconds).toBe(120);
    expect(spec.containers.map(({ name }) => name)).toEqual(["database", "setup"]);
    for (const container of spec.containers) {
      expect(container.securityContext).toEqual({
        runAsNonRoot: true,
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
        readOnlyRootFilesystem: true,
      });
      expect(container.resources.requests.memory).toBe(container.resources.limits.memory);
    }
    expect(spec.containers[0]?.resources.limits.memory).toBe("512Mi");
    // A folder inside the volume: the volume's own belongs to root.
    expect(spec.containers[0]?.env).toContainEqual({
      name: "PGDATA",
      value: "/var/lib/postgresql/data/pgdata",
    });
  });

  it("keeps the user of its files when an extension changes the image", () => {
    for (const [extension, image, node] of [
      ["vector", IMAGES.pgvector.ref, undefined],
      ["postgis", IMAGES.postgis.ref, { "kubernetes.io/arch": "amd64" }],
    ] as const) {
      const { spec } = podOf(clusterPlan({ extensions: [extension] }));
      expect(spec.containers.map((container) => container.image)).toEqual([image, image]);
      expect(spec.securityContext).toMatchObject({ runAsUser: 70, fsGroup: 70 });
      expect(spec.nodeSelector).toEqual(node);
    }
  });

  it("makes the logins with the catalog's own steps, over the Pod's own network (D6)", () => {
    const plan = clusterPlan();
    const script = (objectOf(plan, "ConfigMap").data as Record<string, string>)["setup.sh"] ?? "";
    expect(script).toContain("pg_isready");
    expect(script).toContain("PGHOST=127.0.0.1");
    expect(script).toContain("app_owner");
    expect(podOf(plan).spec.containers[1]?.command).toEqual(["sh", "/opscrew/setup.sh"]);
    // Another step for the setup starts the Pod again, since it reads them only then.
    const hash = (p: DeployPlan) => podOf(p).metadata.annotations?.["opscrew.dev/setup-hash"];
    expect(hash(plan)).toMatch(/^[0-9a-f]{16}$/);
    expect(hash(clusterPlan({ extensions: ["pg_trgm"] }))).not.toBe(hash(plan));
  });

  // A changed text restarts every user's database at the next provision: change it only when it must.
  it("keeps the text of its setup, which restarts the database when it changes", () => {
    const { metadata } = podOf(clusterPlan());
    expect(metadata.annotations?.["opscrew.dev/setup-hash"]).toBe("136513059751c628");
  });

  it("has its passwords only in its Secret", () => {
    const plan = clusterPlan();
    const secrets = {
      password: fakeSecret("generic-password", "superuser"),
      "owner-password": fakeSecret("generic-password", "owner"),
      "runtime-password": fakeSecret("generic-password", "runtime"),
    };
    const secret = k8sDatabaseSecret(plan, databaseOf(plan), secrets);
    expect(secret.values).toEqual({
      POSTGRES_PASSWORD: secrets.password,
      OPSCREW_OWNER_PASSWORD: secrets["owner-password"],
      OPSCREW_RUNTIME_PASSWORD: secrets["runtime-password"],
    });
    expect(secret.labels["opscrew.dev/component"]).toBe("database");
    for (const container of podOf(plan).spec.containers) {
      expect(container.envFrom).toEqual([{ secretRef: { name: secret.name } }]);
      expect(container.env.map(({ name }) => name)).toEqual([
        "PGDATA",
        "POSTGRES_DB",
        "POSTGRES_USER",
      ]);
    }
    expect(() => k8sDatabaseSecret(plan, databaseOf(plan), {})).toThrow(/wasn't generated/);
  });

  it("lets in only the app's own pods, whatever the app's own policy is (FR-12507)", () => {
    for (const networkPolicy of [true, false]) {
      const plan = clusterPlan({ networkPolicy });
      const { spec } = objectOf(plan, "NetworkPolicy");
      expect(spec).toMatchObject({ policyTypes: ["Ingress", "Egress"], egress: [] });
      expect(spec?.ingress).toEqual([
        {
          from: [
            {
              podSelector: {
                matchLabels: { [K8S_LABELS.app]: "shop", [K8S_LABELS.env]: "prod" },
                matchExpressions: [
                  {
                    key: K8S_LABELS.component,
                    operator: "In",
                    values: [
                      "web",
                      "worker",
                      "cron",
                      "release",
                      "snapshot",
                      "restore",
                      "passwords",
                    ],
                  },
                ],
              },
            },
          ],
          ports: [{ protocol: "TCP", port: 5432 }],
        },
      ]);
    }
    // Two policies on one Pod add up, so the app's leaves the database out.
    const app = renderKubernetesManifests(clusterPlan(), { image: IMAGE }).manifests.find(
      ({ kind, metadata }) => kind === "NetworkPolicy" && metadata.name === "shop-netpol",
    );
    expect(app?.spec?.podSelector).toMatchObject({
      matchExpressions: [
        {
          key: K8S_LABELS.component,
          operator: "NotIn",
          values: ["database", "drill-check", "drill-load"],
        },
      ],
    });
  });

  it("gives the app the runtime login at the database's Service, and the release the owner's", () => {
    const plan = clusterPlan();
    const service = databaseOf(plan);
    const url = appVariables(renderContext(plan, service, (name) => name)).DATABASE_URL;
    expect(url).toBe("postgresql://app_runtime:runtime-password@shop-db-db:5432/app");
    expect(releaseVariables(plan, (_, name) => name).DATABASE_URL).toBe(
      "postgresql://app_owner:owner-password@shop-db-db:5432/app",
    );
    const { releaseJob, secretNames } = renderKubernetesManifests(plan, { image: IMAGE });
    const job = releaseJob?.spec as { template: PodTemplate } | undefined;
    expect(job?.template.spec.containers[0]?.envFrom).toEqual([
      { secretRef: { name: k8sAppSecretName(plan) } },
      { secretRef: { name: "shop-release-env" } },
    ]);
    expect(secretNames).toEqual(expect.arrayContaining(["shop-db-db", "shop-release-env"]));
  });

  it("has each of the app's pods wait until the cluster lets it reach the database", () => {
    const base = clusterPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      processes: {
        workers: [
          { name: "mail", command: "node mail.js", source: "user", count: 1, single: false },
        ].map((worker) => ({ ...worker, stopGraceSeconds: 30, memoryMb: 256, enabled: true })),
        cron: [
          { name: "clean", schedule: "0 3 * * *", command: "node clean.js", enabled: true },
          { name: "ping", schedule: "*/5 * * * *", route: "/tick", enabled: true },
        ],
      },
    });
    const { manifests, releaseJob } = renderKubernetesManifests(plan, { image: IMAGE });
    const waiting = [...manifests, ...(releaseJob === undefined ? [] : [releaseJob])]
      .filter((object) => JSON.stringify(object).includes("nc -z -w 2 shop-db-db 5432"))
      .map(({ metadata }) => metadata.name);
    // The job that only asks the web for a route needs no database.
    expect(waiting.sort()).toEqual([
      "shop-cron-clean",
      "shop-release",
      "shop-web",
      "shop-worker-mail",
    ]);
  });

  it("names each database's objects after the app, and never two apps' alike", () => {
    const named = (name: string) =>
      k8sDatabaseName(clusterPlan({ name }), { name: "a-rather-long-name-x" });
    expect(named("shop")).toBe("shop-db-a-rather-long-name-x");
    const long = "a-shop-with-quite-a-long-name";
    expect(named(`${long}-prod`).length).toBeLessThanOrEqual(52);
    expect(named(`${long}-prod`)).not.toBe(named(`${long}-test`));
  });

  it("refuses another version than the one OpsCrew runs, as a server does", () => {
    const base = clusterPlan();
    const plan = { ...base, services: base.services.map((s) => ({ ...s, version: "15" })) };
    expect(() => renderKubernetesDatabases(plan)).toThrow(
      /asks for PostgreSQL 15 \(the service db\)/,
    );
  });

  it("commits a file for each object, with no password and no budget that blocks a drain (D5)", () => {
    const { files, manifests } = renderKubernetesManifests(clusterPlan(), { image: IMAGE });
    expect(files.map(({ path }) => path).filter((path) => path.includes("/db-"))).toEqual(
      ["configmap", "networkpolicy", "persistentvolumeclaim", "service", "statefulset"].map(
        (kind) => `opscrew/k8s/db-db-${kind}.yaml`,
      ),
    );
    expect(manifests.some(({ kind }) => kind === "PodDisruptionBudget" || kind === "Secret")).toBe(
      false,
    );
  });

  it("changes nothing for an app without one (SC-12502)", () => {
    const plan = clusterPlan({ database: false });
    expect(renderKubernetesDatabases(plan)).toEqual([]);
    expect(k8sReleaseSecretName(plan)).toBeUndefined();
    const text = renderKubernetesManifests(plan, { image: IMAGE })
      .files.map(({ content }) => content)
      .join("\n");
    expect(text).not.toContain("database");
    expect(text).not.toContain("release-env");
    expect(text).not.toContain("matchExpressions");
    expect(text).not.toContain("initContainers");
  });
});
