import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownPlan, testPlan } from "../testing";
import { testKubernetesPlan } from "../testing/kubernetes";
import { portainerPlan } from "../testing/portainer";
import { previewTestPlan } from "../testing/previews";
import {
  clusterSnapshotNote,
  droppedOffsiteLine,
  scheduleStopNote,
  snapshotDesignLines,
  withDesignedSnapshots,
} from "./snapshots";

const important = { dataCriticality: "important" as const };
const SCHEDULE = { every: "weekly", keep: 4 };

describe("withDesignedSnapshots for the user's cluster", () => {
  const offsite = { provider: "hetzner" as const, bucket: "shop-prod-backups", region: "fsn1" };
  const cluster = (database: boolean, settings: Partial<DeployPlan> = {}): DeployPlan => ({
    ...testKubernetesPlan(database ? { database: { sizeGb: 10 } } : {}),
    ...settings,
  });
  const on = {
    snapshots: { schedule: { every: "daily" as const }, offsite },
    deploy: { ...testKubernetesPlan().deploy, snapshots: true },
  };

  it("keeps the user's settings, and proposes none", () => {
    expect(withDesignedSnapshots(cluster(true), undefined, important).snapshots).toBeUndefined();
    const plan = withDesignedSnapshots(cluster(true), cluster(true, on), important);
    expect(plan).toMatchObject(on);
    expect(clusterSnapshotNote(plan, cluster(true, on))).toBeUndefined();
    const lines = snapshotDesignLines(plan, "");
    expect(lines[0]).toContain("on your cluster");
    expect(lines[1]).toContain("off your cluster");
  });

  it("takes all of them out with the database, by name", () => {
    const plan = withDesignedSnapshots(cluster(false), cluster(true, on), important);
    expect(plan.snapshots).toBeUndefined();
    expect(plan.deploy.snapshots).toBeUndefined();
    const note = clusterSnapshotNote(plan, cluster(true, on));
    expect(note).toContain("Took snapshots.schedule, snapshots.offsite and deploy.snapshots out");
    expect(note).toContain("deletes none of the copies");
  });

  it("keeps only the off-site place of a plan for a server", () => {
    const before = ownPlan();
    const server = {
      ...before,
      snapshots: { schedule: SCHEDULE, offsite },
      deploy: { ...before.deploy, keepSnapshots: 5 },
    };
    const plan = withDesignedSnapshots(cluster(true), server, important);
    expect(plan.snapshots).toEqual({ offsite });
    expect(clusterSnapshotNote(plan, server)).toContain(
      "Took snapshots.schedule and deploy.keepSnapshots out",
    );
  });
});

