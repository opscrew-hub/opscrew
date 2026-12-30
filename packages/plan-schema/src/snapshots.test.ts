// Feature 024: snapshots and restores as commands (T2402, plan.md 9.). The plan's fields
// `deploy.snapshotStop` and `snapshots`, with their defaults and refusals.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import {
  backupsBucketOf,
  type DeployPlan,
  DeployPlanSchema,
  mostReleaseMinutes,
  parseArtifact,
  snapshotFolders,
  snapshotOffsiteOf,
  snapshotScheduleOf,
  snapshotsOn,
  storageFilesSnapshotOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");

// biome-ignore lint/suspicious/noExplicitAny: a test plan is edited as loose JSON before parsing.
type Loose = Record<string, any>;

/** The fixture's prod plan on Hetzner, with Postgres (`db`), Valkey (`cache`) and RabbitMQ (`mq`). */
async function prodPlan(): Promise<Loose> {
  const plan: Loose = await parseArtifact("plan", await fixture("plan.yaml"), "fixture");
  const db = plan.services[0];
  const cache = { ...db, name: "cache", kind: "valkey", options: { mode: "cache" } };
  const mq = { ...db, name: "mq", kind: "rabbitmq", options: {} };
  return { ...plan, services: [db, cache, mq] };
}

/** The plan of a `before-placement` fixture for `kind`. */
async function targetPlan(kind: string): Promise<Loose> {
  return parseArtifact("plan", await fixture(`before-placement/plan-${kind}.yaml`), "fixture");
}

