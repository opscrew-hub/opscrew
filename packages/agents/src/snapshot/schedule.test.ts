import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { snapshotScheduleTag } from "@opscrew/connector-ssh-host";
import { switchCommands } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { localPlan } from "../localhost/__fixtures__/computer";
import { createTestPhaseDeps, testPlan } from "../testing";
import { portainerPlan } from "../testing/portainer";
import { previewTestPlan } from "../testing/previews";
import { sitePlan } from "../testing/serverless";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { stagingPlan } from "./__fixtures__/world";
import {
  snapshotDrillScheduleOff,
  snapshotDrillScheduleOn,
  snapshotScheduleOff,
  snapshotScheduleOn,
} from "./schedule";

/** `shop` in staging on a Hetzner server with PostgreSQL `db` and the stop-only Kafka `events`. */
function serverPlan(fields?: Record<string, unknown>): DeployPlan {
  return stagingPlan(
    [
      { kind: "postgres", name: "db" },
      { kind: "kafka", name: "events" },
    ],
    fields === undefined ? {} : { fields },
  );
}

/** Phase deps of staging with `plan` written, and the plan file's text before any command. */
async function world(plan: DeployPlan) {
  const deps = await createTestPhaseDeps({ environment: plan.environment?.name ?? "prod" });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const before = await readFile(deps.paths.files.plan, "utf8");
  const onDisk = () => readFile(deps.paths.files.plan, "utf8");
  return { deps, before, onDisk };
}