describe("withDesignedSnapshots", () => {
  it("proposes the schedule on an own server whose data matters, and no copy without Cloudflare", () => {
    const plan = withDesignedSnapshots(ownPlan({ domain: null }), undefined, important);
    expect(plan.snapshots).toEqual({ schedule: SCHEDULE });
    expect(DeployPlanSchema.parse(plan)).toEqual(plan);
    expect(snapshotDesignLines(plan, "")).toEqual([
      "Scheduled snapshots of the app's data (snapshots.schedule): weekly, the last 4 kept, on the server; `opscrew snapshot schedule off` turns them off.",
      "The snapshots stay on the server, so losing it loses them too: `opscrew snapshot offsite on --to hetzner --region <region>` (or `--to digitalocean`) keeps an encrypted copy elsewhere, and `--to s3` or `--to sftp` keeps it in your own S3-compatible bucket or on your own machine, which OpsCrew prices nothing for.",
    ]);
    expect(snapshotDesignLines(plan, " --env staging")[0]).toContain(
      "`opscrew snapshot schedule off --env staging`",
    );
  });

  it("adds the copy on R2 with a domain on Cloudflare, priced", () => {
    const plan = withDesignedSnapshots(ownPlan(), undefined, { dataCriticality: "critical" });
    expect(plan.snapshots).toEqual({
      schedule: SCHEDULE,
      offsite: { provider: "r2", bucket: "shop-prod-backups", days: 90 },
    });
    expect(snapshotDesignLines(plan, "")[1]).toBe(
      "An encrypted copy of each snapshot off the server (snapshots.offsite): the private bucket shop-prod-backups on Cloudflare R2, each copy kept 90 days. Expected cost: $0.00/month at Cloudflare R2, plus what the copies store beyond what that includes.",
    );
  });

  it("keeps the user's own bucket or machine, priced by nobody: its provider bills it (T2756)", () => {
    const own = DeployPlanSchema.parse({
      ...ownPlan(),
      snapshots: {
        offsite: {
          provider: "sftp",
          host: "backup.example.com",
          user: "shop-backups",
          path: "/backups",
          hostKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
        },
      },
    });
    const plan = withDesignedSnapshots(ownPlan(), own, important);
    expect(plan.snapshots).toEqual(own.snapshots);
    expect(snapshotDesignLines(plan, "")).toEqual([
      "An encrypted copy of each snapshot off the server (snapshots.offsite): the folder /backups/shop-prod/backups on backup.example.com, each copy kept 90 days. OpsCrew prices nothing for it: the copies go to your own machine, and its provider bills what they store.",
    ]);
  });

  it("proposes none on a cloud server, for data that matters little, without data or for previews", () => {
    const none = (plan: DeployPlan, criticality: "none" | "important" = "important") =>
      withDesignedSnapshots(plan, undefined, { dataCriticality: criticality }).snapshots;
    expect(none(testPlan())).toBeUndefined();
    expect(none(ownPlan(), "none")).toBeUndefined();
    expect(none(ownPlan({ postgres: false }))).toBeUndefined();
    expect(none(previewTestPlan({ own: true }))).toBeUndefined();
    expect(snapshotDesignLines(testPlan(), "")).toEqual([]);
  });

  it("keeps the previous plan's on the same target, set or off, and proposes after a move", () => {
    const offsite = { provider: "hetzner" as const, bucket: "shop-prod-backups", region: "fsn1" };
    const previous = { ...ownPlan(), snapshots: { offsite } };
    expect(withDesignedSnapshots(ownPlan(), previous, important).snapshots).toEqual({ offsite });
    expect(withDesignedSnapshots(ownPlan(), ownPlan(), important).snapshots).toBeUndefined();
    const cloud = { ...testPlan(), snapshots: { schedule: { every: "daily" } } };
    expect(withDesignedSnapshots(testPlan(), cloud, important).snapshots).toEqual(cloud.snapshots);
    expect(withDesignedSnapshots(ownPlan(), cloud, important).snapshots).toMatchObject({
      schedule: SCHEDULE,
    });
    // After a change of target the user's copy stays: its bucket doesn't depend on the target.
    const copied = { ...testPlan(), snapshots: { offsite } };
    expect(withDesignedSnapshots(ownPlan(), copied, important).snapshots).toEqual({
      schedule: SCHEDULE,
      offsite,
    });
    expect(withDesignedSnapshots(ownPlan(), copied, { dataCriticality: "none" }).snapshots).toEqual(
      { offsite },
    );
  });
});

