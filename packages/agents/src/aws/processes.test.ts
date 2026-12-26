/**
 * An app's workers and scheduled jobs on AWS (feature 110, T11004): what design plans and prices,
 * what provision writes, and the deploy's steps run against an AWS that isn't there
 * (`__fixtures__/ecs.py`).
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { generatedValuesFile } from "../shared/app-secrets";
import type { ScriptedApprovalHandler } from "../testing";
import type { TestPhaseDeps } from "../testing/deps";
import {
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";
import { runAwsDesign } from "./design";
import { runAwsDrift, runAwsStatus } from "./operations";
import { runAwsProvision } from "./provision";

const python = ["python3", "python"].find(
  (name) => spawnSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0,
);

const app = (processes: unknown): DeclaredApp =>
  DeclaredAppSchema.parse({ schemaVersion: 1, processes });

const DECLARED = app({
  workers: [
    { name: "mailer", command: "node m.js", count: 2, memoryMb: 700, stopGraceSeconds: 150 },
    { name: "beat", command: "node b.js", single: true },
  ],
  cron: [
    { name: "report", schedule: "@daily", command: "node r.js" },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the job's own text.
    { name: "tick", schedule: "*/5 * * * *", command: "node t.js '${{ x }}' && node u.js" },
  ],
});
const ROUTE = app({ cron: [{ name: "call", schedule: "@hourly", route: "/api/call" }] });

const design = (
  deps: TestPhaseDeps,
  options: { preset?: string; setFlags?: string[]; declared?: DeclaredApp } = {},
) => {
  const { preset = "balanced", ...rest } = options;
  return runAwsDesign(deps, { optionId: `aws-${preset}`, allowWorkspaceFallback: true, ...rest });
};
const computeOf = ({ target }: DeployPlan) => {
  if (target.provider !== "aws" || target.components.compute === undefined) {
    throw new Error("not AWS's plan");
  }
  return target.components.compute;
};

