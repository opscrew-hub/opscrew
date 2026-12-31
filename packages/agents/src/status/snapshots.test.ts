import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { NO_VERSION_MARK } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { portainerWorld, RESTORED, STOPPED } from "../snapshot/__fixtures__/portainer";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import {
  everythingShown,
  RUNNING,
  type SnapshotWorld,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { portainerPlan, SERVER_IPV4 } from "../testing";
import { snapshotStatusReport } from "./snapshots";

const VERSION = `sha256:${RUNNING}`;

/** `about.json` as `snapshot.sh` writes it. */
function about(id: string, kind: string, taken: string, services: object[]): string {
  return `${JSON.stringify({ id, kind, taken, version: VERSION, services })}\n`;
}

/** `shop` in staging with PostgreSQL `db` and scheduled snapshots. */
function scheduledPlan() {
  return stagingPlan([{ kind: "postgres", name: "db" }], {
    fields: { snapshots: { schedule: { every: "daily", keep: 4 } } },
  });
}

/** The scheduled snapshot's log on `world`'s app server, last written at `at`. */
async function scheduledLog(world: SnapshotWorld, text: string, at: string): Promise<void> {
  const app = world.servers.app;
  await app?.write(".snapshots/scheduled.log", text);
  const time = new Date(at);
  await utimes(join(app?.dir ?? "", ".snapshots/scheduled.log"), time, time);
}

describe.skipIf(!SH_AVAILABLE)("status's snapshots on servers", () => {
  it("shows the newest snapshot across the servers, scheduled ones included, with its result", async () => {
    const world = await snapshotWorld(splitStagingPlan());
    const { app, data } = world.servers;
    const id = "20261107T030000Z";
    await app?.write(
      ".snapshots/20261106T190000Z/about.json",
      about("20261106T190000Z", "manual", "2026-11-06T19:00:00Z", []),
    );
    await app?.write(
      `.snapshots/${id}/about.json`,
      about(id, "scheduled", "2026-11-07T03:00:05Z", [
        { name: "cache", kind: "valkey", file: "cache.rdb", size: 10 },
      ]),
    );
    await data?.write(
      `.snapshots/${id}/about.json`,
      about(id, "scheduled", "2026-11-07T03:00:05Z", [
        { name: "db", kind: "postgres", file: "db.dump", size: 10 },
      ]),
    );
    await app?.write(`.snapshots/${id}/offsite.done`, "");
    await data?.write(`.snapshots/${id}/offsite.done`, "");
    await scheduledLog(world, `${id}\n`, "2026-11-07T03:00:09Z");

    const report = await snapshotStatusReport(world.deps, world.plan, world.services);

    expect(report.lines).toEqual([
      "Last snapshot: 20261107T030000Z, scheduled, 2026-11-07 03:00 UTC, every part copied, on the app's server and server data, copied off the server.",
    ]);
    expect(report.snapshot?.last?.services.map((service) => service.name)).toEqual(["cache", "db"]);
    expect(report.snapshot?.scheduledFailures).toEqual([]);
    expect(everythingShown(world)).not.toContain(SERVER_IPV4);
  });

  it("says where the copies off the server go, with no secret (T2756)", async () => {
    const machine = {
      provider: "sftp",
      host: "backup.example.com",
      user: "shop-backups",
      path: "/backups",
      hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      days: 30,
    };
    const plan = DeployPlanSchema.parse({
      ...stagingPlan([{ kind: "postgres", name: "db" }]),
      snapshots: { offsite: machine },
    });
    const world = await snapshotWorld(plan);
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.lines).toEqual([
      "Snapshots: none yet; `opscrew snapshot` takes one.",
      "Copies off the server: the folder /backups/shop-staging/backups on backup.example.com, each copy kept 30 days.",
    ]);
    expect(report.snapshot?.offsite).toBe(
      "the folder /backups/shop-staging/backups on backup.example.com, each copy kept 30 days",
    );
  });

  it("names a part left out, and says none yet before the first snapshot", async () => {
    const world = await snapshotWorld(stagingPlan([{ kind: "kafka", name: "events" }]));
    expect((await snapshotStatusReport(world.deps, world.plan, world.services)).lines).toEqual([
      "Snapshots: none yet; `opscrew snapshot` takes one.",
    ]);
    await world.servers.app?.write(
      ".snapshots/20261107T030000Z/about.json",
      about("20261107T030000Z", "scheduled", "2026-11-07T03:00:05Z", [
        { name: "events", kind: "kafka", skipped: true },
      ]),
    );
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.lines[0]).toBe(
      "Last snapshot: 20261107T030000Z, scheduled, 2026-11-07 03:00 UTC, events left out, on the app's server.",
    );
  });

  it("reports a scheduled snapshot that failed, redacted, but not one being taken", async () => {
    const world = await snapshotWorld(scheduledPlan());
    const secret = fakeSecret("generic-password", "a value in the log");
    world.deps.redactor.addLiteral(secret, "test-secret");
    await scheduledLog(
      world,
      `db was copied\nOpsCrew took no snapshot: ${secret} broke it.\n`,
      "2026-11-07T03:00:20Z",
    );

    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.lines).toEqual([
      "Snapshots: none yet; `opscrew snapshot` takes one.",
      expect.stringMatching(
        /^The last scheduled snapshot on the app's server failed at 2026-11-07 03:00 UTC: OpsCrew took no snapshot: .+ broke it\. Its output is in \.snapshots\/scheduled\.log in the app's folder there\.$/,
      ),
    ]);
    expect(report.snapshot?.scheduledFailures).toEqual([
      expect.objectContaining({ where: "on the app's server", at: "2026-11-07T03:00:20.000Z" }),
    ]);
    expect(JSON.stringify(report)).not.toContain(secret);

    // A `.partial` folder left by a run that stopped is stale: the failure stays.
    await world.servers.app?.write(".snapshots/20261107T040000Z.partial/db.dump", "");
    const stale = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(stale.snapshot?.scheduledFailures).toHaveLength(1);
    // While a snapshot is being taken (the start lock held), its log is not finished.
    await world.servers.app?.write("lock.held", "");
    const running = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(running.snapshot?.scheduledFailures).toEqual([]);
  });

  it("masks the log of a scheduled snapshot before it takes the last line of it", async () => {
    const lines = fakeSecret("private-key-pem", "scheduled").split("\n").slice(2, 5);
    const world = await snapshotWorld(scheduledPlan());
    await scheduledLog(world, `${lines.join("\n")}\n`, "2026-11-07T03:00:20Z");
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.snapshot?.scheduledFailures).toEqual([
      expect.objectContaining({ said: "[REDACTED:private-key-line]" }),
    ]);
  });

  it("reports an off-server copy that failed after the snapshot was taken, not the snapshot", async () => {
    const world = await snapshotWorld(scheduledPlan());
    const id = "20261107T030000Z";
    await world.servers.app?.write(
      `.snapshots/${id}/about.json`,
      about(id, "scheduled", "2026-11-07T03:00:05Z", [
        { name: "db", kind: "postgres", file: "db.dump", size: 10 },
      ]),
    );
    await scheduledLog(
      world,
      `${id}\nCopying the snapshot ${id} off the server failed, so the bucket has no complete copy of it yet.\n`,
      "2026-11-07T03:01:00Z",
    );
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.lines).toEqual([
      `Last snapshot: ${id}, scheduled, 2026-11-07 03:00 UTC, every part copied, on the app's server.`,
      `The off-server copy of the scheduled snapshot ${id} on the app's server failed at 2026-11-07 03:01 UTC: Copying the snapshot ${id} off the server failed, so the bucket has no complete copy of it yet. Its output is in .snapshots/scheduled.log in the app's folder there.`,
    ]);
    expect(report.snapshot?.scheduledFailures).toEqual([
      expect.objectContaining({ id, at: "2026-11-07T03:01:00.000Z" }),
    ]);

    // An id with nothing after it: taken and copied.
    await scheduledLog(world, `left out: nothing\n${id}\n`, "2026-11-07T03:01:00Z");
    const fine = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(fine.snapshot?.scheduledFailures).toEqual([]);

    // Skipped because the app is stopped on purpose (079): not a failure.
    await scheduledLog(world, "skipped: the app is stopped\n", "2026-11-07T03:02:00Z");
    const skipped = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(skipped.snapshot?.scheduledFailures).toEqual([]);
  });

  it("reads no scheduled failure once the schedule is off", async () => {
    const world = await snapshotWorld(stagingPlan([{ kind: "postgres", name: "db" }]));
    await scheduledLog(world, "OpsCrew took no snapshot.\n", "2026-11-07T03:00:20Z");
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.snapshot?.scheduledFailures).toEqual([]);
    expect(world.servers.app?.commands.join("\n")).not.toContain("scheduled.log");
  });

  it("gives a note when a server can't be read, and nothing without data", async () => {
    const world = await snapshotWorld(stagingPlan([{ kind: "postgres", name: "db" }]));
    if (world.servers.app !== undefined) {
      world.servers.app.answer = () => ({ exitCode: 255, stdout: "", stderr: "" });
    }
    expect((await snapshotStatusReport(world.deps, world.plan, world.services)).lines).toEqual([
      "Snapshots: The app's server did not answer over SSH, so OpsCrew could not read the snapshots. Check that it is on and reachable (`opscrew status`), then try again.",
    ]);
    const empty = await snapshotWorld(stagingPlan([]));
    expect(await snapshotStatusReport(empty.deps, empty.plan, empty.services)).toEqual({
      lines: [],
    });
  });
});