describe("the services a scheduled snapshot stops (#785)", () => {
  const stops = (plan: DeployPlan, ...kinds: string[]): DeployPlan =>
    DeployPlanSchema.parse({
      ...plan,
      services: [
        ...plan.services,
        ...kinds.map((kind) => ({ ...plan.services[0], name: kind, kind, options: {} })),
      ],
    });
  const scheduled = (plan: DeployPlan, ...stop: string[]): DeployPlan =>
    DeployPlanSchema.parse({ ...plan, snapshots: { schedule: { every: "daily", keep: 7, stop } } });

  it("stay on the same target but for those the new plan refuses, which are said", () => {
    const previous = scheduled(stops(ownPlan(), "kafka", "rabbitmq"), "kafka", "rabbitmq");
    const fresh = stops(ownPlan(), "kafka");
    const plan = withDesignedSnapshots(fresh, previous, important);
    expect(DeployPlanSchema.safeParse(plan).error?.issues).toBeUndefined();
    expect(plan.snapshots?.schedule).toEqual({ every: "daily", keep: 7, stop: ["kafka"] });
    expect(scheduleStopNote(plan, previous)).toBe(
      "Took rabbitmq (the plan has no such service now) out of snapshots.schedule.stop, which is [kafka] now.",
    );
    const none = withDesignedSnapshots(ownPlan(), previous, important);
    expect(none.snapshots?.schedule).toEqual({ every: "daily", keep: 7, stop: [] });
    expect(scheduleStopNote(none, previous)).toBe(
      "Took kafka (the plan has no such service now) and rabbitmq (the plan has no such service now) out of snapshots.schedule.stop, which is [] now, so a scheduled snapshot leaves out every service that must stop for a copy.",
    );
    const same = withDesignedSnapshots(previous, previous, important);
    expect(same.snapshots).toEqual(previous.snapshots);
    expect(scheduleStopNote(same, previous)).toBeUndefined();
  });

  it("go along to the schedule design proposes for another target that can stop them", () => {
    const previous = scheduled(stops(testPlan(), "kafka"), "kafka");
    const own = withDesignedSnapshots(stops(ownPlan(), "kafka"), previous, important);
    expect(own.snapshots?.schedule).toEqual({ ...SCHEDULE, stop: ["kafka"] });
    expect(scheduleStopNote(own, previous)).toBeUndefined();

    const portainer = withDesignedSnapshots(stops(portainerPlan(), "kafka"), previous, important);
    expect(DeployPlanSchema.safeParse(portainer).error?.issues).toBeUndefined();
    expect(portainer.snapshots?.schedule).toEqual(SCHEDULE);
    expect(scheduleStopNote(portainer, previous)).toBe(
      "snapshots.schedule.stop (kafka) is left out: OpsCrew stops no service for a copy on a Portainer target.",
    );

    // A cloud server's own backups come first: design proposes no schedule there.
    const back = { ...previous, target: ownPlan().target };
    const cloud = withDesignedSnapshots(stops(testPlan(), "kafka"), back, important);
    expect(cloud.snapshots?.schedule).toBeUndefined();
    expect(scheduleStopNote(cloud, back)).toBe(
      "snapshots.schedule.stop (kafka) is left out with the schedule: design turns on no scheduled snapshots on the new target.",
    );
  });
});

