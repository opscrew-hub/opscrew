/**
 * The scheduled snapshots of an app on a Docker Swarm in Portainer (feature 113, FR-11311) on a real
 * Swarm of two nodes, in the order provision installs them: their stack beside the app's placeholder,
 * then the app's first version. The copies of the four databases and those of Valkey, Redis and
 * Dragonfly in both their modes are taken on the data node once the services run, each keeps its own
 * number of copies, the scheduled drills restore each database's, also after one that failed, and
 * Dragonfly keeps one save in its data volume. Then the guide's own commands put each copy back, a
 * database's into an empty server, and change nothing for an id that has none, and Dragonfly is copied as on the user's own Swarm. The Swarm is a container of its own, never this
 * computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderPlaceholderStack } from "../portainer-target/stack";
import { skipReason } from "../workflow/__fixtures__/sh";
import {
  DRAGONFLY_SAVE,
  REDIS_CLIENTS,
  type SnapshotPart,
  snapshotParts,
} from "../workflow/snapshots";
import { type DindSwarm, dindSwarm, MINUTES, until } from "./__fixtures__/dind";
import { renderSwarmStack, swarmStackEnvKeys } from "./index";
import {
  renderPortainerSwarmScheduleStack,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
} from "./snapshots";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping a Swarm's scheduled snapshots: ${reason}`);

const STACK = "opscrew-shop";
const SCHEDULE = `${STACK}-snapshots`;

/** Both modes of the three, by the service's name; `load` is a word of the guide's commands for it. */
const CACHES = {
  cache: { kind: "dragonfly", mode: "cache", load: "DFLY LOAD" },
  "dragonfly-queue": { kind: "dragonfly", mode: "queue", load: '"/dump*' },
  "valkey-cache": { kind: "valkey", mode: "cache", load: 'rm "$DATA_DIR/dump.rdb"' },
  "valkey-queue": { kind: "valkey", mode: "queue", load: "appendonly.aof.manifest" },
  "redis-cache": { kind: "redis", mode: "cache", load: 'rm "$DATA_DIR/dump.rdb"' },
  "redis-queue": { kind: "redis", mode: "queue", load: "appendonly.aof.manifest" },
} as const;
const NAMES = Object.keys(CACHES) as (keyof typeof CACHES)[];
/** The name of a service's copy. */
const fileOf = (name: string) => (name in CACHES ? `${name}.rdb` : `${name}.dump`);

/** The rows each database holds when it is copied: an empty field and letters beyond ASCII among them. */
const TABLE = "CREATE TABLE greeting (id int PRIMARY KEY, word varchar(40))";
const ROWS = "INSERT INTO greeting VALUES (1, 'hello'), (2, 'dobr\u00fd de\u0148'), (3, NULL)";
const READ = "SELECT id, word FROM greeting ORDER BY id";
/** What {@link CHANGE} leaves must be gone after a restore. */
const CHANGE = ["UPDATE greeting SET word = 'changed'", "CREATE TABLE since (n int)"];

const psql = (sql: string) =>
  `PGPASSWORD="$POSTGRES_PASSWORD" psql -XqtA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U app -d app -c "${sql}"`;
const mysql = (client: string, password: string) => (sql: string) =>
  `MYSQL_PWD="$${password}" ${client} --default-character-set=utf8mb4 -h 127.0.0.1 -u root -N -B app -e "${sql}"`;
const mongo = (script: string) =>
  `HOME=/tmp mongosh --quiet --host 127.0.0.1 -u app -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin app --eval '${script}'`;

interface Database {
  kind: "postgres" | "mysql" | "mariadb" | "mongodb";
  /** Commands in its container; `fill` may run again after a try that failed. */
  fill: string[];
  read: string;
  change: string[];
  /** A word of the guide's commands for it. */
  load: string;
}
const sqlDatabase = (
  kind: Database["kind"],
  load: string,
  client: (sql: string) => string,
): Database => ({
  kind,
  fill: [client(`DROP TABLE IF EXISTS greeting; ${TABLE}; ${ROWS}`)],
  read: client(READ),
  change: CHANGE.map(client),
  load,
});
/** The four databases, by the service's name. */
const DATABASES: Record<string, Database> = {
  db: sqlDatabase("postgres", "pg_restore -h 127.0.0.1 -U app -d", psql),
  mysql: sqlDatabase("mysql", "&& mysql -h", mysql("mysql", "MYSQL_ROOT_PASSWORD")),
  mariadb: sqlDatabase("mariadb", "&& mariadb -h", mysql("mariadb", "MARIADB_ROOT_PASSWORD")),
  mongodb: {
    kind: "mongodb",
    fill: [
      mongo(
        'db.greeting.deleteMany({}); db.greeting.insertMany([{ _id: 1, word: "hello" }, { _id: 2, word: "dobr\u00fd de\u0148" }, { _id: 3, word: null }]).acknowledged',
      ),
    ],
    read: mongo("JSON.stringify(db.greeting.find().sort({ _id: 1 }).toArray())"),
    change: [
      mongo('db.greeting.updateMany({}, { $set: { word: "changed" } }).acknowledged'),
      mongo("db.since.insertOne({}).acknowledged"),
    ],
    load: "mongorestore",
  },
};

