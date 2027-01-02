/**
 * Every row of `KUBERNETES_DATABASES` on its own image (feature 125, T12507): the containers the cluster
 * runs, as they are rendered, under what the restricted profile leaves them. Here is what a restore must
 * never get wrong whatever the database is; `kubernetes-stores.docker.test.ts` in `@opscrew/agents` has
 * all of them in a real cluster.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { KUBERNETES_DATABASE_KINDS, type KubernetesDatabaseKind } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { secretVariables } from "../catalog";
import { skipReason } from "../workflow/__fixtures__/sh";
import { clusterPlan, databaseOf } from "./__fixtures__/stores";
import { K8S_DRILL_RESULT } from "./drill";
import {
  k8sDatabaseName,
  kubernetesDatabaseFacts,
  renderKubernetesDrill,
  renderKubernetesManifests,
  renderRestoreEndJob,
  renderRestoreJob,
  renderRestoreLookJob,
  renderSnapshotJob,
  setAsideIn,
  setAsideName,
} from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the databases of a cluster: ${reason}`);

const MINUTES = 60_000;
interface Container {
  name: string;
  image: string;
  command: string[];
  env?: { name: string; value?: string }[];
  securityContext: { runAsUser?: number; runAsGroup?: number };
  resources: { limits: { memory: string } };
  volumeMounts: { name: string; mountPath: string }[];
}
interface PodSpec {
  initContainers?: Container[];
  containers: Container[];
}
const podOf = (object: { spec?: unknown } | undefined): PodSpec => {
  if (object === undefined) throw new Error("nothing was rendered");
  return (object.spec as { template: { spec: PodSpec } }).template.spec;
};
const containerOf = (object: { spec?: unknown } | undefined, name: string): Container => {
  const { initContainers = [], containers } = podOf(object);
  const found = [...initContainers, ...containers].find((one) => one.name === name);
  if (found === undefined) throw new Error(`no container ${name}`);
  return found;
};

/** What an app keeps in each, in the database's own container with its admin's login. */
interface Content {
  /** Makes what an app has, with `rows` rows. */
  fill: (rows: number) => string;
  /** Leaves `rows` rows. */
  trim: (rows: number) => string;
  /** Leaves nothing, as on a new volume. */
  empty: string;
  /** Prints the rows, and what else the app has. */
  look: string;
  /** What the look prints with `rows` rows. */
  seen: (rows: number) => string;
}

const sql = (client: string, rootPassword: string): Content => {
  const run = (text: string, database = "app") =>
    `MYSQL_PWD="$${rootPassword}" ${client} -u root -N -B ${database} <<'SQL'\n${text}\nSQL`;
  return {
    fill: (rows) =>
      run(`CREATE TABLE orders (id INT PRIMARY KEY, note TEXT);
CREATE TABLE ticks (id INT AUTO_INCREMENT PRIMARY KEY, seen INT);
INSERT INTO orders VALUES ${Array.from({ length: rows }, (_, i) => `(${i + 1},MD5(${i}))`).join(",")};
CREATE VIEW totals AS SELECT COUNT(*) AS n FROM orders;
CREATE TRIGGER stamp BEFORE INSERT ON orders FOR EACH ROW SET NEW.note = CONCAT(NEW.note, '!');
CREATE PROCEDURE one() SELECT 1;
CREATE EVENT ticking ON SCHEDULE EVERY 1 SECOND DO INSERT INTO ticks (seen) SELECT n FROM totals;`),
    trim: (rows) => run(`DELETE FROM orders WHERE id > ${rows};`),
    empty: run("DROP DATABASE app; CREATE DATABASE app;"),
    look: run(
      `SELECT CONCAT_WS(' ', (SELECT n FROM totals),
(SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'app'),
(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app'),
(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = 'app' AND STATUS = 'ENABLED'));`,
    ),
    seen: (rows) => `${rows} 1 1 1`,
  };
};