describe("status's scheduled copies on a Docker Swarm in Portainer", () => {
  const STACK = "opscrew-shop-staging-snapshots";
  const TAKEN = "2026-11-07T03:00:30Z";

  /** The app's world with `kinds`, the stack's loops in Portainer made at `created`. */
  async function swarmWorld(
    o: {
      kinds?: string[];
      loops?: string[];
      created?: string;
      stack?: boolean;
      every?: string;
      /** The loops scaled to 0. */
      stopped?: string[];
    } = {},
  ) {
    const { kinds = ["postgres", "valkey"], loops = kinds, created = TAKEN, stack = true } = o;
    const base = portainerPlan({ deployed: true });
    const plan = stagingPlan(
      kinds.map((kind) => ({ kind, name: kind })) as Parameters<typeof stagingPlan>[0],
      {
        base: { ...base, target: { ...base.target, swarm: true } } as typeof base,
        fields: o.every === undefined ? {} : { snapshots: { schedule: { every: o.every } } },
      },
    );
    const world = await portainerWorld(plan);
    const make = world.services.portainer?.client;
    if (make === undefined) throw new Error("no client");
    const portainer = {
      ...world.services.portainer,
      client: (...args: Parameters<typeof make>) => ({
        ...make(...args),
        listStacks: async () => (stack ? [{ id: 7, name: STACK }] : []) as never,
        listSwarmServices: async () =>
          loops.map((name) => ({
            id: name,
            name: `${STACK}_snapshot-${name}`,
            createdAt: created,
            replicas: o.stopped?.includes(name) === true ? 0 : 1,
            publishedPorts: [],
            configs: [],
          })),
      }),
    };
    /** A copy as the loop of `service` records it. */
    const copy = (id: string, service: string) =>
      world.store(id, {
        id,
        kind: "scheduled",
        taken: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T03:00:30Z`,
        version: "",
        services: [{ name: service, kind: service, file: `${service}.x`, size: 10 }],
      });
    const lines = async (now: string) => {
      world.deps.clock = { now: () => new Date(now) };
      return (await snapshotStatusReport(world.deps, plan, { ...world.services, portainer })).lines;
    };
    return { copy, lines };
  }
  const POSTGRES = "Last copy of postgres: 20261107T030000Z, 2026-11-07 03:00 UTC";

  it("shows each service's newest copy with its age, and warns after two slots without one", async () => {
    const { copy, lines } = await swarmWorld({ every: "daily" });
    copy("20261106T030000Z", "postgres");
    copy("20261107T030000Z", "postgres");
    copy("20261106T030001Z", "valkey");
    expect(await lines("2026-11-07T08:10:00Z")).toEqual([
      `${POSTGRES}, 5 hours old, in your Portainer.`,
      "Last copy of valkey: 20261106T030001Z, 2026-11-06 03:00 UTC, 29 hours old, in your Portainer.",
    ]);
    const late = await lines("2026-11-08T12:00:00Z");
    expect(late.slice(2)).toEqual([
      "Warning: the newest copy of valkey is 2 days old, though the schedule is daily. The log of the service opscrew-shop-staging-snapshots_snapshot-valkey in your Portainer says why.",
    ]);
  });

  it("warns of a service without a copy once its first slot has passed", async () => {
    const { copy, lines } = await swarmWorld({ every: "daily" });
    copy("20261107T030000Z", "postgres");
    const none = "Last copy of valkey: none yet.";
    expect(await lines("2026-11-07T08:10:00Z")).toEqual([expect.any(String), none]);
    expect(await lines("2026-11-08T08:10:00Z")).toEqual([
      expect.any(String),
      none,
      "Warning: there is no copy of valkey, though its scheduled copies (daily) started on 2026-11-07 03:00 UTC. The log of the service opscrew-shop-staging-snapshots_snapshot-valkey in your Portainer says why.",
    ]);
  });

  it("names a service the schedule lacks, and a schedule that isn't there, once", async () => {
    const without = await swarmWorld({ every: "daily", loops: ["postgres"] });
    expect((await without.lines("2026-11-09T08:10:00Z")).at(-1)).toBe(
      "Warning: nothing copies valkey yet: run `opscrew provision` to add it to the scheduled snapshots.",
    );
    const { lines } = await swarmWorld({ every: "daily", stack: false, loops: [] });
    expect(await lines("2026-11-09T08:10:00Z")).toEqual([
      "Last copy of postgres: none yet.",
      "Last copy of valkey: none yet.",
      `Warning: the scheduled snapshots' stack ${STACK} isn't in your Portainer, so nothing is copied: run \`opscrew provision\` to deploy it.`,
    ]);
  });

  it("says which service's scheduled copies are stopped, and what starts them again", async () => {
    const { copy, lines } = await swarmWorld({ every: "daily", stopped: ["postgres"] });
    copy("20261107T030000Z", "postgres");
    copy("20261107T030001Z", "valkey");
    const loop = `${STACK}_snapshot-postgres`;
    const warning = `Warning: nothing copies postgres now: its scheduled snapshots are stopped (the service ${loop} is scaled to 0), as while a copy is restored by hand. Once that is done, \`docker service scale ${loop}=1\` on the Swarm's manager starts them again.`;
    expect((await lines("2026-11-07T08:10:00Z")).slice(2)).toEqual([warning]);
    // Said instead of the late copy it leads to.
    expect((await lines("2026-11-12T08:10:00Z")).slice(2)).toEqual([
      warning,
      expect.stringContaining("the newest copy of valkey is 5 days old"),
    ]);
  });

  it("never lets a copy dated in the future hide a late one", async () => {
    const { copy, lines } = await swarmWorld({ every: "daily", kinds: ["postgres"] });
    copy("20280101T030000Z", "postgres");
    const clock =
      "Warning: the copy 20280101T030000Z of postgres is dated in the future (2028-01-01 03:00 UTC), so the data node's clock was wrong when it was made, or this computer's is now. Check both clocks. Once postgres has a copy with the right date, delete the folder 20280101T030000Z from the volume opscrew-shop-staging_snapshots on that node.";
    expect(await lines("2026-11-07T08:10:00Z")).toEqual([
      "Last copy of postgres: 20280101T030000Z, 2028-01-01 03:00 UTC, in your Portainer.",
      clock,
    ]);
    copy("20261107T030000Z", "postgres");
    // Two clocks a little apart are no reason to warn.
    expect(await lines("2026-11-07T02:58:00Z")).toEqual([
      `${POSTGRES}, 0 minutes old, in your Portainer.`,
      clock,
    ]);
    expect((await lines("2026-11-12T08:10:00Z")).slice(1)).toEqual([
      expect.stringContaining("the newest copy of postgres is 5 days old"),
      clock,
    ]);
  });

  it("offers no snapshot by hand, which is refused there", async () => {
    expect(await (await swarmWorld()).lines("2026-11-09T08:10:00Z")).toEqual([
      "Snapshots: none. `opscrew snapshot schedule on` schedules them.",
    ]);
    expect(await (await swarmWorld({ kinds: ["kafka"] })).lines("2026-11-09T08:10:00Z")).toEqual([
      "Snapshots: none. OpsCrew can't copy this app's data on a Docker Swarm in Portainer, so back it up yourself.",
    ]);
  });
});