/** An id newer than every copy's, of one that is no dump. */
const BROKEN = "20990101T000000Z";
/** An id that has no copy. */
const WRONG = "20000101T000000Z";

/** The app stack's volumes that the schedule mounts. */
const MOUNTED = ["snapshots", "cache_data", "dragonfly-queue_data"].map(
  (name) => `${STACK}_${name}`,
);
const LABEL = "com.docker.stack.namespace";
const OWN = { [LABEL]: STACK };

/** The commands of the guide's section on restoring a scheduled dump. */
const GUIDE = (() => {
  const page = new URL("../../../../docs/guide/docker-swarm.md", import.meta.url);
  const text = readFileSync(page, "utf8").replaceAll("\r\n", "\n");
  const [, rest = ""] = text.split("### Restoring a scheduled dump on a Portainer Swarm\n");
  const [section = ""] = rest.split("\n## ");
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map(([, block = ""]) => block);
})();

/** The guide's one block with `words`, for the snapshot `id`. */
function guide(words: string, id = ""): string {
  const found = GUIDE.filter((block) => block.includes(words));
  if (found.length !== 1) throw new Error(`The guide has ${found.length} blocks with: ${words}`);
  return (found[0] as string).replaceAll("<app>", "shop").replaceAll("<id>", id);
}

function plan(): DeployPlan {
  const { services: _, ...base } = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
  return DeployPlanSchema.parse(
    withServices(
      [
        ...Object.entries(DATABASES).map(([name, { kind }]) => ({ kind, name })),
        ...NAMES.map((name) => {
          const { kind, mode } = CACHES[name];
          return { kind, name, options: { mode } };
        }),
      ],
      {
        ...base,
        target: { ...base.target, swarm: true },
        deploy: { ...base.deploy, snapshots: false },
        snapshots: { schedule: { every: "daily", keep: 1 }, drills: { schedule: "weekly" } },
      },
    ),
  );
}