function issues(plan: Loose) {
  const result = DeployPlanSchema.safeParse(plan);
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

const parse = (plan: Loose): DeployPlan => DeployPlanSchema.parse(plan);

const offsite = { provider: "r2", bucket: "shop-prod-backups" };

describe("deploy.snapshotStop and snapshots.schedule.stop", () => {
  it("take services of the stop-only kinds", async () => {
    const plan = await prodPlan();
    const parsed = parse({
      ...plan,
      deploy: { snapshotStop: ["mq"] },
      snapshots: { schedule: { stop: ["mq"] } },
    });
    expect(parsed.deploy.snapshotStop).toEqual(["mq"]);
    expect(parsed.snapshots?.schedule?.stop).toEqual(["mq"]);
  });

  it("refuse a name that is no service of the plan", async () => {
    const plan = await prodPlan();
    expect(issues({ ...plan, deploy: { snapshotStop: ["mq", "queue"] } })).toEqual([
      {
        path: "deploy.snapshotStop.1",
        message:
          'names no service of the plan ("queue"); use a name from services, or remove it from deploy.snapshotStop',
      },
    ]);
    expect(issues({ ...plan, snapshots: { schedule: { stop: ["queue"] } } })[0]?.path).toBe(
      "snapshots.schedule.stop.0",
    );
  });

  it("refuse a service that is turned off", async () => {
    const plan = await prodPlan();
    const services = plan.services.map((service: Loose) =>
      service.name === "mq" ? { ...service, enabled: false } : service,
    );
    expect(issues({ ...plan, services, deploy: { snapshotStop: ["mq"] } })).toEqual([
      {
        path: "deploy.snapshotStop.0",
        message:
          'can\'t name "mq": that service is turned off, so there is nothing to snapshot; remove it from deploy.snapshotStop',
      },
    ]);
    const scheduled = issues({ ...plan, services, snapshots: { schedule: { stop: ["mq"] } } });
    expect(scheduled.map((issue) => issue.path)).toEqual(["snapshots.schedule.stop.0"]);
  });

  it("refuse a stop on Portainer, which has no Docker socket, before each release and scheduled", async () => {
    const plan: Loose = await targetPlan("portainer");
    const mq = { ...plan.services[0], name: "mq", kind: "rabbitmq", options: {} };
    const services = [...plan.services, mq];
    const paths: [string, (stop: string[]) => Loose][] = [
      ["deploy.snapshotStop", (snapshotStop) => ({ deploy: { ...plan.deploy, snapshotStop } })],
      ["snapshots.schedule.stop", (stop) => ({ snapshots: { schedule: { stop } } })],
    ];
    for (const [path, stopping] of paths) {
      expect(issues({ ...plan, services, ...stopping(["mq"]) })).toEqual([
        {
          path,
          message: `must be empty on a Portainer target: stopping a service needs Docker on the host, which the stack has no access to; snapshot those services by hand with opscrew snapshot, and remove ${path}`,
        },
      ]);
      expect(DeployPlanSchema.safeParse({ ...plan, services, ...stopping([]) }).success).toBe(true);
    }
  });

  it("refuse the kinds a snapshot copies while they run", async () => {
    const plan = await prodPlan();
    const db = plan.services[0];
    const kinds: [string, Loose][] = [
      ["postgres", {}],
      ["mysql", {}],
      ["mariadb", {}],
      ["mongodb", {}],
      ["valkey", { mode: "cache" }],
      ["redis", { mode: "cache" }],
      ["dragonfly", { mode: "cache" }],
    ];
    for (const [kind, options] of kinds) {
      const services = [{ ...db, kind, options }];
      const found = issues({ ...plan, services, deploy: { snapshotStop: ["db"] } });
      expect(found, kind).toEqual([
        {
          path: "deploy.snapshotStop.0",
          message: `can't name "db": a snapshot copies ${kind} while it runs, so it is never stopped; remove it from deploy.snapshotStop`,
        },
      ]);
      const scheduled = issues({ ...plan, services, snapshots: { schedule: { stop: ["db"] } } });
      expect(scheduled.map((issue) => issue.path)).toEqual(["snapshots.schedule.stop.0"]);
    }
  });
});

describe("storage.volumes[].snapshot (#617)", () => {
  const volume = (snapshot?: string) => ({
    volumes: [{ name: "pgdata", dir: "pgdata", ...(snapshot === undefined ? {} : { snapshot }) }],
  });

  it("takes live, stopped and none on a server, and keeps the plan's shape without it", async () => {
    const plan = await prodPlan();
    for (const how of ["live", "stopped", "none"]) {
      expect(parse({ ...plan, storage: volume(how) }).storage?.volumes?.[0]?.snapshot).toBe(how);
    }
    expect(parse({ ...plan, storage: volume() }).storage?.volumes?.[0]).not.toHaveProperty(
      "snapshot",
    );
    expect(DeployPlanSchema.safeParse({ ...plan, storage: volume("dump") }).success).toBe(false);
  });

  it("refuses stopped on Portainer (standalone and Swarm), accepts it on Own Swarm, and allows none everywhere", async () => {
    const plan = await targetPlan("portainer");
    expect(issues({ ...plan, storage: volume("stopped") })).toEqual([
      {
        path: "storage.volumes.0.snapshot",
        message:
          'can\'t be "stopped" on a Portainer target: stopping the app for a copy needs Docker on the host, which the stack has no access to; use "live" (a copy while the app runs, from which a database in the folder may not open again), or "none" and back the folder up yourself, or choose a server target',
      },
    ]);
    expect(DeployPlanSchema.safeParse({ ...plan, storage: volume("none") }).success).toBe(true);
    const portainerSwarm = {
      ...plan,
      target: { ...(plan.target as Loose), swarm: true },
      storage: volume("stopped"),
    };
    expect(issues(portainerSwarm)).toEqual([
      {
        path: "storage.volumes.0.snapshot",
        message:
          'can\'t be "stopped" on a Portainer target: stopping the app for a copy needs Docker on the host, which the stack has no access to; use "live" (a copy while the app runs, from which a database in the folder may not open again), or "none" and back the folder up yourself, or choose a server target',
      },
    ]);

    const own = await targetPlan("own");
    const ownSwarm = {
      ...own,
      target: { ...(own.target as Loose), swarm: true },
      storage: volume("stopped"),
    };
    expect(DeployPlanSchema.safeParse(ownSwarm).success).toBe(true);
  });

  it("is there for storage.files too, with today's behaviour as the default of each target", async () => {
    const files = (snapshot?: string) => ({
      files: { dir: "data", ...(snapshot === undefined ? {} : { snapshot }) },
    });
    const server = await prodPlan();
    const own = await targetPlan("own");
    const ownSwarm = { ...own, target: { ...(own.target as Loose), swarm: true } };
    for (const plan of [server, own, ownSwarm]) {
      for (const how of ["live", "stopped", "none"]) {
        expect(storageFilesSnapshotOf(parse({ ...plan, storage: files(how) }))).toBe(how);
      }
      expect(DeployPlanSchema.safeParse({ ...plan, storage: files("dump") }).success).toBe(false);
      expect(parse({ ...plan, storage: files() }).storage?.files).toEqual({ dir: "data" });
    }
    expect(storageFilesSnapshotOf(parse({ ...server, storage: files() }))).toBe("live");
    // A Swarm has always stopped the app for this folder (FR-11310).
    expect(storageFilesSnapshotOf(parse({ ...ownSwarm, storage: files() }))).toBe("stopped");

    const portainer = await targetPlan("portainer");
    for (const target of [portainer.target, { ...(portainer.target as Loose), swarm: true }]) {
      const plan = { ...portainer, target };
      expect(issues({ ...plan, storage: files("stopped") })).toEqual([
        {
          path: "storage.files.snapshot",
          message: expect.stringContaining('can\'t be "stopped" on a Portainer target'),
        },
      ]);
      expect(DeployPlanSchema.safeParse({ ...plan, storage: files("none") }).success).toBe(true);
    }
  });

  it("lists the folders by how they are copied, with the field that says so", async () => {
    const plan = await prodPlan();
    const storage = {
      files: { dir: "data", snapshot: "stopped" },
      volumes: [
        { name: "pg-data", dir: "pg", snapshot: "stopped" },
        { name: "cache", dir: "cache", snapshot: "none" },
      ],
    };
    const parsed = parse({ ...plan, storage });
    expect(snapshotFolders(parsed, "stopped")).toEqual([
      { name: "files", part: "files", field: "storage.files.snapshot" },
      { name: "pg-data", part: "vol_pg_data", field: "storage.volumes[].snapshot" },
    ]);
    expect(snapshotFolders(parsed, "none").map(({ name }) => name)).toEqual(["cache"]);
    expect(snapshotFolders(parsed, "live")).toEqual([]);
  });

  it("leaves nothing to copy when the only folder is none", async () => {
    const plan = { ...(await prodPlan()), services: [] };
    const files = (snapshot: string) =>
      parse({ ...plan, storage: { files: { dir: "data", snapshot } } });
    expect(snapshotsOn(files("live"))).toBe(true);
    expect(snapshotsOn(files("none"))).toBe(false);
  });

  it("accepts deploy.snapshots and snapshots.* on Own Swarm and Portainer Swarm, while refusing stop-only snapshotStop and schedule.stop on Portainer Swarm (S5)", async () => {
    const portainer: Loose = await targetPlan("portainer");
    const mq = { ...portainer.services[0], name: "mq", kind: "rabbitmq", options: {} };
    const services = [...portainer.services, mq];
    const portainerSwarm: Loose = {
      ...portainer,
      target: { ...portainer.target, swarm: true },
      services,
    };
    expect(
      DeployPlanSchema.safeParse({
        ...portainerSwarm,
        deploy: { ...portainerSwarm.deploy, snapshots: true },
        snapshots: {
          schedule: { every: "daily", keep: 4 },
          offsite,
          drills: { schedule: "weekly" },
        },
      }).success,
    ).toBe(true);
    // Neither manual commands nor scheduled stacks stop services on Portainer Swarm (S5).
    expect(
      issues({
        ...portainerSwarm,
        deploy: { ...portainerSwarm.deploy, snapshotStop: ["mq"] },
      }),
    ).toEqual([
      {
        path: "deploy.snapshotStop",
        message:
          "must be empty on a Portainer Swarm target: neither the scheduled snapshot stack nor manual commands stop services on Portainer Swarm; use your own Docker Swarm over SSH or a standalone Portainer for stop-only snapshots, and remove deploy.snapshotStop",
      },
    ]);
    expect(
      issues({
        ...portainerSwarm,
        snapshots: { schedule: { every: "daily", stop: ["mq"] } },
      }),
    ).toEqual([
      {
        path: "snapshots.schedule.stop",
        message:
          "must be empty on a Portainer Swarm target: neither the scheduled snapshot stack nor manual commands stop services on Portainer Swarm; use your own Docker Swarm over SSH or a standalone Portainer for stop-only snapshots, and remove snapshots.schedule.stop",
      },
    ]);

    const own: Loose = await targetPlan("own");
    const ownSwarm: Loose = {
      ...own,
      target: { ...own.target, swarm: true },
      services: [
        ...own.services,
        { ...own.services[0], name: "mq", kind: "rabbitmq", options: {} },
      ],
    };
    expect(
      DeployPlanSchema.safeParse({
        ...ownSwarm,
        deploy: { ...ownSwarm.deploy, snapshots: true, snapshotStop: ["mq"] },
        snapshots: {
          schedule: { every: "daily", keep: 4, stop: ["mq"] },
          offsite,
          drills: { schedule: "weekly" },
        },
      }).success,
    ).toBe(true);
  });

  it("leaves a release without a snapshot when every folder is none and nothing else is copied", async () => {
    const plan = { ...(await prodPlan()), services: [] };
    expect(snapshotsOn(parse({ ...plan, storage: volume("none") }))).toBe(false);
    expect(snapshotsOn(parse({ ...plan, storage: volume("stopped") }))).toBe(true);
    expect(snapshotsOn(parse({ ...plan, storage: volume() }))).toBe(true);
  });
});

describe("deploy.healthTimeoutSeconds (#617)", () => {
  it("takes 60 to 900 seconds where OpsCrew waits for a container", async () => {
    const plan = await prodPlan();
    const with_ = (base: Loose, healthTimeoutSeconds: number) => ({
      ...base,
      deploy: { ...base.deploy, healthTimeoutSeconds },
    });
    expect(parse(with_(plan, 300)).deploy.healthTimeoutSeconds).toBe(300);
    expect(DeployPlanSchema.safeParse(with_(plan, 59)).success).toBe(false);
    expect(DeployPlanSchema.safeParse(with_(plan, 901)).success).toBe(false);
    const portainer = await targetPlan("portainer");
    expect(DeployPlanSchema.safeParse(with_(portainer, 900)).success).toBe(true);
  });

  it("is refused on a site target, which starts no container", async () => {
    const plan = await targetPlan("github-pages");
    expect(
      issues({ ...plan, deploy: { ...plan.deploy, healthTimeoutSeconds: 120 } }),
    ).toContainEqual({
      path: "deploy.healthTimeoutSeconds",
      message: expect.stringMatching(
        /^has no effect on .+, which has its own time for a new version to start; remove deploy\.healthTimeoutSeconds$/,
      ),
    });
  });
});

describe("deploy.releaseTimeoutMinutes (#664)", () => {
  const with_ = (base: Loose, releaseTimeoutMinutes: number, cicd: Loose = {}) => ({
    ...base,
    cicd: { ...base.cicd, ...cicd },
    deploy: { ...base.deploy, releaseTimeoutMinutes },
  });
  const refused = (plan: Loose) =>
    (DeployPlanSchema.safeParse(plan).error?.issues ?? [])
      .filter(({ path }) => path.join(".") === "deploy.releaseTimeoutMinutes")
      .map(({ message }) => message);

  it("takes 5 to 300 minutes on a server, and less where the Git host's jobs end sooner", async () => {
    const plan = await prodPlan();
    for (const good of [5, 61, 300]) {
      expect(parse(with_(plan, good)).deploy.releaseTimeoutMinutes).toBe(good);
    }
    for (const bad of [4, 301, 60.5]) {
      expect(DeployPlanSchema.safeParse(with_(plan, bad)).success).toBe(false);
    }
    expect(parse(plan).deploy).not.toHaveProperty("releaseTimeoutMinutes");
    const gitlab = { provider: "gitlab-ci", registry: "gitlab-registry", workflowPath: undefined };
    expect(refused(with_(plan, 120, gitlab))).toEqual([]);
    expect(refused(with_(plan, 121, gitlab))).toEqual([
      "can be at most 120 with GitLab CI, whose jobs end after 3 hours; lower it, and run a longer migration in steps",
    ]);
  });

  it("counts LinuxGSM's install, which runs in the same deploy job", async () => {
    const base = await prodPlan();
    const { port: _port, healthPath: _path, maxBodyMb: _body, ...app } = base.app;
    const gitlab = { provider: "gitlab-ci", registry: "gitlab-registry", workflowPath: undefined };
    /** What is said of the two limits, of a game with a release command unless `more` has none. */
    const both = (installSeconds: number, minutes: number | undefined, cicd: Loose, more = {}) =>
      (
        DeployPlanSchema.safeParse({
          ...base,
          app: {
            ...app,
            releaseCommand: "node migrate.js",
            healthCheck: { kind: "linuxgsm", installSeconds },
            ...more,
          },
          cicd: { ...base.cicd, ...cicd },
          deploy: {
            ...base.deploy,
            ...(minutes === undefined ? {} : { releaseTimeoutMinutes: minutes }),
          },
        }).error?.issues ?? []
      )
        .filter(({ message }) => message.includes("one deploy job"))
        .map(({ path, message }) => `${path.join(".")} ${message}`);
    // 120 and 30 for the rest leave 30 for the install.
    expect(both(1800, 120, gitlab)).toEqual([]);
    expect(both(7200, 120, gitlab)).toEqual([
      "deploy.releaseTimeoutMinutes doesn't fit in one deploy job of GitLab CI, which ends after 3 hours: the release command may take 120 minutes, LinuxGSM's install 120 and the rest of the deploy 30, 270 in all; lower deploy.releaseTimeoutMinutes or app.healthCheck.installSeconds by 90 minutes together",
    ]);
    // Every plan that was valid before installSeconds went above 5400 still is.
    expect(both(5400, undefined, gitlab)).toEqual([]);
    expect(both(7200, undefined, gitlab)).toEqual([
      expect.stringMatching(/^app\.healthCheck\.installSeconds .*\(60 unless you set it\)/),
    ]);
    expect(both(7200, undefined, gitlab, { releaseCommand: undefined })).toEqual([]);
    // GitHub's jobs last 6 hours.
    expect(both(7200, 210, {})).toEqual([]);
    expect(both(7200, 211, {})).toHaveLength(1);
  });

  it("takes at most 120 in a Portainer, which deploys nothing else meanwhile", async () => {
    const plan = await targetPlan("portainer");
    expect(refused(with_(plan, 120))).toEqual([]);
    expect(refused(with_(plan, 121))).toEqual([
      expect.stringContaining("at most 120 in your Portainer, which deploys nothing else"),
    ]);
  });

  it("is refused where OpsCrew runs no release command", async () => {
    expect(refused(with_(await targetPlan("github-pages"), 90))).toEqual([
      expect.stringMatching(/^has no effect on .+, which runs no release command; remove /),
    ]);
  });

  it("names a cloud's own limit, which can't be changed", () => {
    expect(
      mostReleaseMinutes({ target: { provider: "aws" }, cicd: { provider: "github-actions" } }),
    ).toBe(undefined);
  });
});

describe("snapshots.schedule", () => {
  it("is off when absent, and the plan keeps its shape", async () => {
    const parsed = parse(await prodPlan());
    expect(parsed).not.toHaveProperty("snapshots");
    expect(parsed.deploy).not.toHaveProperty("snapshotStop");
    expect(snapshotScheduleOf(parsed)).toBeUndefined();
    expect(snapshotOffsiteOf(parsed)).toBeUndefined();
  });

  it("is weekly, keeps 4 and stops nothing by default, without writing the defaults", async () => {
    const parsed = parse({ ...(await prodPlan()), snapshots: { schedule: {} } });
    expect(parsed.snapshots).toEqual({ schedule: {} });
    expect(snapshotScheduleOf(parsed)).toEqual({ every: "weekly", keep: 4, stop: [] });
  });

  it("takes daily, weekly and 1h to 168h, and keeps 1 to 30", async () => {
    const plan = await prodPlan();
    for (const every of ["daily", "weekly", "1h", "9h", "12h", "99h", "100h", "159h", "168h"]) {
      const parsed = parse({ ...plan, snapshots: { schedule: { every, keep: 30 } } });
      expect(snapshotScheduleOf(parsed), every).toEqual({ every, keep: 30, stop: [] });
    }
    for (const every of ["0h", "169h", "200h", "01h", "h", "12", "monthly", "1.5h"]) {
      const found = issues({ ...plan, snapshots: { schedule: { every } } });
      expect(
        found.map((issue) => issue.path),
        every,
      ).toEqual(["snapshots.schedule.every"]);
    }
    for (const keep of [0, 31, 2.5]) {
      const found = issues({ ...plan, snapshots: { schedule: { keep } } });
      expect(
        found.map((issue) => issue.path),
        `${keep}`,
      ).toEqual(["snapshots.schedule.keep"]);
    }
    expect(parse({ ...plan, snapshots: { schedule: { keep: 1 } } }).snapshots?.schedule).toEqual({
      keep: 1,
    });
  });

  it("is taken on a cloud server, the user's own server and Portainer", async () => {
    for (const kind of ["hetzner", "digitalocean", "own", "portainer"]) {
      const plan = await targetPlan(kind);
      const parsed = DeployPlanSchema.safeParse({ ...plan, snapshots: { schedule: {} } });
      expect(parsed.error?.issues, kind).toBeUndefined();
    }
  });

  it("is refused on this computer", async () => {
    const plan = await targetPlan("localhost");
    expect(issues({ ...plan, snapshots: { schedule: {} } })).toEqual([
      {
        path: "snapshots.schedule",
        message:
          "is refused with the localhost target: this computer isn't always on to take them; take one when you need it with opscrew snapshot, and remove snapshots.schedule",
      },
    ]);
    // Snapshots stay beside the data on this computer: no bucket off it either.
    expect(issues({ ...plan, snapshots: { offsite } })).toEqual([
      {
        path: "snapshots.offsite",
        message:
          "is refused with the localhost target: its snapshots stay on this computer, beside the data; copy the snapshots folder yourself if you need a copy elsewhere, and remove snapshots.offsite",
      },
    ]);
  });
});

describe("snapshots.offsite", () => {
  it("keeps copies 90 days by default, without writing it", async () => {
    const parsed = parse({ ...(await prodPlan()), snapshots: { offsite } });
    expect(parsed.snapshots).toEqual({ offsite });
    expect(snapshotOffsiteOf(parsed)).toEqual({ ...offsite, region: "auto", days: 90 });
  });

  it("takes R2, Hetzner and DigitalOcean, 1 to 3650 days and 013's bucket names", async () => {
    const plan = await prodPlan();
    for (const provider of ["r2", "hetzner", "digitalocean"]) {
      for (const days of [1, 3650]) {
        const region = provider === "r2" ? undefined : "fsn1";
        const value = { ...offsite, provider, days, ...(region === undefined ? {} : { region }) };
        const parsed = parse({ ...plan, snapshots: { offsite: value } });
        expect(snapshotOffsiteOf(parsed)).toEqual({ ...value, region: region ?? "auto" });
      }
    }
    const refused: [Loose, string][] = [
      [{ ...offsite, provider: "garage" }, "snapshots.offsite.provider"],
      [{ bucket: "shop-prod-backups" }, "snapshots.offsite.provider"],
      [{ ...offsite, endpoint: "https://s3.example.com" }, "snapshots.offsite"],
      [{ ...offsite, bucket: "Shop_Backups" }, "snapshots.offsite.bucket"],
      [{ ...offsite, bucket: "ab" }, "snapshots.offsite.bucket"],
      [{ ...offsite, days: 0 }, "snapshots.offsite.days"],
      [{ ...offsite, days: 3651 }, "snapshots.offsite.days"],
      [{ provider: "r2" }, "snapshots.offsite.bucket"],
      [{ ...offsite, provider: "hetzner" }, "snapshots.offsite.region"],
      [{ ...offsite, provider: "digitalocean" }, "snapshots.offsite.region"],
      [{ ...offsite, region: "" }, "snapshots.offsite.region"],
    ];
    for (const [value, path] of refused) {
      const found = issues({ ...plan, snapshots: { offsite: value } });
      expect(
        found.map((issue) => issue.path),
        JSON.stringify(value),
      ).toEqual([path]);
    }
  });

  it("names the bucket OpsCrew plans in the backups root only for R2, Hetzner and DigitalOcean", async () => {
    const plan = await prodPlan();
    const r2 = parse({ ...plan, snapshots: { offsite } });
    expect(backupsBucketOf(r2)).toEqual({ ...offsite, region: "auto", days: 90 });
    const own = parse({ ...plan, snapshots: { offsite: S3 } });
    expect(backupsBucketOf(own)).toBeUndefined();
    expect(backupsBucketOf(parse({ ...plan, snapshots: { offsite: SFTP } }))).toBeUndefined();
    expect(backupsBucketOf(parse(plan))).toBeUndefined();
  });
});

const S3 = {
  provider: "s3",
  endpoint: "https://s3.eu-central-1.wasabisys.com",
  bucket: "shop-backups",
};
const SFTP = {
  provider: "sftp",
  host: "backup.example.com",
  user: "shop-backups",
  path: "/backups",
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
};

describe("snapshots.offsite on the user's own S3-compatible bucket", () => {
  it("takes its endpoint and bucket, with us-east-1 and 90 days by default, without writing them", async () => {
    const parsed = parse({ ...(await prodPlan()), snapshots: { offsite: S3 } });
    expect(parsed.snapshots).toEqual({ offsite: S3 });
    expect(snapshotOffsiteOf(parsed)).toEqual({ ...S3, region: "us-east-1", days: 90 });
    const given = { ...S3, endpoint: "https://minio.example.com:9000/", region: "eu-west-2" };
    const kept = parse({ ...(await prodPlan()), snapshots: { offsite: { ...given, days: 7 } } });
    expect(snapshotOffsiteOf(kept)).toEqual({ ...given, days: 7 });
  });

  it("takes S3's bucket names, dots included", async () => {
    const plan = await prodPlan();
    for (const bucket of ["abc", "shop.backups-2026", `a${"b".repeat(61)}c`]) {
      expect(
        parse({ ...plan, snapshots: { offsite: { ...S3, bucket } } }).snapshots,
        bucket,
      ).toEqual({ offsite: { ...S3, bucket } });
    }
  });

  it("refuses an http endpoint, one with a path or a login, a missing field and another provider's fields", async () => {
    const plan = await prodPlan();
    const refused: [Loose, string][] = [
      [{ ...S3, endpoint: "http://s3.example.com" }, "snapshots.offsite.endpoint"],
      [{ ...S3, endpoint: "https://s3.example.com/shop" }, "snapshots.offsite.endpoint"],
      [{ ...S3, endpoint: "https://user:pass@s3.example.com" }, "snapshots.offsite.endpoint"],
      [{ ...S3, endpoint: "s3.example.com" }, "snapshots.offsite.endpoint"],
      [{ provider: "s3", bucket: "shop-backups" }, "snapshots.offsite.endpoint"],
      [{ provider: "s3", endpoint: S3.endpoint }, "snapshots.offsite.bucket"],
      [{ ...S3, bucket: "Shop_Backups" }, "snapshots.offsite.bucket"],
      [{ ...S3, bucket: "-shop" }, "snapshots.offsite.bucket"],
      [{ ...S3, region: "eu west" }, "snapshots.offsite.region"],
      [{ ...S3, days: 0 }, "snapshots.offsite.days"],
      [{ ...S3, host: "backup.example.com" }, "snapshots.offsite"],
    ];
    for (const [value, path] of refused) {
      const found = issues({ ...plan, snapshots: { offsite: value } });
      expect(
        found.map((issue) => issue.path),
        JSON.stringify(value),
      ).toEqual([path]);
    }
    expect(
      issues({ ...plan, snapshots: { offsite: { ...S3, endpoint: "http://s3.example.com" } } })[0]
        ?.message,
    ).toBe(
      "must be an https:// address with no path, such as https://s3.eu-central-1.wasabisys.com",
    );
  });
});

describe("snapshots.offsite on the user's own machine over SFTP", () => {
  it("takes its host, user, folder and host key, with port 22 and 90 days by default, without writing them", async () => {
    const parsed = parse({ ...(await prodPlan()), snapshots: { offsite: SFTP } });
    expect(parsed.snapshots).toEqual({ offsite: SFTP });
    expect(snapshotOffsiteOf(parsed)).toEqual({ ...SFTP, port: 22, days: 90 });
    const given = { ...SFTP, host: "203.0.113.7", port: 23, path: "/", days: 30 };
    const kept = parse({ ...(await prodPlan()), snapshots: { offsite: given } });
    expect(snapshotOffsiteOf(kept)).toEqual(given);
  });

  it("takes the host key types ssh-keyscan reads", async () => {
    const plan = await prodPlan();
    for (const type of ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp521", "ssh-rsa"]) {
      const hostKey = `${type} AAAAB3NzaC1yc2EAAAADAQABAAABAQ==`;
      expect(
        DeployPlanSchema.safeParse({ ...plan, snapshots: { offsite: { ...SFTP, hostKey } } })
          .success,
        type,
      ).toBe(true);
    }
  });

  it("refuses a relative folder, one with . or .., a fingerprint for the key and another provider's fields", async () => {
    const plan = await prodPlan();
    const refused: [Loose, string][] = [
      [{ ...SFTP, path: "backups" }, "snapshots.offsite.path"],
      [{ ...SFTP, path: "~/backups" }, "snapshots.offsite.path"],
      [{ ...SFTP, path: "/backups/../etc" }, "snapshots.offsite.path"],
      [{ ...SFTP, path: "/backups/./shop" }, "snapshots.offsite.path"],
      [{ ...SFTP, path: "/backups/" }, "snapshots.offsite.path"],
      [{ ...SFTP, path: "/my backups" }, "snapshots.offsite.path"],
      [{ ...SFTP, host: "backup.example.com; rm -rf /" }, "snapshots.offsite.host"],
      [{ ...SFTP, host: "-oProxyCommand=x" }, "snapshots.offsite.host"],
      [{ ...SFTP, user: "-shop" }, "snapshots.offsite.user"],
      [{ ...SFTP, user: "shop backups" }, "snapshots.offsite.user"],
      [{ ...SFTP, port: 0 }, "snapshots.offsite.port"],
      [{ ...SFTP, port: 65536 }, "snapshots.offsite.port"],
      [
        { ...SFTP, hostKey: "SHA256:B8/U+nAjyhpmJINWrx+HI5/3+Hg8el/yoDL9IPskP5c" },
        "snapshots.offsite.hostKey",
      ],
      [{ ...SFTP, hostKey: "ssh-dss AAAAB3NzaC1kc3M=" }, "snapshots.offsite.hostKey"],
      [
        { provider: "sftp", host: SFTP.host, user: SFTP.user, path: SFTP.path },
        "snapshots.offsite.hostKey",
      ],
      [{ ...SFTP, bucket: "shop-backups" }, "snapshots.offsite"],
    ];
    for (const [value, path] of refused) {
      const found = issues({ ...plan, snapshots: { offsite: value } });
      expect(
        found.map((issue) => issue.path),
        JSON.stringify(value),
      ).toEqual([path]);
    }
    const relative = issues({ ...plan, snapshots: { offsite: { ...SFTP, path: "backups" } } });
    expect(relative[0]?.message).toBe(
      "must be an absolute folder such as /backups, of letters, digits, dots, hyphens and underscores, without a trailing slash or . and .. parts",
    );
  });

  it("is refused on this computer, as the other copies are", async () => {
    const plan = await targetPlan("localhost");
    for (const value of [S3, SFTP]) {
      expect(issues({ ...plan, snapshots: { offsite: value } }).map((i) => i.path)).toEqual([
        "snapshots.offsite",
      ]);
    }
  });
});

describe("snapshots where there is nothing to keep", () => {
  it("is refused on site targets", async () => {
    for (const kind of ["cloudflare-workers", "github-pages"]) {
      const plan = await targetPlan(kind);
      const found = issues({ ...plan, snapshots: { schedule: {}, offsite } });
      expect(found, kind).toEqual([
        {
          path: "snapshots.schedule",
          message: "is refused on a site target, which keeps no data; remove snapshots.schedule",
        },
        {
          path: "snapshots.offsite",
          message: "is refused on a site target, which keeps no data; remove snapshots.offsite",
        },
      ]);
    }
  });

  it("is refused in a preview environment", async () => {
    const plan: Loose = previewPlanOf(parse(await prodPlan()));
    const found = issues({ ...plan, snapshots: { schedule: {}, offsite } });
    expect(found.map((issue) => issue.path)).toEqual(["snapshots.schedule", "snapshots.offsite"]);
    expect(found[0]?.message).toBe(
      "is refused on a preview environment, whose previews come and go; remove snapshots.schedule",
    );
  });
});

describe("snapshots.drills", () => {
  /** `plan` on a hosting account of `panel`, its hostname `app.example.com`, with no services. */
  const onHosting = (plan: Loose, panel: string): Loose => ({
    ...plan,
    target: { provider: "hosting", panel, app: "php", webRoot: "public" },
    services: [],
    externalServices: [],
    dns: { provider: "none", domain: "app.example.com", proxied: false, www: false },
    security: { ...plan.security, httpAllowedFrom: "any" },
  });

  it("turns drills on when present, by hand only or on a weekly or daily schedule beside the snapshots'", async () => {
    const plan = await prodPlan();
    expect(parse(plan)).not.toHaveProperty("snapshots");
    expect(parse({ ...plan, snapshots: { drills: {} } }).snapshots).toEqual({ drills: {} });
    for (const schedule of ["weekly", "daily"]) {
      const value = { schedule: {}, drills: { schedule } };
      expect(parse({ ...plan, snapshots: value }).snapshots, schedule).toEqual(value);
    }
    for (const kind of ["hetzner", "digitalocean", "own", "portainer", "localhost"]) {
      const parsed = DeployPlanSchema.safeParse({
        ...(await targetPlan(kind)),
        snapshots: { drills: {} },
      });
      expect(parsed.error?.issues, kind).toBeUndefined();
    }
    for (const panel of ["cpanel", "plesk", "directadmin"]) {
      const parsed = DeployPlanSchema.safeParse({
        ...onHosting(plan, panel),
        snapshots: { drills: {} },
      });
      expect(parsed.error?.issues, panel).toBeUndefined();
    }
  });

  it("is strict: only weekly or daily, and no other field", async () => {
    const plan = await prodPlan();
    for (const drills of [{ schedule: "12h" }, { schedule: "hourly" }, { every: "weekly" }, true]) {
      const found = issues({ ...plan, snapshots: { schedule: {}, drills } });
      expect(found.length, JSON.stringify(drills)).toBe(1);
      expect(found[0]?.path, JSON.stringify(drills)).toMatch(/^snapshots\.drills/);
    }
  });

  it("needs the snapshot schedule for a drill schedule, and has none on this computer", async () => {
    expect(
      issues({ ...(await prodPlan()), snapshots: { drills: { schedule: "weekly" } } }),
    ).toEqual([
      {
        path: "snapshots.drills.schedule",
        message:
          "needs snapshots.schedule: a scheduled drill proves the latest scheduled snapshot, three hours after it is taken; turn the snapshot schedule on with opscrew snapshot schedule on, or remove snapshots.drills.schedule",
      },
    ]);
    const local = await targetPlan("localhost");
    expect(issues({ ...local, snapshots: { drills: { schedule: "daily" } } })).toEqual([
      {
        path: "snapshots.drills.schedule",
        message:
          "is refused with the localhost target: this computer isn't always on to run them; run a drill when you need one with opscrew restore --drill, and remove snapshots.drills.schedule",
      },
    ]);
  });

  it("schedules drills on a panel's account without the snapshot schedule, which it has none of", async () => {
    for (const panel of ["cpanel", "plesk", "directadmin"]) {
      for (const schedule of ["weekly", "daily"]) {
        const parsed = DeployPlanSchema.safeParse({
          ...onHosting(await prodPlan(), panel),
          snapshots: { drills: { schedule } },
        });
        expect(parsed.error?.issues, `${panel} ${schedule}`).toBeUndefined();
        expect(parsed.data?.snapshots).toEqual({ drills: { schedule } });
      }
    }
    // Elsewhere it still needs the snapshot schedule (above); an SFTP host refuses drills at all.
    const sftp = onHosting(await prodPlan(), "sftp");
    expect(issues({ ...sftp, snapshots: { drills: { schedule: "weekly" } } })).toEqual([
      {
        path: "snapshots.drills",
        message:
          "is refused on an SFTP host, which keeps no snapshots: no agent of OpsCrew's runs there to take them; remove snapshots.drills",
      },
    ]);
  });

  it("is refused where there are no snapshots: site targets, preview environments, SFTP hosts", async () => {
    for (const kind of ["cloudflare-workers", "github-pages"]) {
      const found = issues({ ...(await targetPlan(kind)), snapshots: { drills: {} } });
      expect(found, kind).toEqual([
        {
          path: "snapshots.drills",
          message: "is refused on a site target, which keeps no data; remove snapshots.drills",
        },
      ]);
    }
    const preview: Loose = previewPlanOf(parse(await prodPlan()));
    expect(issues({ ...preview, snapshots: { drills: {} } })).toEqual([
      {
        path: "snapshots.drills",
        message:
          "is refused on a preview environment, whose previews come and go; remove snapshots.drills",
      },
    ]);
    const sftp = onHosting(await prodPlan(), "sftp");
    expect(issues({ ...sftp, snapshots: { drills: {} } })).toEqual([
      {
        path: "snapshots.drills",
        message:
          "is refused on an SFTP host, which keeps no snapshots: no agent of OpsCrew's runs there to take them; remove snapshots.drills",
      },
    ]);
  });

  it("refuses deploy.snapshotStop and storage.volumes[].snapshot: 'stopped' on Portainer Swarm while allowing them on Own Swarm (S5)", async () => {
    const basePortainer = await targetPlan("portainer");
    const mq = {
      name: "mq",
      kind: "rabbitmq" as const,
      version: "4",
      memoryMb: 256,
      enabled: true,
      reason: "Queue",
      licence: "MPL-2.0",
      options: {},
    };
    const portainerSwarm = {
      ...basePortainer,
      target: { ...(basePortainer.target as Loose), swarm: true },
      services: [...(basePortainer.services as Loose[]), mq],
    };
    const stopIssues = issues({
      ...portainerSwarm,
      deploy: { ...(basePortainer.deploy as Loose), snapshotStop: ["mq"] },
    });
    expect(stopIssues.some((i) => i.path === "deploy.snapshotStop")).toBe(true);

    const volIssues = issues({
      ...portainerSwarm,
      storage: { volumes: [{ name: "media", dir: "media", snapshot: "stopped" }] },
    });
    expect(volIssues.some((i) => i.path === "storage.volumes.0.snapshot")).toBe(true);

    // Own Swarm DOES support both deploy.snapshotStop and stopped volumes.
    const baseOwn = await targetPlan("own");
    const ownSwarm = {
      ...baseOwn,
      target: { ...(baseOwn.target as Loose), swarm: true },
      services: [...(baseOwn.services as Loose[]), mq],
      deploy: { ...(baseOwn.deploy as Loose), snapshotStop: ["mq"] },
      storage: { volumes: [{ name: "media", dir: "media", snapshot: "stopped" }] },
    };
    expect(DeployPlanSchema.safeParse(ownSwarm).error?.issues ?? []).toEqual([]);
  });
});
