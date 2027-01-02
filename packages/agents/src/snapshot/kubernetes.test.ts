/*
 * The snapshot commands on an app whose database runs in the user's cluster (feature 125, T12503).
 * What the Job does in a real cluster is `kubernetes.docker.test.ts` and, for its scripts,
 * iac-templates' own tests.
 */
import { generateAgeIdentity } from "@opscrew/core";
import { renderSnapshotJob } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { kubernetesStatusReport } from "../status/kubernetes";
import { TEST_K8S_IMAGE, TEST_K8S_IMAGE_PREV } from "../testing";
import { OFFSITE_ENV, OFFSITE_KEY } from "./__fixtures__/bucket";
import {
  about,
  clusterPlan,
  failure,
  ID,
  logOf,
  RECIPIENT,
  said,
  shown,
  world,
} from "./__fixtures__/cluster";
import { deleteSnapshot } from "./delete";
import { snapshotBeforeClusterRelease } from "./kubernetes";
import { listSnapshots, snapshotListLines } from "./list";
import { snapshotOffsiteOff, snapshotOffsiteOn } from "./offsite";
import { snapshotDrillScheduleOn, snapshotScheduleOff, snapshotScheduleOn } from "./schedule";
import { takeSnapshot } from "./take";

describe("opscrew snapshot in a cluster", () => {
  it("runs a Job there, says what it took, and shows no password or key", async () => {
    const { deps, services, jobs, approvals, password } = await world();
    const taken = await takeSnapshot(deps, { services });
    expect(taken).toMatchObject({
      id: ID,
      services: [{ name: "db", kind: "postgres", state: "copied" }],
    });
    expect(taken.where).toContain("shop-backups on Hetzner Object Storage");
    const [job] = jobs();
    expect(job?.metadata.name).toMatch(/^shop-snapshot-\d{8}t\d{6}z$/);
    // Nothing stops for it, so nothing is asked.
    expect(approvals.requests).toEqual([]);
    const audit = JSON.stringify(deps.audit.entries);
    expect(audit).toContain("take a snapshot");
    for (const secret of [password, OFFSITE_KEY.accessKeyId, OFFSITE_KEY.secretAccessKey]) {
      for (const text of [JSON.stringify(job), shown(deps), audit]) {
        expect(text).not.toContain(secret);
      }
    }
  });

  it("says what is missing before anything runs", async () => {
    const off = await world({ plan: clusterPlan() });
    expect(said(await failure(takeSnapshot(off.deps, { services: off.services })))).toContain(
      "opscrew snapshot offsite on",
    );
    const early = await world({ ready: false });
    const error = await failure(takeSnapshot(early.deps, { services: early.services }));
    expect(said(error)).toContain("Run `opscrew provision` first");
    const none = await world({ plan: clusterPlan(undefined, false) });
    expect(said(await failure(takeSnapshot(none.deps, { services: none.services })))).toContain(
      "OpsCrew runs no database there",
    );
    const skip = await world();
    const skipped = takeSnapshot(skip.deps, { services: skip.services, skip: ["db"] });
    expect(said(await failure(skipped))).toContain("--skip leaves none out");
    for (const { jobs } of [off, early, none, skip]) expect(jobs()).toEqual([]);
  });

  it("gives the Job's own reason when it fails, and refuses beside another one", async () => {
    const reason =
      "OpsCrew: the copy of db could not be written to the private bucket; the reason is above.";
    const failed = await world({
      cluster: { releaseJobOutcome: "Failed", releaseJobLogs: `403 Forbidden\n${reason}\n` },
    });
    const error = await failure(takeSnapshot(failed.deps, { services: failed.services }));
    expect(said(error)).toContain(reason);
    expect(said(error)).toContain("The app and its databases were NOT changed");

    const busy = await world();
    const running = renderSnapshotJob(busy.plan, "manual");
    if (running === undefined) throw new Error("no Job");
    running.metadata.name = "shop-snapshot-earlier";
    busy.cluster.put({ ...running, status: { active: 1 } } as never);
    expect(said(await failure(takeSnapshot(busy.deps, { services: busy.services })))).toContain(
      'Another snapshot of the app\'s databases is being taken in namespace "shop-prod"',
    );
    expect(busy.jobs()).toHaveLength(1);
  });

  it("stops when the log doesn't say what it took", async () => {
    const { deps, services } = await world({ cluster: { releaseJobLogs: "done\n" } });
    expect(said(await failure(takeSnapshot(deps, { services })))).toContain(
      "opscrew snapshot list",
    );
  });
});

