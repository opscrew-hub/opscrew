/**
 * The data task's own program on real MongoDB 8.0 (Feature 114, Wave 4, T11413 & B5): checks,
 * dumps, loads, and copies a MongoDB database using the digest-pinned `mongo:8.0` image without
 * ever exposing credentials in process argv (`/proc/<pid>/cmdline`) or leaking collection/document
 * values in output, and enforces TLS by default when `DATA_TLS` is unset.
 *
 * Needs Docker, so it runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { DataTaskWorld, inject, PASSWORD } from "./__fixtures__/world";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on MongoDB: ${reason}`);

const HOOK_MS = 300_000;
const DISK = String(20 * 1024 ** 3);

function parseFields(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of line.split(/s+/)) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

describe.skipIf(reason !== undefined)("the data task on MongoDB 8.0", () => {
  const world = new DataTaskWorld("mongodb", "mongo80");
  const live = "live";
  const copy = "copy";
  const tlsHost = "tls-live";

  const mongosh = (host: string, evalJs: string, extraArgs: readonly string[] = []) =>
    world.exec(host, ["mongosh", "--quiet", ...extraArgs, "--eval", evalJs], "", {
      MONGO_PASS: PASSWORD,
    });

  const seed = (host: string, count: number, tls = false) => {
    const qs = tls
      ? "authSource=admin&tls=true&tlsAllowInvalidCertificates=true"
      : "authSource=admin";
    mongosh(
      host,
      `
      const conn = new Mongo("mongodb://opscrew:" + encodeURIComponent(process.env.MONGO_PASS) + "@127.0.0.1:27017/app?${qs}");
      const db = conn.getDB("app");
      db.dropDatabase();
      if (${count} > 0) {
        const items = [];
        for (let i = 1; i <= ${count}; i++) 
          items.push({ _id: i, name: "secret-item-" + i, note: "confidential-" + i });
        db.items.insertMany(items);
        db.orders.insertMany([{ _id: 1, itemId: 1, total: 42 }, { _id: 2, itemId: 1, total: 99 }]);
      }
      `,
    );
  };

  const docCount = (host: string, coll: string) =>
    Number(
      mongosh(
        host,
        `
        const conn = new Mongo("mongodb://opscrew:" + encodeURIComponent(process.env.MONGO_PASS) + "@127.0.0.1:27017/app?authSource=admin");
        print(conn.getDB("app").getCollection(${JSON.stringify(coll)}).countDocuments({}));
        `,
      ).trim(),
    );

  const run = (job: string, env: Record<string, string> = {}, script = world.script) =>
    world.task(
      {
        DATA_JOB: job,
        DATA_HOST: live,
        DATA_PORT: "27017",
        DATA_NAME: "app",
        DATA_TLS: "0",
        ...env,
      },
      script,
    );

  beforeAll(async () => {
    if (!hasImage(IMAGES.mongodb.ref)) {
      world.pull([IMAGES.mongodb.ref]);
    }
    for (const host of [live, copy]) {
      await world.start(
        host,
        IMAGES.mongodb.ref,
        {
          MONGO_INITDB_ROOT_USERNAME: "opscrew",
          MONGO_INITDB_ROOT_PASSWORD: PASSWORD,
        },
        ["mongosh", "--quiet", "--eval", "db.runCommand({ ping: 1 }).ok"],
      );
    }
    // B5: Start a TLS-only MongoDB 8.0 container to verify default TLS behavior when DATA_TLS is unset.
    await world.start(
      tlsHost,
      IMAGES.mongodb.ref,
      {
        MONGO_INITDB_ROOT_USERNAME: "opscrew",
        MONGO_INITDB_ROOT_PASSWORD: PASSWORD,
      },
      [
        "mongosh",
        "--quiet",
        "--tls",
        "--tlsAllowInvalidCertificates",
        "--eval",
        "db.runCommand({ ping: 1 }).ok",
      ],
      [
        "sh",
        "-c",
        'mkdir -p /tmp/tls && openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=tls-live" -keyout /tmp/tls/k.pem -out /tmp/tls/c.pem 2>/dev/null && cat /tmp/tls/c.pem /tmp/tls/k.pem > /tmp/tls/srv.pem && chmod 600 /tmp/tls/srv.pem && exec docker-entrypoint.sh mongod --auth --bind_ip_all --tlsMode requireTLS --tlsCertificateKeyFile /tmp/tls/srv.pem',
      ],
    );
  }, HOOK_MS);

  afterAll(() => {
    world.remove();
  }, HOOK_MS);

  it("checks, dumps, loads, and copies MongoDB collections with count-only redacted output and never exposes DATA_PASSWORD in ps", () => {
    seed(live, 5);
    seed(copy, 9);

    const looked = run("look");
    expect(looked.status).toBe(0);
    expect(parseFields(looked.last)).toMatchObject({
      job: "look",
      app: "in",
      back: "no",
    });

    const checked = run("check");
    expect(checked.status).toBe(0);
    expect(parseFields(checked.last)).toMatchObject({
      job: "check",
      tables: "2",
      rows: "7",
    });
    expect(checked.output).not.toContain(PASSWORD);
    expect(checked.output).not.toContain("secret-item");
    expect(checked.output).not.toContain("confidential");

    const dumped = run("dump", { DATA_FILE: "snap.archive.gz" });
    expect(dumped.status).toBe(0);
    expect(parseFields(dumped.last)).toMatchObject({
      job: "dump",
      tables: "2",
      rows: "7",
    });

    // B5: Sample /proc/*/cmdline while `copy` runs mongodump/mongorestore to prove DATA_PASSWORD never enters argv.
    const spyScript = inject(
      world.script,
      'say "step load"',
      [
        '( while :; do for p in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$p" 2>/dev/null; echo; done >> "$work/ps.log"; sleep 0.05; done ) &',
        "SPY_PID=$!",
        'trap \'kill "$SPY_PID" 2>/dev/null || true; if grep -Fq "$DATA_PASSWORD" "$work/ps.log" 2>/dev/null; then echo "LEAKED_PASSWORD_IN_PS" >&2; fi; rm -rf "$work"\' EXIT',
        "",
      ].join("\n"),
    );

    const copied = run(
      "copy",
      {
        DATA_RUN: "r1",
        DATA_SOURCE_HOST: copy,
        DATA_SOURCE_PORT: "27017",
        DATA_DISK_BYTES: DISK,
      },
      spyScript,
    );
    expect(copied.status).toBe(0);
    expect(copied.output).not.toContain("LEAKED_PASSWORD_IN_PS");
    expect(copied.output).not.toContain(PASSWORD);
    expect(parseFields(copied.last)).toMatchObject({
      job: "copy",
      tables: "2",
      rows: "11",
    });
    expect(docCount(live, "items")).toBe(9);

    const finished = run("finish");
    expect(finished.status).toBe(0);

    const loaded = run("load", {
      DATA_RUN: "r2",
      DATA_FILE: "snap.archive.gz",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: "4096",
    });
    expect(loaded.status).toBe(0);
    expect(parseFields(loaded.last)).toMatchObject({
      job: "load",
      tables: "2",
      rows: "7",
    });
    expect(docCount(live, "items")).toBe(5);
  });

  it("B5: requires TLS by default when DATA_TLS is unset (refuses plain server, verifies CA on TLS server)", () => {
    seed(tlsHost, 3, true);

    // 1. With DATA_TLS unset against the plaintext server, TLS handshake fails (never silently downgrades).
    const plainDefaultTls = world.task({
      DATA_JOB: "check",
      DATA_HOST: live,
      DATA_PORT: "27017",
      DATA_NAME: "app",
    });
    expect(plainDefaultTls.status).not.toBe(0);
    expect(plainDefaultTls.output).not.toContain(PASSWORD);

    // 2. With DATA_TLS unset against the self-signed TLS server (untrusted CA), cert verification fails.
    const untrustedDefaultTls = world.task({
      DATA_JOB: "check",
      DATA_HOST: tlsHost,
      DATA_PORT: "27017",
      DATA_NAME: "app",
    });
    expect(untrustedDefaultTls.status).not.toBe(0);
    expect(untrustedDefaultTls.output).not.toContain(PASSWORD);

    // 3. With DATA_TLS=insecure against the self-signed TLS server, TLS check succeeds and masks secrets.
    const insecureTls = world.task({
      DATA_JOB: "check",
      DATA_HOST: tlsHost,
      DATA_PORT: "27017",
      DATA_NAME: "app",
      DATA_TLS: "insecure",
    });
    expect(insecureTls.status).toBe(0);
    expect(parseFields(insecureTls.last)).toMatchObject({
      job: "check",
      tables: "2",
      rows: "5",
    });
    expect(insecureTls.output).not.toContain(PASSWORD);
  });
});