describe.skipIf(Boolean(reason))("scheduled snapshots on a real Swarm in Portainer", () => {
  let swarm: DindSwarm;
  const shop = plan();
  const part = (name: string) =>
    snapshotParts(shop).find((each) => each.name === name) as SnapshotPart;

  beforeAll(async () => {
    // The manager is the data node: four databases, their drills' and six caches and queues.
    swarm = await dindSwarm(2, "8g");
    swarm.buildApp();
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  /** `script` in the one container of the app's `service`. */
  const inside = (service: string, script: string) => {
    const id = swarm.containers(`${STACK}_${service}`)[0]?.id;
    return swarm.manager.run(`docker exec --interactive ${id} sh`, script);
  };
  const redis = (name: keyof typeof CACHES, command: string) => {
    const { cli, password } = REDIS_CLIENTS[CACHES[name].kind];
    return inside(name, `REDISCLI_AUTH="$${password}" ${cli} ${command}`);
  };
  /** How many tables or collections the database `name` has, once it answers. */
  const tables = (name: string) =>
    inside(name, swarmOnlineExecCountCommand(part(name)) as string)
      .split("\n")
      .at(-1);
  /** `script` in the folder of the snapshots. */
  const inSnapshots = (script: string) =>
    swarm.manager.run(
      `docker run --rm --interactive --network none -v ${STACK}_snapshots:/s -w /s ${IMAGES.busybox.ref} sh`,
      script,
    );
  /** The finished snapshots that hold `file`, oldest first. */
  const copies = (file: string) =>
    inSnapshots(`ls -d *Z/${file} 2>/dev/null || true`)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split("/")[0] as string);
  const labels = (volume: string) =>
    JSON.parse(
      swarm.manager.run(`docker volume inspect --format '{{json .Labels}}' ${volume}`),
    ) as unknown;
  const log = (loop: string) =>
    swarm.manager.run(`docker service logs --raw ${SCHEDULE}_${loop} 2>&1`);
  /** The last line the drill of `name` said how it went on. */
  const drilled = (name: string) =>
    log(`drill-${name}`)
      .split("\n")
      .filter((line) => line.includes(" scheduled "))
      .at(-1) ?? "";
  /** What each database held when it was copied. */
  const held: Record<string, string> = {};

  it(
    "copies the databases, the caches and the queues, each with its own number of copies",
    async () => {
      const at = { configs: "file" as const, dataNodeId: swarm.manager.id };
      const names = swarmStackEnvKeys(renderSwarmStack(shop, testContext(), at).stack.content);
      const known: Record<string, string> = { OPSCREW_DB_USER: "app", OPSCREW_DB_NAME: "app" };
      const values = Object.fromEntries(
        names.map((name) => [name, known[name] ?? randomBytes(16).toString("hex")]),
      );
      const exports = Object.entries(values).map(([key, value]) => `export ${key}='${value}'`);
      const deploy = (stack: string, file: string) => {
        swarm.manager.run(`cat > /srv/${stack}.yaml`, file);
        const command = `docker stack deploy --detach=true --resolve-image never -c /srv/${stack}.yaml ${stack}`;
        swarm.manager.run("sh", ["set -e", ...exports, command].join("\n"));
      };

      deploy(STACK, renderPlaceholderStack(shop).content);
      const rendered = renderPortainerSwarmScheduleStack(shop, at);
      expect(rendered.parts).toEqual([...Object.keys(DATABASES), ...NAMES]);
      expect(rendered.drillParts).toEqual(Object.keys(DATABASES));
      // As provision does before it deploys the schedule, whose volumes the app's stack doesn't have yet.
      expect(rendered.appVolumes).toEqual(MOUNTED);
      for (const name of MOUNTED) {
        expect(swarm.manager.run(`docker volume ls --quiet --filter name=^${name}$`)).toBe("");
        swarm.manager.run(`docker volume create --label ${LABEL}=${STACK} ${name}`);
      }
      // Every 20 seconds, a copy that failed again after 5, and a drill every minute.
      let quick = rendered.compose;
      for (const [slow, fast] of [
        ["EVERY=86400", "EVERY=20"],
        ["sleep 900", "sleep 5"],
        ["EVERY=604800", "EVERY=60"],
      ] as const) {
        expect(quick).toContain(slow);
        quick = quick.replaceAll(slow, fast);
      }
      deploy(SCHEDULE, quick);
      await swarm.up(`${SCHEDULE}_snapshot-cache`);
      await until("the copy before the app's first version to fail", () =>
        log("snapshot-cache").includes("OpsCrew: the snapshot of cache failed"),
      );
      expect(copies("cache.rdb")).toEqual([]);

      swarm.deploy(shop, values);
      for (const name of rendered.parts) await swarm.up(`${STACK}_${name}`);
      for (const [name, { fill, read }] of Object.entries(DATABASES)) {
        held[name] = await until(`the rows of ${name}`, () => {
          for (const command of fill) inside(name, command);
          return inside(name, read);
        });
        expect(held[name]).toMatch(/hello[\s\S]*dobr\u00fd de\u0148/);
      }
      for (const name of NAMES) {
        await until(name, () => redis(name, "SET greeting hello") === "OK");
      }
      for (const name of rendered.parts) {
        expect(swarm.containers(`${SCHEDULE}_snapshot-${name}`).map(({ node }) => node.id)).toEqual(
          [swarm.manager.id],
        );
      }

      for (const name of rendered.parts) {
        const file = fileOf(name);
        // The second copy from now on began after those writes.
        let last = copies(file).at(-1) ?? "";
        for (const which of ["next", "second"]) {
          const newer = () => copies(file).find((id) => id > last);
          last = await until(`the ${which} ${file}`, newer, 300, () => log(`snapshot-${name}`));
        }
        await until(`only one ${file}`, () => copies(file).length === 1);
      }

      // Each drill restores its database's copy, and again: the first left its folder clean.
      for (const name of rendered.drillParts) {
        await until(
          `two drills of ${name}`,
          () => log(`drill-${name}`).split(" scheduled healthy ").length > 2,
          300,
          () => log(`drill-${name}`),
        );
      }

      // One that fails stops its server too: the next drill, of a copy that is whole, starts its own.
      const files = ["about.json", ...rendered.drillParts.map(fileOf)];
      inSnapshots(`mkdir ${BROKEN} && cd ${BROKEN} && echo "no dump" | tee ${files.join(" ")}`);
      const drillsSay = async (word: string) => {
        for (const name of rendered.drillParts) {
          const said = () => drilled(name).includes(` scheduled ${word}`);
          await until(`the drill of ${name} to say ${word}`, said, 300, () => log(`drill-${name}`));
        }
      };
      await drillsSay(`not-restored id=${BROKEN} `);
      inSnapshots(`rm -r ${BROKEN}`);
      await drillsSay("healthy ");

      // No loop was ever restarted, by its image's health check or by a failure.
      for (const name of rendered.parts) {
        const tasks = swarm.manager.run(`docker service ps --quiet ${SCHEDULE}_snapshot-${name}`);
        expect(tasks.split("\n"), name).toHaveLength(1);
      }

      // One save stays in Dragonfly's volume however many were made, and it never loads that one.
      expect(inside("cache", "ls -A /data")).toBe(`${DRAGONFLY_SAVE}.rdb`);
      // The app's stack took them over, as its own: `destroy --delete-data` goes by this label.
      expect(swarm.containers(`${STACK}_cache`)).toHaveLength(1);
      for (const name of [...MOUNTED, `${STACK}_db_data`]) expect(labels(name)).toEqual(OWN);
    },
    30 * MINUTES,
  );

  it(
    "puts every copy back with the guide's commands",
    async () => {
      const run = (...blocks: string[]) => swarm.manager.run(["set -e", ...blocks].join("\n"));
      /** As in a terminal, where the block after one that failed runs all the same. */
      const pasted = (...blocks: string[]) => swarm.manager.run(blocks.join("\n"));
      const stopped = (service: string) =>
        until(`${service} to stop`, () => swarm.containers(service).length === 0);
      const find = guide("SNAP_DIR=");
      /** Stops the schedule of `name`, and answers its one copy, which stays, and the way to name it. */
      const hold = (name: string) => {
        run(guide("snapshot-$SERVICE=0").replace("SERVICE=db", `SERVICE=${name}`));
        const [id = "", ...more] = copies(fileOf(name));
        expect([id, more]).toEqual([expect.stringMatching(/^\d{8}T\d{6}Z$/), []]);
        return { id, service: `SERVICE=${name}` };
      };
      /** Starts it again: its next copy takes the place of the one restored. */
      const release = async (name: string, id: string) => {
        expect(copies(fileOf(name))).toEqual([id]);
        run(`SERVICE=${name}`, guide("snapshot-$SERVICE=1"));
        await until(`the next copy of ${name}`, () => {
          const [next, ...more] = copies(fileOf(name));
          return next !== undefined && next > id && more.length === 0;
        });
      };
      run(guide("_app=0"));
      await stopped(`${STACK}_app`);
      expect(run(find)).toContain("redis-queue.rdb");

      for (const [name, { read, change, load }] of Object.entries(DATABASES)) {
        const { id, service } = hold(name);
        const blocks = (which: string) => [
          service,
          find,
          guide("COPY=", which),
          guide("DB_CID="),
          guide(load),
        ];
        const restore = () => run(...blocks(id));
        for (const command of change) inside(name, command);
        const changed = inside(name, read);
        expect(changed).not.toBe(held[name]);
        expect(() => pasted(...blocks(WRONG))).toThrow();
        expect([inside(name, read), tables(name)], name).toEqual([changed, "2"]);
        expect(restore()).toMatch(/Restored$/);
        expect(inside(name, read), name).toBe(held[name]);
        expect(tables(name), name).toBe("1");

        // A server that lost its volume starts empty.
        run(`docker service scale ${STACK}_${name}=0`);
        await stopped(`${STACK}_${name}`);
        const ended = `docker ps --all --quiet --filter label=com.docker.swarm.service.name=${STACK}_${name}`;
        run(
          `docker rm --force $(${ended}) > /dev/null`,
          // MongoDB has two.
          `docker volume rm $(docker volume ls --quiet --filter name=^${STACK}_${name}_)`,
          `docker service scale ${STACK}_${name}=1`,
        );
        await swarm.up(`${STACK}_${name}`);
        await until(`${name} to start empty`, () => tables(name) === "0");
        restore();
        expect(inside(name, read), name).toBe(held[name]);
        await release(name, id);
      }

      for (const name of NAMES) {
        const { mode, load } = CACHES[name];
        const { id, service } = hold(name);
        expect(redis(name, "MSET greeting changed since now")).toBe("OK");
        const stop = load === "DFLY LOAD" ? [] : [guide("_$SERVICE=0")];
        const blocks = (which: string) => [
          service,
          find,
          guide("COPY=", which),
          guide("DATA_DIR="),
          ...stop,
          guide(load),
        ];
        const [before] = swarm.containers(`${STACK}_${name}`);
        expect(() => pasted(...blocks(WRONG))).toThrow();
        expect(swarm.containers(`${STACK}_${name}`)).toEqual([before]);
        // What a queue has on disk is what a restart loads.
        if (mode === "queue") {
          for (const n of [0, 1]) run(`docker service scale ${STACK}_${name}=${n}`);
        }
        await until(`${name} unchanged`, () => redis(name, "GET greeting") === "changed");
        expect(redis(name, "EXISTS since")).toBe("1");

        expect(run(...blocks(id))).toMatch(/Restored$/);
        const restored = () =>
          until(`${name} restored`, () => redis(name, "GET greeting") === "hello");
        await restored();
        expect(redis(name, "EXISTS since")).toBe("0");
        if (mode === "cache") {
          // No copy stays for a later start to load.
          expect(inside(name, "ls -A /data")).toBe("");
        } else {
          for (const n of [0, 1]) run(`docker service scale ${STACK}_${name}=${n}`);
          await restored();
        }
        await release(name, id);
      }
      run(guide("_app=<replicas>").replace("<replicas>", "1"));

      // As for a service that left the plan: its copies are listed by its name, and can go.
      const gone = hold("redis-queue");
      const [list = "", remove = ""] = guide("grep -l", gone.id)
        .replaceAll("<service>", "redis-queue")
        .split(/(?=^rm )/m);
      expect(run(find, list)).toContain(`/${gone.id}/about.json`);
      run(find, remove);
      expect(copies("redis-queue.rdb")).toEqual([]);
      await swarm.removeStack(SCHEDULE);
    },
    30 * MINUTES,
  );

  it("copies Dragonfly on the user's own Swarm, whose client's --rdb it refuses", () => {
    const refused = inside(
      "cache",
      'REDISCLI_AUTH="$DFLY_requirepass" redis-cli --rdb - 2>&1 | tr -cd "[:print:]"; true',
    );
    console.log(`[scheduled snapshots] Dragonfly on --rdb: ${refused.slice(0, 300)}`);
    expect(refused).not.toContain("REDIS0");
    const head = inside("cache", `(${swarmOnlineExecDumpCommand(part("cache"))}) | head -c 5`);
    expect(head).toBe("REDIS");
    expect(inside("cache", "ls -A /data")).toBe("");
  });

  it(
    "needs those volumes made first: Docker writes its own label over the one a stack file gives",
    async () => {
      const name = "opscrew-probe_data";
      swarm.manager.run(
        "docker stack deploy --detach=true --resolve-image never -c - probe",
        JSON.stringify({
          version: "3.8",
          services: {
            loop: {
              image: IMAGES.busybox.ref,
              command: ["sleep", "600"],
              volumes: ["data:/data"],
              deploy: { placement: { constraints: [`node.id == ${swarm.manager.id}`] } },
            },
          },
          volumes: { data: { name, labels: OWN } },
        }),
      );
      await swarm.up("probe_loop");
      expect(labels(name)).toEqual({ [LABEL]: "probe" });
      await swarm.removeStack("probe");
      swarm.manager.run(`docker volume rm ${name}`);
    },
    5 * MINUTES,
  );

  it(
    "leaves only volumes of the app's stack, which can go once both stacks have",
    async () => {
      // The schedule's stack went after the restores; its drills' empty folders are its own.
      const left = swarm.manager.run(
        `docker volume ls --quiet --filter label=${LABEL}=${SCHEDULE}`,
      );
      expect(left.split("\n").sort()).toEqual(
        Object.keys(DATABASES)
          .map((name) => `${SCHEDULE}_${name}_drill`)
          .sort(),
      );
      await swarm.removeStack(STACK);
      const own = swarm.manager
        .run(`docker volume ls --quiet --filter label=${LABEL}=${STACK}`)
        .split("\n");
      expect(own).toEqual(expect.arrayContaining([...MOUNTED, `${STACK}_db_data`]));
      for (const name of MOUNTED) swarm.manager.run(`docker volume rm ${name}`);
    },
    5 * MINUTES,
  );
});
