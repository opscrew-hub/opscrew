/*
 * The rows of `KUBERNETES_DATABASES` (feature 125, T12507): what must hold for each of them. How they run
 * is `facts.docker.test.ts`.
 */
import { createHash } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { KUBERNETES_DATABASE_KINDS, type KubernetesDatabaseKind } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { clusterPlan, databaseOf } from "./__fixtures__/stores";
import {
  KUBERNETES_DATABASES,
  renderKubernetesDatabases,
  renderKubernetesDrill,
  renderPasswordsJob,
  renderRestoreEndJob,
  renderRestoreJob,
  renderRestoreLookJob,
  renderSnapshotJob,
} from "./index";

const spec = (object: { spec?: unknown } | undefined) =>
  (object?.spec ?? {}) as {
    activeDeadlineSeconds: number;
    template: {
      spec: {
        terminationGracePeriodSeconds: number;
        securityContext: Record<string, unknown>;
        hostAliases?: unknown;
        initContainers?: Container[];
        containers: Container[];
        volumes: { name: string; emptyDir?: object }[];
      };
    };
  };
interface Container {
  name: string;
  command: string[];
  env: { name: string; value?: string }[];
  securityContext: Record<string, unknown>;
  resources: { limits: { memory: string } };
  volumeMounts: { name: string; mountPath: string }[];
}
const files = [{ service: "db", object: "x/db.age", replaces: 200, size: 3_000_000 }];

const podOf = (kind: KubernetesDatabaseKind) => {
  const set = renderKubernetesDatabases(clusterPlan(kind))
    .flatMap(({ objects }) => objects)
    .find((one) => one.kind === "StatefulSet");
  return spec(set).template.spec;
};

