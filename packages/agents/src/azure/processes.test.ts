/**
 * An app's workers and scheduled jobs on Azure Container Apps (feature 110, T11003): what design
 * plans and prices, what provision writes, and the deploy's steps run against an Azure that isn't
 * there (`__fixtures__/az.mjs`).
 */
import { execFile, execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { mergeFirstText } from "../shared/added-processes";
import type { ScriptedApprovalHandler } from "../testing";
import type { TestPhaseDeps } from "../testing/deps";
import {
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";
import { runAzureDesign } from "./design";
import { runAzureDrift, runAzureStatus } from "./operations";
import { runAzureProvision } from "./provision";

const run = promisify(execFile);
const HAS_JQ = (() => {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const app = (processes: unknown): DeclaredApp =>
  DeclaredAppSchema.parse({ schemaVersion: 1, processes });

const DECLARED = app({
  workers: [
    { name: "mailer", command: "node m.js", count: 2, memoryMb: 700, stopGraceSeconds: 90 },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the worker's own text.
    { name: "beat", command: "node b.js --at '${{ x }}' $HOME", single: true },
  ],
  cron: [
    { name: "report", schedule: "@daily", command: "node r.js" },
    { name: "tick", schedule: "*/5 * * * *", command: "node t.js && node u.js" },
  ],
});

const ON_APPS = ["compute=container-apps"];
const design = (
  deps: TestPhaseDeps,
  options: { preset?: string; setFlags?: string[]; declared?: DeclaredApp } = {},
) => {
  const { preset = "balanced", ...rest } = options;
  return runAzureDesign(deps, {
    optionId: `azure-${preset}`,
    allowWorkspaceFallback: true,
    ...rest,
  });
};
const computeOf = ({ target }: DeployPlan) => {
  if (target.provider !== "azure" || target.components.compute === undefined) {
    throw new Error("not Azure's plan");
  }
  return target.components.compute;
};

describe("the design of an app with workers and jobs on Azure Container Apps", () => {
  it("plans them there, with their price and how long a job may run", async () => {
    const { deps } = await managedCloudProject("azure", { deployed: false });
    const alone = await design(deps, { setFlags: ON_APPS });
    const { plan, warnings, lines } = await design(deps, { setFlags: ON_APPS, declared: DECLARED });
    expect(plan.processes.workers.map(({ name }) => name)).toEqual(["mailer", "beat"]);
    expect(plan.processes.cron.map(({ name }) => name)).toEqual(["report", "tick"]);
    expect(warnings.join("\n")).not.toContain("won't run there");
    expect(lines.join("\n")).toContain("report after 24 hours and tick after 5 minutes");
    // Three copies, one of them of half a GB, and 8,796 runs a month of a minute at half a GB.
    const { config, monthlyCostUsd } = computeOf(plan);
    expect(config).toMatchObject({ workerMemoryMb: "700,700,256" });
    const beside = monthlyCostUsd - computeOf(alone.plan).monthlyCostUsd;
    expect(beside).toBeGreaterThan(60);
    expect(beside).toBeLessThan(80);
    expect(computeOf(alone.plan).config).not.toHaveProperty("workerMemoryMb");
    expect(alone.lines.join("\n")).not.toContain("scheduled job");
  });

  it("refuses a schedule that Azure can't say, and names the job and the server", async () => {
    const { deps } = await managedCloudProject("azure", { deployed: false });
    const declared = app({
      cron: [{ name: "payday", schedule: "0 9 15 * 1", command: "node p.js" }],
    });
    const refused = design(deps, { setFlags: ON_APPS, declared });
    await expect(refused).rejects.toMatchObject({
      message: expect.stringMatching(/"payday".*days of the month and days of the week/),
      hint: expect.stringContaining("--set compute=vm-compose"),
    });
    const lean = await design(deps, { preset: "lean", declared });
    expect(lean.plan.target).toMatchObject({ compute: "vm-compose" });
  });

  it("refuses a worker that is too large for it", async () => {
    const { deps } = await managedCloudProject("azure", { deployed: false });
    const declared = app({ workers: [{ name: "big", command: "node b.js", memoryMb: 9000 }] });
    await expect(design(deps, { setFlags: ON_APPS, declared })).rejects.toThrow(
      /big gets 9000 MB .*at most 8192 MB/,
    );
  });

  it("makes the lean design of whichever costs less, and names the other's price", async () => {
    const { deps } = await managedCloudProject("azure", { deployed: false });
    const small = computeOf((await design(deps, { preset: "lean", declared: DECLARED })).plan);
    expect(small.service).toBe("vm-compose");
    const other = small.alternatives.find(({ service }) => service === "container-apps");
    expect(other?.monthlyCostUsd).toBeGreaterThan(small.monthlyCostUsd);
    expect(other?.whyNot).toContain("mailer");

    // A job with much memory needs a large server all month, and Container Apps for a minute a day.
    const { plan } = await managedCloudProject("azure", { deployed: false });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, memoryMb: 7000 },
    });
    const declared = app({ cron: [{ name: "report", schedule: "@daily", command: "node r.js" }] });
    const large = computeOf((await design(deps, { preset: "lean", declared })).plan);
    expect(large.service).toBe("container-apps");
    expect(large.why).toContain("report");
    const server = large.alternatives.find(({ service }) => service === "vm-compose");
    expect(server?.monthlyCostUsd).toBeGreaterThan(large.monthlyCostUsd);
  });
});

const made: string[] = [];
afterEach(async () => {
  for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
});

interface Step {
  name: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}

/** The provisioned project's deploy workflow and infrastructure files, and what provision said. */
async function provisioned(declared: DeclaredApp | undefined, setFlags = ON_APPS) {
  const project = await managedCloudProject("azure", { deployed: false, setFlags });
  const { deps, engine } = project;
  const { plan } = await design(deps, {
    setFlags,
    ...(declared === undefined ? {} : { declared }),
  });
  await provisionManagedCloud("azure", deps, { plan, engine, secrets: [] });
  const infra = (file: string) =>
    readFile(join(deps.paths.root, plan.infra.dir, file), "utf8").catch(() => undefined);
  const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
  return { ...project, plan, infra, workflow };
}

describe("provision of an app with workers and jobs on Azure Container Apps", () => {
  it("writes a Container App for each worker and a job for each schedule", async () => {
    const { infra, workflow } = await provisioned(DECLARED);
    const tf = (await infra("processes.tf")) ?? "";
    expect(tf).toContain('"mailer" = { app = "worker-mailer", mode = "Single" }');
    expect(tf).toContain('"beat" = { app = "worker-beat", mode = "Multiple" }');
    expect(tf).toContain(
      '"report" = { job = "job-report", schedule = "0 0 * * *", timeout = 86400 }',
    );
    expect(tf).toContain('"tick" = { job = "job-tick", schedule = "*/5 * * * *", timeout = 300 }');
    expect(tf).toMatch(/replica_retry_limit\s+= 0/);
    expect(tf).not.toContain("ingress");
    // The deploy's right is on each job alone, and nothing there is a value of the app's.
    expect(tf).toMatch(/scope\s+= azurerm_container_app_job\.job\[each\.key\]\.id/);
    expect(tf).not.toMatch(/node m\.js|DATABASE_URL/);
    // No program that starts jobs goes into the image: Azure starts them.
    expect(workflow).not.toContain("supercronic");
  });

  it("writes the same files as before for an app without them", async () => {
    const { infra, workflow } = await provisioned(undefined);
    expect(await infra("processes.tf")).toBeUndefined();
    expect(workflow).not.toMatch(/PROCESSES|workers|scheduled job/);
  });

  it("names what it adds to an app that runs, once", async () => {
    const { deps, engine, plan } = await provisioned(undefined);
    engine.resources = ["azurerm_container_app.app"];
    await writeManagedState(deps, plan, {
      resources: [
        {
          mode: "managed",
          type: "azurerm_container_app",
          name: "app",
          instances: [{ attributes: {} }],
        },
      ],
    });
    const { plan: next } = await design(deps, { declared: DECLARED });
    const said = async (options: { planOnly?: boolean } = {}) => {
      deps.reporter.lines.length = 0;
      await provisionManagedCloud("azure", deps, { plan: next, engine, secrets: [], ...options });
      return deps.reporter.lines
        .map(({ message }) => message)
        .filter((one) => one.includes("this adds to"));
    };
    const added =
      "Since the last provision from this computer, this adds to the app, beside its web process: the workers mailer and beat and the cron jobs report and tick. They start with the next deploy.";
    expect(await said({ planOnly: true })).toEqual([added]);
    expect(await said()).toEqual([added]);
    expect(await said()).toEqual([]);
    // As on another computer, which has only the repository's files.
    await rm(join(deps.paths.stateDir), { recursive: true, force: true });
    expect(await said()).toEqual([]);
  });

  it("says to merge first when the old workflow doesn't fit what it changes", async () => {
    const { deps, engine, plan } = await provisioned(DECLARED);
    const type = "azurerm_container_app";
    const address = 'azurerm_container_app.worker["mailer"]';
    const provisionWith = async (action: "update" | "delete", after: unknown, was = "Single") => {
      const change = { before: { revision_mode: was }, after };
      engine.pending = [{ address, type, name: "worker", provider: "azurerm", action }];
      engine.pendingJson = [{ address, type, change }];
      const { mergeFirst = "" } = await runAzureProvision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        secrets: [],
      });
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const asked = requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "";
      return { asked, last: mergeFirst };
    };
    const single = await provisionWith("update", { revision_mode: "Multiple" });
    const gone = await provisionWith("delete", null);
    const other = await provisionWith("update", { revision_mode: "Single" });
    const twice = await provisionWith("update", { revision_mode: "Single" }, "Multiple");
    for (const text of [single.asked, single.last, gone.asked, gone.last, twice.asked]) {
      expect(text).toMatch(/Merge the deploy workflow.*before you push anything else.*mailer/);
    }
    expect(gone.asked).toContain("mailer goes");
    expect(single.asked).toContain("mailer may run only once");
    expect(twice.asked).toContain("mailer may run twice for a moment");
    expect(gone.asked).toContain("the app keeps the version it has");
    expect(`${other.asked} ${other.last}`).not.toContain("Merge the deploy workflow");
  });

  it("says that they leave Container Apps when the app moves to a server", () => {
    const changes = ["azurerm_container_app.app", 'azurerm_container_app.worker["mailer"]'].map(
      (address) => ({ address, type: "azurerm_container_app", action: "delete" }),
    );
    const planJson = {
      resource_changes: changes.map((one) => ({ ...one, change: { before: {}, after: null } })),
    };
    const summary = { changes, planJson } as unknown as Parameters<typeof mergeFirstText>[0];
    expect(mergeFirstText(summary, "deploy.yml")).toContain("mailer leaves Container Apps");
  });

  it("compares them with what Azure has (drift)", async () => {
    const { deps, engine, plan } = await provisioned(DECLARED);
    const drifted = async () => {
      const input = { plan, engine, githubRepo: "acme/shop", allowWorkspaceFallback: true };
      const { files } = await runAzureDrift(deps, input);
      return [...files.changed, ...files.created].filter((one) => /processes/.test(one));
    };
    expect(await drifted()).toEqual([]);
    const file = join(deps.paths.root, plan.infra.dir, "processes.tf");
    await writeFile(file, "# Nothing.\n");
    expect(await drifted()).toEqual([expect.stringContaining("processes.tf")]);
  });

  it("asks after each of them for a status", async () => {
    const { deps, plan, cloud, engine } = await provisioned(DECLARED);
    await runAzureStatus(deps, { plan, connector: cloud, engine, allowWorkspaceFallback: true });
    expect(cloud.calls.findLast(({ method }) => method === "readStatus")?.input).toMatchObject({
      workers: ["mailer", "beat"],
      jobs: ["report", "tick"],
    });
  });
});

