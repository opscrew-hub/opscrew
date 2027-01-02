/*
 * The Jobs of a restore in the cluster (feature 125, T12504). How they run is
 * `snapshot/restore-kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { asKubernetesRuns, testPlan, testServices } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  renderKubernetesManifests,
  renderRestoreEndJob,
  renderRestoreJob,
  renderRestoreLookJob,
  setAsideIn,
  setAsideName,
} from "./index";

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
const look = () => {
  const [service] = PLAN.services;
  if (service === undefined) throw new Error("no service");
  return renderRestoreLookJob(PLAN, service, { run: "r1" });
};
const end = (keep: "before" | "snapshot") =>
  renderRestoreEndJob(PLAN, { run: "r1", keep, addresses: new Map([["db", "10.42.0.7"]]) });
const specOf = (job: { spec?: unknown }) => job.spec as Spec;
const containersOf = (job: { spec?: unknown }) => {
  const { initContainers = [], containers } = specOf(job).template.spec;
  return [...initContainers, ...containers];
};
const scriptOf = (job: { spec?: unknown }, name: string) =>
  asKubernetesRuns(
    containersOf(job).find((container) => container.name === name)?.command[2] ?? "",
  );

describe("the Jobs of a restore in the cluster", () => {
  it("try once, end by themselves, go soon, and may reach the database", () => {
    const names = [look(), load(), end("before"), end("snapshot")].map((job) => {
      const { backoffLimit, activeDeadlineSeconds, ttlSecondsAfterFinished, template } =
        specOf(job);
      expect(backoffLimit).toBe(0);
      expect(activeDeadlineSeconds).toBeGreaterThan(0);
      expect(ttlSecondsAfterFinished).toBe(600);
      expect(template.metadata.labels["app.kubernetes.io/component"]).toBe("restore");
      return job.metadata.name;
    });
    expect(new Set(names).size).toBe(4);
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
    expect(loads?.volumeMounts.map(({ name }) => name)).toEqual(["restore", "tmp-db"]);
    expect(loads?.envFrom).toEqual([{ secretRef: { name: "shop-db-db" } }]);
    expect(fetch?.envFrom).toBeUndefined();
    for (const { env = [] } of containersOf(job)) {
      for (const { name, value } of env) {
        if (/KEY|SECRET|PASSWORD/.test(name)) expect(value, name).toBeUndefined();
      }
    }
  });

  it("meet the restricted Pod Security profile on a read-only disk", () => {
    for (const job of [look(), load(), end("before"), end("snapshot")]) {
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

  it("call the data aside by the restore's own id, and never touch another's", () => {
    const name = setAsideName("20270102T141500Z");
    expect(name).toBe("opscrew_before_20270102t141500z");
    const run = "20270102T141500Z";
    const addresses = new Map([["db", "10.42.0.7"]]);
    const scripts = [
      scriptOf(renderRestoreJob(PLAN, { run, files: FILES }), "load-db"),
      ...(["before", "snapshot"] as const).map((keep) =>
        scriptOf(renderRestoreEndJob(PLAN, { run, keep, addresses }), "end-db"),
      ),
    ];
    for (const script of scripts) {
      expect(script).toContain(name);
      expect(script.match(/opscrew_before_\w+/g)?.every((each) => each === name)).toBe(true);
    }
    // The load looks once more, before it sets anything aside.
    const [first = ""] = scripts;
    expect(first.indexOf("still has data an earlier restore")).toBeGreaterThan(0);
    expect(first.indexOf("still has data an earlier restore")).toBeLessThan(
      first.indexOf("RENAME TO"),
    );
  });

  it("only look for data an earlier restore left, before one stops the app", () => {
    const script = scriptOf(look(), "look-db");
    expect(script).not.toMatch(/ALTER|DROP|CREATE/);
    expect(setAsideIn("noise\nopscrew-set-aside opscrew_before_a\nend\n")).toEqual([
      "opscrew_before_a",
    ]);
    expect(setAsideIn("nothing\n")).toEqual([]);
  });

  it("ask for the room the data took where it was copied, when the record says it", () => {
    const [file] = FILES;
    if (file === undefined) throw new Error("no file");
    const sized = renderRestoreJob(PLAN, { run: "r1", files: [{ ...file, dataKb: 7_340_032 }] });
    expect(scriptOf(sized, "load-db")).toContain("\nused=7340032\n");
    expect(scriptOf(load(), "load-db")).toContain("/ 1024 * 3))");
  });

  it("run the image the database runs", () => {
    const images = { db: `postgres:17@sha256:${"c".repeat(64)}` };
    const [service] = PLAN.services;
    if (service === undefined) throw new Error("no service");
    const addresses = new Map([["db", "10.42.0.7"]]);
    for (const job of [
      renderRestoreLookJob(PLAN, service, { run: "r1", images }),
      renderRestoreJob(PLAN, { run: "r1", files: FILES, images }),
      renderRestoreEndJob(PLAN, { run: "r1", keep: "before", addresses, images }),
    ]) {
      expect(containersOf(job).at(-1)?.image).toBe(images.db);
    }
  });

  it("give the shell their SQL whole, `$$` and `$(...)` included", () => {
    for (const script of [scriptOf(load(), "load-db"), scriptOf(end("before"), "end-db")]) {
      expect(script).toMatch(/DO \$\$ BEGIN/);
      expect(script).not.toMatch(/(DO|END) \$(?!\$[^$])/);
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