describe("status's snapshots in Portainer", () => {
  it("shows the last one with the scheduled parts that failed", async () => {
    const plan = stagingPlan(
      [
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
      ],
      { base: portainerPlan({ deployed: true }) },
    );
    const world = await portainerWorld(plan);
    world.store("20261107T030000Z", {
      id: "20261107T030000Z",
      kind: "scheduled",
      taken: "2026-11-07T03:00:30Z",
      version: VERSION,
      services: [
        { name: "db", kind: "postgres", file: "db.dump", size: 10 },
        { name: "cache", kind: "valkey", failed: true },
      ],
    });
    const report = await snapshotStatusReport(world.deps, world.plan, world.services);
    expect(report.lines).toEqual([
      "Last snapshot: 20261107T030000Z, scheduled, 2026-11-07 03:00 UTC, the copy of cache failed, in your Portainer.",
    ]);
  });

  it.skipIf(!SH_AVAILABLE)(
    "says what a restore left partly changed and what puts it back, or how to remove a mark that is out of date (#571)",
    async () => {
      const plan = stagingPlan(
        [
          { kind: "postgres", name: "db" },
          { kind: "valkey", name: "cache" },
        ],
        { base: portainerPlan({ deployed: true }) },
      );
      const world = await portainerWorld(plan);
      for (const each of world.docker.containers.values()) each.state = "exited";
      const write = (name: string, text: string) =>
        world.volume().set(name, {
          type: "file",
          mode: 0o600,
          uid: 0,
          gid: 0,
          data: Buffer.from(text),
        });
      const app = [...world.docker.containers.values()].find(
        (each) => each.labels["com.docker.compose.service"] === "app",
      );
      write(STOPPED, `part db 20261011T120000Z\napp ${app?.id} ${app?.startedAt}\n`);
      const lines = async () =>
        (await snapshotStatusReport(world.deps, world.plan, world.services)).lines.join("\n");
      expect(await lines()).toContain(
        "An earlier restore left db partly changed. Run `opscrew restore 20261011T120000Z --only db` to put that data back.",
      );
      expect(await lines()).toContain(
        "That replaces everything the app wrote since, if somebody ran it after that restore. To keep what it wrote instead, start the app's container in Portainer, then run `opscrew restart`.",
      );
      expect(await lines()).toContain(
        "don't deploy and don't start the app: this stack has no check",
      );

      world.volume().delete(STOPPED);
      write(RESTORED, `${NO_VERSION_MARK}\nopscrew restore 20261011T120000Z --only db\npartly\n`);
      expect(await lines()).toContain(
        "its mark still keeps the next deploy from starting. `opscrew restart` removes the mark.",
      );
      expect(world.volume().has(RESTORED)).toBe(true);
    },
  );
});