describe.each(KUBERNETES_DATABASE_KINDS.map((kind) => ({ kind })))(
  "$kind in a cluster",
  ({ kind }) => {
    const plan = clusterPlan(kind);
    const service = databaseOf(plan);
    const facts = KUBERNETES_DATABASES[kind];

    it("runs as its image's user on a read-only disk, with its data in a folder of its own", () => {
      const pod = podOf(kind);
      const [database] = pod.containers;
      expect(pod.securityContext).toMatchObject({ ...facts.user, runAsNonRoot: true });
      expect(pod.securityContext.fsGroup).toBe(facts.user.runAsGroup);
      expect(database?.securityContext).toMatchObject({
        readOnlyRootFilesystem: true,
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
      });
      const data = database?.volumeMounts.find(({ name }) => name === "data")?.mountPath;
      const said = JSON.stringify([database?.command, database?.env]);
      expect(said).toContain(`${data}/${facts.dataFolder}`);
      expect(pod.terminationGracePeriodSeconds).toBe(facts.stopGraceSeconds);
    });

    it("is given no password as it is when one changes, unless its connection is encrypted", () => {
      const password = fakeSecret("generic-password", kind);
      const script = facts.passwords("shop-db-db", ["MYSQL_ROOT_PASSWORD"]);
      if (facts.stored(password) === password) {
        // Its client refuses a connection without TLS, each time it is called.
        const calls = script.match(new RegExp(`(?:^|[| ])${kind} (?=-)`, "gm")) ?? [];
        const encrypted = script.match(/--ssl-mode=REQUIRED|--ssl --ssl-verify-server-cert/g) ?? [];
        expect(calls.length).toBeGreaterThan(2);
        expect(encrypted).toHaveLength(calls.length);
      } else {
        expect(facts.stored(password)).not.toContain(password);
        // A plan made again for the same password has the same hash.
        expect(facts.stored(password)).toBe(facts.stored(password));
        expect(script).toContain("SET_");
      }
      const job = JSON.stringify(renderPasswordsJob(plan, [service]));
      expect(job).toContain("secretKeyRef");
      expect(job).toMatch(/SET_/);
    });

    it("names what a restore sets aside after that restore, and says how to save and delete it", () => {
      const { save, drop } = facts.restore.byHand("opscrew_before_r1");
      expect(`${save}\n${drop}`).toContain("opscrew_before_r1");
      // The user pastes them after `kubectl exec`, whose output is the file.
      expect(`${save}${drop}`).not.toMatch(/\n|`/);
      for (const step of ["aside", "back", "done"] as const) {
        expect(facts.restore[step]("db", "opscrew_before_r1")).toContain("opscrew_before_r1");
      }
    });

    it("has every volume its containers mount, in each of its Jobs", () => {
      const addresses = new Map([["db", "10.42.0.7"]]);
      const drill = renderKubernetesDrill(plan, { run: "r1", files });
      const pods = [
        podOf(kind),
        ...[
          renderSnapshotJob(plan, "manual"),
          renderPasswordsJob(plan, [service]),
          renderRestoreLookJob(plan, service, { run: "r1" }),
          renderRestoreJob(plan, { run: "r1", files }),
          renderRestoreEndJob(plan, { run: "r1", keep: "before", addresses }),
          drill.fetch,
          ...drill.checks.map(({ job }) => job),
        ].map((job) => spec(job).template.spec),
      ];
      for (const { initContainers = [], containers, volumes } of pods) {
        // The StatefulSet's `data` comes from its claim.
        const has = ["data", ...(volumes ?? []).map(({ name }) => name)];
        for (const { name, volumeMounts } of [...initContainers, ...containers]) {
          for (const mount of volumeMounts ?? []) expect(has, name).toContain(mount.name);
        }
      }
    });

    it("has as long to put its data back as to set it aside, when that copies it", () => {
      const load = spec(renderRestoreJob(plan, { run: "r1", files }));
      const addresses = new Map([["db", "10.42.0.7"]]);
      const back = spec(renderRestoreEndJob(plan, { run: "r1", keep: "before", addresses }));
      const done = spec(renderRestoreEndJob(plan, { run: "r1", keep: "snapshot", addresses }));
      expect(back.activeDeadlineSeconds === load.activeDeadlineSeconds).toBe(facts.restore.copies);
      expect(done.activeDeadlineSeconds).toBeLessThan(load.activeDeadlineSeconds);
    });
  },
);

describe("what differs from one database to the next", () => {
  it("lets a MongoDB replica set find itself without DNS, and only that", () => {
    expect(podOf("mongodb").hostAliases).toEqual([{ ip: "127.0.0.1", hostnames: ["shop-db-db"] }]);
    for (const kind of ["postgres", "mysql", "mariadb", "valkey"] as const) {
      expect(podOf(kind).hostAliases).toBeUndefined();
    }
  });

  it("takes each database's own form of a password", () => {
    const password = fakeSecret("generic-password", "forms");
    const sha256 = createHash("sha256").update(password).digest("hex");
    expect(KUBERNETES_DATABASES.valkey.stored(password)).toBe(`#${sha256}`);
    const kept = (iterationCount: number, salt: number, key: number) => ({
      iterationCount,
      salt: expect.stringMatching(new RegExp(`^[\\w+/=]{${salt}}$`)),
      storedKey: expect.stringMatching(new RegExp(`^[\\w+/=]{${key}}$`)),
      serverKey: expect.stringMatching(new RegExp(`^[\\w+/=]{${key}}$`)),
    });
    expect(JSON.parse(KUBERNETES_DATABASES.mongodb.stored(password))).toEqual({
      "SCRAM-SHA-1": kept(10_000, 24, 28),
      "SCRAM-SHA-256": kept(15_000, 40, 44),
    });
    expect(KUBERNETES_DATABASES.postgres.stored(password)).toMatch(/^SCRAM-SHA-256\$4096:/);
  });

  it("asks a store in memory for room there, and the others for room on their volume", () => {
    const load = (kind: KubernetesDatabaseKind) => {
      const { containers } = spec(renderRestoreJob(clusterPlan(kind), { run: "r1", files }))
        .template.spec;
      return containers[0]?.command.at(-1);
    };
    expect(load("valkey")).toContain("Give db more memory (its memoryMb in the plan)");
    for (const kind of ["postgres", "mysql", "mariadb", "mongodb"] as const) {
      expect(load(kind)).toContain("Give db a bigger volume");
    }
  });
});
