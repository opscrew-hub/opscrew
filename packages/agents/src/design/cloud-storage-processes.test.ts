/**
 * The app's workers and scheduled jobs beside a bucket for its files (features 109 and 110): on each
 * compute that runs them they get what the web process gets of the bucket. The clouds are fakes.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeDir } from "@opscrew/iac-templates";
import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { fakeFileKeys } from "../testing/file-keys";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
} from "../testing/managed-cloud";

type Cloud = Parameters<typeof managedCloudProject>[0];

const variable = (name: string, secretLikely = false) => ({
  name,
  files: ["src/files.ts"],
  clientExposed: false,
  secretLikely,
});
const S3: Partial<ProjectFacts> = {
  services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
  objectStorage: {
    client: "@aws-sdk/client-s3",
    presignedUploads: false,
    variables: ["S3_BUCKET"],
  },
  envVars: [
    variable("AWS_ACCESS_KEY_ID", true),
    variable("AWS_SECRET_ACCESS_KEY", true),
    variable("S3_BUCKET"),
  ],
};
const GOOGLE: Partial<ProjectFacts> = {
  services: [],
  googleStorage: {
    client: "@google-cloud/storage",
    presignedUploads: false,
    signsLinks: false,
    variables: ["GCS_BUCKET"],
  },
  envVars: [variable("GCS_BUCKET")],
};
const PROCESSES: Partial<ProjectFacts> = {
  workers: [
    {
      name: "worker",
      command: "node dist/worker.js",
      source: "procfile",
      single: false,
      evidence: ["Procfile"],
    },
  ],
  cronJobs: [{ schedule: "0 3 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
};

const project = (id: Cloud, compute: string, options: ManagedCloudProjectOptions = {}) =>
  managedCloudProject(id, { deployed: false, setFlags: [`compute=${compute}`], ...options });

const storageOf = ({ target }: DeployPlan) =>
  "components" in target ? target.components.storage : undefined;

const COMPUTES: [Cloud, string, string, Partial<ProjectFacts>][] = [
  ["aws", "ec2-compose", "an S3 client", S3],
  ["aws", "ecs-fargate", "an S3 client", S3],
  ["aws", "ecs-ec2", "an S3 client", S3],
  ["gcp", "compute-engine", "an S3 client", S3],
  ["gcp", "compute-engine", "Google's client", GOOGLE],
  ["gcp", "cloud-run", "an S3 client", S3],
  ["gcp", "cloud-run", "Google's client", GOOGLE],
  ["azure", "vm-compose", "an S3 client", S3],
  ["azure", "container-apps", "an S3 client", S3],
];

describe("109 the design of an app with a bucket, workers and jobs", () => {
  it.each(COMPUTES)("on %s's %s plans the same bucket as without them (%s)", async (...row) => {
    const [id, compute, , facts] = row;
    const alone = await project(id, compute, { facts });
    const beside = await project(id, compute, { facts: { ...facts, ...PROCESSES } });
    expect(beside.plan.processes.workers).toMatchObject([{ name: "worker", enabled: true }]);
    expect(storageOf(beside.plan)).toBeDefined();
    expect(storageOf(beside.plan)).toEqual(storageOf(alone.plan));
    const names = (plan: DeployPlan) => plan.app.env.map(({ name }) => name);
    expect(names(beside.plan)).toEqual(expect.arrayContaining(names(alone.plan)));
  });
});

const BUCKET = `opscrew-files-${"ab12".repeat(10)}`;
const outputs = {
  app_endpoint: "https://shop.example",
  files: { bucket: BUCKET, since: "2026-12-25T00:00:00Z" },
  files_key_account: "files-shop-prod-1a2b3c@shop-project.iam.gserviceaccount.com",
};

async function provisioned(id: Cloud, compute: string, facts: Partial<ProjectFacts>) {
  const { plan } = await project(id, compute, { facts: { ...facts, ...PROCESSES } });
  const made = await project(id, compute, {
    facts: { ...facts, ...PROCESSES },
    outputs,
    ...(id === "gcp" ? { cloud: fakeFileKeys().cloud } : {}),
    edit: () => plan,
  });
  await provisionWithValues(id, made.deps, { plan, engine: made.engine });
  const { root } = made.deps.paths;
  const infra = join(root, plan.infra.dir);
  const hcl = (await readdir(infra)).filter((file) => file.endsWith(".tf"));
  return {
    ...made,
    plan,
    workflow: await readFile(join(root, plan.cicd.workflowPath), "utf8"),
    hcl: (await Promise.all(hcl.map((file) => readFile(join(infra, file), "utf8")))).join("\n"),
  };
}

/** One resource's block. */
const blockOf = (hcl: string, type: string, name: string) =>
  hcl.split(`resource "${type}" "${name}" {`)[1]?.split("\n}\n")[0] ?? "";