/** What goes wrong in one run. */
interface FakeRun {
  fails?: string[];
  cancels?: string[];
  silent?: string[];
  gone?: string[];
  refuses?: string[];
  turns?: Record<string, string>;
  held?: string[];
  mute?: string[];
  old?: boolean;
}
/** What the fake Azure has: see `__fixtures__/az.mjs`. */
interface FakeState extends FakeRun {
  twice: string[];
  changes: string[];
  modes: Record<string, string>;
  apps: Record<
    string,
    { mode: string; revisions: { image: string; active: boolean; template: Template }[] }
  >;
  jobs: Record<string, { properties: { template: Template; configuration: JobConfiguration } }>;
}
interface Template {
  terminationGracePeriodSeconds?: number;
  scale?: { minReplicas: number; maxReplicas: number };
  containers: {
    name: string;
    image: string;
    args?: string[];
    resources: { cpu: number; memory: string };
    env: { name: string; value?: string; secretRef?: string }[];
  }[];
}
interface JobConfiguration {
  replicaTimeout: number;
  scheduleTriggerConfig: { cronExpression: string };
  secrets: { name: string; keyVaultUrl: string; identity: string }[];
}

const FAKE_AZ = fileURLToPath(new URL("./__fixtures__/az.mjs", import.meta.url));