describe("the snapshot before a release in a cluster", () => {
  const release = async (previous: string | undefined, outcome?: "Failed") => {
    const made = await world({
      cluster: {
        releaseJobLogs: logOf(about(ID, "release")),
        ...(outcome === undefined ? {} : { releaseJobOutcome: outcome }),
      },
    });
    const job = renderSnapshotJob(made.plan, "release");
    const line = snapshotBeforeClusterRelease(made.services.kubernetes.client, {
      namespace: "shop-prod",
      job: job as never,
      image: TEST_K8S_IMAGE,
      previous,
      again: "deploy again",
      say: () => undefined,
      wait: made.services.kubernetes.wait,
    });
    return { ...made, line };
  };

  it("is taken of the version before, and not for the first or the same one", async () => {
    const { line, jobs } = await release(TEST_K8S_IMAGE_PREV);
    expect(await line).toBe(`Took the snapshot ${ID} before the release.`);
    expect(JSON.stringify(jobs()[0])).toContain("sha256:2222");
    for (const previous of [undefined, TEST_K8S_IMAGE]) {
      const none = await release(previous);
      expect(await none.line).toBeUndefined();
      expect(none.jobs()).toEqual([]);
    }
  });

  it("stops the release when it fails, and says how to go on", async () => {
    const error = await failure((await release(TEST_K8S_IMAGE_PREV, "Failed")).line);
    expect(said(error)).toContain("deploy again");
    expect(said(error)).toContain("set deploy.snapshots to false");
  });
});

describe("the snapshots of a cluster's database in their bucket", () => {
  async function withCopy() {
    const made = await world();
    const key = generateAgeIdentity();
    made.bucket.put(`${ID}/db.dump.age`, "rows", key.recipient);
    made.bucket.put(`${ID}/about.json.age`, JSON.stringify(about()), key.recipient);
    return { ...made, key };
  }

  it("are listed by their time, and with the key by what they hold", async () => {
    const { deps, services, key } = await withCopy();
    expect(snapshotListLines(await listSnapshots(deps, { services }))).toEqual([
      `${ID}: encrypted, 2026-11-06 19:00 UTC, in the bucket shop-backups`,
    ]);
    expect(shown(deps)).toContain("opscrew snapshot list --key-file <path>");
    const [line] = snapshotListLines(
      await listSnapshots(deps, { services, identity: key.identity }),
    );
    expect(line).toContain("by hand");
    expect(line).toContain("db");
    expect(line).not.toContain("copied off the server");
  });

  it("are deleted after the id is typed, as the only copy", async () => {
    const { deps, services, bucket, approvals } = await withCopy();
    await deleteSnapshot(deps, ID, { services });
    expect(approvals.requests[0]?.confirmPhrase).toBe(ID);
    expect(approvals.requests[0]?.details).toContain("the only copy of it there is");
    expect([...bucket.objects.keys()]).toEqual([]);
  });
});

describe("the snapshot settings of a cluster", () => {
  it("turn the copies on first, then the schedule, and off again", async () => {
    const { deps } = await world({ plan: clusterPlan() });
    expect(said(await failure(snapshotScheduleOn(deps, { every: "daily" })))).toContain(
      "snapshots.offsite",
    );
    expect(said(await failure(snapshotOffsiteOn(deps, { to: "hetzner" })))).toContain(
      "it can't tell where your cluster is",
    );
    const on = await snapshotOffsiteOn(deps, { to: "hetzner", region: "fsn1" });
    expect(on.lines.join("\n")).toContain("out of the cluster");
    expect(on.lines.join("\n")).not.toContain("the server");

    const schedule = await snapshotScheduleOn(deps, { every: "daily" });
    expect(schedule.lines.join("\n")).toContain("each kept 90 days");
    expect(schedule.lines.join("\n")).toContain("None stays in the cluster");
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots?.schedule).toEqual({
      every: "daily",
    });
    expect(said(await failure(snapshotScheduleOn(deps, { every: "daily", keep: 3 })))).toContain(
      "snapshots.offsite.days",
    );
    const drills = (await snapshotDrillScheduleOn(deps)).lines.join("\n");
    expect(drills).toContain("off → weekly, on Thursdays at 03:30 UTC.");
    expect(drills).toContain("It doesn't open the encrypted copy it uploaded");
    expect(drills).toContain("put the schedule on your cluster");

    // The schedule needs the place, so the place can't go first.
    await expect(snapshotOffsiteOff(deps)).rejects.toThrow("snapshots.offsite");
    await snapshotScheduleOff(deps);
    await snapshotOffsiteOff(deps);
    // Drills by hand stay.
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toEqual({ drills: {} });
  });
});

