/*
 * Restore drills on a schedule through provision in a cluster (feature 125, T12510): what the approval
 * says of them, the key that may not be there, and how the schedule goes again.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { ensureStateDir, generateAgeIdentity } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { kubernetesDrift } from "../drift/kubernetes";
import { writeRecord } from "../secrets/store";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  testKubernetesPlan,
} from "../testing";
import { provisionKubernetes } from "./kubernetes";

const planWith = (
  drills?: { schedule: "weekly" | "daily" },
  env: Parameters<typeof testKubernetesPlan>[0] = {},
): DeployPlan =>
  DeployPlanSchema.parse({
    ...testKubernetesPlan({ database: { sizeGb: 10 }, ...env }),
    snapshots: {
      schedule: { every: "daily" },
      offsite: { provider: "r2", bucket: "shop-backups", days: 30 },
      ...(drills === undefined ? {} : { drills }),
    },
  });
const WEEKLY = planWith({ schedule: "weekly" });

async function setup(copiesKey = generateAgeIdentity(undefined, { postQuantum: false })) {
  const approvals = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({ approvalHandler: approvals });
  const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
  const kubernetes = {
    client: cluster.createClient(deps.redactor),
    image: TEST_K8S_IMAGE,
    randomBytes: () => new Uint8Array(32).fill(0x33),
    wait: { intervalMs: 1, timeoutMs: 5_000 },
  };
  const secret = {
    OPSCREW_OFFSITE_ACCESS_KEY_ID: fakeSecret("aws-access-key-id", "drills"),
    OPSCREW_OFFSITE_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key", "drills"),
    OPSCREW_OFFSITE_RECIPIENT: copiesKey.recipient,
  };
  const provision = async (plan: DeployPlan) => {
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await provisionKubernetes(
      deps,
      plan,
      { services: { kubernetes } },
      { offsite: async () => secret },
    );
    const request = approvals.requests.at(-1);
    if (request === undefined) throw new Error("nothing asked for an approval");
    return request;
  };
  const named = (text: string) =>
    [...cluster.objects.values()]
      .map(({ kind, metadata }) => `${kind}/${metadata.name}`)
      .filter((name) => name.includes(text));
  return { deps, cluster, kubernetes, provision, named };
}

describe("provision with restore drills on a schedule", () => {
  it("installs them after an approval that says when, what it costs and what it doesn't prove", async () => {
    const { named, provision } = await setup();
    const { details } = await provision(WEEKLY);
    expect(named("-drill-").map((name) => name.replace(/[0-9a-f]{8}$/, "…"))).toEqual(
      expect.arrayContaining([
        "PersistentVolumeClaim/shop-drill-scratch-…",
        "NetworkPolicy/shop-drill-load",
        "CronJob/shop-drill-dump",
        "CronJob/shop-drill-load",
        "CronJob/shop-drill-control",
      ]),
    );
    for (const said of [
      "Restore drills run weekly, on Thursdays at 03:30 UTC, for 30 minutes at most.",
      "there are up to 5 more copies, beside the 30 of the snapshot schedule",
      "these push no other one out",
      "doesn't open the encrypted copy it uploaded",
      "`opscrew restore --drill` with your key does",
      "of 26Gi, which may cost money",
      "a cluster that doesn't enforce network policies ends each drill there",
      "it asks the place of the copies, the cluster's API server, the cluster's DNS and the app's own database, and nothing else",
      "`opscrew status` warns of one, and provision refuses while there is one",
      "its data stays on that volume until the next drill deletes it",
    ]) {
      expect(details).toContain(said);
    }
    expect((await provision(planWith({ schedule: "daily" }))).details).toContain(
      "there are up to 30 more copies",
    );
  });

  it("says nothing of them, and has none of them, without a schedule", async () => {
    const { named, provision } = await setup();
    const { details } = await provision(planWith());
    expect(named("-drill-")).toEqual([]);
    expect(details).not.toContain("drill");
  });

  it("takes them off again with the scratch volume, after a typed approval", async () => {
    const { deps, kubernetes, named, provision } = await setup();
    await provision(WEEKLY);
    const volume = named("-drill-scratch-")[0]?.split("/")[1];
    await writeArtifact("plan", deps.paths.files.plan, planWith());
    const drift = await kubernetesDrift(deps, planWith(), { services: { kubernetes } });
    expect(drift.kubernetes?.orphans).toContainEqual({
      kind: "PersistentVolumeClaim",
      name: volume,
    });
    const request = await provision(planWith());
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(request.details).toContain(
      `Deletes the volume ${volume} of the scheduled restore drills`,
    );
    expect(named("-drill-")).toEqual([]);
    expect(named("PersistentVolumeClaim/")).toEqual(["PersistentVolumeClaim/shop-db-db"]);
  });

  it("refuses while a network policy would let the pod with the data out", async () => {
    const { cluster, named, provision } = await setup();
    const policy = (name: string, podSelector: object): K8sResource =>
      ({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name, namespace: "shop-prod" },
        spec: { podSelector, policyTypes: ["Egress"], egress: [{}] },
      }) as K8sResource;
    cluster.put(policy("theirs-all", {}));
    cluster.put(policy("theirs-web", { matchLabels: { app: "other" } }));
    await expect(provision(WEEKLY)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /^The network policy theirs-all in namespace "shop-prod" would let the scheduled drills' pods reach something.+Nothing was changed\.$/,
      ),
      hint: expect.stringContaining("app.kubernetes.io/component=drill-load"),
    });
    expect(named("shop")).toEqual([]);
    // Without the schedule, or with theirs out of the way, it is no matter of ours.
    await provision(planWith());
    cluster.objects.delete(
      [...cluster.objects.keys()].find((key) => key.includes("theirs-all")) ?? "",
    );
    await provision(WEEKLY);
    // The app's own policies are in the cluster by now, and leave the pod out.
    await provision(WEEKLY);
  });
});

describe("a key that opens the copies", () => {
  const KEYS = [{ name: "BACKUP_KEY", secret: true, source: "user" as const }];
  const attempt = async (
    plan: DeployPlan,
    value: string,
    made = generateAgeIdentity(undefined, { postQuantum: false }),
    known: string[] = [],
  ) => {
    const world = await setup(made);
    const values = join(world.deps.paths.root, ".env.values");
    await writeFile(values, `BACKUP_KEY=${value}\n`);
    world.deps.env.OPSCREW_APP_ENV_FILE = values;
    await ensureStateDir(world.deps.paths);
    await writeRecord(world.deps.paths, { recipients: [made.recipient, ...known] });
    const error = await world.provision(plan).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return { ...world, error };
  };
  const plan = planWith({ schedule: "weekly" }, { env: KEYS });

  it("is refused beside them, and nothing goes to the cluster", async () => {
    const key = generateAgeIdentity(undefined, { postQuantum: false });
    const { error, cluster } = await attempt(plan, key.identity, key);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "would hold an age key that opens the app's snapshots, and with restore drills on a schedule no such key may be in the cluster",
      ),
    });
    expect(String((error as Error).message)).not.toContain(key.identity);
    expect([...cluster.objects.values()]).toEqual([]);
  });

  it("is refused too when it opens only older copies", async () => {
    const old = generateAgeIdentity(undefined, { postQuantum: false });
    const { error } = await attempt(plan, old.identity, undefined, [old.recipient]);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("is the app's business without them, and so is a key for something else", async () => {
    const key = generateAgeIdentity(undefined, { postQuantum: false });
    expect((await attempt(planWith(undefined, { env: KEYS }), key.identity, key)).error).toBe(
      undefined,
    );
    expect((await attempt(plan, key.identity)).error).toBe(undefined);
  });
});
