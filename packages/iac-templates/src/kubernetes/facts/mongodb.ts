/**
 * MongoDB in a cluster. It can't rename a database, so what a restore sets aside is a copy, made and put
 * back with its own tools.
 */
import { serviceSpec } from "../../catalog";
import { DATABASES, databaseCount, mongoCopy } from "../../workflow/snapshots";
import { catalogCommand, loadOf, piped, refused } from "./shared";
import { type DatabaseSwap, type KubernetesDatabase, SET_ASIDE, WHOLE } from "./types";

const PORT = serviceSpec("mongodb").port;

/**
 * mongosh at `host`, a shell word, that runs `script` (JavaScript without a single quote) with the
 * connection `c` and the app's database `app`. It never asks the set for another member's address.
 */
const mongosh = (
  host: string,
  script: string,
  login = 'c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD);',
) =>
  `OPSCREW_HOST=${host} HOME=/tmp mongosh --quiet --nodb --eval 'const c = connect("mongodb://" + process.env.OPSCREW_HOST + ":${PORT}/admin?directConnection=true"); const of = (name) => c.getSiblingDB(name); ${login} ${script}'`;

/** Whether the set has a database, and the names of those that start with `SET_ASIDE`. */
const NAMES = "c.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name)";

const drop = (name: string) =>
  `of("${name}${WHOLE}").dropDatabase(); of("${name}").dropDatabase();`;

const SWAP: DatabaseSwap = {
  needs: "volume",
  copies: true,
  answers: (host) => mongosh(host, "c.adminCommand({ ping: 1 })"),
  room: (host) =>
    mongosh(
      host,
      'const s = of("app").stats(); print(Math.floor((s.fsTotalSize - s.fsUsedSize) / 1024) + " " + Math.ceil((Number(s.storageSize) + Number(s.indexSize)) / 1024));',
    ),
  left: (host) =>
    mongosh(
      host,
      `new Set(${NAMES}.filter((n) => n.startsWith("${SET_ASIDE}")).map((n) => n.replace("${WHOLE}", ""))).forEach((n) => print(n));`,
    ),
  aside: (host, name) => {
    const { dump, load } = mongoCopy(host, "app", name);
    return `${piped(dump, load)} && ${mongosh(host, `of("${name}${WHOLE}").whole.insertOne({});`)}`;
  },
  back: (host, name) => {
    const { dump, load } = mongoCopy(host, name, "app");
    const there = `there="$(${mongosh(host, `print(${NAMES}.includes("${name}${WHOLE}"));`)})"`;
    return `${there} && { [ "$there" = false ] || { ${mongosh(host, 'of("app").dropDatabase();')} && ${piped(dump, load)}; }; } && ${mongosh(host, drop(name))}`;
  },
  done: (host, name) => mongosh(host, drop(name)),
  byHand: (name) => ({
    save: `bash -c 'mongodump --quiet --username app --authenticationDatabase admin --config <(printf "password: %s" "$MONGO_INITDB_ROOT_PASSWORD") --db ${name} --archive --gzip'`,
    drop: `mongosh --quiet --nodb --eval '${`const c = connect("mongodb://127.0.0.1:${PORT}/admin?directConnection=true"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); const of = (name) => c.getSiblingDB(name); ${drop(name)}`}'`,
  }),
};

export const MONGODB: KubernetesDatabase = {
  command: ({ plan, service, folder, alone }) =>
    catalogCommand(
      plan,
      // A set takes no writes before its setup has run, and a server on its own has none.
      alone === true && service.kind === "mongodb"
        ? { ...service, options: { ...service.options, replicaSet: false } }
        : service,
      folder,
      ["--dbpath", folder],
    ),
  user: { runAsUser: 999, runAsGroup: 999 },
  dataFolder: "data",
  // mongosh keeps its settings and its log in its user's home.
  environment: () => ({ HOME: "/tmp" }),
  writable: ["/tmp", "/data/configdb"],
  // At the Pod's own address: the server of the image's first start has only the loopback one. A whole
  // mongosh every few seconds would take as much memory as the server.
  ready: ["bash", "-c", `exec 3<> "/dev/tcp/$HOSTNAME/${PORT}"`],
  // It lets what runs go on for 15 seconds, then writes a checkpoint of what is in its cache.
  stopGraceSeconds: 300,
  callsItself: (service) => service.kind === "mongodb" && service.options.replicaSet,
  clientMemoryMb: 384,
  loadMemoryMb: () => 384,
  login: () => DATABASES.mongodb.login,
  passwords: (host) =>
    `${mongosh(
      host,
      'if (old) { of("admin").changeUserPassword("app", process.env.TO_MONGO_INITDB_ROOT_PASSWORD); connect("mongodb://" + process.env.OPSCREW_HOST + ":27017/admin?directConnection=true").auth("app", process.env.TO_MONGO_INITDB_ROOT_PASSWORD); }',
      'let old = false; try { c.auth("app", process.env.TO_MONGO_INITDB_ROOT_PASSWORD); } catch { old = true; c.auth("app", process.env.FROM_MONGO_INITDB_ROOT_PASSWORD); }',
    )} > /dev/null || ${refused(`the password of ${host} did not change, or the new one doesn't log in; the reason is above.`)}`,
  size: (host) =>
    mongosh(
      host,
      'const s = of("app").stats(); print(Math.ceil((Number(s.dataSize) + Number(s.indexSize)) / 1024));',
    ),
  load: loadOf,
  count: (part, host) => databaseCount(part, host) as string,
  restore: SWAP,
};
