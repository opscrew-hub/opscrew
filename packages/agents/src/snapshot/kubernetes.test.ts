/*
 * The snapshot commands on an app whose database runs in the user's cluster (feature 125, T12503).
 * What the Job does in a real cluster is `kubernetes.docker.test.ts` and, for its scripts,
 * iac-templates' own tests.
 */
import { generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES, renderSnapshotJob } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { kubernetesStatusReport } from "../status/kubernetes";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  type FakeK8sClusterOptions,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "../testing";
import { FakeBucket, OFFSITE_ENV, OFFSITE_KEY } from "./__fixtures__/bucket";
import { fakeRuns, gitRemote } from "./__fixtures__/world";
import { deleteSnapshot } from "./delete";
import { drillSnapshot } from "./drill";
import { snapshotBeforeClusterRelease } from "./kubernetes";
import { listSnapshots, snapshotListLines } from "./list";
import { snapshotOffsiteOff, snapshotOffsiteOn } from "./offsite";
import { restoreSnapshot } from "./restore";
import { snapshotScheduleOff, snapshotScheduleOn } from "./schedule";
import { takeSnapshot } from "./take";

const OFFSITE = { provider: "hetzner" as const, bucket: "shop-backups", region: "fsn1" };
const ID = "20261106T190000Z";
const RECIPIENT = generateAgeIdentity().recipient;

const about = (id = ID, kind = "manual") => ({
  id,
  kind,
  taken: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T19:00:00Z`,
  version: TEST_K8S_IMAGE.split("@")[1],
  services: [
    { name: "db", kind: "postgres", file: "db.dump", size: 4096, image: IMAGES.postgres.ref },
  ],
});
const logOf = (record: object) => `dump done\nopscrew-snapshot ${JSON.stringify(record)}\n`;

const clusterPlan = (snapshots?: object, database = true): DeployPlan =>
  DeployPlanSchema.parse({
    ...testKubernetesPlan({
      deployed: true,
      ...(database ? { database: { sizeGb: 10 } } : {}),
    }),
    ...(snapshots === undefined ? {} : { snapshots }),
  });

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}
const said = ({ message, hint = "" }: OpsCrewError) => `${message} ${hint}`;

/** A cluster that runs the app and, with `ready`, holds what a snapshot needs. */
async function world(
  options: { plan?: DeployPlan; ready?: boolean; cluster?: FakeK8sClusterOptions } = {},
) {
  const plan = options.plan ?? clusterPlan({ offsite: OFFSITE });
  const approvals = new ScriptedApprovalHandler(() => true);
  const bucket = new FakeBucket(OFFSITE.bucket);
  const deps = await createTestPhaseDeps({
    approvalHandler: approvals,
    env: { ...OFFSITE_ENV },
    runner: bucket.runner(gitRemote()),
  });
  deps.streams = bucket.streams();
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const cluster = new FakeK8sCluster({
    namespace: "shop-prod",
    releaseJobLogs: logOf(about()),
    ...options.cluster,
  });
  const secret = (name: string, values: Record<string, string>) =>
    cluster.put({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: "shop-prod" },
      data: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
      ),
    });
  const password = fakeSecret("generic-password", "db");
  if (options.ready !== false) {
    secret("shop-db-db", { POSTGRES_PASSWORD: password });
    secret("shop-offsite", {
      OPSCREW_OFFSITE_ENDPOINT: "https://fsn1.example.com",
      ...OFFSITE_ENV,
      OPSCREW_OFFSITE_RECIPIENT: RECIPIENT,
    });
  }
  const services = {
    github: fakeRuns(),
    kubernetes: {
      client: cluster.createClient(deps.redactor),
      wait: { intervalMs: 1, timeoutMs: 5_000 },
    },
  };
  const jobs = () => [...cluster.objects.values()].filter(({ kind }) => kind === "Job");
  return { plan, deps, cluster, bucket, approvals, services, jobs, password };
}

/** The reporter's lines of `deps`. */
const shown = (deps: { reporter: unknown }) =>
  (deps.reporter as { lines: { message: string }[] }).lines
    .map(({ message }) => message)
    .join("\n");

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

  it("can't be put back or drilled yet, and says how to open one", async () => {
    const { deps, services } = await withCopy();
    for (const run of [
      restoreSnapshot(deps, ID, { services }),
      drillSnapshot(deps, ID, { services }),
    ]) {
      expect(said(await failure(run))).toContain("`age --decrypt` opens one");
    }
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
    // The schedule needs the place, so the place can't go first.
    await expect(snapshotOffsiteOff(deps)).rejects.toThrow("snapshots.offsite");
    await snapshotScheduleOff(deps);
    await snapshotOffsiteOff(deps);
    expect((await readArtifact("plan", deps.paths.files.plan)).snapshots).toBeUndefined();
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
    expect(first).toBe(
      "Snapshots: none in the last day; whether there are older ones isn't known here.",
    );
    expect(second).toMatch(/^This computer can't look at the snapshots in .*shop-backups.*: ./);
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
        },
      },
    });
    made.cluster.put(ended(made.plan, "one", "Complete", "2026-11-06T19:01:00Z"));
    made.cluster.put(pod("one"));
    made.cluster.put(ended(made.plan, "two", "Failed", "2026-11-07T19:01:00Z"));
    made.cluster.put(pod("two"));
    expect((await lines(made)).at(-1)).toBe(
      "Warning: a snapshot failed at 2026-11-07 19:01 UTC (Job two): the dump of db doesn't fit: it got to 5 MiB.",
    );
  });
});