const CONTENT: Record<KubernetesDatabaseKind, Content> = {
  postgres: {
    fill: (rows) =>
      `psql -X -q -U app -d app -v ON_ERROR_STOP=1 -c "create table orders(id int primary key, note text); insert into orders select g, md5(g::text) from generate_series(1, ${rows}) g; create view totals as select count(*) as n from orders"`,
    trim: (rows) => `psql -X -q -U app -d app -c "delete from orders where id > ${rows}"`,
    empty: 'psql -X -q -U app -d app -c "drop table orders cascade"',
    look: 'psql -X -At -U app -d app -c "select n from totals"',
    seen: String,
  },
  mysql: sql("mysql", "MYSQL_ROOT_PASSWORD"),
  mariadb: sql("mariadb", "MARIADB_ROOT_PASSWORD"),
  mongodb: (() => {
    const run = (script: string) =>
      `mongosh --quiet --nodb --eval 'const c = connect("mongodb://127.0.0.1:27017/admin?directConnection=true"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); const app = c.getSiblingDB("app"); ${script}'`;
    return {
      fill: (rows) =>
        run(
          `app.orders.insertMany([...Array(${rows}).keys()].map((i) => ({ _id: i + 1, note: "n" + i }))); app.orders.createIndex({ note: 1 }); app.createView("late", "orders", [{ $match: { _id: { $gt: 0 } } }]);`,
        ),
      trim: (rows) => run(`app.orders.deleteMany({ _id: { $gt: ${rows} } });`),
      empty: run("app.dropDatabase();"),
      look: run(
        'print(app.orders.countDocuments() + " " + app.late.countDocuments() + " " + app.orders.getIndexes().length);',
      ),
      seen: (rows) => `${rows} ${rows} 2`,
    };
  })(),
  valkey: {
    fill: (rows) =>
      `export REDISCLI_AUTH="$VALKEY_PASSWORD"; valkey-cli EVAL "for i = 1, ${rows} do redis.call('SET', 'order:' .. i, i) end redis.call('SELECT', 3) redis.call('HSET', 'a key \\0 with\\nall', 'f', 'v') redis.call('SET', 'soon', 1, 'EX', 99999)" 0`,
    trim: (rows) =>
      `export REDISCLI_AUTH="$VALKEY_PASSWORD"; valkey-cli EVAL "for i = ${rows + 1}, 9999 do redis.call('DEL', 'order:' .. i) end" 0`,
    empty: 'REDISCLI_AUTH="$VALKEY_PASSWORD" valkey-cli FLUSHALL',
    look: `export REDISCLI_AUTH="$VALKEY_PASSWORD"; echo "$(valkey-cli DBSIZE) $(valkey-cli -n 3 DBSIZE) $(valkey-cli -n 3 TTL soon | cut -c 1-2)"`,
    seen: (rows) => `${rows} 2 99`,
  },
};

const ROWS = 3000;

