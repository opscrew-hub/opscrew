import { generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { PORTAINER_HOST, portainerPlan } from "../testing";
import { FakeBucket, OFFSITE_ENV, OFFSITE_KEY } from "./__fixtures__/bucket";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { DB_SECRET, type PortainerWorld, portainerWorld, STOPPED } from "./__fixtures__/portainer";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { everythingShown, RUNNING, stagingPlan } from "./__fixtures__/world";
import { restoreSnapshot } from "./restore";

const ID = "20261106T190000Z";
const STACK = "opscrew-shop-staging";
/** The copy taken just before the restore: the test clock's time. */
const SAVED = "20261011T120000Z";

/** `shop` in staging in the user's Portainer: PostgreSQL `db`, the stop-only Kafka and SQLite. */
function plan(): DeployPlan {
  return stagingPlan(
    [
      { kind: "postgres", name: "db" },
      { kind: "kafka", name: "kafka" },
    ],
    { sqlite: true, base: portainerPlan({ deployed: true }) },
  );
}

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

/** The record of {@link ID}: the database, Kafka (as the stack's container runs it) and SQLite. */
function record(o: { version?: string; kafka?: string } = {}) {
  return {
    id: ID,
    kind: "manual",
    taken: "2026-11-06T19:00:00Z",
    version: o.version ?? `sha256:${RUNNING}`,
    services: [
      { name: "db", kind: "postgres", file: "db.dump", size: 4, image: IMAGES.postgres.ref },
      {
        name: "kafka",
        kind: "kafka",
        file: "kafka.tar",
        size: 4,
        image: o.kafka ?? "apache/kafka",
      },
      { name: "sqlite", kind: "sqlite", file: "sqlite.tar", size: 4 },
    ],
  };
}

/** The started containers whose script holds `text`. */
function ranWith(world: PortainerWorld, text: string) {
  return world.ran.filter((container) => (container.cmd[2] ?? "").includes(text));
}

/** The stack's container of `service`. */
function container(world: PortainerWorld, service: string) {
  return [...world.docker.containers.values()].find(
    (each) => each.labels["com.docker.compose.service"] === service,
  );
}

/** Makes the one-offs whose script holds one of `texts` fail; the return ends that. */
function breaking(world: PortainerWorld, ...texts: string[]): () => void {
  const start = world.docker.onStart;
  world.docker.onStart = (each) =>
    texts.some((text) => (each.cmd[2] ?? "").includes(text))
      ? { exitCode: 1, stderr: "no" }
      : start?.(each);
  return () => {
    world.docker.onStart = start;
  };
}

/** A snapshot from before the test clock's time, so from before every restore in these tests. */
const OLD = "20261006T190000Z";

/** A world with {@link OLD} in it, its Kafka the pin a snapshot by hand records. */
async function stored() {
  const world = await portainerWorld(plan());
  world.probe.version = RUNNING;
  Object.assign(container(world, "kafka") ?? {}, { image: IMAGES.kafka.ref });
  world.store(OLD, { ...record({ kafka: IMAGES.kafka.ref }), id: OLD });
  const restore = (id: string, only?: string) =>
    restoreSnapshot(world.deps, id, {
      services: world.services,
      ...(only === undefined ? {} : { only }),
    });
  return { world, restore };
}

describe.skipIf(!SH_AVAILABLE)("what OpsCrew stopped in the user's Portainer (#571)", () => {
  it("starts the app after a restore that succeeds, when an earlier one that failed twice stopped it", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "pg_restore");
    const failed = await failure(restore(OLD));
    expect(failed.message).toContain("the app was not started");
    expect(container(world, "app")?.state).toBe("exited");
    mend();

    await restore(OLD);

    expect(container(world, "app")?.state).toBe("running");
    expect(container(world, "kafka")?.state).toBe("running");
    expect(world.volume().has(STOPPED)).toBe(false);
    const text = world.deps.reporter.text();
    expect(text).toContain("Restored the snapshot");
    expect(text).toContain(
      `The data from just before, which an earlier restore left partly changed, is the snapshot 20261011T120001Z.`,
    );
  });

  it("starts a service that a failed put-back left stopped", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "find /var/lib/kafka/data");
    await failure(restore(OLD));
    expect(container(world, "kafka")?.state).toBe("exited");
    mend();

    await restore(OLD);

    expect(container(world, "kafka")?.state).toBe("running");
    expect(container(world, "app")?.state).toBe("running");
  });

  it("leaves an app the user stopped stopped, and says how to start it", async () => {
    const { world, restore } = await stored();
    Object.assign(container(world, "app") ?? {}, { state: "exited" });

    await restore(OLD);

    expect(container(world, "app")?.state).toBe("exited");
    expect(world.deps.reporter.text()).toMatch(
      /app was stopped before this restore, and OpsCrew has no record of stopping it, so it stays stopped\. `opscrew restart( --env staging)?` starts everything in the app's stack again\./,
    );
  });

  it("leaves the app stopped when the user started and stopped it after OpsCrew's stop", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "pg_restore");
    await failure(restore(OLD));
    mend();
    // Started by hand, then stopped by hand.
    Object.assign(container(world, "app") ?? {}, { startedAt: "2026-10-20T00:00:00Z" });

    await restore(OLD);

    expect(container(world, "app")?.state).toBe("exited");
    expect(world.deps.reporter.text()).toContain("no record of stopping it");
  });

  it("keeps the app stopped after --only while another part is still partly changed", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "pg_restore");
    await failure(restore(OLD));
    mend();

    await restore(OLD, "db");

    expect(container(world, "app")?.state).toBe("exited");
    const text = world.deps.reporter.text();
    expect(text).toContain("An earlier restore left kafka and sqlite partly changed");
    expect(text).toMatch(new RegExp(`opscrew restore ${SAVED}( --env staging)? --only kafka`));
    expect(text).toMatch(new RegExp(`opscrew restore ${SAVED}( --env staging)? --only sqlite`));

    await restore(OLD, "kafka");
    expect(container(world, "app")?.state).toBe("exited");
    await restore(OLD, "sqlite");
    expect(container(world, "app")?.state).toBe("running");
  });

  it("never starts the app on data an earlier restore left partly changed", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "find /var/lib/kafka/data");
    await failure(restore(OLD));
    mend();
    // This time only the snapshot itself can't be put back; the copy from just before can.
    const again = breaking(world, `/snapshots/${OLD}/sqlite.tar`);

    const failed = await failure(restore(OLD));

    expect(failed.message).toContain("and the app stays stopped: nothing changed.");
    expect(failed.message).toContain("An earlier restore left db, kafka and sqlite partly changed");
    expect(failed.message).toMatch(new RegExp(`opscrew restore ${SAVED}( --env staging)?\``));
    expect(container(world, "app")?.state).toBe("exited");
    // Its files are the partly changed ones again, so it does not start either.
    expect(container(world, "kafka")?.state).toBe("exited");
    again();

    await restore(SAVED);
    expect(container(world, "app")?.state).toBe("running");
    expect(container(world, "kafka")?.state).toBe("running");
  });

  it("does not count a copy taken after the failed restore, which may hold partly changed data", async () => {
    const { world, restore } = await stored();
    const mend = breaking(world, "pg_restore");
    await failure(restore(OLD));
    mend();
    const again = breaking(world, `/snapshots/${OLD}/db.dump`);
    await failure(restore(OLD));
    again();

    // The second restore's copy: of the data as the first one left it.
    await restore("20261011T120001Z");

    expect(container(world, "app")?.state).toBe("exited");
    expect(world.deps.reporter.text()).toContain(
      "The app stays stopped. The snapshot 20261011T120001Z was taken after an earlier restore failed, so it may hold partly changed data too.",
    );
    await restore(SAVED);
    expect(container(world, "app")?.state).toBe("running");
  });

  it("names the first restore's copy when a second one fails twice too", async () => {
    const { world, restore } = await stored();
    breaking(world, "pg_restore");
    await failure(restore(OLD));
    const failed = await failure(restore(OLD));
    expect(failed.message).toContain("the snapshot 20261011T120001Z");
    expect(failed.message).toContain("holds what an earlier restore left partly changed");
    expect(failed.hint).toMatch(new RegExp(`opscrew restore ${SAVED}( --env staging)?\``));
    expect(failed.hint).not.toContain("20261011T120001Z");
  });

  it("starts a queue's Valkey that a failed put-back left stopped, which its copy needs running", async () => {
    const world = await portainerWorld(
      stagingPlan([{ kind: "valkey", name: "cache", options: { mode: "queue" } }], {
        base: portainerPlan({ deployed: true }),
      }),
    );
    world.probe.version = RUNNING;
    const id = `${STACK}-cache`.padEnd(64, "0");
    const kafka = container(world, "kafka");
    if (kafka === undefined) throw new Error("no kafka");
    const cache = {
      ...kafka,
      id,
      labels: { ...kafka.labels, "com.docker.compose.service": "cache" },
      binds: [`${STACK}_cache_data:/data`],
    };
    world.docker.containers.set(id, cache);
    world.store(OLD, {
      ...record(),
      id: OLD,
      services: [{ name: "cache", kind: "valkey", file: "cache.rdb", size: 4 }],
    });
    // A copy asks Valkey itself, so it fails while it doesn't run.
    const start = world.docker.onStart;
    world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").includes("--rdb") && cache.state !== "running"
        ? { exitCode: 1 }
        : start?.(each);
    const mend = breaking(world, "appendonlydir");
    const restore = () => restoreSnapshot(world.deps, OLD, { services: world.services });
    await failure(restore());
    expect(cache.state).toBe("exited");
    mend();

    await restore();

    expect(cache.state).toBe("running");
    expect(container(world, "app")?.state).toBe("running");
  });

  it("does not say an app the user stopped runs again when a restore fails", async () => {
    const { world, restore } = await stored();
    Object.assign(container(world, "app") ?? {}, { state: "exited" });
    breaking(world, `/snapshots/${OLD}/db.dump`);
    const failed = await failure(restore(OLD));
    expect(failed.message).toContain("and the app stays stopped, as it was: nothing changed.");
    expect(container(world, "app")?.state).toBe("exited");
  });
});

