/*
 * The Jobs of a restore in the cluster (feature 125, T12504). How they run is
 * `snapshot/restore-kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan, testServices } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderKubernetesManifests, renderRestoreEndJob, renderRestoreJob } from "./index";

const base = testPlan({ postgres: false, domain: "shop.example.com" });
const PLAN: DeployPlan = DeployPlanSchema.parse({
  ...base,
  services: testServices({ postgres: true }).map((service) => ({
    ...service,
    options: { logins: "separate" },
  })),
  externalServices: [],
  snapshots: { offsite: { provider: "r2", bucket: "shop-prod-backups", days: 30 } },
  target: {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace: "shop-prod",
    clusterKind: "k3s",
    databaseVolumes: { db: { sizeGb: 20 } },
  },
});
const SIZE = 3_000_000;
const FILES = [
  { service: "db", object: "20261106T190000Z/db.dump.age", replaces: 200, size: SIZE },
];

interface Container {
  name: string;
  image: string;
  command: string[];
  env?: { name: string; value?: string; valueFrom?: object }[];
  envFrom?: unknown[];
  securityContext: Record<string, unknown>;
  resources: { limits: Record<string, string> };
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
}
interface Spec {
  backoffLimit: number;
  activeDeadlineSeconds: number;
  ttlSecondsAfterFinished: number;
  template: {
    metadata: { labels: Record<string, string> };
    spec: {
      restartPolicy: string;
      automountServiceAccountToken: boolean;
      securityContext: Record<string, unknown>;
      initContainers?: Container[];
      containers: Container[];
      volumes: { name: string; secret?: { secretName: string }; emptyDir?: object }[];
    };
  };
}

const load = () => renderRestoreJob(PLAN, { run: "r1", files: FILES });
const end = (keep: "before" | "snapshot") =>
  renderRestoreEndJob(PLAN, { run: "r1", keep, addresses: new Map([["db", "10.42.0.7"]]) });
const specOf = (job: { spec?: unknown }) => job.spec as Spec;
const containersOf = (job: { spec?: unknown }) => {
  const { initContainers = [], containers } = specOf(job).template.spec;
  return [...initContainers, ...containers];
};
const scriptOf = (job: { spec?: unknown }, name: string) =>
  containersOf(job).find((container) => container.name === name)?.command[2] ?? "";

describe("the Jobs of a restore in the cluster", () => {
  it("try once, end by themselves, go soon, and may reach the database", () => {
    const names = [load(), end("before"), end("snapshot")].map((job) => {
      const { backoffLimit, activeDeadlineSeconds, ttlSecondsAfterFinished, template } =
        specOf(job);
      expect(backoffLimit).toBe(0);
      expect(activeDeadlineSeconds).toBeGreaterThan(0);
      expect(ttlSecondsAfterFinished).toBe(600);
      expect(template.metadata.labels["app.kubernetes.io/component"]).toBe("restore");
      return job.metadata.name;
    });
    expect(new Set(names).size).toBe(3);
    const { manifests } = renderKubernetesManifests(PLAN, {
      image: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
    });
    const policy = manifests.find(
      ({ kind, metadata }) => kind === "NetworkPolicy" && metadata.name.includes("db"),
    );
    expect(JSON.stringify(policy)).toContain('"restore"');
  });

  it("fetch, then load with the database's own image, each step with its own secrets only", () => {
    const job = load();
    expect(containersOf(job).map(({ name }) => name)).toEqual(["wait-db", "fetch", "load-db"]);
    const [, fetch, loads] = containersOf(job);
    expect([fetch?.image, loads?.image]).toEqual([IMAGES.rclone.ref, IMAGES.postgres.ref]);
    // The one-time key is in the Secret of the Job's own name, and only the fetch has it.
    const key = specOf(job).template.spec.volumes.find(({ name }) => name === "key");
    expect(key?.secret?.secretName).toBe(job.metadata.name);
    expect(fetch?.volumeMounts.find(({ name }) => name === "key")?.readOnly).toBe(true);
    expect(loads?.volumeMounts.map(({ name }) => name)).toEqual(["restore", "tmp"]);
    expect(loads?.envFrom).toEqual([{ secretRef: { name: "shop-db-db" } }]);
    expect(fetch?.envFrom).toBeUndefined();
    for (const { env = [] } of containersOf(job)) {
      for (const { name, value } of env) {
        if (/KEY|SECRET|PASSWORD/.test(name)) expect(value, name).toBeUndefined();
      }
    }
  });

  it("meet the restricted Pod Security profile on a read-only disk", () => {
    for (const job of [load(), end("before"), end("snapshot")]) {
      const { spec } = specOf(job).template;
      expect(spec.automountServiceAccountToken).toBe(false);
      expect(spec.securityContext).toMatchObject({
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      });
      for (const { securityContext, resources } of containersOf(job)) {
        expect(securityContext).toMatchObject({
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
          readOnlyRootFilesystem: true,
        });
        expect(resources.limits.memory).toBeDefined();
      }
      for (const volume of spec.volumes) {
        expect(Object.keys(volume)).toEqual([
          "name",
          volume.name === "key" ? "secret" : "emptyDir",
        ]);
      }
    }
  });

  it("put the new header in front of the copy, and check its size", () => {
    const script = scriptOf(load(), "fetch");
    expect(script).toContain("rclone cat --offset 200");
    expect(script).toContain("20261106T190000Z/db.dump.age");
    expect(script.indexOf("/key/db.header")).toBeLessThan(script.indexOf("rclone cat"));
    expect(script).toContain(`-eq ${SIZE} ]`);
    // The node's disk is asked before anything is fetched.
    expect(script.indexOf("must stay free beside it")).toBeLessThan(script.indexOf("rclone cat"));
  });

  it("set the app's data aside before the load, once its volume has room for both", () => {
    const script = scriptOf(load(), "load-db");
    const order = ["MiB free, and the restore needs", "could not be set aside", "> /tmp/load.log"];
    const places = order.map((text) => script.indexOf(text));
    expect(places.every((place) => place > 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    // The load's own errors may quote rows: only their first words get to the log.
    expect(script).toContain("2> /tmp/load.log");
    expect(script).not.toContain("cat /tmp/load.log");
  });

  it("give the shell each `$$` of their SQL, which Kubernetes writes as one `$`", () => {
    const expanded = (script: string) =>
      script.replace(/\$(\$|\([A-Za-z_][A-Za-z0-9_]*\))/g, (all, next) =>
        next === "$" ? "$" : all,
      );
    for (const script of [scriptOf(load(), "load-db"), scriptOf(end("before"), "end-db")]) {
      expect(expanded(script).match(/DO \$\$/g)?.length).toBeGreaterThan(0);
      expect(expanded(script)).not.toMatch(/(DO|END) \$(?!\$)/);
    }
  });

  it("end at the database's own address, with either the data from before or the snapshot's", () => {
    for (const keep of ["before", "snapshot"] as const) {
      const [container] = containersOf(end(keep));
      expect(container?.env).toEqual([{ name: "DATABASE_HOST", value: "10.42.0.7" }]);
      expect(container?.command[2]).toContain(
        keep === "before" ? "could not be put back" : "could not be deleted",
      );
    }
  });
});
