/**
 * `opscrew restore` of a database in a real k3s (feature 125, T12504), in a namespace that enforces the
 * restricted Pod Security profile: with age's own binary in the cluster, and cut at the two places that
 * decide which data the app keeps.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sClient, K8sManagedFieldEntry, K8sResource } from "@opscrew/connector-kubernetes";
import { ageEncrypt } from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { AGE, AppInK3s, KEY, NAMESPACE, refusal } from "./__fixtures__/k3s-app";
import { fakeRuns } from "./__fixtures__/world";
import { restoreSnapshot, undoRestore } from "./restore";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the restores in a Kubernetes cluster: ${SKIP}.`);

/** A snapshot whose copy is cut in half. */
const BROKEN = "20260101T000000Z";

describe.skipIf(SKIP !== undefined)("a restore of a database in a real cluster", () => {
  let app: AppInK3s;
  /** The snapshot with the 20000 orders. */
  let id = "";
  const github = fakeRuns();
  const restore = (which: string, client?: K8sClient) => {
    app.lookInBucket();
    return restoreSnapshot(app.deps, which, {
      from: "offsite",
      identity: AGE.identity,
      services: { github, ...(client === undefined ? {} : { kubernetes: { client } }) },
    });
  };
  const count = () => app.asApp("select count(*) from orders");
  const runsWith = (orders: string) => until(`${orders} orders`, () => count() === orders);
  /** What a restore may leave in the namespace: its hold, Jobs and Secret, and data set aside. */
  const left = () => [
    ...app.owned("configmap,secret,job", ["hold", "restore"]),
    ...app
      .inDatabase(
        "select datname from pg_database where datname not in ('app', 'postgres') and not datistemplate",
      )
      .split("\n")
      .filter(Boolean),
  ];
  beforeAll(async () => {
    app = await AppInK3s.start();
    ({ id } = await takeSnapshot(app.deps, { services: { github } }));
  }, 15 * MINUTES);
  afterAll(() => app?.cluster.remove());

  it(
    "puts the data back, starts the app on it and leaves nothing behind",
    async () => {
      app.asApp("delete from orders where id > 5");
      const { saved } = await restore(id);
      await runsWith("20000");
      // What was there just before is a snapshot too.
      expect(app.objects()).toContain(`./${saved.app}/db.dump.age`);
      expect(left()).toEqual([]);
      expect(app.asApp("select tableowner from pg_tables where tablename = 'orders'")).toBe(
        "app_owner",
      );
      // The app's own login still writes.
      app.asApp("insert into orders values (20001, 'new')");
      app.asApp("delete from orders where id = 20001");

      const { metadata } = app.cluster.json<K8sResource>([
        ...["get", "deployment", "shop-web", "-n", NAMESPACE, "--show-managed-fields"],
      ]);
      const fields = metadata.managedFields as K8sManagedFieldEntry[];
      expect(fields.map(({ manager }) => manager)).not.toContain("opscrew-hold");
      const own = fields.find(({ manager }) => manager === "opscrew");
      expect(own?.fieldsV1).toMatchObject({ "f:spec": { "f:replicas": {} } });
      await app.provision();

      const text = app.deps.reporter.text();
      for (const secret of [AGE.identity, KEY.id, KEY.secret]) expect(text).not.toContain(secret);
    },
    15 * MINUTES,
  );

  it(
    "puts the data from before back when the copy doesn't load",
    async () => {
      await runsWith("20000");
      const whole = await app.opened(`${id}/db.dump.age`);
      const half = whole.subarray(0, Math.floor(whole.length / 2));
      const record = JSON.parse((await app.opened(`${id}/about.json.age`)).toString()) as {
        services: object[];
      };
      const about = {
        ...record,
        id: BROKEN,
        services: record.services.map((service) => ({ ...service, size: half.length })),
      };
      app.putObject(`${BROKEN}/db.dump.age`, ageEncrypt(half, [AGE.recipient]));
      app.putObject(
        `${BROKEN}/about.json.age`,
        ageEncrypt(Buffer.from(JSON.stringify(about)), [AGE.recipient]),
      );
      app.asApp("delete from orders where id > 7");
      const said = await refusal(restore(BROKEN));
      expect(said).toContain("the snapshot's data could not be loaded into db");
      expect(said).toContain("The app runs again on the data it had before the restore.");
      await runsWith("7");
      expect(left()).toEqual([]);
    },
    15 * MINUTES,
  );

  it(
    "never puts an old restore's data back over the app's",
    async () => {
      app.asApp("delete from orders where id > 9");
      await refusal(restore(id, await app.cutAt(/phase[\\":]+loaded/)));
      const name = app.inDatabase(
        "select datname from pg_database where starts_with(datname, 'opscrew_before_')",
      );
      expect(name).toMatch(/^opscrew_before_\w+$/);
      // Somebody ends the hold by hand, and the app goes on with the snapshot's data.
      const inNamespace = ["-n", NAMESPACE];
      app.cluster.kubectl(["delete", "configmap", "shop-hold", ...inNamespace]);
      app.cluster.kubectl(["scale", "deployment/shop-web", "--replicas=1", ...inNamespace]);
      await runsWith("20000");
      app.asApp("insert into orders values (20001, 'new')");

      const said = await refusal(restore(id));
      expect(said).toContain(`the data an earlier restore set aside (${name})`);
      await runsWith("20001");
      const [save = "", drop = ""] = [...said.matchAll(/`kubectl ([^`]+)`/g)].map(
        ([, command = ""]) => command.split(" > ")[0],
      );
      // Both printed commands do what they say, in the database's own container.
      expect(app.cluster.kubectl([...save.split(" "), "--schema-only"])).toMatch(/^PGDMP/);
      app.cluster.kubectl(drop.split(" "));

      const broken = await refusal(restore(BROKEN));
      expect(broken).toContain("The app runs again on the data it had before the restore.");
      await runsWith("20001");
      app.asApp("delete from orders where id = 20001");
      expect(left()).toEqual([]);
    },
    20 * MINUTES,
  );

  it.each([
    ["before the copy was whole", /phase[\\":]+loaded/, "7"],
    ["once the copy was whole", /shop-done-/, "20000"],
  ])(
    "is ended by --undo when it was cut %s",
    async (_when, last, orders) => {
      app.asApp("delete from orders where id > 7");
      await refusal(restore(id, await app.cutAt(last)));
      expect(left().join("\n")).toContain("ConfigMap shop-hold");
      // Nothing else may change the app meanwhile.
      expect(await refusal(app.provision())).toContain("A restore holds shop (prod)");
      expect(await refusal(restore(id))).toContain("hasn't ended");

      expect(await undoRestore(app.deps, { services: { github } })).toBe("undone");
      await runsWith(orders);
      expect(left()).toEqual([]);
      expect(await undoRestore(app.deps, { services: { github } })).toBe("nothing");
    },
    15 * MINUTES,
  );
});
