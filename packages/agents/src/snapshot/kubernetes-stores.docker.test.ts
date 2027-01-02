/**
 * MySQL, MariaDB, MongoDB and Valkey beside one app in a real k3s (feature 125, T12507), in a namespace
 * that enforces the restricted Pod Security profile: what the PostgreSQL tests of T12502 to T12506 prove
 * and a database could do differently. The app is Valkey's image too, which has a client and a server
 * that keeps it running.
 *
 * Each test goes on where the one before stopped.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { ageEncrypt } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import type { PlanService } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { destroyKubernetes } from "../destroy/kubernetes";
import { kubernetesLogs } from "../logs/kubernetes";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { rotateKubernetesDatabases } from "../rotate/kubernetes-databases";
import { kubernetesStatusReport } from "../status/kubernetes";
import { testKubernetesPlan } from "../testing";
import { AGE, AppInK3s, copiedPlan, NAMESPACE, refusal } from "./__fixtures__/k3s-app";
import { Scheduled } from "./__fixtures__/scheduled-drills";
import { fakeRuns } from "./__fixtures__/world";
import { drillSnapshot } from "./drill";
import { restoreSnapshot, undoRestore } from "./restore";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping four databases in a Kubernetes cluster: ${SKIP}.`);

const ROWS = 3000;
/** A snapshot whose copies are cut in half. */
const BROKEN = "29990101T000000Z";

/** One of the databases, and what a client does there with the app's own login, which is `$LOGIN`. */
interface Store {
  name: string;
  kind: PlanService["kind"];
  version: string;
  memoryMb: number;
  options: object;
  /** The app's variable with its address. */
  variable: string;
  port: number;
  add: (from: number, to: number) => string;
  trim: (rows: number) => string;
  count: string;
  /** What its log has once it is up. */
  up: RegExp;
}

const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const sqlStore = (
  kind: "mysql" | "mariadb",
  o: Pick<Store, "version" | "memoryMb" | "variable" | "up">,
): Store => {
  const run = (sql: string) =>
    `MYSQL_PWD="$LOGIN" ${kind} -h 127.0.0.1 -u app -N -B app -e "${sql}"`;
  return {
    ...o,
    name: kind,
    kind,
    options: {},
    port: 3306,
    add: (from, to) =>
      run(
        `CREATE TABLE IF NOT EXISTS orders (id INT PRIMARY KEY); INSERT INTO orders VALUES ${ids(
          from,
          to,
        )
          .map((id) => `(${id})`)
          .join(",")}`,
      ),
    trim: (rows) => run(`DELETE FROM orders WHERE id > ${rows}`),
    count: run("SELECT COUNT(*) FROM orders"),
  };
};

const mongo = (script: string) =>
  `mongosh --quiet --nodb --eval 'const c = connect("mongodb://127.0.0.1:27017/admin?directConnection=true"); c.auth("app", process.env.LOGIN); const { orders } = c.getSiblingDB("app"); ${script}'`;
const valkey = (command: string) => `REDISCLI_AUTH="$LOGIN" valkey-cli ${command}`;

const STORES: readonly Store[] = [
  sqlStore("mysql", {
    version: "8.4",
    memoryMb: 768,
    variable: "MYSQL_URL",
    up: /ready for connections/,
  }),
  sqlStore("mariadb", {
    version: "12.3",
    memoryMb: 512,
    variable: "MARIADB_URL",
    up: /ready for connections/,
  }),
  {
    name: "mongo",
    kind: "mongodb",
    version: "8.0",
    memoryMb: 768,
    options: { replicaSet: true },
    variable: "MONGODB_URL",
    port: 27017,
    add: (from, to) =>
      mongo(`orders.insertMany(${JSON.stringify(ids(from, to))}.map((_id) => ({ _id })));`),
    trim: (rows) => mongo(`orders.deleteMany({ _id: { $gt: ${rows} } });`),
    count: mongo("print(orders.countDocuments());"),
    up: /Waiting for connections/,
  },
  {
    name: "valkey",
    kind: "valkey",
    version: "8",
    memoryMb: 256,
    options: { mode: "queue" },
    variable: "REDIS_URL",
    port: 6379,
    add: (from, to) =>
      valkey(`EVAL "for i = ${from}, ${to} do redis.call('SET', 'order:' .. i, i) end" 0`),
    trim: (rows) =>
      valkey(`EVAL "for i = ${rows + 1}, 9999 do redis.call('DEL', 'order:' .. i) end" 0`),
    count: valkey("DBSIZE"),
    up: /Ready to accept connections/,
  },
];
const NAMES = STORES.map(({ name }) => name);