describe("opscrew snapshot schedule on", () => {
  it("writes the defaults, says what changed and what is left out, and to provision", async () => {
    const { deps } = await world(serverPlan());
    const change = await snapshotScheduleOn(deps);

    expect(change.changed).toBe(true);
    expect(change.plan.snapshots).toEqual({ schedule: { every: "weekly", keep: 4 } });
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({
      schedule: { every: "weekly", keep: 4 },
    });
    expect(change.lines).toEqual([
      "Scheduled snapshots of staging's data (snapshots.schedule in opscrew/environments/staging/plan.yaml): off → weekly, the last 4 kept.",
      "events is left out: it must stop for its copy. `opscrew snapshot schedule on --stop events` copies it on the schedule too, stopped alone meanwhile.",
      "Each stays on the machine that holds the data, as the snapshots by hand do.",
      "Run `opscrew provision` to put the schedule on the server.",
    ]);
  });

  it("takes --every, --keep and --stop over the plan's values, and keeps those not given", async () => {
    const { deps } = await world(serverPlan());
    await snapshotScheduleOn(deps, { every: "12h", stop: ["events"] });
    const change = await snapshotScheduleOn(deps, { keep: 7 });

    expect(change.plan.snapshots?.schedule).toEqual({ every: "12h", keep: 7, stop: ["events"] });
    expect(change.lines[0]).toBe(
      "Scheduled snapshots of staging's data (snapshots.schedule in opscrew/environments/staging/plan.yaml): every 12 hours, the last 4 kept, events stopped for its copy → every 12 hours, the last 7 kept, events stopped for its copy.",
    );
    expect(change.lines.join("\n")).not.toContain("left out");
  });

  it("writes nothing when the plan already says so", async () => {
    const { deps, before, onDisk } = await world(
      serverPlan({ snapshots: { schedule: { every: "weekly", keep: 4 } } }),
    );
    const change = await snapshotScheduleOn(deps);

    expect(change.changed).toBe(false);
    expect(change.lines).toEqual([
      "Scheduled snapshots of staging's data are already weekly, the last 4 kept. Nothing was changed.",
    ]);
    expect(await onDisk()).toBe(before);
  });

  it("refuses a value the plan refuses, naming it, and writes nothing", async () => {
    const { deps, before, onDisk } = await world(serverPlan());
    await expect(snapshotScheduleOn(deps, { every: "200h" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(
        'OpsCrew cannot take scheduled snapshots: snapshots.schedule.every must be "daily", "weekly" or a number of hours from 1 to 168',
      ),
    });
    await expect(snapshotScheduleOn(deps, { stop: ["db"] })).rejects.toMatchObject({
      message: expect.stringContaining("a snapshot copies postgres while it runs"),
    });
    await expect(snapshotScheduleOn(deps, { keep: 31 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await onDisk()).toBe(before);
  });

  it("refuses --stop in Portainer (D3), and says what the schedule leaves out there", async () => {
    const plan = stagingPlan(
      [
        { kind: "postgres", name: "db" },
        { kind: "kafka", name: "events" },
      ],
      { base: portainerPlan({ deployed: true }) },
    );
    const { deps, before, onDisk } = await world(plan);
    await expect(snapshotScheduleOn(deps, { stop: ["events"] })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(
        "In Portainer a scheduled snapshot can't stop a service: stopping one needs Docker on the host",
      ),
    });
    expect(await onDisk()).toBe(before);

    const change = await snapshotScheduleOn(deps, { every: "daily" });
    expect(change.lines.slice(1)).toEqual([
      "events is left out: in Portainer the scheduled snapshots copy only the services copied while they run, because stopping one needs Docker on the host, which the stack has no access to. Take a snapshot with it by hand with `opscrew snapshot`.",
      "Each stays on the machine that holds the data, as the snapshots by hand do.",
      "Run `opscrew provision` to put the schedule on the app's stack in your Portainer.",
    ]);
  });

  it("names what neither the schedule nor its drills cover on a Swarm in Portainer", async () => {
    const base = stagingPlan(
      [
        { kind: "postgres", name: "db" },
        { kind: "dragonfly", name: "cache" },
        { kind: "kafka", name: "events" },
      ],
      { base: portainerPlan({ deployed: true }) },
    );
    const plan = DeployPlanSchema.parse({ ...base, target: { ...base.target, swarm: true } });
    const { deps } = await world(plan);
    const change = await snapshotScheduleOn(deps);
    expect(change.lines[1]).toBe(
      "events is left out: in Portainer the scheduled snapshots copy only the services copied while they run, because stopping one needs Docker on the host, which the stack has no access to. Back it up yourself: `opscrew snapshot` can't take a snapshot by hand on a Docker Swarm in Portainer either.",
    );
    const drills = await snapshotDrillScheduleOn(deps);
    expect(drills.lines).toContain("The scheduled restore drills test databases only, not cache.");
  });

  it("refuses a schedule that would copy nothing on a Swarm in Portainer", async () => {
    const base = stagingPlan([{ kind: "meilisearch", name: "search" }], {
      base: portainerPlan({ deployed: true }),
    });
    const plan = DeployPlanSchema.parse({ ...base, target: { ...base.target, swarm: true } });
    const { deps, before, onDisk } = await world(plan);
    await expect(snapshotScheduleOn(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/so they would copy nothing\. Nothing was changed\.$/),
    });
    expect(await onDisk()).toBe(before);
  });

  it("refuses this computer, a preview environment, a site and an environment without data", async () => {
    const local = await world(localPlan({ environment: "staging" }));
    await expect(snapshotScheduleOn(local.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "OpsCrew does not take scheduled snapshots on this computer: it isn't always on to take them. Nothing was changed.",
    });
    expect(await local.onDisk()).toBe(local.before);

    const preview = await world(previewTestPlan());
    await expect(snapshotScheduleOn(preview.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("a preview environment"),
    });

    const site = await world(sitePlan());
    await expect(snapshotScheduleOn(site.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("nothing to snapshot"),
    });

    const empty = await world(testPlan({ postgres: false }));
    await expect(snapshotScheduleOn(empty.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("no service that keeps data and no SQLite volume"),
    });
  });
});

describe("opscrew snapshot schedule off", () => {
  it("removes the schedule, says the snapshots stay, and to provision", async () => {
    const { deps } = await world(
      serverPlan({ snapshots: { schedule: { every: "daily", keep: 2 } } }),
    );
    const change = await snapshotScheduleOff(deps);

    expect(change.changed).toBe(true);
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toBeUndefined();
    expect(change.lines).toEqual([
      "Scheduled snapshots of staging's data (snapshots.schedule in opscrew/environments/staging/plan.yaml): daily, the last 2 kept → off.",
      "The scheduled snapshots already taken stay until you delete them with `opscrew snapshot delete <id>`; `opscrew snapshot list` lists them.",
      "Run `opscrew provision` to take the schedule off the server.",
    ]);
  });

  it("takes the drill schedule off with it, saying so, and keeps drills by hand", async () => {
    const { deps } = await world(
      serverPlan({
        snapshots: { schedule: { every: "daily", keep: 2 }, drills: { schedule: "weekly" } },
      }),
    );
    const change = await snapshotScheduleOff(deps);

    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({ drills: {} });
    expect(change.lines).toEqual([
      "Scheduled snapshots of staging's data (snapshots.schedule in opscrew/environments/staging/plan.yaml): daily, the last 2 kept → off.",
      "The scheduled restore drills (snapshots.drills.schedule) go too: each one proves the latest scheduled snapshot. Restore drills by hand stay: `opscrew restore --drill` runs one.",
      "The scheduled snapshots already taken stay until you delete them with `opscrew snapshot delete <id>`; `opscrew snapshot list` lists them.",
      "Run `opscrew provision` to take the schedule off the server.",
    ]);
  });

  it("keeps the off-server copy, and says when the schedule is already off", async () => {
    const offsite = { provider: "hetzner", bucket: "shop-staging-backups", region: "nbg1" };
    const { deps, before, onDisk } = await world(serverPlan({ snapshots: { offsite } }));
    const change = await snapshotScheduleOff(deps);

    expect(change).toMatchObject({
      changed: false,
      lines: ["Scheduled snapshots of staging's data are already off. Nothing was changed."],
    });
    expect(await onDisk()).toBe(before);
  });
});

describe("opscrew snapshot drill schedule on|off", () => {
  const SCHEDULE = { every: "weekly", keep: 4 };

  it("writes weekly by default, says what each drill does and to provision", async () => {
    const { deps } = await world(serverPlan({ snapshots: { schedule: SCHEDULE } }));
    const change = await snapshotDrillScheduleOn(deps);

    expect(change.changed).toBe(true);
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({
      schedule: SCHEDULE,
      drills: { schedule: "weekly" },
    });
    expect(change.lines).toEqual([
      "Scheduled restore drills of staging (snapshots.drills.schedule in opscrew/environments/staging/plan.yaml): off → weekly, three hours after the scheduled snapshot.",
      "Each one restores the latest scheduled snapshot into a throwaway copy with no internet and none of the production .env's values, checks it and removes it. A deploy or a snapshot running, or too little disk or memory, skips it.",
      "Run `opscrew provision` to put the schedule on the server.",
    ]);
  });

  it("takes --every daily, says when the plan already says so, and says where in Portainer", async () => {
    const { deps, onDisk } = await world(
      serverPlan({ snapshots: { schedule: SCHEDULE, drills: { schedule: "weekly" } } }),
    );
    const daily = await snapshotDrillScheduleOn(deps, { every: "daily" });
    expect(daily.plan.snapshots?.drills).toEqual({ schedule: "daily" });
    expect(daily.lines[0]).toContain(": weekly → daily, three hours after");
    const before = await onDisk();
    const again = await snapshotDrillScheduleOn(deps, { every: "daily" });
    expect(again).toMatchObject({
      changed: false,
      lines: ["Scheduled restore drills of staging are already daily. Nothing was changed."],
    });
    expect(await onDisk()).toBe(before);

    const portainer = await world(
      stagingPlan([{ kind: "postgres", name: "db" }], {
        base: portainerPlan({ deployed: true }),
        fields: { snapshots: { schedule: SCHEDULE } },
      }),
    );
    const stack = await snapshotDrillScheduleOn(portainer.deps);
    expect(stack.lines.at(-1)).toBe(
      "Run `opscrew provision` to put the schedule on the app's stack in your Portainer.",
    );
  });

  it("needs the snapshot schedule: says so, offers both, and writes nothing", async () => {
    const { deps, before, onDisk } = await world(serverPlan());
    await expect(snapshotDrillScheduleOn(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "A scheduled restore drill proves the latest scheduled snapshot, and staging takes none on a schedule, so OpsCrew did not schedule drills. Nothing was changed.",
      hint: "Turn both on: `opscrew snapshot schedule on`, then `opscrew snapshot drill schedule on`.",
    });
    expect(await onDisk()).toBe(before);
  });

  it("refuses this computer and a preview environment", async () => {
    const local = await world(localPlan({ environment: "staging" }));
    await expect(snapshotDrillScheduleOn(local.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "OpsCrew does not run scheduled restore drills on this computer: it isn't always on to run them. Nothing was changed.",
      hint: "Run one when you need it with `opscrew restore --drill`.",
    });
    expect(await local.onDisk()).toBe(local.before);

    const preview = await world(previewTestPlan());
    await expect(snapshotDrillScheduleOn(preview.deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("a preview environment"),
    });
  });

  it("turns the schedule off, keeping drills by hand, and says when it is already off", async () => {
    const { deps } = await world(
      serverPlan({ snapshots: { schedule: SCHEDULE, drills: { schedule: "daily" } } }),
    );
    const change = await snapshotDrillScheduleOff(deps);
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({
      schedule: SCHEDULE,
      drills: {},
    });
    expect(change.lines).toEqual([
      "Scheduled restore drills of staging (snapshots.drills.schedule in opscrew/environments/staging/plan.yaml): daily → off.",
      "Restore drills by hand stay: `opscrew restore --drill` runs one.",
      "Run `opscrew provision` to take the schedule off the server.",
    ]);
    expect((await snapshotDrillScheduleOff(deps)).lines).toEqual([
      "Scheduled restore drills of staging are already off. Nothing was changed.",
    ]);
  });
});

describe("opscrew snapshot drill schedule on|off on a hosting account", () => {
  it("schedules a panel account's drills without a snapshot schedule, saying when and what they do", async () => {
    for (const panel of ["cpanel", "plesk", "directadmin"] as const) {
      const { deps } = await world(hostingTestPlan({ panel }));
      const change = await snapshotDrillScheduleOn(deps);

      expect(change.changed, panel).toBe(true);
      expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({
        drills: { schedule: "weekly" },
      });
      expect(change.lines, panel).toEqual([
        "Scheduled restore drills of prod (snapshots.drills.schedule in opscrew/plan.yaml): off → weekly, on Thursdays from 03:00 UTC.",
        "Each one: OpsCrew's agent on the account loads the newest snapshot (`opscrew snapshot` takes one) into the drill database, counts its tables and empties it again, once there is a newer snapshot than the last drill proved; the app isn't started. It runs between deploys, and too little room under the account's disk quota skips it.",
        "Provision makes the drill database first: one more database, which counts against your hosting plan's limit.",
        "Run `opscrew provision` to put the schedule in the agent's settings on the hosting account.",
      ]);
    }
  });

  it("takes --every daily over drills already on, and turns the schedule off", async () => {
    const { deps } = await world(
      DeployPlanSchema.parse({ ...hostingTestPlan(), snapshots: { drills: {} } }),
    );
    const daily = await snapshotDrillScheduleOn(deps, { every: "daily" });
    expect(daily.plan.snapshots).toEqual({ drills: { schedule: "daily" } });
    expect(daily.lines[0]).toContain(": off → daily, from 03:00 UTC.");
    expect(daily.lines.join("\n")).not.toContain("Provision makes the drill database");

    const off = await snapshotDrillScheduleOff(deps);
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({ drills: {} });
    expect(off.lines.at(-1)).toBe(
      "Run `opscrew provision` to take the schedule off the agent's settings on the hosting account.",
    );
  });

  it("refuses an SFTP host, which keeps no snapshots, and writes nothing", async () => {
    const base = hostingTestPlan({ database: false });
    const sftp = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, panel: "sftp", cron: [], php: { version: "8.3", via: "account" } },
    });
    const { deps, before, onDisk } = await world(sftp);
    await expect(snapshotDrillScheduleOn(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "prod runs on an SFTP host, which keeps no snapshots: no agent of OpsCrew's runs there to take them, so there is nothing to drill. Nothing was changed.",
    });
    expect(await onDisk()).toBe(before);
  });
});

describe.skipIf(!SH_AVAILABLE)("the schedule's crontab line", () => {
  it("ends with the tag ssh-host finds the app's line by (the two packages keep a copy each)", () => {
    const plan = serverPlan({ snapshots: { schedule: { every: "daily", keep: 2 } } });
    const write = switchCommands(plan, [])
      .filter((line) => line.startsWith("_cron_line=") || line.endsWith("| crontab -"))
      .join("\n");
    // A crontab that starts empty and prints what it is given.
    const crontab = 'crontab() { if [ "$1" = -l ]; then return 1; fi; cat; }; APPS_DIR=/srv/apps';
    const run = spawnSync("sh", ["-c", `${crontab}\n${write}`], { encoding: "utf8" });
    const app = plan.app.name;

    expect(run.stdout).toBe(
      `0 * * * * sh /srv/apps/${app}/snapshot.sh take scheduled > /dev/null 2>&1${snapshotScheduleTag(app)}\n`,
    );
  });
});
