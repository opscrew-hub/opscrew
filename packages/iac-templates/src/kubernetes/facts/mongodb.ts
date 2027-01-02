/**
 * MongoDB in a cluster. It can't rename a database, so what a restore sets aside is a copy, made and put
 * back with its own tools.
 */
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { serviceSpec } from "../../catalog";
import { DATABASES, databaseCount, mongoCopy } from "../../workflow/snapshots";
import { catalogCommand, loadOf, piped, refused } from "./shared";
import { type DatabaseSwap, type KubernetesDatabase, SET_ASIDE, WHOLE } from "./types";

const PORT = serviceSpec("mongodb").port;

/** SCRAM as MongoDB keeps it of a user (`credentials` in `admin.system.users`), with its own settings. */
const MECHANISMS = {
  "SCRAM-SHA-1": {
    hash: "sha1",
    bytes: 20,
    salt: 16,
    iterations: 10_000,
    // What its clients take for the password.
    of: (password: string) => createHash("md5").update(`app:mongo:${password}`).digest("hex"),
  },
  "SCRAM-SHA-256": {
    hash: "sha256",
    bytes: 32,
    salt: 28,
    iterations: 15_000,
    of: (password: string) => password,
  },
} as const;

/**
 * What MongoDB keeps of `password` for each of {@link MECHANISMS}, as JSON. The salts come from the
 * password, which OpsCrew made at random, so a plan made again for the same one has the same hash.
 */
function scramCredentials(password: string): string {
  const credentials = Object.entries(MECHANISMS).map(([name, mechanism]) => {
    const { hash, bytes, iterations, of } = mechanism;
    const mac = (key: string | Buffer, text: string) => createHmac(hash, key).update(text).digest();
    const salt = createHmac("sha256", password)
      .update(`opscrew ${name} salt`)
      .digest()
      .subarray(0, mechanism.salt);
    const salted = pbkdf2Sync(of(password), salt, iterations, bytes, hash);
    const storedKey = createHash(hash).update(mac(salted, "Client Key")).digest("base64");
    return [
      name,
      {
        iterationCount: iterations,
        salt: salt.toString("base64"),
        storedKey,
        serverKey: mac(salted, "Server Key").toString("base64"),
      },
    ];
  });
  return JSON.stringify(Object.fromEntries(credentials));
}

/** How long each of a mechanism's values is in base64. */
const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;
const LENGTHS = Object.entries(MECHANISMS)
  .map(
    ([name, { bytes, salt }]) => `"${name}": [${base64Length(salt)}, ${base64Length(bytes)}]`,
  )
  .join(", ");

/**
 * What changes the password (JavaScript of mongosh, without a single quote). `updateUser` would send it
 * over the Pods' network, which isn't encrypted, and MongoDB has no command that takes a hash. So this
 * writes what the server keeps, which MongoDB advises against: it does so only when the document has
 * exactly the form of the version OpsCrew pins, and with one write to it.
 */
const CHANGE = [
  'const { FROM_MONGO_INITDB_ROOT_PASSWORD: from, TO_MONGO_INITDB_ROOT_PASSWORD: to } = process.env;',
  "const next = JSON.parse(process.env.SET_MONGO_INITDB_ROOT_PASSWORD);",
  `const fresh = () => connect("mongodb://" + process.env.OPSCREW_HOST + ":${PORT}/admin?directConnection=true");`,
  "const logsIn = (pwd, mechanism) => { const db = fresh(); try { db.auth({ user: \"app\", pwd, ...(mechanism ? { mechanism } : {}) }); return db; } catch (error) { if (error.codeName === \"AuthenticationFailed\" || error.code === 18) return undefined; throw error; } };",
  "const said = (text) => { print(\"OpsCrew: \" + text); quit(1); };",
  `const lengths = { ${LENGTHS} };`,
  "const same = (value, names) => typeof value === \"object\" && value !== null && Object.keys(value).sort().join() === names.join();",
  "const known = (user) => same(user, [\"_id\", \"credentials\", \"db\", \"roles\", \"user\", \"userId\"]) && user.credentials[\"SCRAM-SHA-256\"] !== undefined && Object.entries(user.credentials).every(([name, one]) => lengths[name] !== undefined && same(one, [\"iterationCount\", \"salt\", \"serverKey\", \"storedKey\"]) && one.iterationCount >= 5000 && one.iterationCount <= 1000000 && one.salt.length === lengths[name][0] && one.storedKey.length === lengths[name][1] && one.serverKey.length === lengths[name][1]);",
  "let admin = logsIn(to);",
  "if (!admin) {",
  "admin = logsIn(from);",
  'if (!admin) said(process.env.OPSCREW_HOST + " takes neither the old nor the new password: another rotation may have changed it. Nothing was changed in it.");',
  'const version = admin.getCollection("system.version").findOne({ _id: "authSchema" });',
  'const users = admin.getCollection("system.users").find({ user: "app", db: "admin" }).toArray();',
  'if (version?.currentVersion !== 5 || users.length !== 1 || !known(users[0])) said("this MongoDB keeps its logins in a form OpsCrew does not know, so it did not change the password. The old one still works.");',
  "const credentials = Object.fromEntries(Object.keys(users[0].credentials).map((name) => [name, next[name]]));",
  'const { matchedCount } = admin.getCollection("system.users").updateOne({ _id: users[0]._id, credentials: users[0].credentials }, { $set: { credentials } }, { writeConcern: { w: "majority", wtimeout: 60000 } });',
  'if (matchedCount !== 1) said("the login changed while OpsCrew looked at it, so it did not change the password.");',
  "admin = logsIn(to);",
  'if (!admin) said("the new password does not log in.");',
  "}",
  'const { credentials: kept } = admin.getCollection("system.users").findOne({ user: "app", db: "admin" });',
  'for (const name of Object.keys(kept)) if (!logsIn(to, name)) said("the new password does not log in with " + name + ".");',
  `for (const name of Object.keys(lengths)) if (logsIn(from, name)) said("the old password still logs in with " + name + ".");`,
].join(" ");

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
      // A database that holds nothing isn't there, and says nothing about the disk.
      'const s = of("app").stats(); const disk = of("admin").stats(); print(Math.floor((disk.fsTotalSize - disk.fsUsedSize) / 1024) + " " + Math.ceil((Number(s.storageSize) + Number(s.indexSize)) / 1024));',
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
    `OPSCREW_HOST=${host} HOME=/tmp mongosh --quiet --nodb --eval '${CHANGE}' >&2 || ${refused(`the password of ${host} did not change everywhere; the reason is above.`)}`,
  stored: scramCredentials,
  size: (host) =>
    mongosh(
      host,
      'const s = of("app").stats(); print(Math.ceil((Number(s.dataSize) + Number(s.indexSize)) / 1024));',
    ),
  load: loadOf,
  count: (part, host) => databaseCount(part, host) as string,
  restore: SWAP,
};