describe("snapshotDesignLines: the services stopped for the snapshot before each release", () => {
  /** `plan` with `kind` services named `names` next to its database. */
  const withKind = (plan: DeployPlan, kind: string, names: string[], deploy: object = {}) =>
    DeployPlanSchema.parse({
      ...plan,
      services: [
        ...plan.services,
        ...names.map((name) => ({ ...plan.services[0], name, kind, options: {} })),
      ],
      deploy: { ...plan.deploy, ...deploy },
    });

  it("says ClickHouse and Neo4j stop for a moment on each deploy, and how to keep them running", () => {
    const plan = withKind(withKind(testPlan(), "clickhouse", ["events"]), "neo4j", ["graph"]);
    expect(snapshotDesignLines(plan, "")).toEqual([
      "events (ClickHouse) and graph (Neo4j Community) stop for a moment on each deploy while the snapshot before the release copies them, so a rollback can restore them. To keep one running, set `deploy.snapshotStop` in opscrew/plan.yaml to the services to keep copying (`[]` keeps them all running); the snapshot then holds no copy of the others.",
    ]);
    const one = withKind(testPlan(), "neo4j", ["graph"]);
    expect(snapshotDesignLines(one, "")[0]).toMatch(
      /^graph \(Neo4j Community\) stops for a moment on each deploy while the snapshot before the release copies it, so a rollback can restore it\./,
    );
  });

  it("names what deploy.snapshotStop names, and nothing when it is empty or the release takes no snapshot", () => {
    const named = withKind(testPlan(), "clickhouse", ["events"], { snapshotStop: [] });
    expect(snapshotDesignLines(named, "")).toEqual([]);
    const off = withKind(testPlan(), "clickhouse", ["events"], { snapshots: false });
    expect(snapshotDesignLines(off, "")).toEqual([]);
    expect(snapshotDesignLines(withKind(previewTestPlan(), "clickhouse", ["events"]), "")).toEqual(
      [],
    );
    const kafka = withKind(testPlan(), "kafka", ["stream"], { snapshotStop: ["stream"] });
    expect(snapshotDesignLines(kafka, "")[0]).toMatch(
      /^stream \(Apache Kafka\) stops for a moment/,
    );
  });

  it("includes storage server scheduled drill bounds and who can exceed them (076, T7618)", () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "cloudflare", domain: "example.com" },
      snapshots: { schedule: { every: "weekly", keep: 4 }, drills: { schedule: "weekly" } },
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"A".repeat(43)}=` },
          { name: "files", address: "10.200.4.2", port: 51820, publicKey: `${"B".repeat(42)}E=` },
        ],
        grants: [],
      },
      servers: [
        {
          name: "files",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: { kind: "sftp-links", hostname: "files.example.com", dir: "/srv/storage" },
        },
      ],
    });
    const lines = snapshotDesignLines(plan, "");
    expect(lines.some((l) => l.includes(`${plan.app.name}-storage-drill`))).toBe(true);
    expect(
      lines.some((l) =>
        l.includes("root and the deploy user on the storage server can exceed these bounds"),
      ),
    ).toBe(true);
  });

  it("proposes scheduled snapshots on Own Swarm and online-only Portainer Swarm, and skips schedule on stop-required Portainer Swarm (T11309)", () => {
    const ownSwarm = DeployPlanSchema.parse({
      ...ownPlan(),
      target: { ...ownPlan().target, swarm: true },
    });
    const designedOwn = withDesignedSnapshots(ownSwarm, undefined, important);
    expect(designedOwn.snapshots?.schedule).toEqual(SCHEDULE);
    expect(snapshotDesignLines(designedOwn, "")[0]).toContain(
      "Swarm manager data node (systemd timer)",
    );

    const portainerSwarm = DeployPlanSchema.parse({
      ...ownPlan(),
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
        swarm: true,
      },
    });
    const designedPortainer = withDesignedSnapshots(portainerSwarm, undefined, important);
    expect(designedPortainer.snapshots?.schedule).toEqual(SCHEDULE);
    expect(snapshotDesignLines(designedPortainer, "")[0]).toContain(
      "static non-Git stack, no Docker socket or Portainer token",
    );

    const portainerSwarmSqlite = DeployPlanSchema.parse({
      ...portainerSwarm,
      deploy: { ...portainerSwarm.deploy, strategy: "recreate" },
      storage: { sqlite: { dir: "data" } },
    });
    const designedSqlite = withDesignedSnapshots(portainerSwarmSqlite, undefined, important);
    expect(designedSqlite.snapshots?.schedule).toBeUndefined();
    // `opscrew snapshot` is refused there too, so it isn't what to do instead.
    const said = snapshotDesignLines(designedSqlite, "").join("\n");
    expect(said).toContain("`opscrew snapshot` can't take one by hand there either");
    expect(said).toContain("back the app's data up yourself");
  });

  it("names the services that the schedule leaves out and that its drills don't test, in Portainer and on a Swarm", () => {
    const base = portainerPlan({ deployed: true });
    const plan = (kinds: string[], swarm: boolean, own = false) => {
      const from = own ? ownPlan() : base;
      return DeployPlanSchema.parse({
        ...from,
        target: { ...from.target, ...(swarm ? { swarm } : {}) },
        services: kinds.map((kind) => ({
          name: kind,
          kind,
          version: serviceSpec(kind as "postgres").defaultVersion,
          memoryMb: 512,
          enabled: true,
          options: kind === "dragonfly" ? { mode: "cache" } : {},
          reason: "test",
          licence: "test",
        })),
        snapshots: { schedule: SCHEDULE, drills: { schedule: "weekly" } },
      });
    };
    const said = (...args: Parameters<typeof plan>) =>
      snapshotDesignLines(plan(...args), "").filter((line) => /left out|restore drill/.test(line));

    const all = ["postgres", "dragonfly", "meilisearch"];
    const onlyDatabases = "The scheduled restore drills test databases only, not dragonfly.";
    expect(said(all, true)).toEqual([
      expect.stringMatching(/^meilisearch is left out: .* Back it up yourself: /),
      onlyDatabases,
    ]);
    expect(said(all, false)).toEqual([
      expect.stringMatching(/^meilisearch is left out: .* by hand with `opscrew snapshot`\.$/),
      onlyDatabases,
    ]);
    expect(said(all, true, true)).toEqual([
      "meilisearch is left out: it must stop for its copy. `opscrew snapshot schedule on --stop meilisearch` copies it on the schedule too, stopped alone meanwhile.",
      onlyDatabases,
    ]);
    expect(said(["dragonfly"], true)).toEqual([
      "No scheduled restore drill runs: they test databases only, and the scheduled snapshots copy none.",
    ]);
    expect(said(["postgres"], true)).toEqual([]);
  });

  it("proposes no schedule that would copy nothing, and says so once", () => {
    const base = portainerPlan({ deployed: true });
    const designed = (from: DeployPlan, swarm: boolean, services: string[]) => {
      const plan = DeployPlanSchema.parse({
        ...from,
        target: { ...from.target, ...(swarm ? { swarm } : {}) },
        services: services.map((kind) => ({
          name: kind,
          kind,
          version: serviceSpec(kind as "postgres").defaultVersion,
          memoryMb: 512,
          enabled: true,
          options: {},
          reason: "test",
          licence: "test",
        })),
      });
      const after = withDesignedSnapshots(plan, undefined, important);
      const said = snapshotDesignLines(after, "").filter((line) =>
        /[Ss]cheduled snapshot|left out/.test(line),
      );
      return { schedule: after.snapshots?.schedule, said };
    };
    const none =
      "No scheduled snapshots: they would copy nothing, because meilisearch must stop for its copy.";
    expect(designed(base, true, ["meilisearch"])).toEqual({
      schedule: undefined,
      said: [
        `${none} Back it up yourself: in Portainer a scheduled snapshot can't stop a service, and \`opscrew snapshot\` can't take one by hand on a Docker Swarm there either.`,
      ],
    });
    expect(designed(base, false, ["meilisearch"])).toEqual({
      schedule: undefined,
      said: [
        `${none} In Portainer a scheduled snapshot can't stop a service, so take one by hand with \`opscrew snapshot\`.`,
      ],
    });
    expect(designed(ownPlan(), false, ["meilisearch"])).toEqual({
      schedule: undefined,
      said: [
        `${none} \`opscrew snapshot schedule on --stop meilisearch\` copies it on a schedule, stopped meanwhile.`,
      ],
    });
    expect(designed(base, true, ["meilisearch", "postgres"]).schedule).toEqual(SCHEDULE);

    // A folder copied while the app runs is in no snapshot there, which its own line says.
    const folder = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      services: [],
      storage: { files: { dir: "uploads", snapshot: "live" } },
    });
    const after = withDesignedSnapshots(folder, undefined, important);
    expect(after.snapshots?.schedule).toBeUndefined();
    expect(snapshotDesignLines(after, "")).toEqual([
      expect.stringMatching(/^Not in any snapshot: .*back it up yourself\.$/),
    ]);
  });

  it("offers no copy off the server on a Swarm, keeps none, and says how to make one (113)", () => {
    const own = ownPlan();
    const plan = DeployPlanSchema.parse({ ...own, target: { ...own.target, swarm: true } });
    const before = {
      ...plan,
      snapshots: { offsite: { provider: "sftp", host: "b.example.com", user: "b", path: "/b" } },
    } as unknown as DeployPlan;
    for (const previous of [undefined, before]) {
      const designed = withDesignedSnapshots(plan, previous, important);
      expect(designed.snapshots?.offsite).toBeUndefined();
      const said = snapshotDesignLines(designed, "").join("\n");
      expect(said).not.toContain("offsite on");
      // The schedule stays off when the plan had none, so nothing is said of its snapshots then.
      if (previous === undefined) {
        expect(said).toContain("/srv/apps/shop/.snapshots off the Swarm's data node yourself");
      }
    }
    // The copy an app had before it moved to a Swarm goes with a word, and nothing else of it.
    expect(droppedOffsiteLine(plan, before)).toMatch(
      /^Took snapshots\.offsite out of opscrew\/plan\.yaml: .*\(before: the folder .* on b\.example\.com/,
    );
    expect(droppedOffsiteLine(plan, undefined)).toBeUndefined();
    expect(droppedOffsiteLine(own, before)).toBeUndefined();
    const both = { ...before, snapshots: { ...before.snapshots, schedule: { every: "daily" } } };
    expect(withDesignedSnapshots(plan, both, important).snapshots).toEqual({
      schedule: { every: "daily" },
    });
  });
});