/**
 * Deploys each image in turn against one fake Azure, and undoes one that fails. `wrong` is what goes
 * wrong, by the run's index.
 */
async function azureAfter(
  workflow: string,
  images: readonly string[],
  wrong: Readonly<Record<number, FakeRun>> = {},
  modes: Readonly<Record<string, string>> = {},
) {
  const folder = (await mkdtemp(join(tmpdir(), "opscrew-az-"))).replaceAll("\\", "/");
  made.push(folder);
  await mkdir(join(folder, "bin"));
  await copyFile(FAKE_AZ, join(folder, "bin/az"));
  await writeFile(join(folder, "bin/sleep"), "#!/bin/sh\n");
  for (const program of ["az", "sleep"]) await chmod(join(folder, "bin", program), 0o755);
  const steps = (parse(workflow) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
  const mine = steps.filter(({ name }) => /workers|jobs/.test(name));
  expect(mine).toHaveLength(3);
  const state = join(folder, "state.json");
  await writeFile(state, JSON.stringify({ twice: [], modes, apps: {}, jobs: {} }));
  const logs: string[] = [];
  let failed = false;
  for (const [at, image] of images.entries()) {
    failed = false;
    const temp = `${folder}/run-${at}`;
    await mkdir(temp);
    const { fails, cancels, silent, gone, refuses, turns, held, mute, old } = wrong[at] ?? {};
    const more = { held, mute, old };
    const before = JSON.parse(await readFile(state, "utf8")) as FakeState;
    await writeFile(
      state,
      JSON.stringify({
        ...before,
        changes: [],
        fails,
        cancels,
        silent,
        gone,
        refuses,
        turns,
        ...more,
      }),
    );
    const filled = (text: string) =>
      text
        .replaceAll("${{ '${{' }}", "\u0000")
        .replaceAll("${{ steps.build.outputs.image }}", image)
        .replace(/\$\{\{ [^}]+ \}\}/g, "x")
        .replaceAll("\u0000", "${{");
    for (const step of mine) {
      if ((step.if !== undefined) !== failed) continue;
      const env = Object.entries(step.env ?? {}).map(([name, value]) => [name, filled(value)]);
      const ran = await run("bash", ["-c", step.run ?? ""], {
        env: {
          ...process.env,
          ...Object.fromEntries(env),
          PATH: `${folder}/bin:${process.env.PATH}`,
          FAKE_AZURE: state,
          RUNNER_TEMP: temp,
          GITHUB_RUN_ID: "77",
          GITHUB_RUN_ATTEMPT: String(at + 1),
        },
      }).catch((error: { stdout: string; stderr: string }) => {
        failed = true;
        return error;
      });
      logs.push(ran.stdout + ran.stderr);
    }
  }
  const now = JSON.parse(await readFile(state, "utf8")) as FakeState;
  const running = (name: string) =>
    (now.apps[name]?.revisions ?? []).filter(({ active }) => active).map(({ image }) => image);
  return { now, running, failed, log: logs.join("\n") };
}

