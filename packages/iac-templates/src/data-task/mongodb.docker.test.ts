/**
 * The data task's own program on real MongoDB 8.0 (feature 114, Wave 4, T11413), as the user the app
 * has: with rights on its own database alone. Needs Docker, so it runs only with
 * `OPSCREW_DOCKER_TESTS=1`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { cut, DataTaskWorld, PASSWORD } from "./__fixtures__/world";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on MongoDB: ${reason}`);

const HOOK_MS = 600_000;
const DISK = String(20 * 1024 ** 3);
const IMAGE = IMAGES.mongodb.ref;

/** The first run of the image's entrypoint has a server without sign-in, which is not the one meant. */
const ready = (tls: string) => [
  "sh",
  "-c",
  `mongosh --quiet ${tls} -u root -p "$MONGO_INITDB_ROOT_PASSWORD" --eval 'quit(db.adminCommand({ getCmdLineOpts: 1 }).parsed.security?.authorization === "enabled" ? 0 : 1)'`,
];

describe.skipIf(reason !== undefined)("the data task on MongoDB 8.0", () => {
  const world = new DataTaskWorld("mongodb", "mongo80");
  const ROOT = { MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: PASSWORD };
  const copied = { DATA_SOURCE_HOST: "copy", DATA_DISK_BYTES: DISK };

  /** Runs `code` as root at `host`, on the app's database. */
  const as = (host: string, code: string, tls = "") =>
    world.exec(
      host,
      [
        "sh",
        "-c",
        `mongosh --quiet ${tls} -u root -p "$MONGO_PASS" --authenticationDatabase admin app --eval "$CODE"`,
      ],
      "",
      { MONGO_PASS: PASSWORD, CODE: code },
    );
  const USERS = `
    const admin = db.getSiblingDB("admin");
    const on = (role) => ({ role, db: "app" });
    admin.createUser({ user: "opscrew", pwd: process.env.MONGO_PASS, roles: [on("readWrite"), on("dbAdmin")] });
    admin.createUser({ user: "reader", pwd: process.env.MONGO_PASS, roles: [on("read")] });`;
  /** Fills the app's database at `host` anew: `count` items, two orders and what `more` adds. */
  const fill = (host: string, count: number, more = "", tls = "") =>
    as(
      host,
      `db.dropDatabase();
      db.items.insertMany(Array.from({ length: ${count} }, (_, i) => ({ _id: i, name: "secret-item-" + i })));
      db.items.createIndex({ name: 1 }, { unique: true });
      db.orders.insertMany([{ _id: 1, item: 1 }, { _id: 2, item: 1 }]);
      ${more}`,
      tls,
    );
  const names = () =>
    JSON.parse(
      as(
        "live",
        `print(JSON.stringify(db.getCollectionNames().filter((n) => !n.startsWith("system.")).sort()))`,
      ),
    );
  const items = () => Number(as("live", "print(db.items.countDocuments({}))"));

  const run = (job: string, env: Record<string, string> = {}, script = world.script) =>
    world.task(
      {
        DATA_JOB: job,
        DATA_HOST: "live",
        DATA_PORT: "27017",
        DATA_NAME: "app",
        DATA_TLS: "0",
        ...env,
      },
      script,
    );
  const look = () => run("look").last;

  let ca = "";
  beforeAll(async () => {
    if (!hasImage(IMAGE)) world.pull([IMAGE]);
    for (const host of ["live", "copy"]) {
      await world.start(host, IMAGE, ROOT, ready(""));
      as(host, USERS);
    }
    const pem = world.exec(
      "live",
      [
        "sh",
        "-c",
        "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=secured -addext subjectAltName=DNS:secured -keyout /tmp/key -out /tmp/crt 2> /dev/null && cat /tmp/key /tmp/crt",
      ],
      "",
    );
    ca = pem.slice(pem.indexOf("-----BEGIN CERTIFICATE-----"));
    // MongoDB 8 doesn't start with a certificate and no authority to check others by, and its
    // entrypoint leaves root before it reads the file.
    await world.start(
      "secured",
      IMAGE,
      { ...ROOT, PEM: pem },
      ready("--tls --tlsAllowInvalidCertificates"),
      [
        "sh",
        "-c",
        'printf "%s\\n" "$PEM" > /tmp/server.pem && chown mongodb /tmp/server.pem && chmod 600 /tmp/server.pem && exec docker-entrypoint.sh mongod --tlsMode requireTLS --tlsCertificateKeyFile /tmp/server.pem --tlsCAFile /tmp/server.pem --tlsAllowConnectionsWithoutCertificates',
      ],
    );
    as("secured", USERS, "--tls --tlsAllowInvalidCertificates");
  }, HOOK_MS);

  afterAll(() => world.remove(), HOOK_MS);

  it("reads the database, and prints counts alone", { timeout: HOOK_MS }, () => {
    fill("live", 5);
    expect(look()).toMatch(/^done job=look run=- at=- app=in back=yes free=yes bytes=[1-9]/);
    const checked = run("check");
    expect(checked.last).toBe("done job=check databases=1 tables=2 rows=7");
    const dumped = run("dump", { DATA_FILE: "a.archive.gz" });
    expect(dumped.last).toMatch(/^done job=dump tables=2 rows=7 bytes=/);
    for (const { output } of [checked, dumped]) {
      expect(output).not.toMatch(/secret-item|orders|items/);
      expect(output).not.toContain(PASSWORD);
    }
  });

  it("puts a copy in the place of all the app has, and says so until it is finished", {
    timeout: HOOK_MS,
  }, () => {
    fill("live", 5, "db.only_live.insertOne({}); db.createView('seen', 'items', []);");
    fill("copy", 9, "db.extra.insertOne({});");
    const done = run("copy", { ...copied, DATA_RUN: "r1" });
    expect(done.last).toBe("done job=copy tables=3 rows=12");
    // Nothing that only the app's own had is left beside it.
    expect(names()).toEqual(["_opscrew_restore_state", "extra", "items", "orders"]);
    expect(as("live", "print(db.items.getIndexes().length)")).toBe("2");
    expect(look()).toMatch(/^done job=look run=r1 at=loaded app=in back=no free=no /);

    // The same run again loads nothing, and another can't take its place.
    const again = run("copy", { ...copied, DATA_RUN: "r1", DATA_SOURCE_HOST: "loaded.invalid" });
    expect(again.last).toBe("done job=copy tables=3 rows=12");
    expect(run("copy", { ...copied, DATA_RUN: "r2" }).last).toContain("reason=other-run");
    expect(run("undo", { DATA_RUN: "r1" }).last).toContain("reason=no-way-back");
    expect(run("finish", { DATA_RUN: "r2" }).last).toContain("reason=other-run");
    expect(run("finish", { DATA_RUN: "r1" }).last).toBe("done job=finish");
    expect(names()).toEqual(["extra", "items", "orders"]);
    expect(run("undo", { DATA_RUN: "r1" }).last).toBe("done job=undo back=no");
  });

  it("knows a load that was cut, and only a whole one ends it", { timeout: HOOK_MS }, () => {
    fill("live", 5);
    expect(run("dump", { DATA_FILE: "whole.archive" }).status).toBe(0);
    fill("copy", 9);
    const killed = run("copy", { ...copied, DATA_RUN: "r1" }, cut(world.script, "  loads=$?"));
    expect(killed.status).not.toBe(0);
    // The app still reaches it: nothing here can close it.
    expect(look()).toMatch(/^done job=look run=r1 at=part app=in back=no free=yes /);
    for (const job of ["check", "dump"]) {
      expect(run(job, { DATA_FILE: "no.archive" }).last).toContain("reason=unfinished");
    }
    expect(run("finish", { DATA_RUN: "r1" }).last).toContain("reason=unfinished");
    expect(run("undo", { DATA_RUN: "r1" }).last).toContain("reason=no-way-back");
    const loads = { DATA_DISK_BYTES: DISK, DATA_SOURCE_BYTES: "4096" };
    const loaded = run("load", { ...loads, DATA_RUN: "r2", DATA_FILE: "whole.archive" });
    expect(loaded.last).toBe("done job=load tables=2 rows=7");
    expect(items()).toBe(5);
    expect(run("finish", { DATA_RUN: "r2" }).status).toBe(0);
  });

  it("changes nothing where it can't note how far it is, or read all of the source", {
    timeout: HOOK_MS,
  }, () => {
    fill("live", 5);
    fill("copy", 9);
    const refused = run("copy", { ...copied, DATA_RUN: "r1", DATA_USER: "reader" });
    expect(refused.last).toMatch(/reason=permission app=in/);
    expect(names()).toEqual(["items", "orders"]);

    // A user with rights on its own database alone may not read a time series' buckets.
    fill(
      "copy",
      9,
      'db.createCollection("ts", { timeseries: { timeField: "t" } }); db.ts.insertOne({ t: new Date() });',
    );
    expect(run("copy", { ...copied, DATA_RUN: "r1" }).last).toContain(
      "step=source reason=time-series app=in",
    );
    as("copy", "db.dropDatabase()");
    expect(run("copy", { ...copied, DATA_RUN: "r1" }).last).toContain("reason=no-database app=in");
    expect(items()).toBe(5);
    expect(look()).toMatch(/run=- at=- app=in back=yes free=yes/);
  });

  it("finds what was written during the load", { timeout: HOOK_MS }, () => {
    fill("live", 5);
    fill("copy", 9);
    const at = '  [ "$loads" = 0 ] || broke "$work/load.err"\n';
    const written = world.script.replace(
      at,
      () => `${at}  live 'db.orders.insertOne({ late: 1 });' > /dev/null\n`,
    );
    expect(written).not.toBe(world.script);
    const { last } = run("copy", { ...copied, DATA_RUN: "r1" }, written);
    expect(last).toContain("reason=other-counts app=in");
    expect(look()).toMatch(/run=r1 at=part app=in back=no/);
    expect(run("copy", { ...copied, DATA_RUN: "r1" }).status).toBe(0);
    expect(run("finish", { DATA_RUN: "r1" }).status).toBe(0);
  });

  it("has the password in no command's arguments during a copy", { timeout: HOOK_MS }, () => {
    fill("live", 5);
    fill("copy", 9);
    const spied = `cat > /tmp/task.sh << 'TASK_ENDS'
${world.script}
TASK_ENDS
( while :; do cat /proc/[0-9]*/cmdline 2> /dev/null | tr '\\0' ' '; echo; done > /tmp/seen ) &
spy=$!
sh /tmp/task.sh
status=$?
kill "$spy"
for tool in mongosh mongodump mongorestore; do grep -aq "$tool --" /tmp/seen && echo "saw $tool"; done
encoded=$(mongosh --quiet --nodb --eval 'print(encodeURIComponent(process.env.DATA_PASSWORD))')
[ -n "$encoded" ] || exit 9
if grep -aqF -e "$DATA_PASSWORD" -e "$encoded" /tmp/seen; then echo "SAW THE PASSWORD"; fi
exit "$status"
`;
    const { status, output } = run("copy", { ...copied, DATA_RUN: "r1" }, spied);
    expect(output).toContain("saw mongosh\nsaw mongodump\nsaw mongorestore");
    expect(output).not.toContain("SAW THE PASSWORD");
    expect(output).not.toContain(PASSWORD);
    expect(status).toBe(0);
    expect(run("finish", { DATA_RUN: "r1" }).status).toBe(0);
  });

  it("without DATA_TLS takes only a server with TLS and a certificate it can check", {
    timeout: HOOK_MS,
  }, () => {
    fill("secured", 3, "", "--tls --tlsAllowInvalidCertificates");
    const check = (host: string, script = world.script) =>
      world.task(
        { DATA_JOB: "check", DATA_HOST: host, DATA_PORT: "27017", DATA_NAME: "app", CA: ca },
        script,
      );
    // Never without TLS, and never without knowing whose certificate it is.
    for (const host of ["live", "secured"]) {
      const { status, last, output } = check(host);
      expect(status).toBe(1);
      expect(last).toMatch(
        /^failed job=check step=look reason=(unreachable|connection-lost|error) /,
      );
      expect(output).not.toContain(PASSWORD);
    }
    const trusting = `printf '%s\\n' "$CA" > /tmp/ca.pem
export SSL_CERT_FILE=/tmp/ca.pem NODE_EXTRA_CA_CERTS=/tmp/ca.pem
${world.script}`;
    expect(check("secured", trusting).last).toBe("done job=check databases=1 tables=2 rows=5");
  });
});