/** The steps of the deploy workflow's job. */
const stepsOf = (workflow: string) =>
  (parse(workflow) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
interface Step {
  run?: string;
  env?: Record<string, string>;
}

describe("109 the app's workers and jobs reach its bucket as the web process does", () => {
  it("on EC2 + Compose, with the same settings", async () => {
    const { deps, plan } = await provisioned("aws", "ec2-compose", S3);
    const file = join(deps.paths.root, runtimeDir(plan), "compose.yaml");
    const { services } = parse(await readFile(file, "utf8")) as {
      services: Record<string, { env_file?: string[]; environment?: Record<string, string> }>;
    };
    // Each deploy writes them all into the one file that every process reads.
    const names = ["S3_BUCKET", "AWS_REGION", "AWS_DEFAULT_REGION"];
    expect(plan.app.env.map(({ name }) => name)).toEqual(expect.arrayContaining(names));
    for (const name of ["app", "worker", "cron"]) {
      expect(services[name]?.env_file, name).toContain("app.env");
      const over = Object.keys(services[name]?.environment ?? {});
      expect(
        names.filter((one) => over.includes(one)),
        name,
      ).toEqual([]);
    }
  });

  it.each(["ecs-fargate", "ecs-ec2"])("on %s, with the same settings and role", async (compute) => {
    const { hcl, workflow } = await provisioned("aws", compute, S3);
    const role = /task_role_arn\s+= aws_iam_role\.ecs_app\.arn/;
    expect(blockOf(hcl, "aws_ecs_task_definition", "app")).toMatch(role);
    expect(blockOf(hcl, "aws_ecs_task_definition", "worker")).toMatch(role);
    expect(blockOf(hcl, "aws_ecs_task_definition", "job")).toMatch(role);
    // What starts a job may start it with that role, as with the one that starts its container.
    const passed = /-ecs-exec",\s+"arn:[^"]+-ecs-app"/;
    expect(blockOf(hcl, "aws_iam_role_policy", "cron")).toMatch(passed);
    expect(blockOf(hcl, "aws_iam_role_policy", "app_files")).toContain("aws_iam_role.ecs_app.id");
    // And in what each deploy registers.
    const { run = "", env = {} } =
      stepsOf(workflow).find(({ env }) => env?.WORKER_TASK_DEFINITIONS !== undefined) ?? {};
    const web = JSON.parse(env.TASK_DEFINITION ?? "");
    const { worker } = JSON.parse(env.WORKER_TASK_DEFINITIONS ?? "");
    const names = (task: typeof web) => {
      const [{ secrets = [], environment = [] }] = task.containerDefinitions;
      return [...secrets, ...environment].map(({ name }: { name: string }) => name);
    };
    expect(names(web)).toEqual(expect.arrayContaining(["S3_BUCKET", "AWS_REGION"]));
    expect(names(worker)).toEqual(names(web));
    expect(run.match(/\.taskRoleArn = \$task/g)).toHaveLength(2);
    const { env: jobs = {} } =
      stepsOf(workflow).find(({ env }) => env?.JOB_SETTINGS !== undefined) ?? {};
    const settings = JSON.parse(jobs.JOB_SETTINGS ?? "{}");
    expect(names({ containerDefinitions: [settings] })).toEqual(names(web));
    expect(jobs.APP_ROLE).toMatch(/^opscrew-.*-ecs-app$/);
  });

  it("on Lambda, where OpsCrew's function calls the app for a job and has no right of its own", async () => {
    const { workers: _none, ...jobs } = PROCESSES;
    const { plan } = await project("aws", "lambda-web", { facts: { ...S3, ...jobs } });
    expect(plan.processes.cron).toMatchObject([{ route: "/api/cron/cleanup", enabled: true }]);
    const alone = await project("aws", "lambda-web", { facts: S3 });
    expect(storageOf(plan)).toEqual(storageOf(alone.plan));
    expect(storageOf(plan)).toBeDefined();
  });

  it("on Azure's server, with the same settings and the same identity", async () => {
    const { hcl, workflow } = await provisioned("azure", "vm-compose", S3);
    const script = stepsOf(workflow).find(({ env }) => env?.SERVER_SCRIPT)?.env?.SERVER_SCRIPT;
    const [, file = ""] =
      /<<'OPSCREW_COMPOSE'\n([\s\S]*?)\nOPSCREW_COMPOSE/.exec(script ?? "") ?? [];
    const { services } = parse(file) as {
      services: Record<string, { environment?: Record<string, string> }>;
    };
    expect(services.app?.environment).toHaveProperty("S3_BUCKET");
    for (const name of ["worker", "cron"]) {
      expect(services[name]?.environment, name).toEqual(services.app?.environment);
    }
    // Every container there signs in as the server, which has the identity with the right.
    expect(blockOf(hcl, "azurerm_linux_virtual_machine", "app")).toContain(
      "identity_ids = [azurerm_user_assigned_identity.runtime.id]",
    );
    expect(blockOf(hcl, "azurerm_role_assignment", "runtime_storage_blob")).toContain(
      "azurerm_user_assigned_identity.runtime.principal_id",
    );
  });

  it.each([
    ["an S3 client", S3, ["S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]],
    ["Google's client", GOOGLE, ["GCS_BUCKET"]],
  ])("on Compute Engine, with %s", async (_what, facts, names) => {
    const { workflow } = await provisioned("gcp", "compute-engine", facts);
    // One set of values from Secret Manager for the app and for each of PROCESSES.
    expect(workflow).toContain('"environment": {"PORT": str(port), **environment}}');
    expect(workflow).toMatch(/"worker": \{[\s\S]*"cron": \{/);
    for (const name of names) expect(workflow).toContain(name);
  });

  it.each([
    ["an S3 client", S3, ["S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]],
    ["Google's client", GOOGLE, ["GCS_BUCKET"]],
  ])("on Cloud Run, with %s", async (_what, facts, names) => {
    const { hcl, workflow } = await provisioned("gcp", "cloud-run", facts);
    // What the workers and jobs get in a deploy, which is all that the web process gets.
    const { env = {} } = stepsOf(workflow).find(({ env }) => env?.PROCESSES !== undefined) ?? {};
    const lists = [env.SETTINGS, env.SECRETS].flatMap((list) => JSON.parse(list ?? "[]"));
    const given = lists.map(({ name }: { name: string }) => name);
    expect(given).toEqual(expect.arrayContaining(names));
    const web = stepsOf(workflow).find(({ run }) => run?.includes("gcloud run deploy"))?.env ?? {};
    for (const name of given) {
      expect(`${web.APP_SETTINGS} ${web.APP_SECRETS}`, name).toContain(`${name}=`);
    }
    // And they sign in as it does.
    for (const type of ["google_cloud_run_v2_worker_pool", "google_cloud_run_v2_job"]) {
      const name = type.endsWith("job") ? "job" : "worker";
      expect(blockOf(hcl, type, name)).toContain(
        "service_account = google_service_account.runtime.email",
      );
    }
  });

  it("on Azure Container Apps, with the identity that may use the storage account", async () => {
    const { hcl } = await provisioned("azure", "container-apps", S3);
    expect(blockOf(hcl, "azurerm_role_assignment", "runtime_storage_blob")).toContain(
      "azurerm_user_assigned_identity.runtime.principal_id",
    );
    for (const one of [
      blockOf(hcl, "azurerm_container_app", "worker"),
      blockOf(hcl, "azurerm_container_app_job", "job"),
    ]) {
      expect(one).toContain("identity_ids = [azurerm_user_assigned_identity.runtime.id]");
    }
  });
});
