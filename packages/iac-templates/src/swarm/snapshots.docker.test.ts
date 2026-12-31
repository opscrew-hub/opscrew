/**
 * The scheduled snapshots of an app on a Docker Swarm in Portainer (feature 113, FR-11311) on a real
 * Swarm of two nodes, in the order provision installs them: their stack beside the app's placeholder,
 * then the app's first version. PostgreSQL's copy and those of Valkey, Redis and Dragonfly in both
 * their modes are taken on the data node once the services run, each keeps its own number of copies,
 * and Dragonfly keeps one save in its data volume. Then the guide's own commands put each copy back,
 * and Dragonfly is copied as on the user's own Swarm. The Swarm is a container of its own, never this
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
import { renderPortainerSwarmScheduleStack, swarmOnlineExecDumpCommand } from "./snapshots";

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
        { kind: "postgres", name: "db" },
        ...NAMES.map((name) => {
          const { kind, mode } = CACHES[name];
          return { kind, name, options: { mode } };
        }),
      ],
      {
        ...base,
        target: { ...base.target, swarm: true },
        deploy: { ...base.deploy, snapshots: false },
        snapshots: { schedule: { every: "daily", keep: 1 } },
      },
    ),
  );
}

describe.skipIf(Boolean(reason))("scheduled snapshots on a real Swarm in Portainer", () => {
  let swarm: DindSwarm;
  const shop = plan();
  const cache = snapshotParts(shop).find(({ name }) => name === "cache") as SnapshotPart;

  beforeAll(async () => {
    swarm = await dindSwarm(2);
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
  const sql = (statement: string) =>
    inside(
      "db",
      `PGPASSWORD="$POSTGRES_PASSWORD" psql -XqtA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U app -d app -c "${statement}"`,
    );
  /** The finished snapshots that hold `file`, oldest first. */
  const copies = (file: string) =>
    swarm.manager
      .run(
        `docker run --rm --interactive --network none -v ${STACK}_snapshots:/s ${IMAGES.busybox.ref} sh`,
        `cd /s && ls -d *Z/${file} 2>/dev/null || true`,
      )
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split("/")[0] as string);
  const labels = (volume: string) =>
    JSON.parse(
      swarm.manager.run(`docker volume inspect --format '{{json .Labels}}' ${volume}`),
    ) as unknown;
  const log = (part: string) =>
    swarm.manager.run(`docker service logs --raw ${SCHEDULE}_snapshot-${part} 2>&1`);

  it(
    "copies the database, the caches and the queues, each with its own number of copies",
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
      expect(rendered.parts).toEqual(["db", ...NAMES]);
      // As provision does before it deploys the schedule, whose volumes the app's stack doesn't have yet.
      expect(rendered.appVolumes).toEqual(MOUNTED);
      for (const name of MOUNTED) {
        expect(swarm.manager.run(`docker volume ls --quiet --filter name=^${name}$`)).toBe("");
        swarm.manager.run(`docker volume create --label ${LABEL}=${STACK} ${name}`);
      }
      // Every 20 seconds, and a copy that failed again after 5.
      deploy(
        SCHEDULE,
        rendered.compose.replaceAll("EVERY=86400", "EVERY=20").replaceAll("sleep 900", "sleep 5"),
      );
      await swarm.up(`${SCHEDULE}_snapshot-cache`);
      await until("the copy before the app's first version to fail", () =>
        log("cache").includes("OpsCrew: the snapshot of cache failed"),
      );
      expect(copies("cache.rdb")).toEqual([]);

      swarm.deploy(shop, values);
      for (const name of ["db", ...NAMES]) await swarm.up(`${STACK}_${name}`);
      await until(
        "PostgreSQL",
        () => sql("CREATE TABLE greeting AS SELECT 'hello' AS word") === "",
      );
      for (const name of NAMES) {
        await until(name, () => redis(name, "SET greeting hello") === "OK");
      }
      for (const name of ["db", ...NAMES]) {
        expect(swarm.containers(`${SCHEDULE}_snapshot-${name}`).map(({ node }) => node.id)).toEqual(
          [swarm.manager.id],
        );
      }

      const files = ["db.dump", ...NAMES.map((name) => `${name}.rdb`)];
      for (const file of files) {
        const part = file.slice(0, file.lastIndexOf("."));
        // The second copy from now on began after those writes.
        let last = copies(file).at(-1) ?? "";
        for (const which of ["next", "second"]) {
          const newer = () => copies(file).find((id) => id > last);
          last = await until(`the ${which} ${file}`, newer, 300, () => log(part));
        }
        await until(`only one ${file}`, () => copies(file).length === 1);
      }

      // No loop was ever restarted, by its image's health check or by a failure.
      for (const part of rendered.parts) {
        const tasks = swarm.manager.run(`docker service ps --quiet ${SCHEDULE}_snapshot-${part}`);
        expect(tasks.split("\n"), part).toHaveLength(1);
      }

      // One save stays in Dragonfly's volume however many were made, and it never loads that one.
      expect(inside("cache", "ls -A /data")).toBe(`${DRAGONFLY_SAVE}.rdb`);
      // The app's stack took them over, as its own: `destroy --delete-data` goes by this label.
      expect(swarm.containers(`${STACK}_cache`)).toHaveLength(1);
      for (const name of [...MOUNTED, `${STACK}_db_data`]) expect(labels(name)).toEqual(OWN);
    },
    20 * MINUTES,
  );

  it(
    "puts every copy back with the guide's commands",
    async () => {
      await swarm.removeStack(SCHEDULE);
      const run = (...blocks: string[]) => swarm.manager.run(["set -e", ...blocks].join("\n"));
      run(guide("_app=0"));
      const find = guide("SNAP_DIR=");
      expect(run(find)).toContain("redis-queue.rdb");

      const [dump = ""] = copies("db.dump");
      sql("UPDATE greeting SET word = 'changed'");
      sql("CREATE TABLE since (n int)");
      run(find, guide("DB_CID="), guide("pg_restore", dump));
      expect(sql("SELECT word FROM greeting")).toBe("hello");
      expect(sql("SELECT to_regclass('since') IS NULL")).toBe("t");

      for (const name of NAMES) {
        const { mode, load } = CACHES[name];
        const [id = ""] = copies(`${name}.rdb`);
        expect(redis(name, "MSET greeting changed since now")).toBe("OK");
        const service = guide("SERVICE=cache").replace("SERVICE=cache", `SERVICE=${name}`);
        const stop = load === "DFLY LOAD" ? [] : [guide("until [")];
        run(find, service, ...stop, guide(load, id));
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
      }
      run(guide("_app=<replicas>").replace("<replicas>", "1"));
    },
    20 * MINUTES,
  );

  it("copies Dragonfly on the user's own Swarm, whose client's --rdb it refuses", () => {
    const refused = inside(
      "cache",
      'REDISCLI_AUTH="$DFLY_requirepass" redis-cli --rdb - 2>&1 | tr -cd "[:print:]"; true',
    );
    console.log(`[scheduled snapshots] Dragonfly on --rdb: ${refused.slice(0, 300)}`);
    expect(refused).not.toContain("REDIS0");
    const head = inside("cache", `(${swarmOnlineExecDumpCommand(cache)}) | head -c 5`);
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
      // The schedule's stack went before the restores.
      const left = swarm.manager.run(
        `docker volume ls --quiet --filter label=${LABEL}=${SCHEDULE}`,
      );
      expect(left).toBe("");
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