describe.skipIf(!SH_AVAILABLE)("opscrew restore in the user's Portainer", () => {
  it("shows what the load left out of the database, and nothing else it said", async () => {
    const world = await portainerWorld(plan());
    world.probe.version = RUNNING;
    world.store(ID, record());
    const note =
      "OpsCrew left out of the database in PostgreSQL db: the settings app.tenant (every login). They belong to a login other than app_owner and app_runtime, or PostgreSQL did not let these two make them. If the app needs them, make them again as the superuser.";
    const start = world.docker.onStart;
    world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").includes("pg_restore")
        ? { exitCode: 0, stderr: `ERROR: a row of data\n${note}\n` }
        : start?.(each);
    await restoreSnapshot(world.deps, ID, { services: world.services });
    expect(world.deps.reporter.lines).toContainEqual({ level: "warn", message: note });
    expect(world.deps.reporter.text()).not.toContain("a row of data");
  });

  it("stops the app, copies the data first, puts each part back exactly, and starts the app", async () => {
    const world = await portainerWorld(plan());
    world.probe.version = RUNNING;
    world.store(ID, record());
    const restored = await restoreSnapshot(world.deps, ID, { services: world.services });

    expect(restored).toEqual({
      id: ID,
      where: "in your Portainer",
      services: [{ name: "db" }, { name: "kafka" }, { name: "sqlite" }],
      saved: { app: SAVED },
    });
    const [request] = world.handler.requests;
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: `Restore the snapshot ${ID} of staging in your Portainer`,
      allowDestroy: true,
      confirmPhrase: world.plan.app.name,
    });
    expect(request?.details).toContain("What is lost: everything written to db, kafka and sqlite");
    // The copy just before, a snapshot by hand of the same parts.
    expect(world.volume().has(`${SAVED}/about.json`)).toBe(true);
    // The database loaded by a one-off of its own image, its secrets only in its file.
    const [db] = ranWith(world, "pg_restore");
    expect(db?.image).toBe(IMAGES.postgres.ref);
    expect(db?.network).toBe(`${STACK}_internal`);
    expect(db?.cmd[2]).toContain(
      `pg_restore -h db -U app -d app --no-owner --single-transaction /snapshots/${ID}/db.dump`,
    );
    expect(db?.cmd[2]).toMatch(
      /^\. \/tmp\/opscrew-snapshot\.env && rm -f \/tmp\/opscrew-snapshot\.env\n/,
    );
    expect(db?.mounts).toContainEqual({
      type: "volume",
      source: `${STACK}_snapshots`,
      target: "/snapshots",
      readOnly: true,
    });
    // Kafka's folders and the SQLite volume emptied and untarred by busybox.
    const [kafka] = ranWith(world, `/snapshots/${ID}/kafka.tar`);
    expect(kafka?.image).toBe(IMAGES.busybox.ref);
    expect(kafka?.cmd[2]).toBe(
      `[ -s /snapshots/${ID}/kafka.tar ] || exit 5\nfind /var/lib/kafka/data /etc/kafka/secrets /mnt/shared/config -mindepth 1 -delete && tar -C / -xpf /snapshots/${ID}/kafka.tar var/lib/kafka/data etc/kafka/secrets mnt/shared/config`,
    );
    expect(kafka?.mounts).toContainEqual({
      type: "volume",
      source: `${STACK}_kafka_data`,
      target: "/var/lib/kafka/data",
      readOnly: false,
    });
    const [sqlite] = ranWith(world, `/snapshots/${ID}/sqlite.tar`);
    expect(sqlite?.mounts).toContainEqual({
      type: "volume",
      source: `${STACK}_sqlite`,
      target: "/data",
      readOnly: false,
    });
    // Everything that ran runs again.
    expect(container(world, "app")?.state).toBe("running");
    expect(container(world, "kafka")?.state).toBe("running");
    expect(world.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        action: "restore a snapshot",
        target: "portainer",
        detail: `${ID}: db, kafka, sqlite: restored`,
      }),
    );
    const shown = everythingShown(world);
    expect(shown).not.toContain(DB_SECRET);
    expect(shown).not.toContain(PORTAINER_HOST);
  });

  it("puts the app's kept folder back into its volume, alone with --only files", async () => {
    const world = await portainerWorld(
      stagingPlan([{ kind: "postgres", name: "db" }], {
        files: true,
        base: portainerPlan({ deployed: true }),
      }),
    );
    world.probe.version = RUNNING;
    const [db] = record().services;
    world.store(ID, {
      ...record(),
      services: [db, { name: "files", kind: "files", file: "files.tar", size: 4 }],
    });
    const restored = await restoreSnapshot(world.deps, ID, {
      services: world.services,
      only: "files",
    });

    expect(restored.services).toEqual([{ name: "files" }]);
    expect(world.handler.requests[0]?.details).toContain(
      "It puts back exactly as they were then: files (the app's kept folder).",
    );
    const [files] = ranWith(world, `/snapshots/${ID}/files.tar`);
    expect(files?.image).toBe(IMAGES.busybox.ref);
    expect(files?.cmd[2]).toBe(
      `[ -s /snapshots/${ID}/files.tar ] || exit 5\nfind /data -mindepth 1 -delete && tar -C /data -xpf /snapshots/${ID}/files.tar`,
    );
    expect(files?.mounts).toContainEqual({
      type: "volume",
      source: `${STACK}_files`,
      target: "/data",
      readOnly: false,
    });
    expect(ranWith(world, "pg_restore")).toEqual([]);
    expect(container(world, "app")?.state).toBe("running");
  });

  it("puts the copy taken just before back when a part fails, and starts the app again", async () => {
    const world = await portainerWorld(plan());
    world.probe.version = RUNNING;
    world.store(ID, record());
    const start = world.docker.onStart;
    world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").includes(`/snapshots/${ID}/db.dump`)
        ? { exitCode: 1, stderr: "a row of data" }
        : start?.(each);
    const failed = await failure(restoreSnapshot(world.deps, ID, { services: world.services }));

    expect(failed.message).toContain(
      `so OpsCrew put the data back as it was before the restore (the snapshot ${SAVED}), and the app runs again: nothing changed.`,
    );
    expect(failed.message).not.toContain("a row of data");
    expect(ranWith(world, `/snapshots/${SAVED}/db.dump`)).toHaveLength(1);
    expect(container(world, "app")?.state).toBe("running");
  });

  it("starts the app again when stopping it fails, having changed nothing", async () => {
    const world = await portainerWorld(plan());
    world.probe.version = RUNNING;
    world.store(ID, record());
    const app = container(world, "app");
    world.docker.fail("POST", new RegExp(`/containers/${app?.id}/stop`), 500, "the daemon is busy");
    const failed = await failure(restoreSnapshot(world.deps, ID, { services: world.services }));

    expect(failed.message).toContain("could not copy the current data before the restore");
    expect(ranWith(world, "pg_restore")).toEqual([]);
    expect(app?.state).toBe("running");
  });

  it("refuses another version, and a stop-only service whose image changed, before any change", async () => {
    const world = await portainerWorld(plan());
    world.probe.version = "b".repeat(64);
    world.store(ID, record());
    const version = await failure(restoreSnapshot(world.deps, ID, { services: world.services }));
    expect(version.hint).toContain("opscrew rollback --to sha256:");

    world.probe.version = RUNNING;
    world.store(ID, record({ kafka: IMAGES.kafka.ref }));
    const image = await failure(restoreSnapshot(world.deps, ID, { services: world.services }));
    expect(image.message).toContain(
      `ran ${IMAGES.kafka.ref} when the snapshot ${ID} was copied, and runs apache/kafka now`,
    );
    expect(world.handler.requests).toEqual([]);
    expect(container(world, "app")?.state).toBe("running");
  });

  it("restores a copy from the off-server bucket, decrypted here, into the snapshots volume", async () => {
    const world = await portainerWorld(
      DeployPlanSchema.parse({
        ...plan(),
        snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
      }),
    );
    world.probe.version = RUNNING;
    const key = generateAgeIdentity();
    const bucket = new FakeBucket("shop-backups");
    const about = record();
    for (const file of ["db.dump", "kafka.tar", "sqlite.tar"]) {
      bucket.put(`${ID}/${file}.age`, `${file.slice(0, 4)}`, key.recipient);
    }
    bucket.put(`${ID}/about.json.age`, JSON.stringify(about), key.recipient);
    world.deps.env = { ...world.deps.env, ...OFFSITE_ENV };
    world.deps.runner = bucket.runner(world.deps.runner);
    world.deps.streams = bucket.streams();
    // What a copy that never completed left: a folder without about.json, which the copy replaces.
    world.volume().set(`${ID}/db.dump`, {
      type: "file",
      mode: 0o600,
      uid: 0,
      gid: 0,
      data: Buffer.from("half"),
    });
    // The one-off that replaces it and renames the copy once it is all there.
    const start = world.docker.onStart;
    world.docker.onStart = (each) => {
      const script = each.cmd[2] ?? "";
      if (!script.includes(`mv /snapshots/${ID}.taking`)) return start?.(each);
      const files = world.volume();
      if (!script.includes(`rm -rf /snapshots/${ID} `)) return { exitCode: 1 };
      if (files.has(`${ID}/about.json`)) return { exitCode: 6 };
      for (const path of [...files.keys()]) {
        if (path === ID || path.startsWith(`${ID}/`)) files.delete(path);
      }
      for (const [path, file] of [...files]) {
        if (path !== `${ID}.taking` && !path.startsWith(`${ID}.taking/`)) continue;
        files.delete(path);
        files.set(path.replace(`${ID}.taking`, ID), file);
      }
      return { exitCode: 0 };
    };
    await restoreSnapshot(world.deps, ID, {
      services: world.services,
      from: "offsite",
      identity: key.identity,
    });

    expect(world.volume().get(`${ID}/db.dump`)?.data?.toString()).toBe("db.d");
    expect(world.volume().get(`${ID}/db.dump`)?.uid).toBe(0);
    expect(world.volume().has(`${ID}/offsite.done`)).toBe(true);
    expect(ranWith(world, `/snapshots/${ID}/db.dump`)).toHaveLength(1);
    const shown = everythingShown(world);
    for (const secret of [OFFSITE_KEY.secretAccessKey, key.identity, DB_SECRET]) {
      expect(shown).not.toContain(secret);
    }

    // A retry once the copy got there: the volume's own is used, and the bucket is not read.
    const calls = bucket.calls.length;
    await restoreSnapshot(world.deps, ID, {
      services: world.services,
      from: "offsite",
      identity: generateAgeIdentity().identity,
    });
    expect(bucket.calls).toHaveLength(calls);

    // An about.json OpsCrew can't read: the folder is named, never replaced.
    world.volume().set(`${ID}/about.json`, {
      type: "file",
      mode: 0o600,
      uid: 0,
      gid: 0,
      data: Buffer.from("{broken\n"),
    });
    const unreadable = await failure(
      restoreSnapshot(world.deps, ID, {
        services: world.services,
        from: "offsite",
        identity: key.identity,
      }),
    );
    expect(unreadable.message).toContain(
      `The folder ${ID} in your Portainer's snapshots volume ${STACK}_snapshots has an about.json that OpsCrew can't read`,
    );
    expect(unreadable.hint).toContain("remove the folder by hand");
    expect(world.volume().get(`${ID}/about.json`)?.data?.toString()).toBe("{broken\n");
  });
});