describe("the design of an app with workers and jobs on AWS", () => {
  it("plans them on ECS, with their price, how long a job may run and a worker has to stop", async () => {
    const { deps } = await managedCloudProject("aws", { deployed: false });
    const workersOnly = app({ workers: DECLARED.processes?.workers });
    const alone = await design(deps, { declared: workersOnly });
    const { plan, warnings, lines } = await design(deps, { declared: DECLARED });
    expect(plan.target).toMatchObject({ compute: "ecs-fargate" });
    expect(plan.processes.cron.map(({ name }) => name)).toEqual(["report", "tick"]);
    expect(warnings.join("\n")).not.toContain("won't run there");
    const said = lines.join("\n");
    expect(said).toContain("report after 24 hours and tick after 5 minutes");
    expect(said).toContain("the least that AWS bills for one");
    expect(said).toMatch(
      /Amazon ECS gives a worker 120 seconds to finish when it stops, and no more: mailer \(150 seconds in the plan\)\./,
    );
    const { config, monthlyCostUsd } = computeOf(plan);
    // 8,766 and 30.4 runs a month, of a minute each.
    expect(config).toMatchObject({ jobMemoryMb: "512,512" });
    expect(String(config.jobSeconds)).toMatch(/^18\d\d,52\d{4}$/);
    const beside = monthlyCostUsd - computeOf(alone.plan).monthlyCostUsd;
    expect(beside).toBeGreaterThan(1);
    expect(beside).toBeLessThan(6);
    expect(alone.lines.join("\n")).not.toContain("scheduled job");
  });

  it("has no price for them on ECS's own instances, and still says when a run stops", async () => {
    const { deps } = await managedCloudProject("aws", { deployed: false });
    const setFlags = ["compute.service=ecs-ec2"];
    const nightly = app({ cron: [{ name: "report", schedule: "@daily", command: "node r.js" }] });
    const alone = await design(deps, { setFlags });
    const { plan, lines } = await design(deps, { setFlags, declared: nightly });
    expect(plan.target).toMatchObject({ compute: "ecs-ec2" });
    expect(computeOf(plan).monthlyCostUsd).toBe(computeOf(alone.plan).monthlyCostUsd);
    expect(lines.join("\n")).toMatch(/report after 24 hours.*no price of their own/);
  });

  it("keeps the lean design where it is for jobs that only call a route", async () => {
    const { deps } = await managedCloudProject("aws", { deployed: false });
    const none = await design(deps, { preset: "lean" });
    await rm(deps.paths.files.plan);
    const { plan, lines, warnings } = await design(deps, { preset: "lean", declared: ROUTE });
    expect(plan.target).toMatchObject({ compute: none.target.compute });
    await rm(deps.paths.files.plan);
    const command = app({ cron: [{ name: "report", schedule: "@daily", command: "node r.js" }] });
    const other = await design(deps, { preset: "lean", declared: command });
    expect(other.target.compute).toBe("ec2-compose");
    expect(lines.join("\n")).toBeDefined();
    expect(warnings.join("\n")).not.toContain("call");
  });

  it.each(["lambda-web", "lightsail-containers"])(
    "plans a job on a route on %s, and names the commands that don't run there",
    async (compute) => {
      // Neither compute reaches a database of OpsCrew's.
      const { deps } = await managedCloudProject("aws", {
        deployed: false,
        facts: { services: [] },
      });
      const both = app({
        cron: [
          { name: "call", schedule: "@hourly", route: "/api/call" },
          { name: "report", schedule: "@daily", command: "node r.js" },
        ],
      });
      const { plan, lines, warnings } = await design(deps, {
        declared: both,
        setFlags: [`compute.service=${compute}`],
      });
      expect(plan.processes.cron).toMatchObject([
        { name: "call", route: "/api/call", enabled: true },
      ]);
      // The secret that the app checks; the image needs nothing for the call.
      expect(plan.app.env).toContainEqual(expect.objectContaining({ name: "CRON_SECRET" }));
      expect(lines.join("\n")).toContain("A small function beside the app calls /api/call (call)");
      const warned = `${warnings.join("\n")}\n${lines.join("\n")}`;
      expect(warned).toMatch(/the cron job report won't run there/);
      expect(warned).toMatch(/processes\.cron \(report, a command\) from .* is not used on AWS/);
      expect(warned).not.toMatch(/call won't run|turned it off/);
    },
  );

  it("refuses a worker that is too large for Fargate", async () => {
    const { deps } = await managedCloudProject("aws", { deployed: false });
    const big = app({ workers: [{ name: "big", command: "node b.js", memoryMb: 130_000 }] });
    await expect(design(deps, { declared: big })).rejects.toThrow(/big/);
  });
});

const made: string[] = [];
afterEach(async () => {
  for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
});

interface Step {
  name: string;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
  run?: string;
}

/** The provisioned project's deploy workflow and infrastructure files. */
async function provisioned(
  declared: DeclaredApp | undefined,
  setFlags: string[] = [],
  facts: Partial<ProjectFacts> = {},
) {
  const project = await managedCloudProject("aws", { deployed: false, setFlags, facts });
  const { deps, engine } = project;
  const { plan } = await design(deps, {
    setFlags,
    ...(declared === undefined ? {} : { declared }),
  });
  await provisionManagedCloud("aws", deps, { plan, engine, secrets: [] });
  const infra = (file: string) =>
    readFile(join(deps.paths.root, plan.infra.dir, file), "utf8").catch(() => undefined);
  const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
  return { ...project, plan, infra, workflow };
}

const stepsOf = (workflow: string) =>
  (parse(workflow) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;

describe("provision of an app with workers and jobs on AWS", () => {
  it("writes a schedule for each job, which may start only the app's own", async () => {
    const { infra, workflow } = await provisioned(DECLARED);
    const tf = (await infra("processes.tf")) ?? "";
    expect(tf).toContain('schedule = "0 0 * * ? *"');
    expect(tf).toContain('schedule = "0/5 * * * ? *"');
    expect(tf).toMatch(/maximum_retry_attempts = 0/);
    expect(tf).toMatch(/skip_destroy = true/);
    expect(tf).not.toMatch(/node r\.js|DATABASE_URL/);
    expect(await infra("cron.py")).toBeUndefined();
    expect(await infra("providers.tf")).not.toContain("archive");
    expect(workflow).not.toContain("supercronic");
    const names = stepsOf(workflow).map(({ name }) => name);
    const at = (start: string) => names.findIndex((name) => name.startsWith(start));
    expect(at("Check that")).toBeGreaterThan(0);
    expect(at("Check that")).toBeLessThan(at("Register"));
    expect(at("Register")).toBeLessThan(at("Give"));
    expect(names.slice(-3).map((name) => name.split(" ")[0])).toEqual(["Give", "Sign", "Put"]);
  });

  it("writes the same files as before for an app without them", async () => {
    const { infra, workflow } = await provisioned(undefined);
    expect(await infra("processes.tf")).toBeUndefined();
    expect(await infra("providers.tf")).not.toMatch(/archive|scheduler/);
    expect(workflow).not.toMatch(/PROCESSES|scheduled job|Put the app/);
  });

  it("names what it adds to an app that runs, once", async () => {
    const { deps, engine, plan } = await provisioned(undefined);
    engine.resources = ["aws_ecs_service.app"];
    await writeManagedState(deps, plan);
    const { plan: next } = await design(deps, { declared: DECLARED });
    const said = async () => {
      deps.reporter.lines.length = 0;
      await provisionManagedCloud("aws", deps, { plan: next, engine, secrets: [] });
      return deps.reporter.lines
        .map(({ message }) => message)
        .filter((one) => one.includes("this adds to"));
    };
    expect(await said()).toEqual([
      "Since the last provision from this computer, this adds to the app, beside its web process: the workers mailer and beat and the cron jobs report and tick. They start with the next deploy.",
    ]);
    expect(await said()).toEqual([]);
    // As on another computer, which has only the repository's files.
    await rm(generatedValuesFile(deps));
    expect(await said()).toEqual([]);
  });

  it("doesn't name the workers that an app has from OpsCrew 0.2.17", async () => {
    const { deps, engine, plan, workflow } = await provisioned(DECLARED);
    engine.resources = ["aws_ecs_service.app"];
    await writeManagedState(deps, plan);
    await rm(generatedValuesFile(deps));
    // That version's workflow has no list of its own.
    const old = workflow.replaceAll(/^ +PROCESSES: .*$/gm, "");
    await writeFile(join(deps.paths.root, plan.cicd.workflowPath), old);
    deps.reporter.lines.length = 0;
    await provisionManagedCloud("aws", deps, { plan, engine, secrets: [] });
    const said = deps.reporter.lines.map(({ message }) => message).join("\n");
    expect(said).toContain("beside its web process: the cron jobs report and tick.");
  });

  it("says to merge first when the old workflow has what this takes away", async () => {
    const { deps, engine, plan } = await provisioned(DECLARED);
    const without = async (type: string, address: string) => {
      engine.pending = [{ address, type, name: "x", provider: "aws", action: "delete" }];
      engine.pendingJson = [{ address, type, change: { before: {}, after: null } }];
      const input = { plan, engine, githubRepo: "acme/shop", secrets: [] };
      const { mergeFirst = "" } = await runAwsProvision(deps, input);
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const asked = requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "";
      return [mergeFirst, asked];
    };
    for (const text of await without("aws_ecs_service", 'aws_ecs_service.worker["mailer"]')) {
      expect(text).toMatch(/Merge the deploy workflow.*the worker mailer goes/);
    }
    const job = await without("aws_ecs_task_definition", 'aws_ecs_task_definition.job["tick"]');
    for (const text of job) expect(text).toMatch(/Merge the deploy workflow.*cron job tick goes/);
    // The schedule goes with it, and the web process's revisions come and go with each apply.
    const [none] = await without("aws_ecs_task_definition", "aws_ecs_task_definition.app");
    expect(none).toBe("");
  });

  it("compares them with what AWS has, and asks after each for a status", async () => {
    const { deps, engine, plan, cloud } = await provisioned(DECLARED);
    const drifted = async () => {
      const { files } = await runAwsDrift(deps, { plan, engine, githubRepo: "acme/shop" });
      return [...files.changed, ...files.created].filter((one) => /processes/.test(one));
    };
    expect(await drifted()).toEqual([]);
    await writeFile(join(deps.paths.root, plan.infra.dir, "processes.tf"), "# Nothing.\n");
    expect(await drifted()).toEqual([expect.stringContaining("processes.tf")]);

    await runAwsStatus(deps, { plan, connector: cloud, engine, allowWorkspaceFallback: true });
    const asked = cloud.calls.findLast((one) => one.method === "readStatus")?.input;
    expect(asked).toMatchObject({ workers: ["mailer", "beat"], jobs: ["report", "tick"] });
  });
});

/** What goes wrong in one run: see `__fixtures__/ecs.py`. */
type Wrong = Partial<
  Record<
    "fails" | "flaps" | "cancels" | "silent" | "gone" | "refuses" | "retimed" | "changed",
    string[]
  >
>;
interface Schedule {
  Arn?: string;
  ScheduleExpression: string;
  Target: { EcsParameters: { TaskDefinitionArn: string }; RoleArn: string; RetryPolicy: unknown };
}
interface TaskDefinition {
  executionRoleArn?: string;
  taskRoleArn?: string;
  containerDefinitions: {
    name: string;
    image: string;
    command?: string[];
    essential?: boolean;
    secrets?: { name: string; valueFrom: string }[];
  }[];
}
interface FakeState {
  clock: number;
  changes: string[];
  tasks: Record<string, TaskDefinition>;
  services: Record<string, { deployments: { taskDefinition: string; up?: boolean }[] }>;
  schedules: Record<string, Schedule>;
}

/**
 * Deploys each image in turn to one fake AWS, and undoes one that fails. `wrong` is what goes wrong, by
 * the run's index, with a worker or job by its name in the plan and `web` for the app.
 */
async function cloudAfter(
  workflow: string,
  images: readonly string[],
  wrong: Readonly<Record<number, Wrong>> = {},
  /** The runs whose machine GitHub stopped: nothing undoes them. */
  stopped: readonly number[] = [],
) {
  const folder = (
    await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-ecs-"))
  ).replaceAll("\\", "/");
  made.push(folder);
  const fake = await readFile(new URL("./__fixtures__/ecs.py", import.meta.url), "utf8");
  const steps = stepsOf(workflow);
  const mine = steps.slice(steps.findIndex(({ name }) => name.startsWith("Check that")));
  const listed = JSON.parse(mine[0]?.env?.PROCESSES ?? "[]") as { name: string; id: string }[];
  const app = mine[0]?.env?.SERVICE_NAME ?? "";
  /** What the app, a worker or a job is called at AWS. */
  const idOf = (name: string) =>
    name === "web" ? app : (listed.find((one) => one.name === name)?.id ?? name);
  const state = `${folder}/state.json`;
  const read = async () => JSON.parse(await readFile(state, "utf8")) as FakeState;
  const start = { app, clock: 1000, changes: [], tasks: {}, services: {}, schedules: {} };
  await writeFile(state, JSON.stringify(start));
  const logs: string[] = [];
  let failed = false;
  for (const [index, image] of images.entries()) {
    failed = false;
    const temp = `${folder}/run-${index}`;
    await mkdir(temp);
    const none = { fails: [], flaps: [], cancels: [], silent: [], gone: [], refuses: [] };
    const goesWrong = Object.entries(wrong[index] ?? {}).map(([kind, all]) => [
      kind,
      all.map((text) => {
        const [name = "", ...rest] = text.split(" ");
        return [idOf(name), ...rest].join(" ");
      }),
    ]);
    const was = await read();
    await writeFile(
      state,
      JSON.stringify({
        ...was,
        // Ten minutes after the run before it, so what works has started.
        clock: was.clock + 600,
        ...{ ...none, retimed: [], changed: [], changes: [] },
        ...Object.fromEntries(goesWrong),
      }),
    );
    for (const step of mine) {
      // The others build the image or wait for the app's own rollout: the fake cloud has that.
      if (step.shell === undefined && !step.name.startsWith("Register")) continue;
      if (step.run === undefined || (step.if !== undefined) !== failed) continue;
      if (failed && stopped.includes(index)) continue;
      const env = Object.entries(step.env ?? {}).map(([name, value]) => [
        name,
        // GitHub's own way to write the two braces that it would otherwise read.
        value.replaceAll("${{ '${{' }}", "${{"),
      ]);
      const program = step.name.startsWith("Register") ? "fake_rollout()" : step.run;
      const file = `${temp}/step.py`;
      await writeFile(file, `${fake}\n${program}`);
      const ran = spawnSync(python ?? "", ["-u", file], {
        encoding: "utf8",
        env: {
          ...process.env,
          ...Object.fromEntries(env),
          IMAGE_URI: image,
          FAKE_CLOUD: state,
          RUNNER_TEMP: temp,
          PYTHONUTF8: "1",
        },
      });
      const said = ran.stdout + ran.stderr;
      expect(said).not.toContain("Traceback");
      logs.push(said);
      if (ran.status !== 0) failed = true;
    }
  }
  const now = await read();
  const imageOf = (arn: string | undefined) =>
    arn === undefined
      ? undefined
      : (now.tasks[arn]?.containerDefinitions[0]?.image ?? (arn.endsWith(":1") ? "busybox" : arn));
  /** The image that a service is told to run, and that a job's next run has. */
  const wanted = (name: string) =>
    imageOf(
      now.schedules[idOf(name)]?.Target.EcsParameters.TaskDefinitionArn ??
        now.services[idOf(name)]?.deployments[0]?.taskDefinition,
    );
  const all = () =>
    Object.fromEntries(["web", ...listed.map(({ name }) => name)].map((one) => [one, wanted(one)]));
  const job = (name: string) => {
    const schedule = now.schedules[name];
    return { schedule, task: now.tasks[schedule?.Target.EcsParameters.TaskDefinitionArn ?? ""] };
  };
  return { now, all, job, failed, log: logs.join("\n") };
}

const everywhere = (image: string) =>
  Object.fromEntries(["web", "mailer", "beat", "report", "tick"].map((name) => [name, image]));

describe.skipIf(python === undefined)("a deploy of the workers and jobs on ECS", () => {
  it("moves each job's schedule to an exact revision of the release, after everything else", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { now, all, job, failed, log } = await cloudAfter(workflow, ["app:1", "app:2"]);
    expect(failed, log).toBe(false);
    expect(all()).toEqual(everywhere("app:2"));
    expect(now.changes.map((one) => one.split(" ").slice(0, 2).join(" "))).toEqual([
      "service opscrew-shop-api-prod",
      "service opscrew-shop-api-prod-mailer",
      "service opscrew-shop-api-prod-beat",
      "schedule report",
      "schedule tick",
    ]);
    const { schedule, task } = job("tick");
    expect(schedule?.Target.EcsParameters.TaskDefinitionArn).toMatch(
      /:task-definition\/opscrew-shop-api-prod_job_tick:3$/,
    );
    // The rest of it is still the infrastructure's.
    expect(schedule?.Target).toMatchObject({ RetryPolicy: { MaximumRetryAttempts: 0 } });
    expect(schedule?.ScheduleExpression).toBe("cron(0 0 * * ? *)");
    expect(task?.executionRoleArn).toBe(
      "arn:aws:iam::123456789012:role/opscrew-shop-api-prod-ecs-exec",
    );
    const [own, limit] = task?.containerDefinitions ?? [];
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the job's own text.
    const command = ["sh", "-c", "node t.js '${{ x }}' && node u.js"];
    expect(own).toMatchObject({ name: "tick", image: "app:2", command });
    expect(
      own?.secrets?.map(({ valueFrom }) => valueFrom.split(":").slice(0, 5).join(":")),
    ).toEqual(
      own?.secrets?.map(() => expect.stringMatching(/^arn:aws:(ssm|secretsmanager):eu-central-1:/)),
    );
    // Five minutes, when the next run is due; the other container is AWS's own image.
    expect(limit).toMatchObject({ essential: true });
    expect(limit?.command?.at(-1)).toContain("sleep 300 ");
    expect(limit?.image).toContain("busybox");
  });

  it("gives a job the role with which the app reaches its files", async () => {
    const files = {
      services: [{ kind: "s3" as const, evidence: ["dependency:@aws-sdk/client-s3"] }],
      objectStorage: {
        client: "@aws-sdk/client-s3",
        presignedUploads: false,
        variables: ["S3_BUCKET"],
      },
    };
    const roles = async (facts: Partial<ProjectFacts>) => {
      const { workflow } = await provisioned(DECLARED, [], facts);
      const { job, log } = await cloudAfter(workflow, ["app:1"]);
      expect(job("tick").task?.containerDefinitions[0]?.image, log).toBe("app:1");
      return job("tick").task?.taskRoleArn;
    };
    expect(await roles(files)).toBe("arn:aws:iam::123456789012:role/opscrew-shop-api-prod-ecs-app");
    expect(await roles({ services: [] })).toBeUndefined();
  });

  it("changes nothing else of a schedule, such as whether it is on", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { job, all, log } = await cloudAfter(workflow, ["app:1"], { 0: { changed: ["tick"] } });
    expect(all(), log).toEqual(everywhere("app:1"));
    expect(job("tick").schedule).toMatchObject({
      State: "DISABLED",
      ScheduleExpressionTimezone: "Asia/Tokyo",
      Description: "Mine",
    });
  });

  it("puts everything back when a worker doesn't start, and leaves the schedules as they are", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { now, all, failed, log } = await cloudAfter(workflow, ["app:1", "app:2"], {
      1: { fails: ["beat app:2"] },
    });
    expect(failed).toBe(true);
    expect(all(), log).toEqual(everywhere("app:1"));
    expect(now.changes.filter((one) => one.startsWith("schedule"))).toEqual([]);
    expect(log).toMatch(
      /The worker beat didn't get the new version::ECS says of it: .*unable to run/,
    );
    for (const name of ["The web process", "mailer", "beat"])
      expect(log).toContain(`${name} is back`);
    expect(log).not.toMatch(/(report|tick) is back/);
  });

  it("doesn't take a worker that stops again and again for one that runs", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { all, failed, log } = await cloudAfter(workflow, ["app:1", "app:2"], {
      1: { flaps: ["mailer app:2"] },
    });
    expect(failed).toBe(true);
    expect(all(), log).toEqual(everywhere("app:1"));
  });

  it.each(["web", "mailer", "report", "tick"])(
    "puts everything back after a run that is cancelled at %s",
    async (name) => {
      const { workflow } = await provisioned(DECLARED);
      const { all, log } = await cloudAfter(workflow, ["app:1", "app:2"], {
        1: { cancels: [`${name} app:2`] },
      });
      expect(all(), log).toEqual(everywhere("app:1"));
    },
  );

  it("moves back the schedules it moved when a later one is refused", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { all, failed, log } = await cloudAfter(workflow, ["app:1", "app:2"], {
      1: { refuses: ["tick"] },
    });
    expect(failed).toBe(true);
    expect(all(), log).toEqual(everywhere("app:1"));
    expect(log).toContain("The scheduled job tick didn't get the new version");
    expect(log).toContain("report is back");
  });

  it("goes back to the version that works when an earlier rollout never ended", async () => {
    const { workflow } = await provisioned(DECLARED);
    const wrong = {
      1: { fails: ["beat app:2"], cancels: ["beat app:2"] },
      2: { fails: ["beat app:2", "beat app:3"] },
    };
    const { all, log } = await cloudAfter(workflow, ["app:1", "app:2", "app:3"], wrong, [1]);
    // The others had their second version, which worked.
    expect(all(), log).toEqual({ ...everywhere("app:1"), web: "app:2", mailer: "app:2" });
  });

  it("says that a workflow doesn't fit the infrastructure, before it changes anything", async () => {
    const { workflow } = await provisioned(DECLARED);
    for (const name of ["mailer", "tick"]) {
      const { now, failed, log } = await cloudAfter(workflow, ["app:1"], { 0: { gone: [name] } });
      expect(failed).toBe(true);
      expect(log).toMatch(new RegExp(`${name} can't be deployed.*merge the deploy workflow`));
      expect(now.changes).toEqual([]);
    }
  });

  it("keeps a schedule's times that a provision changed meanwhile", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { all, job, log } = await cloudAfter(workflow, ["app:1"], { 0: { retimed: ["tick"] } });
    expect(all(), log).toEqual(everywhere("app:1"));
    expect(job("tick").schedule?.ScheduleExpression).toBe("cron(0 9 * * ? *)");
  });

  it("puts a worker back also when AWS doesn't say how it is, and doesn't count it as running", async () => {
    const { workflow } = await provisioned(DECLARED);
    const { all, failed, log } = await cloudAfter(workflow, ["app:1", "app:2"], {
      1: { silent: ["mailer"] },
    });
    expect(failed).toBe(true);
    expect(log).toContain("AWS didn't say how it is: Could not connect");
    expect(all(), log).toEqual(everywhere("app:1"));
    expect(log).toContain("mailer may not run");
    expect(log).not.toContain("mailer is back");
  });

  it("says that one is back only when it is", async () => {
    const { workflow } = await provisioned(DECLARED);
    // The version before it doesn't start any more.
    const { log } = await cloudAfter(workflow, ["app:1", "app:2"], {
      1: { fails: ["beat app:1", "beat app:2"] },
    });
    expect(log).toContain("mailer is back");
    expect(log).not.toContain("beat is back");
    expect(log).toContain("beat may not run");
    const first = await cloudAfter(workflow, ["app:1"], { 0: { refuses: ["tick"] } });
    expect(first.log).not.toContain("is back");
    expect(first.log).toContain("No version of the scheduled job report ran before it");
    expect(first.all()).toMatchObject({ report: "busybox", tick: "busybox" });
  });
});