describe.skipIf(reason !== undefined).each(KUBERNETES_DATABASE_KINDS.map((kind) => ({ kind })))(
  "$kind in a cluster",
  ({ kind }) => {
    const plan = clusterPlan(kind);
    const service = databaseOf(plan);
    const facts = kubernetesDatabaseFacts(service);
    const host = k8sDatabaseName(plan, service);
    const content = CONTENT[kind];
    const id = `opscrew-125-${kind}-${randomBytes(3).toString("hex")}`;
    const madeUp = () =>
      secretVariables(plan, service).map(({ variable, before }) => ({
        variable,
        value: `${before}${randomBytes(12).toString("hex")}`,
      }));
    const passwords = madeUp();
    const secrets = passwords.flatMap(({ variable, value }) => ["-e", `${variable}=${value}`]);
    const manifests = renderKubernetesManifests(plan, {
      image: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
    }).manifests;
    const set = manifests.find(({ kind: one }) => one === "StatefulSet");

    /** What the cluster gives a container: its user, a read-only disk, no capability, its memory. */
    const args = (container: Container, volumes: Record<string, string>) => [
      ...["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
      ...["--user", `${facts.user.runAsUser}:${facts.user.runAsGroup}`],
      // A Job's volumes belong to the group its Pod names.
      ...["--group-add", "65532"],
      ...["--memory", container.resources.limits.memory.replace("Mi", "m")],
      ...container.volumeMounts.flatMap(({ name, mountPath }) =>
        volumes[name] === undefined
          ? ["--tmpfs", `${mountPath}:mode=1777`]
          : ["-v", `${volumes[name]}:${mountPath}`],
      ),
      ...(container.env ?? []).flatMap(({ name, value }) => ["-e", `${name}=${value ?? ""}`]),
      "--entrypoint",
      container.command[0] as string,
      container.image,
      // The cluster reads `$$` as `$`.
      ...container.command.slice(1).map((word) => word.replaceAll("$$", "$")),
    ];
    const ran = (run: () => string) => {
      try {
        return { ok: true, said: run() };
      } catch (error) {
        return { ok: false, said: String(error) };
      }
    };
    const job = (container: Container, volumes: Record<string, string> = {}) =>
      docker(["run", "--rm", "--network", id, ...secrets, ...args(container, volumes)]);
    /** sh in the database's own container. */
    const inside = (script: string) => docker(["exec", "-i", id, "sh"], { input: script });
    const look = () => inside(content.look);
    const log = () => {
      const { stdout, stderr } = spawnSync("docker", ["logs", "--tail", "200", id], {
        encoding: "utf8",
      });
      return `${stdout}${stderr}`;
    };
    const aside = () =>
      setAsideIn(
        job(podOf(renderRestoreLookJob(plan, service, { run: "x" })).containers[0] as Container),
      );
    const files = [{ service: "db", object: "x", replaces: 1, size: 1 }];
    const load = (run: string) =>
      job(containerOf(renderRestoreJob(plan, { run, files }), "load-db"), {
        restore: `${id}-copy`,
      });
    const end = (run: string, keep: "before" | "snapshot") =>
      job(
        containerOf(
          renderRestoreEndJob(plan, { run, keep, addresses: new Map([["db", host]]) }),
          "end-db",
        ),
      );
    /** sh as root with the copies' volume at /copy. */
    const onCopies = (script: string) =>
      docker([
        ...["run", "--rm", "--user", "0", "-v", `${id}-copy:/copy`, "--entrypoint", "sh"],
        ...[(podOf(set).containers[0] as Container).image, "-c", script],
      ]);
    const ready = async () => {
      for (let tries = 0; tries < 120; tries += 1) {
        if (ran(() => docker(["exec", id, ...facts.ready])).ok) return;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      throw new Error(`not ready: ${log()}`);
    };

    beforeAll(async () => {
      docker(["network", "create", "--internal", id]);
      const database = containerOf(set, "database");
      for (const volume of ["data", "copy", "drill"]) {
        docker([
          ...["run", "--rm", "--user", "0", "-v", `${id}-${volume}:/v`, "--entrypoint", "sh"],
          // As `fsGroup` leaves a new volume: root's, and its group may write.
          ...[
            database.image,
            "-c",
            `chgrp ${volume === "data" ? facts.user.runAsGroup : 65532} /v && chmod 2775 /v`,
          ],
        ]);
      }
      docker([
        ...["run", "-d", "--name", id, "--network", id, "--network-alias", host],
        ...(facts.callsItself?.(service) === true ? ["--add-host", `${host}:127.0.0.1`] : []),
        ...secrets,
        ...args(database, { data: `${id}-data` }),
      ]);
      await ready();
      // The catalog's one-time steps, as the Pod's other container runs them beside it.
      const setup = manifests.find(({ kind: one }) => one === "ConfigMap") as
        | { data?: Record<string, string> }
        | undefined;
      const script = setup?.data?.["setup.sh"];
      if (script !== undefined) {
        const { resources } = containerOf(set, "setup");
        docker(
          [
            ...["run", "--rm", "-i", "--network", `container:${id}`, "--read-only"],
            ...[
              "--memory",
              resources.limits.memory.replace("Mi", "m"),
              "--tmpfs",
              "/tmp:mode=1777",
            ],
            ...["--user", `${facts.user.runAsUser}:${facts.user.runAsGroup}`, ...secrets],
            ...(database.env ?? []).flatMap(({ name, value }) => ["-e", `${name}=${value ?? ""}`]),
            ...["--entrypoint", "sh", database.image],
          ],
          // It would wait for the Pod's end.
          { input: script.replace(/while :; do sleep 3600 .*\n/, "") },
        );
      }
      inside(content.fill(ROWS));
    }, 10 * MINUTES);
    afterAll(() => {
      ran(() => docker(["rm", "--force", id]));
      for (const volume of ["data", "copy", "drill"]) {
        ran(() => docker(["volume", "rm", `${id}-${volume}`]));
      }
      ran(() => docker(["network", "rm", id]));
    });

    it(
      "copies its data, and puts it back in place of what the app has",
      () => {
        expect(look()).toBe(content.seen(ROWS));
        expect(aside()).toEqual([]);
        job(containerOf(renderSnapshotJob(plan, "manual"), "dump-db"), {
          snapshot: `${id}-copy`,
        });
        onCopies("mv /copy/db.dump /copy/db 2> /dev/null || mv /copy/db.rdb /copy/db");
        inside(content.trim(7));
        expect(load("r1")).toContain("db: the snapshot's data is loaded");
        expect(look()).toBe(content.seen(ROWS));
        expect(aside()).toEqual([setAsideName("r1")]);
        end("r1", "snapshot");
        expect(look()).toBe(content.seen(ROWS));
        expect(aside()).toEqual([]);
      },
      10 * MINUTES,
    );

    it(
      "gives the app its data from before back, as often as it is asked",
      () => {
        inside(content.trim(5));
        load("r2");
        end("r2", "before");
        expect(look()).toBe(content.seen(5));
        expect(aside()).toEqual([]);
        end("r2", "before");
        expect(look()).toBe(content.seen(5));
      },
      10 * MINUTES,
    );

    it(
      "restores into a database that holds nothing, as on a new volume",
      () => {
        inside(content.empty);
        load("r7");
        expect(look()).toBe(content.seen(ROWS));
        end("r7", "before");
        expect(ran(look)).not.toMatchObject({ said: content.seen(ROWS) });
        load("r8");
        end("r8", "snapshot");
        expect(look()).toBe(content.seen(ROWS));
        expect(aside()).toEqual([]);
      },
      10 * MINUTES,
    );

    it(
      "starts no restore beside what an earlier one left, and says how to save and delete it",
      () => {
        load("r3");
        expect(ran(() => load("r4"))).toMatchObject({
          ok: false,
          said: expect.stringContaining("still has data an earlier restore set aside"),
        });
        // Another restore's end never touches it.
        end("r4", "before");
        expect(look()).toBe(content.seen(ROWS));
        expect(aside()).toEqual([setAsideName("r3")]);
        const { save, drop } = facts.restore.byHand(setAsideName("r3"));
        expect(Number(inside(`${save} | wc -c`))).toBeGreaterThan(300);
        inside(drop);
        expect(aside()).toEqual([]);
        expect(look()).toBe(content.seen(ROWS));
      },
      10 * MINUTES,
    );

    it(
      "keeps the app's data when setting it aside was cut halfway",
      () => {
        if (!facts.restore.copies) return;
        const name = setAsideName("r5");
        inside(
          `${facts.login()}\n${facts.restore.aside(host, name)}`.replaceAll(
            `-h ${host}`,
            "-h 127.0.0.1",
          ),
        );
        // What says that the copy is whole comes last: without it, the copy isn't.
        const unmark = facts.restore.byHand(`${name}_whole`).drop;
        inside(unmark);
        inside(content.trim(9));
        expect(aside()).toEqual([name]);
        end("r5", "before");
        expect(look()).toBe(content.seen(9));
        expect(aside()).toEqual([]);
      },
      10 * MINUTES,
    );

    it(
      "fails on half a copy, and the app's own data comes back",
      () => {
        onCopies(
          "cp /copy/db /copy/whole && head -c $(($(wc -c < /copy/whole) / 2)) /copy/whole > /copy/db",
        );
        const before = look();
        const { ok, said } = ran(() => load("r6"));
        expect(ok).toBe(false);
        expect(said).toContain("the snapshot's data could not be loaded into db");
        end("r6", "before");
        expect(look()).toBe(before);
        expect(aside()).toEqual([]);
      },
      10 * MINUTES,
    );

    it(
      "restores into a drill's own server, which tells half a copy from a whole one",
      () => {
        const check = containerOf(
          renderKubernetesDrill(plan, { run: "r1", files }).checks[0]?.job,
          "check",
        );
        const drill = (file: string) => {
          docker([
            ...["run", "--rm", "--user", "0", "-v", `${id}-copy:/copy`, "-v", `${id}-drill:/drill`],
            ...["--entrypoint", "sh", check.image, "-c"],
            `find /drill -mindepth 1 -delete; cp /copy/${file} /drill/db; chmod 644 /drill/db`,
          ]);
          // None of the app's secrets is in its environment.
          return docker(["run", "--rm", "--network", id, ...args(check, { drill: `${id}-drill` })]);
        };
        expect(drill("whole")).toMatch(
          new RegExp(
            `^${K8S_DRILL_RESULT} loaded \\d+ ${facts.count === undefined ? "-" : "\\d+"}$`,
            "m",
          ),
        );
        expect(drill("db")).toMatch(new RegExp(`^${K8S_DRILL_RESULT} broken \\d+$`, "m"));
      },
      10 * MINUTES,
    );

    it(
      "stops by itself long before its grace period ends, and finds its data again",
      async () => {
        const before = look();
        const asked = Date.now();
        docker(["stop", "--time", String(facts.stopGraceSeconds), id]);
        const seconds = Math.round((Date.now() - asked) / 1_000);
        console.info(`[iac-templates] ${kind} stopped within ${seconds} s`);
        expect(seconds).toBeLessThan(facts.stopGraceSeconds / 4);
        docker(["start", id]);
        await ready();
        expect(look()).toBe(before);
        expect(log()).not.toMatch(
          /not shut ?down (normally|cleanly)|Starting crash recovery|unclean shutdown|not properly shut down/i,
        );
      },
      10 * MINUTES,
    );

    it(
      "takes new passwords, and no others afterwards",
      () => {
        const [next, wrong] = [madeUp(), madeUp()];
        const rotate = (from: typeof next, to: typeof next) => {
          const env = [
            ...from.map(({ variable, value }) => `FROM_${variable}=${value}`),
            ...to.map(({ variable, value }) => `TO_${variable}=${value}`),
            ...to.map(({ variable, value }) => `SET_${variable}=${facts.stored(value)}`),
          ];
          const script = facts.passwords(
            host,
            to.map(({ variable }) => variable),
          );
          return ran(() =>
            docker([
              ...["run", "--rm", "--network", id, "--read-only", "--tmpfs", "/tmp:mode=1777"],
              ...["--user", `${facts.user.runAsUser}:${facts.user.runAsGroup}`],
              ...env.flatMap((one) => ["-e", one]),
              ...[
                "--entrypoint",
                "sh",
                (podOf(set).containers[0] as Container).image,
                "-c",
                script,
              ],
            ]),
          );
        };
        expect(rotate(wrong, next).ok).toBe(false);
        if (kind === "mongodb") {
          // A form of the server's own record that OpsCrew doesn't know: it leaves it alone.
          const record = (change: string) =>
            inside(
              `mongosh --quiet --nodb --eval 'const c = connect("mongodb://127.0.0.1:27017/admin?directConnection=true"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); c.system.users.updateOne({ user: "app" }, ${change});'`,
            );
          for (const [change, back] of [
            ["{ $set: { later: 1 } }", "{ $unset: { later: 1 } }"],
            [
              '{ $set: { "credentials.SCRAM-SHA-512": {} } }',
              '{ $unset: { "credentials.SCRAM-SHA-512": 1 } }',
            ],
          ] as const) {
            record(change);
            expect(rotate(passwords, next)).toMatchObject({
              ok: false,
              said: expect.stringContaining("keeps its logins in a form OpsCrew does not know"),
            });
            // The old password still works.
            record(back);
          }
        }
        expect(rotate(passwords, next)).toMatchObject({ ok: true });
        if (kind === "mongodb") {
          const logsIn = [next, passwords].flatMap((side) =>
            ["SCRAM-SHA-1", "SCRAM-SHA-256"].map((mechanism) =>
              inside(
                `mongosh --quiet --nodb --eval 'const c = connect("mongodb://127.0.0.1:27017/admin?directConnection=true"); let ok = 0; try { ok = c.auth({ user: "app", pwd: "${side[0]?.value}", mechanism: "${mechanism}" }).ok; } catch {} print(ok);'`,
              ),
            ),
          );
          expect(logsIn).toEqual(["1", "1", "0", "0"]);
        }
        // The old ones are gone, so a second try finds the new ones in place.
        expect(rotate(passwords, next)).toMatchObject({ ok: true });
        expect(rotate(passwords, wrong).ok).toBe(false);
        // An undo is the same with the sides swapped.
        expect(rotate(next, passwords)).toMatchObject({ ok: true });
        expect(rotate(passwords, next)).toMatchObject({ ok: true });
        for (const { value } of next) expect(log()).not.toContain(value);
      },
      10 * MINUTES,
    );
  },
);