describe.skipIf(!SH_AVAILABLE)("a restore of an app with companions in Portainer (#617)", () => {
  it("stops them after the app before the files change, and starts them before it", async () => {
    const own = withOwnDatabase(plan(), { pgdata: "live" });
    const world = await portainerWorld(own);
    world.probe.version = RUNNING;
    const app = container(world, "app");
    if (app === undefined) throw new Error("no app");
    for (const service of ["pg", "search"]) {
      const id = `${STACK}-${service}`.padEnd(64, "0");
      world.docker.containers.set(id, {
        ...app,
        id,
        name: `${STACK}-${service}-1`,
        labels: { ...app.labels, "com.docker.compose.service": service },
      });
    }
    world.docker.addVolume(`${STACK}_vol_pgdata`);
    world.store(OLD, {
      ...record(),
      id: OLD,
      services: [{ name: "vol_pgdata", kind: "volume", file: "volumes/pgdata.tar.gz", size: 4 }],
    });
    const states: string[] = [];
    const started: string[] = [];
    const start = world.docker.onStart;
    world.docker.onStart = (each) => {
      const service = each.labels["com.docker.compose.service"];
      if (service !== undefined) started.push(service);
      else if ((each.cmd[2] ?? "").includes(`/snapshots/${OLD}/volumes/pgdata.tar.gz`)) {
        states.push(["app", "search", "pg"].map((name) => container(world, name)?.state).join(" "));
      }
      return start?.(each);
    };

    await restoreSnapshot(world.deps, OLD, { services: world.services });

    expect(states.length).toBeGreaterThan(0);
    expect(new Set(states)).toEqual(new Set(["exited exited exited"]));
    expect(started).toEqual(["pg", "search", "app"]);
    expect(container(world, "app")?.state).toBe("running");
  });
});