const plan = (() => {
  const base = testKubernetesPlan({
    namespace: NAMESPACE,
    env: STORES.map(({ variable }) => ({ name: variable, secret: true, source: "derived" })),
  });
  return copiedPlan(
    {
      ...base,
      target: {
        ...base.target,
        databaseVolumes: Object.fromEntries(NAMES.map((name) => [name, { sizeGb: 2 }])),
      } as typeof base.target,
      externalServices: [],
      services: STORES.map(
        ({ name, kind, version, memoryMb, options, variable }) =>
          ({
            ...{ name, kind, version, memoryMb, options, variable },
            enabled: true,
            reason: "The app uses it.",
            licence: "Its own",
          }) as PlanService,
      ),
    },
    "valkey-cli ping",
  );
})();

const pod = (store: Store) => `shop-db-${store.name}-0`;

describe.skipIf(SKIP !== undefined)("MySQL, MariaDB, MongoDB and Valkey in a real cluster", () => {
  let app: AppInK3s;
  /** The snapshot with {@link ROWS} rows in each. */
  let id = "";
  const github = fakeRuns();
  const services = { github };

  const kubectl = (args: string[]) => app.cluster.kubectl([...args, "-n", NAMESPACE]);
  /** The app's own address of `store`, as its running container has it. */
  const address = (store: Store) =>
    new URL(
      app.cluster.kubectl([
        ...["exec", "-n", NAMESPACE, "deployment/shop-web", "--"],
        ...["printenv", store.variable],
      ]),
    );
  const password = (store: Store) => decodeURIComponent(address(store).password);
  /** `script` with a client in the database's own pod, logged in as the app. */
  const query = (store: Store, script: string, login = password(store)) =>
    app.cluster.try([
      ...["exec", "-n", NAMESPACE, pod(store), "-c", "database", "--"],
      ...["sh", "-c", `LOGIN="$1"; export LOGIN; ${script}`, "sh", login],
    ]);
  const does = (store: Store, script: string) => {
    const { code, out, err } = query(store, script);
    if (code !== 0) throw new Error(`${store.name}: ${err}`);
    return out.trim();
  };
  const count = (store: Store) => does(store, store.count);
  const counts = () => STORES.map((store) => `${store.name} ${count(store)}`);
  const all = (rows: number) => NAMES.map((name) => `${name} ${rows}`);
  const holds = (rows: number) =>
    until(`${rows} rows in each`, () => counts().join() === all(rows).join());
  const trim = (rows: number) => STORES.forEach((store) => void does(store, store.trim(rows)));
  const ready = (store: Store) =>
    until(
      store.name,
      () => /^\S+\s+(\d)\/\1\s+Running/.test(kubectl(["get", "pod", pod(store), "--no-headers"])),
      5 * MINUTES,
    );
  const left = () => app.owned("configmap,secret,job", ["hold", "restore"]);
  const restore = (which: string) => {
    app.lookInBucket();
    return restoreSnapshot(app.deps, which, { from: "offsite", identity: AGE.identity, services });
  };
  /** The copies of {@link BROKEN}: halves of `names`', the others' whole. */
  const breakCopies = async (names: readonly string[]) => {
    const about = JSON.parse((await app.opened(`${id}/about.json.age`)).toString()) as {
      services: { name: string; size: number; file?: string }[];
    };
    const files = app
      .objects()
      .split("\n")
      .filter((path) => path.startsWith(`./${id}/`) && !path.includes("about.json"));
    for (const file of files) {
      const name = file.slice(file.lastIndexOf("/") + 1);
      const whole = await app.opened(`${id}/${name}`);
      const service = about.services.find((one) => name.startsWith(`${one.name}.`));
      if (service === undefined) throw new Error(`${name} is of no database.`);
      const bytes = names.includes(service.name)
        ? whole.subarray(0, Math.floor(whole.length / 2))
        : whole;
      service.size = bytes.length;
      app.putObject(`${BROKEN}/${name}`, ageEncrypt(bytes, [AGE.recipient]));
    }
    app.putObject(
      `${BROKEN}/about.json.age`,
      ageEncrypt(Buffer.from(JSON.stringify({ ...about, id: BROKEN })), [AGE.recipient]),
    );
  };

  beforeAll(async () => {
    app = await AppInK3s.start(
      {},
      {
        plan,
        image: IMAGES.valkey.ref,
        user: 999,
        values: "",
        fill: () => undefined,
      },
    );
  }, 25 * MINUTES);
  afterAll(() => app?.cluster.remove());

  it(
    "start under the restricted profile, take the app's logins, and change nothing when asked again",
    async () => {
      for (const store of STORES) {
        does(store, store.add(1, ROWS));
        // From the app's own pod, by the name its address has.
        const { hostname, port } = address(store);
        expect(Number(port)).toBe(store.port);
        kubectl(["exec", "deployment/shop-web", "--", "nc", "-z", "-w", "5", hostname, port]);
      }
      const pods = () =>
        kubectl(["get", "pods", "-l", "app.kubernetes.io/component=database", "-o", "name"]) +
        STORES.map((store) =>
          kubectl(["get", "pod", pod(store), "-o", "jsonpath={.metadata.uid}"]),
        ).join();
      const before = pods();
      await app.provision();
      expect(pods()).toBe(before);
      expect(counts()).toEqual(all(ROWS));
    },
    20 * MINUTES,
  );

  it(
    "stop cleanly inside their grace period, and keep their rows",
    async () => {
      for (const store of STORES) {
        const asked = Date.now();
        kubectl(["delete", "pod", pod(store)]);
        const seconds = Math.round((Date.now() - asked) / 1_000);
        console.info(`[agents] ${store.name} stopped within ${seconds} s`);
        expect(seconds).toBeLessThan(60);
        await ready(store);
        expect(kubectl(["logs", pod(store), "-c", "database", "--tail=300"])).not.toMatch(
          /not shut ?down (normally|cleanly)|Starting crash recovery|unclean shutdown/i,
        );
      }
      await holds(ROWS);
    },
    20 * MINUTES,
  );

  it(
    "leave a drained node, and come back with their rows",
    async () => {
      const node = app.cluster.kubectl([
        "get",
        "nodes",
        "-o",
        "jsonpath={.items[0].metadata.name}",
      ]);
      app.cluster.kubectl([
        ...["drain", node, "--ignore-daemonsets", "--delete-emptydir-data"],
        ...["--pod-selector=opscrew.dev/database", "--timeout=300s"],
      ]);
      app.cluster.kubectl(["uncordon", node]);
      for (const store of STORES) await ready(store);
      await holds(ROWS);
    },
    20 * MINUTES,
  );

  it(
    "put a snapshot's data back, and leave nothing behind",
    async () => {
      ({ id } = await takeSnapshot(app.deps, { services }));
      trim(5);
      await restore(id);
      await holds(ROWS);
      expect(left()).toEqual([]);
      // Nothing is aside either: the next restore would say so.
      trim(7);
      await restore(id);
      await holds(ROWS);
      for (const store of STORES) does(store, store.add(ROWS + 1, ROWS + 1));
      await app.provision();
      expect(counts()).toEqual(all(ROWS + 1));
    },
    30 * MINUTES,
  );

  it(
    "all have their data from before again when the last one's copy doesn't load",
    async () => {
      await breakCopies(["valkey"]);
      trim(9);
      const said = await refusal(restore(BROKEN));
      expect(said).toContain("the snapshot's data could not be loaded into valkey");
      expect(said).toContain("The app runs again on the data it had before the restore.");
      await holds(9);
      expect(left()).toEqual([]);
    },
    20 * MINUTES,
  );

  it(
    "have their data from before again when a restore was cut and is undone",
    async () => {
      app.lookInBucket();
      const client = await app.cutAt(/phase[\\":]+loaded/);
      await refusal(
        restoreSnapshot(app.deps, id, {
          from: "offsite",
          identity: AGE.identity,
          services: { github, kubernetes: { client } },
        }),
      );
      expect(await undoRestore(app.deps, { services })).toBe("undone");
      await holds(9);
      expect(left()).toEqual([]);
    },
    20 * MINUTES,
  );

  it(
    "restore into servers that reach nothing, which tell half a copy from a whole one",
    async () => {
      const drill = (snapshot: string) => {
        app.lookInBucket();
        return drillSnapshot(app.deps, snapshot, { identity: AGE.identity, services });
      };
      const report = await drill(id);
      expect(report, app.deps.reporter.text()).toMatchObject({
        outcome: "healthy",
        parts: NAMES.map((name) => ({ name })),
        tables: ["mysql", "mariadb", "mongo"].map((service) => ({ service, count: 1 })),
        removal: "removed",
      });
      await breakCopies(NAMES);
      const broken = await drill(BROKEN);
      expect(broken).toMatchObject({ outcome: "not-restored", parts: [], removal: "removed" });
      expect(app.owned("job,pod,secret,networkpolicy,pvc", ["drill", "drill-check"])).toEqual([]);
      expect(counts()).toEqual(all(9));
    },
    30 * MINUTES,
  );

  it(
    "are drilled on the schedule too, one after the other",
    async () => {
      const schedule = await Scheduled.on(app);
      const records = await schedule.records(await schedule.begin());
      expect(records).toMatchObject(
        STORES.map(({ name, kind }) => ({
          result: "healthy",
          parts: [{ name }],
          tables: kind === "valkey" ? [] : [{ service: name, count: 1 }],
          removal: "removed",
        })),
      );
      expect(await schedule.data()).toBe("");
      await schedule.remove();
      expect(counts()).toEqual(all(9));
    },
    30 * MINUTES,
  );

  it(
    "take new passwords, and no old one afterwards",
    async () => {
      const before = STORES.map(password);
      await rotateKubernetesDatabases(app.deps, plan, NAMES);
      await holds(9);
      for (const [i, store] of STORES.entries()) {
        const old = before[i] as string;
        expect(password(store)).not.toBe(old);
        expect(query(store, store.count, old).out.trim()).not.toBe("9");
      }
      await app.provision();
      expect(counts()).toEqual(all(9));
    },
    20 * MINUTES,
  );

  it(
    "are in the app's status, and have logs of their own",
    async () => {
      const { lines } = await kubernetesStatusReport(app.deps, plan);
      for (const { name } of STORES) {
        expect(lines.join("\n")).toContain(`${name}: ready; volume shop-db-${name} of 2Gi`);
      }
      for (const store of STORES) {
        const log: string[] = [];
        const service = store.name;
        for await (const { text } of await kubernetesLogs(app.deps, plan, { tail: 300, service })) {
          log.push(text);
        }
        expect(log.join("\n")).toMatch(store.up);
      }
    },
    5 * MINUTES,
  );

  it(
    "keep their volumes on a teardown, and lose them only with --delete-data",
    async () => {
      const volumes = () =>
        app.cluster
          .json<{ items: K8sResource[] }>(["get", "pvc", "-n", NAMESPACE])
          .items.map(({ metadata }) => metadata.name)
          .sort();
      const own = NAMES.map((name) => `shop-db-${name}`).sort();
      await destroyKubernetes(app.deps, plan, { services: { github: null } });
      await until("the databases to go", () =>
        STORES.every(
          (store) => app.cluster.try(["get", "pod", pod(store), "-n", NAMESPACE]).code !== 0,
        ),
      );
      expect(volumes()).toEqual(own);
      await app.provision();
      await holds(9);
      await destroyKubernetes(app.deps, plan, { services: { github: null }, deleteData: true });
      await until("the volumes to go", () => volumes().length === 0);
    },
    30 * MINUTES,
  );
});