describe("opscrew status of a cluster's snapshots", () => {
  const ended = (plan: DeployPlan, name: string, type: "Complete" | "Failed", at: string) => {
    const job = renderSnapshotJob(plan, "manual");
    if (job === undefined) throw new Error("no Job");
    job.metadata.name = name;
    return {
      ...job,
      status: { conditions: [{ type, status: "True", lastTransitionTime: at }] },
    } as never;
  };
  const pod = (job: string) =>
    ({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: `${job}-pod`, namespace: "shop-prod", labels: { "job-name": job } },
    }) as never;
  const lines = async ({ deps, plan, services }: Awaited<ReturnType<typeof world>>) =>
    (
      await kubernetesStatusReport(deps, plan, { services: { kubernetes: services.kubernetes } })
    ).lines.filter((line) => /snapshot/i.test(line));

  it("says when none is taken, and the newest by the Jobs' logs or the bucket", async () => {
    expect((await lines(await world({ plan: clusterPlan() })))[0]).toContain("Snapshots: off");
    const made = await world();
    expect(await lines(made)).toEqual(["Snapshots: none yet; `opscrew snapshot` takes one."]);
    made.bucket.put("20261101T190000Z/about.json.age", "{}", RECIPIENT);
    expect((await lines(made))[0]).toContain("Last snapshot: 20261101T190000Z: encrypted");
    made.bucket.put(`${ID}/about.json.age`, "{}", RECIPIENT);
    made.cluster.put(ended(made.plan, "one", "Complete", "2026-11-06T19:01:00Z"));
    made.cluster.put(pod("one"));
    expect((await lines(made))[0]).toContain(`Last snapshot: ${ID}: by hand`);
    // Deleted since, though its Job's log is still there.
    made.bucket.objects.delete(`${ID}/about.json.age`);
    expect((await lines(made))[0]).toContain("Last snapshot: 20261101T190000Z: encrypted");
  });

  it("says that it can't look at the copies, and why, never that there are none", async () => {
    const made = await world();
    for (const name of Object.keys(OFFSITE_ENV)) delete made.deps.env[name];
    const [first, second] = await lines(made);
    expect(first).toBe("Snapshots: this computer knows of none.");
    expect(second).toMatch(/^This computer can't look at the snapshots in .*shop-backups.*: ./);
    // `status` asks for no key, and makes none.
    for (const name of Object.keys(OFFSITE_ENV)) expect(second).toContain(name);
    expect(second).not.toMatch(/paste|create/i);
    made.cluster.put(ended(made.plan, "one", "Complete", "2026-11-06T19:01:00Z"));
    made.cluster.put(pod("one"));
    const known = await lines(made);
    expect(known[0]).toContain(`Last snapshot: ${ID}: by hand`);
    expect(known[1]).toBe(second);
  });

  it("warns of a later one that failed, with its reason", async () => {
    const made = await world({
      cluster: {
        podLogs: {
          "two-pod": { current: "OpsCrew: the dump of db doesn't fit: it got to 5 MiB." },
          "three-pod": {
            current: "pg_dump: error\nOpsCrew: the dump of db failed; the reason is above.",
          },
        },
      },
    });
    const log = (job: string) =>
      `\`kubectl -n shop-prod logs job/${job} --all-containers\` shows its log.`;
    made.cluster.put(ended(made.plan, "one", "Complete", "2026-11-06T19:01:00Z"));
    made.cluster.put(pod("one"));
    made.cluster.put(ended(made.plan, "two", "Failed", "2026-11-07T19:01:00Z"));
    made.cluster.put(pod("two"));
    expect((await lines(made)).at(-1)).toBe(
      `Warning: a snapshot failed at 2026-11-07 19:01 UTC (Job two): the dump of db doesn't fit: it got to 5 MiB. ${log("two")}`,
    );
    made.cluster.put(ended(made.plan, "three", "Failed", "2026-11-08T19:01:00Z"));
    made.cluster.put(pod("three"));
    expect((await lines(made)).at(-1)).toMatch(/\(Job three\): the dump of db failed\. `kubectl/);
    made.cluster.put(ended(made.plan, "four", "Failed", "2026-11-09T19:01:00Z"));
    const evicted = { reason: "Evicted", message: "The node was low on resource: storage" };
    made.cluster.put({ ...(pod("four") as object), status: evicted } as never);
    expect((await lines(made)).at(-1)).toBe(
      `Warning: a snapshot failed at 2026-11-09 19:01 UTC (Job four): Evicted: The node was low on resource: storage. ${log("four")}`,
    );
  });
});