describe.skipIf(!HAS_JQ)(
  "a deploy of the workers and jobs of an app on Container Apps",
  {
    timeout: 60_000,
  },
  () => {
    it("gives each the release, with its command, size and settings", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { now, running, failed, log } = await azureAfter(workflow, ["app:1", "app:2"]);
      expect(failed, log).toBe(false);
      expect(running("worker-mailer")).toEqual(["app:2"]);
      expect(running("worker-beat")).toEqual(["app:2"]);
      expect(now.twice).toEqual([]);

      const mailer = now.apps["worker-mailer"]?.revisions.at(-1)?.template;
      expect(mailer).toMatchObject({
        terminationGracePeriodSeconds: 90,
        scale: { minReplicas: 2, maxReplicas: 2 },
        containers: [
          { name: "mailer", args: ["node", "m.js"], resources: { cpu: 0.5, memory: "1Gi" } },
        ],
      });
      const env = mailer?.containers[0]?.env ?? [];
      expect(env).toContainEqual({ name: "OPSCREW_DEPLOY", value: "77-2" });
      expect(env.map(({ name }) => name)).toContain("PORT");
      const beat = now.apps["worker-beat"]?.revisions.at(-1)?.template.containers[0];
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the worker's own text.
      expect(beat?.args).toEqual(["sh", "-c", "exec node b.js --at '${{ x }}' $HOME"]);

      const tick = now.jobs["job-tick"]?.properties;
      expect(tick?.template.containers[0]).toMatchObject({
        name: "tick",
        image: "app:2",
        args: ["sh", "-c", "node t.js && node u.js"],
      });
      expect(tick?.configuration).toMatchObject({
        replicaTimeout: 300,
        scheduleTriggerConfig: { cronExpression: "*/5 * * * *" },
      });
    });

    // Azure doesn't document what a change of a stopped worker or a suspended job starts.
    it("leaves what OpsCrew stopped as it is, and gives it the app once it runs", async () => {
      const { workflow } = await provisioned(DECLARED);
      const held = ["worker-mailer", "worker-beat", "job-report", "job-tick"];
      const { now, failed, log } = await azureAfter(workflow, ["app:1"], { 0: { held } });
      expect(failed, log).toBe(false);
      expect(now.changes).toEqual([]);
      expect(log).toContain("The worker mailer stays stopped");
      expect(log).toContain("The scheduled job tick stays stopped");

      const after = await azureAfter(workflow, ["app:1", "app:2"], { 0: { held } });
      expect(after.failed, after.log).toBe(false);
      expect(after.running("worker-beat")).toEqual(["app:2"]);
      expect(after.now.jobs["job-tick"]?.properties.template.containers[0]?.image).toBe("app:2");
    });

    it("changes nothing of a worker when Azure doesn't say whether it is stopped", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { now, failed, log } = await azureAfter(workflow, ["app:1"], {
        0: { mute: ["worker-mailer"] },
      });
      expect([failed, now.changes]).toEqual([true, []]);
      expect(log).toContain("Azure didn't say whether it is stopped");
      // Where Azure doesn't have that version for jobs yet, nothing could suspend one.
      const old = await azureAfter(workflow, ["app:1"], { 0: { old: true } });
      expect(old.failed, old.log).toBe(false);
      expect(old.now.changes).toContain("patch job-tick");
    });

    it("puts everything back when one worker of the release doesn't start", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { now, running, failed, log } = await azureAfter(workflow, ["app:1", "app:2"], {
        1: { fails: ["worker-beat app:2"] },
      });
      expect(failed).toBe(true);
      expect(log).toContain("The worker mailer has the version before it again");
      expect(log).toContain("The worker beat has the version before it again");
      expect(log).toContain("The worker beat didn't start");
      expect(running("worker-mailer")).toEqual(["app:1"]);
      expect(running("worker-beat")).toEqual(["app:1"]);
      expect(now.twice).toEqual([]);
      // Its turn was after that worker's.
      expect(now.jobs["job-tick"]?.properties.template.containers[0]?.image).toBe("app:1");
    });

    it("puts the workers and the first job back when Azure doesn't take the second one", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { now, running, log } = await azureAfter(workflow, ["app:1", "app:2"], {
        1: { fails: ["job-tick app:2"] },
      });
      expect(log).toContain("The scheduled job tick wasn't changed");
      expect(running("worker-beat")).toEqual(["app:1"]);
      for (const job of ["job-report", "job-tick"]) {
        expect(now.jobs[job]?.properties.template.containers[0]?.image).toBe("app:1");
      }
      expect(now.twice).toEqual([]);
    });

    // A cancelled run ends while Azure goes on with what it was asked for.
    it.each(["worker-mailer", "worker-beat", "job-tick"])(
      "waits for a change of %s that a cancelled run asked for, then puts it back",
      async (name) => {
        const { workflow } = await provisioned(DECLARED);
        const cancelled = { 1: { cancels: [`${name} app:2`] } };
        const { now, running, log } = await azureAfter(workflow, ["app:1", "app:2"], cancelled);
        expect(now, log).not.toHaveProperty("underway");
        expect(now.twice).toEqual([]);
        expect(running("worker-mailer")).toEqual(["app:1"]);
        expect(running("worker-beat")).toEqual(["app:1"]);
        expect(now.jobs["job-tick"]?.properties.template.containers[0]?.image).toBe("app:1");
      },
    );

    // GitHub ends a cancelled run after five minutes: what is left then should do the least harm.
    it("first brings back a single worker that it stopped, and one it has to stop later", async () => {
      const { workflow } = await provisioned(DECLARED);
      const changes = async (fails: string) => {
        const { now, log } = await azureAfter(workflow, ["app:1", "app:2"], {
          1: { fails: [fails] },
        });
        // Each line is there before its change, also when the run ends in between.
        expect(log).toContain("The worker mailer goes back to worker-mailer--2");
        expect(log).toContain("The worker beat goes back to worker-beat--2");
        expect(now.twice).toEqual([]);
        return now.changes;
      };
      expect(await changes("worker-beat app:2")).toEqual([
        ...["patch worker-mailer", "deactivate worker-beat", "patch worker-beat"],
        ...["deactivate worker-beat", "activate worker-beat", "copy worker-mailer"],
      ]);
      const all = await changes("job-tick app:2");
      expect(all.slice(-5)).toEqual([
        ...["copy worker-mailer", "patch job-report"],
        ...["deactivate worker-beat", "activate worker-beat", "patch job-tick"],
      ]);
    });

    it("puts a single worker back that an earlier run left stopped", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { running, log } = await azureAfter(workflow, ["app:1", "app:2", "app:3"], {
        1: {
          fails: ["worker-beat app:2"],
          refuses: ["containerapp revision activate worker-beat"],
        },
        2: { fails: ["worker-beat app:3"] },
      });
      expect(running("worker-beat"), log).toEqual(["app:1"]);
      expect(log).not.toContain("No version of beat ran before it");
    });

    it("says that a workflow doesn't fit the infrastructure, before it changes anything", async () => {
      const { workflow } = await provisioned(DECLARED);
      const names = [...workflow.matchAll(/^ {6}- name: (.+)$/gm)].map(([, name]) => name);
      const checks = names.findIndex((name) => name?.startsWith("Check that the workers"));
      expect(checks).toBeGreaterThan(0);
      expect(names[checks + 1]).toMatch(/^Deploy the image/);
      // Since the workflow was written, provision made a worker single, or took it away.
      const single = await azureAfter(workflow, ["app:1"], {}, { "worker-mailer": "Multiple" });
      expect(single.failed).toBe(true);
      expect(single.log).toContain("merge the deploy workflow");
      expect(single.running("worker-mailer")).toEqual(["mcr.microsoft.com/sample"]);
      const gone = await azureAfter(workflow, ["app:1"], { 0: { gone: ["worker-mailer"] } });
      expect(gone.failed).toBe(true);
      expect(gone.log).toMatch(/worker mailer isn't there.*merge the deploy workflow/);
      // The right to a new job or worker takes Azure a few minutes, and it says so in its own words.
      expect(gone.log).toMatch(/Right after a provision, wait a few minutes and run this workflow/);
      expect([...single.now.changes, ...gone.now.changes]).toEqual([]);
    });

    it("looks again right before it changes a worker, which a provision may have made single", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { now, running, failed, log } = await azureAfter(workflow, ["app:1", "app:2"], {
        1: { turns: { "worker-mailer": "Multiple" } },
      });
      expect(failed).toBe(true);
      expect(log).toMatch(/The worker mailer doesn't fit.*merge the deploy workflow/);
      // The web process has the new version by then.
      expect(log).not.toContain("The app wasn't changed");
      expect(running("worker-mailer")).toEqual(["app:1"]);
      expect([now.changes, now.twice]).toEqual([[], []]);
    });

    it("doesn't count a worker as running when Azure doesn't say so", async () => {
      const { workflow } = await provisioned(DECLARED);
      const { failed, log } = await azureAfter(workflow, ["app:1", "app:2"], {
        1: { silent: ["worker-mailer"] },
      });
      expect(failed).toBe(true);
      expect(log).toContain("Azure didn't say whether it runs");
      expect(log).not.toContain("mailer is back");
    });

    it("says that one is back only when it is", async () => {
      const { workflow } = await provisioned(DECLARED);
      // The version before it doesn't start any more.
      const { log } = await azureAfter(workflow, ["app:1", "app:2"], {
        1: { fails: ["worker-beat app:1", "worker-beat app:2"] },
      });
      expect(log).toContain("mailer is back");
      expect(log).not.toContain("beat is back");
      expect(log).toContain("beat may not run");
      // Before the first release, a job had only Azure's sample.
      const first = await azureAfter(workflow, ["app:1"], { 0: { fails: ["job-tick app:1"] } });
      expect(first.log).not.toContain("is back");
      expect(first.log).toContain("No version of report ran before it");
    });
  },
);
