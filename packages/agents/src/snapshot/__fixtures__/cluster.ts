/**
 * The world of the snapshot and restore commands on an app whose database runs in the user's cluster:
 * a fake cluster that holds what a snapshot needs, and a fake bucket the copies go to.
 */
import { generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  type FakeK8sClusterOptions,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  testKubernetesPlan,
} from "../../testing";
import { FakeBucket, OFFSITE_ENV } from "./bucket";
import { fakeRuns, gitRemote } from "./world";

export const OFFSITE = { provider: "hetzner" as const, bucket: "shop-backups", region: "fsn1" };
export const ID = "20261106T190000Z";
export const RECIPIENT = generateAgeIdentity().recipient;

export const about = (id = ID, kind = "manual") => ({
  id,
  kind,
  taken: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T19:00:00Z`,
  version: TEST_K8S_IMAGE.split("@")[1],
  services: [
    { name: "db", kind: "postgres", file: "db.dump", size: 4096, image: IMAGES.postgres.ref },
  ],
});
export const logOf = (record: object) => `dump done\nopscrew-snapshot ${JSON.stringify(record)}\n`;

export const clusterPlan = (snapshots?: object, database = true): DeployPlan =>
  DeployPlanSchema.parse({
    ...testKubernetesPlan({
      deployed: true,
      ...(database ? { database: { sizeGb: 10 } } : {}),
    }),
    ...(snapshots === undefined ? {} : { snapshots }),
  });

/** The error `promise` rejects with. */
export async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}
export const said = ({ message, hint = "" }: OpsCrewError) => `${message} ${hint}`;

/** A cluster that runs the app and, with `ready`, holds what a snapshot needs. */
export async function world(
  options: {
    plan?: DeployPlan;
    ready?: boolean;
    cluster?: FakeK8sClusterOptions;
    approve?: boolean;
  } = {},
) {
  const plan = options.plan ?? clusterPlan({ offsite: OFFSITE });
  const approvals = new ScriptedApprovalHandler(() => options.approve !== false);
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
export const shown = (deps: { reporter: unknown }) =>
  (deps.reporter as { lines: { message: string }[] }).lines
    .map(({ message }) => message)
    .join("\n");
