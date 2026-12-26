/**
 * An app's workers and scheduled jobs on Cloud Run (feature 110, T11002): what design plans and
 * prices, what provision writes, and the deploy's steps run against a Google Cloud that isn't there
 * (`__fixtures__/cloud_run.py`).
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CLOUD_RUN } from "../design/cloud-process-load";
import type { ScriptedApprovalHandler } from "../testing";
import { deployRights } from "../testing/cloud-run-rights";
import type { TestPhaseDeps } from "../testing/deps";
import {
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";
import { runGcpDesign } from "./design";
import { runGcpDrift, runGcpLogs, runGcpStatus } from "./operations";
import { runGcpProvision } from "./provision";

const python = ["python3", "python"].find(
  (name) => spawnSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0,
);

const app = (processes: unknown): DeclaredApp =>
  DeclaredAppSchema.parse({ schemaVersion: 1, processes });

const DECLARED = app({
  workers: [
    { name: "mailer", command: "node m.js", count: 2, memoryMb: 700, stopGraceSeconds: 90 },
    {
      name: "beat",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the worker's own text.
      command: "node b.js --at '${{ x }}' $HOME",
      single: true,
      stopGraceSeconds: 10,
    },
    { name: "clock", command: "node c.js", single: true, stopGraceSeconds: 10 },
  ],
  cron: [
    { name: "report", schedule: "@daily", command: "node r.js" },
    { name: "tick", schedule: "*/5 * * * *", command: "node t.js && node u.js" },
  ],
});
const ON_RUN = ["compute=cloud-run"];

const design = (
  deps: TestPhaseDeps,
  options: { preset?: string; setFlags?: string[]; declared?: DeclaredApp } = {},
) => {
  const { preset = "balanced", ...rest } = options;
  return runGcpDesign(deps, { optionId: `gcp-${preset}`, allowWorkspaceFallback: true, ...rest });
};
const computeOf = ({ target }: DeployPlan) => {
  if (target.provider !== "gcp" || target.components.compute === undefined) {
    throw new Error("not Google Cloud's plan");
  }
  return target.components.compute;
};

describe("the design of an app with workers and jobs on Cloud Run", () => {
  it("plans them there, with their price, how long a job may run and a worker has to stop", async () => {
    const { deps } = await managedCloudProject("gcp", { deployed: false });
    const alone = await design(deps);
    const { plan, warnings, lines } = await design(deps, { declared: DECLARED });
    expect(plan.target).toMatchObject({ compute: "cloud-run" });
    expect(plan.processes.workers.map(({ name }) => name)).toEqual(["mailer", "beat", "clock"]);
    expect(plan.processes.cron.map(({ name }) => name)).toEqual(["report", "tick"]);
    expect(warnings.join("\n")).not.toContain("won't run there");
    expect(lines.join("\n")).toContain("report after 24 hours and tick after 5 minutes");
    // Only the one that asks for more than Google gives.
    expect(lines.join("\n")).toMatch(
      /Cloud Run gives a worker 10 seconds to finish when it stops, and no more: mailer \(90 seconds in the plan\)\./,
    );
    // Four copies of a CPU each at about $31, and 8,796 runs a month of a minute.
    const { config, monthlyCostUsd } = computeOf(plan);
    expect(config).toMatchObject({ workerMemoryMb: "700,700,256,256", scheduledJobs: 2 });
    const beside = monthlyCostUsd - computeOf(alone.plan).monthlyCostUsd;
    expect(beside).toBeGreaterThan(4 * 31 + 9);
    expect(beside).toBeLessThan(160);
    expect(alone.lines.join("\n")).not.toContain("scheduled job");
  });

  it("makes the lean design of whichever costs less, and names the other's price", async () => {
    const { deps } = await managedCloudProject("gcp", { deployed: false });
    const server = computeOf((await design(deps, { preset: "lean", declared: DECLARED })).plan);
    expect(server.service).toBe("compute-engine");
    // The next design would keep what the plan has.
    await rm(deps.paths.files.plan);
    const other = server.alternatives.find(({ service }) => service === "cloud-run");
    expect(other?.monthlyCostUsd).toBeGreaterThan(server.monthlyCostUsd);
    expect(other?.whyNot).toContain("mailer");

    const nightly = app({ cron: [{ name: "report", schedule: "@daily", command: "node r.js" }] });
    const run = computeOf((await design(deps, { preset: "lean", declared: nightly })).plan);
    expect(run.service).toBe("cloud-run");
    expect(run.why).toContain("report");
    const [large, ...others] = run.alternatives;
    expect([large?.service, others]).toEqual(["compute-engine", []]);
    expect(large?.monthlyCostUsd).toBeGreaterThan(run.monthlyCostUsd);
  });

  it("leaves an app that runs on Cloud Run there, also with the lean design", async () => {
    const made = await managedCloudProject("gcp", { deployed: false, setFlags: ON_RUN });
    await writeManagedState(made.deps, made.plan);
    const { plan } = await runGcpDesign(made.deps, {
      allowWorkspaceFallback: true,
      declared: DECLARED,
    });
    expect(plan.target).toMatchObject({ compute: "cloud-run" });
  });

  it("refuses jobs in a region where Google has no scheduler, and takes a server there", async () => {
    const { deps } = await managedCloudProject("gcp", { deployed: false });
    const saved = await readArtifact("requirements", deps.paths.files.requirements);
    const north = { ...saved, region: "eu-north" as const };
    await writeArtifact("requirements", deps.paths.files.requirements, north);
    await expect(design(deps, { declared: DECLARED })).rejects.toMatchObject({
      message: expect.stringMatching(/can't start report and tick on Cloud Run in europe-north1/),
      hint: expect.stringMatching(
        /another region .*--set compute=compute-engine.*`enabled: false`/,
      ),
    });
    const server = { declared: DECLARED, setFlags: ["compute=compute-engine"] };
    expect((await design(deps, server)).plan.target).toMatchObject({ compute: "compute-engine" });
    await rm(deps.paths.files.plan);
    const lean = (await design(deps, { preset: "lean", declared: DECLARED })).plan;
    expect(lean.target).toMatchObject({ compute: "compute-engine", region: "europe-north1" });
    await rm(deps.paths.files.plan);
    // A worker needs no scheduler.
    const workers = app({ workers: [{ name: "mailer", command: "node m.js" }] });
    const { plan } = await design(deps, { declared: workers });
    expect(plan.target).toMatchObject({ compute: "cloud-run" });
    // Nor do jobs that are turned off, in the plan or where the app declares them.
    const jobs = DECLARED.processes?.cron ?? [];
    const off = jobs.map((job) => ({ ...job, enabled: false }));
    const without = { ...plan, processes: { ...plan.processes, cron: off } };
    await writeArtifact("plan", deps.paths.files.plan, DeployPlanSchema.parse(without));
    for (const declared of [workers, app({ cron: off })]) {
      const next = (await design(deps, { declared })).plan;
      expect(next.target).toMatchObject({ compute: "cloud-run" });
    }
  });

  it("refuses a schedule that no crontab has, and a worker that is too large", async () => {
    const { deps } = await managedCloudProject("gcp", { deployed: false });
    const last = app({ cron: [{ name: "payday", schedule: "0 9 L * *", command: "node p.js" }] });
    await expect(design(deps, { declared: last })).rejects.toMatchObject({
      message: expect.stringContaining("payday"),
      hint: expect.stringContaining("--set compute=compute-engine"),
    });
    const big = app({ workers: [{ name: "big", command: "node b.js", memoryMb: 33_000 }] });
    await expect(design(deps, { declared: big })).rejects.toThrow(
      /big gets 33000 MB .*at most 32768 MB/,
    );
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
async function provisioned(declared: DeclaredApp | undefined, setFlags = ON_RUN) {
  const project = await managedCloudProject("gcp", { deployed: false, setFlags });
  const { deps, engine } = project;
  const { plan } = await design(deps, {
    setFlags,
    ...(declared === undefined ? {} : { declared }),
  });
  await provisionManagedCloud("gcp", deps, { plan, engine, secrets: [] });
  const infra = (file: string) =>
    readFile(join(deps.paths.root, plan.infra.dir, file), "utf8").catch(() => undefined);
  const files = await Promise.all(["compute.tf", "iam.tf", "processes.tf"].map(infra));
  const rights = deployRights(files.join("\n"));
  const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
  return { ...project, plan, infra, workflow, rights };
}

const stepsOf = (workflow: string) =>
  (parse(workflow) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;

describe("provision of an app with workers and jobs on Cloud Run", () => {
  it("writes a worker pool for each worker, and a job with its schedule and login for each job", async () => {
    const { infra, workflow } = await provisioned(DECLARED);
    const tf = (await infra("processes.tf")) ?? "";
    expect(tf).toMatch(/"mailer" = \{ pool = "opscrew-worker-[\w-]+", single = false \}/);
    expect(tf).toMatch(/"beat" = \{ pool = "opscrew-worker-[\w-]+", single = true \}/);
    expect(tf).toMatch(/"report" = \{ .*schedule = "0 0 \* \* \*", timeout = "86400s" \}/);
    expect(tf).toMatch(/"tick" = \{ .*schedule = "\*\/5 \* \* \* \*", timeout = "300s" \}/);
    expect(tf).toMatch(/max_retries\s+= 0/);
    expect(tf).toMatch(/retry_count = 0/);
    expect(tf).toMatch(/scaling_mode\s+= "MANUAL"/);
    // Each schedule may start its own job, and nothing there is a value of the app's.
    expect([...tf.matchAll(/role\s+= "roles\/([\w.]+)"/g)].map(([, role]) => role)).toEqual([
      ...["run.developer", "run.developer", "run.invoker"],
    ]);
    expect(tf).toMatch(/name\s+= google_cloud_run_v2_job\.job\[each\.key\]\.name/);
    expect(tf).not.toMatch(/node m\.js|DATABASE_URL|allUsers/);
    // No program that starts jobs goes into the image: Google starts them.
    expect(workflow).not.toContain("supercronic");
    const steps = stepsOf(workflow);
    const own = steps.filter(({ name }) => /^(Check that|Give|Put)/.test(name));
    expect(own).toHaveLength(3);
    for (const { run = "" } of own) expect(run).not.toContain("${{");
  });

  it("writes the same files as before for an app without them", async () => {
    const { infra, workflow } = await provisioned(undefined);
    expect(await infra("processes.tf")).toBeUndefined();
    expect(workflow).not.toMatch(/PROCESSES|workers|scheduled job|Put the app/);
  });

  it("calls the app at its domain when only the load balancer reaches it", async () => {
    const declared = app({ cron: [{ name: "call", schedule: "@daily", route: "/api/call" }] });
    const { deps, engine } = await managedCloudProject("gcp", { deployed: false });
    const { plan } = await design(deps, {
      declared,
      setFlags: ["edge.service=global-alb-cloud-cdn"],
    });
    const at = { ...plan, dns: { ...plan.dns, domain: "shop.example.com" } };
    await provisionManagedCloud("gcp", deps, { plan: at, engine, secrets: [] });
    const text = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
    const gives = stepsOf(text).find(({ name }) => name.startsWith("Give"));
    expect(gives?.env?.APP_URL).toBe("https://shop.example.com");
    expect(gives?.env?.PROCESSES).toContain('"callsApp":true');
  });

  it("gives each the CPUs that the design's price counts", async () => {
    const sizes = [512, 4096, 4097, 8192, 8193, 16_384, 16_385, 24_576, 24_577, 32_768];
    const workers = sizes.map((memoryMb) => ({
      ...{ name: `w-${memoryMb}`, command: "node w.js" },
      memoryMb,
    }));
    const { workflow } = await provisioned(app({ workers }));
    const gives = stepsOf(workflow).find(({ name }) => name.startsWith("Give"));
    const given = JSON.parse(gives?.env?.PROCESSES ?? "[]") as { limits: { cpu: string } }[];
    expect(given.map(({ limits }) => Number(limits.cpu))).toEqual(
      sizes.map(
        (memoryMb) =>
          CLOUD_RUN.config({ copies: [], jobs: [{ memoryMb, seconds: 1 }] }).jobCpuSeconds,
      ),
    );
  });

  it("names what it adds to an app that runs, once", async () => {
    const { deps, engine, plan } = await provisioned(undefined);
    engine.resources = ["google_cloud_run_v2_service.app"];
    await writeManagedState(deps, plan);
    const { plan: next } = await design(deps, { declared: DECLARED });
    const said = async () => {
      deps.reporter.lines.length = 0;
      await provisionManagedCloud("gcp", deps, { plan: next, engine, secrets: [] });
      return deps.reporter.lines
        .map(({ message }) => message)
        .filter((one) => one.includes("this adds to"));
    };
    expect(await said()).toEqual([
      "Since the last provision from this computer, this adds to the app, beside its web process: the workers mailer, beat and clock and the cron jobs report and tick. They start with the next deploy.",
    ]);
    expect(await said()).toEqual([]);
    // As on another computer, which has only the repository's files.
    await rm(join(deps.paths.stateDir), { recursive: true, force: true });
    expect(await said()).toEqual([]);
  });

  it("says to merge first when the old workflow doesn't fit what it changes", async () => {
    const { deps, engine, plan } = await provisioned(DECLARED);
    const type = "google_cloud_run_v2_worker_pool";
    const address = `${type}.worker["mailer"]`;
    const label = (single: string) => ({ labels: { "opscrew-single": single } });
    const provisionWith = async (action: "update" | "delete", after: unknown, was = "false") => {
      engine.pending = [{ address, type, name: "worker", provider: "google", action }];
      engine.pendingJson = [{ address, type, change: { before: label(was), after } }];
      const input = { plan, engine, githubRepo: "acme/shop", secrets: [] };
      const { mergeFirst = "" } = await runGcpProvision(deps, input);
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const asked = requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "";
      return { asked, last: mergeFirst };
    };
    const single = await provisionWith("update", label("true"));
    const twice = await provisionWith("update", label("false"), "true");
    const gone = await provisionWith("delete", null);
    const other = await provisionWith("update", label("false"));
    for (const { asked, last } of [single, twice, gone]) {
      expect(asked).toMatch(/Merge the deploy workflow.*before you push anything else.*mailer/);
      expect(last).toContain("mailer");
    }
    expect(single.asked).toContain("mailer may run only once");
    expect(twice.asked).toContain("mailer may run twice for a moment");
    expect(gone.asked).toContain("mailer goes");
    expect(`${other.asked} ${other.last}`).not.toContain("Merge the deploy workflow");
  });

  it("says that the deploys' rights change for an app from before", async () => {
    const { deps, engine, plan, infra } = await provisioned(DECLARED);
    expect(await infra("iam.tf")).not.toContain('"google_project_iam_member" "deploy_role"');
    const type = "google_project_iam_member";
    const role = { address: `${type}.deploy_role`, type, name: "deploy_role", provider: "google" };
    const asked = async () => {
      await runGcpProvision(deps, { plan, engine, githubRepo: "acme/shop", secrets: [] });
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      return requests.filter(({ kind }) => kind === "iac-apply").at(-1);
    };
    // As the real engine says of a plan that deletes something.
    const { plan: planned } = engine;
    engine.plan = async (...input) => {
      const summary = await planned(...input);
      return { ...summary, hasDestroy: summary.changes.some(({ action }) => action === "delete") };
    };
    engine.pending = [{ ...role, action: "delete" }];
    const request = await asked();
    expect(request?.details).toContain("in place of their role on the project");
    expect(request?.allowDestroy).toBe(true);
    engine.pending = [{ ...role, address: `${type}.other`, name: "other", action: "create" }];
    expect((await asked())?.details).not.toContain("their role on the project");
  });

  it("compares them with what Google Cloud has, and asks after each for a status and its logs", async () => {
    const { deps, engine, plan, cloud } = await provisioned(DECLARED);
    const drifted = async () => {
      const { files } = await runGcpDrift(deps, { plan, engine, githubRepo: "acme/shop" });
      return [...files.changed, ...files.created].filter((one) => /processes/.test(one));
    };
    expect(await drifted()).toEqual([]);
    await writeFile(join(deps.paths.root, plan.infra.dir, "processes.tf"), "# Nothing.\n");
    expect(await drifted()).toEqual([expect.stringContaining("processes.tf")]);

    const input = { plan, connector: cloud, engine, allowWorkspaceFallback: true };
    await runGcpStatus(deps, input);
    await runGcpLogs(deps, input);
    const names = { workers: ["mailer", "beat", "clock"], jobs: ["report", "tick"] };
    const asked = (method: string) => cloud.calls.findLast((one) => one.method === method)?.input;
    expect(asked("readStatus")).toMatchObject(names);
    expect(asked("readLogs")).toMatchObject({ beside: names });
  });
});

/** What goes wrong in one run: see `__fixtures__/cloud_run.py`. */
type Wrong = Partial<
  Record<
    | "fails"
    | "cancels"
    | "silent"
    | "gone"
    | "refuses"
    | "turns"
    | "breaks"
    | "denied"
    | "loses"
    | "starts",
    string[]
  >
> & {
  /** The run ends before it puts anything back. */
  ends?: boolean;
};
interface Template {
  serviceAccount?: string;
  containers: {
    image: string;
    args?: string[];
    resources: { limits: { cpu: string; memory: string } };
    env: { name: string; value?: string; valueSource?: unknown }[];
  }[];
}
interface FakeState {
  clock: number;
  twice: string[];
  changes: string[];
  there: Record<
    string,
    {
      template: Template & { template?: Template };
      scaling?: { manualInstanceCount?: number };
      labels?: Record<string, string>;
      _copies: { image: string; gone: number | null }[];
    }
  >;
}

/**
 * Deploys each image in turn to one fake Google Cloud, and undoes one that fails. `wrong` is what goes
 * wrong, by the run's index, with a worker or job by its name in the plan and `web` for the app.
 */
async function cloudAfter(
  { workflow, rights }: { workflow: string; rights: readonly string[] },
  images: readonly string[],
  wrong: Readonly<Record<number, Wrong>> = {},
  singles: readonly string[] = ["beat", "clock"],
  held: readonly string[] = [],
  woken: readonly string[] = [],
) {
  const folder = (
    await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-run-"))
  ).replaceAll("\\", "/");
  made.push(folder);
  const fake = await readFile(new URL("./__fixtures__/cloud_run.py", import.meta.url), "utf8");
  const steps = stepsOf(workflow);
  const at = (start: string) => steps.findIndex(({ name }) => name.startsWith(start));
  const mine = steps.slice(at("Check that"));
  const listed = JSON.parse(mine[0]?.env?.EXPECTED ?? "[]") as { what: string; path: string }[];
  const web = `services/${steps[at("Deploy container")]?.env?.SERVICE_NAME}`;
  /** What a worker or job of the plan is called at Google Cloud. */
  const pathOf = (name: string) =>
    name === "web" ? web : (listed.find(({ what }) => what.endsWith(` ${name}`))?.path ?? name);
  const idOf = (text: string) => {
    const [name = "", ...rest] = text.split(" ");
    return [pathOf(name).split("/")[1], ...rest].join(" ");
  };
  const state = `${folder}/state.json`;
  const read = async () => JSON.parse(await readFile(state, "utf8")) as FakeState;
  const start = {
    ...{ clock: 1000, twice: [], changes: [], there: {}, rights },
    singles: Object.fromEntries(singles.map((name) => [pathOf(name), "true"])),
    held: held.map(pathOf),
    woken: woken.map(pathOf),
  };
  await writeFile(state, JSON.stringify(start));
  const logs: string[] = [];
  let failed = false;
  for (const [index, image] of images.entries()) {
    failed = false;
    const temp = `${folder}/run-${index}`;
    await mkdir(temp);
    const none = {
      fails: [],
      cancels: [],
      silent: [],
      gone: [],
      refuses: [],
      turns: [],
      breaks: [],
      denied: [],
      loses: [],
    };
    const { ends = false, ...kinds } = wrong[index] ?? {};
    const goesWrong = Object.entries(kinds).map(([kind, all]) => [kind, all.map(idOf)]);
    const before = await read();
    await writeFile(
      state,
      JSON.stringify({ ...before, ...none, ...Object.fromEntries(goesWrong), changes: [] }),
    );
    const filled = (text: string) =>
      text
        .replaceAll("${{ '${{' }}", "\u0000")
        .replaceAll("${{ steps.build.outputs.image }}", image)
        .replaceAll("${{ vars.GCP_PROJECT_ID }}", "acme-1")
        .replaceAll("\u0000", "${{");
    for (const step of mine) {
      if ((step.if !== undefined) !== failed || (failed && ends)) continue;
      const env = Object.entries(step.env ?? {}).map(([name, value]) => [name, filled(value)]);
      // gcloud, which deploys the web process and waits for it.
      const program = step.name.startsWith("Deploy container")
        ? `image = os.environ["IMAGE_REF"]
urllib.request.urlopen(urllib.request.Request("https://run.googleapis.com/v2/projects/acme-1/locations/europe-west1/services/" + os.environ["SERVICE_NAME"] + "?updateMask=template", method="PATCH", headers={"Authorization": "Bearer synthetic"}, data=json.dumps({"template": {"containers": [{"image": image}]}}).encode()), timeout=1)
time.sleep(60)
state = json.load(urllib.request.urlopen(urllib.request.Request("https://run.googleapis.com/v2/projects/acme-1/locations/europe-west1/services/" + os.environ["SERVICE_NAME"], headers={"Authorization": "Bearer synthetic"}), timeout=1))["terminalCondition"]["state"]
raise SystemExit(0 if state == "CONDITION_SUCCEEDED" else 1)`
        : step.run;
      const file = `${temp}/step.py`;
      await writeFile(file, `${fake}\n${program}`);
      const ran = spawnSync(python ?? "", ["-u", file], {
        encoding: "utf8",
        env: {
          ...process.env,
          ...Object.fromEntries(env),
          FAKE_CLOUD: state,
          RUNNER_TEMP: temp,
          GITHUB_RUN_ID: "77",
          GITHUB_RUN_ATTEMPT: String(index + 1),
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
  const there = (name: string) => now.there[pathOf(name)];
  /** The image of each copy that runs. */
  const running = (name: string) =>
    (there(name)?._copies ?? []).filter(({ gone }) => gone === null).map(({ image }) => image);
  const imageOf = (name: string) => {
    const template = there(name)?.template;
    return (template?.template ?? template)?.containers[0]?.image;
  };
  const changes = now.changes.map((one) => {
    const [what, id] = one.split(" ");
    const name = [...listed.map((part) => part.what.split(" ").at(-1) ?? ""), "web"].find(
      (own) => pathOf(own).split("/")[1] === id,
    );
    return `${what} ${name}`;
  });
  return { now, there, running, imageOf, changes, failed, log: logs.join("\n") };
}

describe.skipIf(python === undefined)("a deploy of the workers and jobs on Cloud Run", () => {
  it("gives each the release, with its command, size and settings", async () => {
    const shop = await provisioned(DECLARED);
    const { now, there, running, failed, log } = await cloudAfter(shop, ["app:1", "app:2"]);
    expect(failed, log).toBe(false);
    for (const name of ["mailer", "beat", "clock"]) expect(running(name)).toEqual(["app:2"]);
    expect(now.twice).toEqual([]);

    const mailer = there("mailer");
    expect(mailer?.scaling).toEqual({ scalingMode: "MANUAL", manualInstanceCount: 2 });
    expect(mailer?.template).toMatchObject({ serviceAccount: "runtime" });
    const [container] = mailer?.template.containers ?? [];
    expect(container).toMatchObject({
      args: ["node", "m.js"],
      resources: { limits: { cpu: "1", memory: "700Mi" } },
    });
    expect(container?.env).toContainEqual({ name: "OPSCREW_DEPLOY", value: "77-2" });
    const secret = container?.env.find(({ name }) => name === "DATABASE_URL");
    expect(secret?.valueSource).toMatchObject({ secretKeyRef: { version: "latest" } });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the worker's own text.
    const beat = ["sh", "-c", "exec node b.js --at '${{ x }}' $HOME"];
    expect(there("beat")?.template.containers[0]?.args).toEqual(beat);
    expect(there("tick")?.template).toMatchObject({
      ...{ taskCount: 1, parallelism: 1 },
      template: {
        // Google repeats a run that failed three times when nothing says otherwise.
        ...{ maxRetries: 0, timeout: "300s", serviceAccount: "runtime" },
        containers: [{ image: "app:2", args: ["sh", "-c", "node t.js && node u.js"] }],
      },
    });
  });

  // A move keeps the workers stopped until the app's data is there.
  it("gives a worker that OpsCrew stopped the release, and no copy", async () => {
    const shop = await provisioned(DECLARED);
    const wrong = { 1: { fails: ["clock app:2"] } };
    for (const images of [["app:1"], ["app:1", "app:2"]]) {
      const after = await cloudAfter(shop, images, wrong, undefined, ["mailer", "beat"]);
      expect(after.failed, after.log).toBe(images.length === 2);
      for (const name of ["mailer", "beat"]) {
        expect(after.running(name), after.log).toEqual([]);
        expect(after.imageOf(name)).toBe("app:1");
        expect(after.there(name)?.scaling?.manualInstanceCount).toBe(0);
        expect(after.log).toContain(`The worker ${name} stays stopped`);
        expect(after.log).not.toContain(`${name} may not run`);
      }
      expect(after.running("clock")).toEqual(["app:1"]);
    }
  });

  it("keeps a worker running that somebody started by hand after OpsCrew stopped it", async () => {
    const shop = await provisioned(DECLARED);
    const stopped = ["mailer", "beat"];
    const one = await cloudAfter(shop, ["app:1"], {}, undefined, stopped, stopped);
    expect(one.failed, one.log).toBe(false);
    expect(one.log).not.toContain("stays stopped");
    for (const name of stopped) expect(one.running(name), one.log).toEqual(["app:1"]);
    expect(one.there("mailer")?.scaling?.manualInstanceCount).toBe(2);
    // One that may run only once stops for its new version. A run that is cut there leaves it to the next.
    const cut = { 0: { refuses: ["beat"], ends: true } };
    const next = await cloudAfter(shop, ["app:1", "app:2"], cut, undefined, stopped, stopped);
    expect(next.failed, next.log).toBe(false);
    expect(next.running("beat"), next.log).toEqual(["app:2"]);
    expect(next.there("beat")?.labels).toEqual({ "opscrew-single": "true" });
  });

  // GitHub ends a cancelled run after five minutes: what is left then should do the least harm.
  it("puts everything back when one of them fails, first a single worker that it stopped", async () => {
    const shop = await provisioned(DECLARED);
    const { now, running, imageOf, changes, failed, log } = await cloudAfter(
      shop,
      ["app:1", "app:2"],
      { 1: { fails: ["clock app:2"] } },
    );
    expect(failed).toBe(true);
    expect(log).toMatch(
      /The worker clock didn't start::Google Cloud says of it: The container ended\./,
    );
    for (const name of ["mailer", "beat", "clock"]) {
      expect(running(name), log).toEqual(["app:1"]);
      expect(log).toContain(`The worker ${name} has the version before it again`);
    }
    for (const name of ["web", "report", "tick"]) expect(imageOf(name)).toBe("app:1");
    expect(log).toContain("The web process is back");
    expect(now.twice).toEqual([]);
    expect(changes).toEqual([
      ...["release web", "release mailer", "release report", "release tick"],
      ...["stop beat", "release beat", "stop clock", "release clock"],
      ...["stop clock", "release clock", "release web", "release mailer"],
      ...["release report", "release tick", "stop beat", "release beat"],
    ]);
    expect(log.indexOf("The worker clock goes back to app:1")).toBeGreaterThan(0);
  });

  it("puts the web process back when its new version doesn't start", async () => {
    const shop = await provisioned(DECLARED);
    const { imageOf, changes, log } = await cloudAfter(shop, ["app:1", "app:2"], {
      1: { fails: ["web app:2"] },
    });
    expect(changes).toEqual(["release web", "release web"]);
    expect(imageOf("web")).toBe("app:1");
    expect(log).toContain("The web process is back");
  });

  it.each(["web", "mailer", "clock"])("deploys again after a deploy of %s failed", async (name) => {
    const shop = await provisioned(DECLARED);
    // GitHub's five minutes were over before anything was put back.
    const wrong = { 1: { fails: [`${name} app:2`], ends: true } };
    const after = await cloudAfter(shop, ["app:1", "app:2", "app:3"], wrong);
    expect(after.failed, after.log).toBe(false);
    for (const worker of ["mailer", "beat", "clock"]) {
      expect(after.running(worker)).toEqual(["app:3"]);
    }
    for (const other of ["web", "report", "tick"]) expect(after.imageOf(other)).toBe("app:3");
  });

  // A cancelled run ends while Google Cloud goes on with what it was asked for.
  it.each(["web", "mailer", "clock", "tick"])(
    "waits for a change of %s that a cancelled run asked for, then puts it back",
    async (name) => {
      const shop = await provisioned(DECLARED);
      const wrong = { 1: { cancels: [`${name} app:2`] } };
      const { now, running, imageOf, log } = await cloudAfter(shop, ["app:1", "app:2"], wrong);
      expect(now.twice).toEqual([]);
      for (const worker of ["mailer", "beat", "clock"]) {
        expect(running(worker), log).toEqual(["app:1"]);
      }
      for (const other of ["web", "report", "tick"]) expect(imageOf(other), log).toBe("app:1");
    },
  );

  it("puts a single worker back that an earlier run left stopped", async () => {
    const shop = await provisioned(DECLARED);
    const { running, log } = await cloudAfter(shop, ["app:1", "app:2", "app:3"], {
      1: { refuses: ["clock"] },
      2: { fails: ["clock app:3"] },
    });
    expect(running("clock"), log).toEqual(["app:1"]);
    expect(log).not.toContain("No version of clock ran before it");
  });

  it("says that a workflow doesn't fit the infrastructure, before it changes anything", async () => {
    const shop = await provisioned(DECLARED);
    // Since the workflow was written, provision made a worker single, or took it away.
    const single = await cloudAfter(shop, ["app:1"], {}, ["mailer", "beat", "clock"]);
    expect(single.log).toMatch(/worker mailer doesn't fit.*merge the deploy workflow/);
    const gone = await cloudAfter(shop, ["app:1"], { 0: { gone: ["mailer"] } });
    expect(gone.log).toMatch(/worker mailer can't be deployed.*404.*merge the deploy workflow/);
    for (const { failed, now } of [single, gone]) {
      expect(failed).toBe(true);
      expect(now.changes).toEqual([]);
    }
  });

  it("may change the app's own service, workers and jobs, and nothing else in the project", async () => {
    const { workflow, rights } = await provisioned(DECLARED);
    const steps = stepsOf(workflow);
    const checks = steps.find(({ name }) => name.startsWith("Check that"));
    const own = JSON.parse(checks?.env?.EXPECTED ?? "[]") as { path: string }[];
    const service = `services/${checks?.env?.SERVICE_NAME}`;
    expect([...rights].sort()).toEqual([service, ...own.map(({ path }) => path)].sort());
    const alone = await provisioned(undefined);
    expect(alone.rights).toEqual([service]);

    // Another app's job of the same project, in this app's workflow.
    const tick = own.at(-1)?.path ?? "";
    const other = "jobs/opscrew-job-other-prod-tick-0a1b2c";
    const { now, failed, log } = await cloudAfter(
      { workflow: workflow.replaceAll(tick, other), rights },
      ["app:1"],
    );
    expect(failed).toBe(true);
    expect(log).toContain(
      `The deploy's login has no rights on ${other}, or it is gone. Was a run of`,
    );
    expect(now.changes).toEqual([]);
  });

  it("stops at once, and says what to run, when its login has no rights", async () => {
    const shop = await provisioned(DECLARED);
    const { now, failed, log } = await cloudAfter(shop, ["app:1"], { 0: { denied: ["mailer"] } });
    expect(failed).toBe(true);
    expect(log).toMatch(/worker mailer can't be deployed::.*HTTP 403.*run opscrew provision/);
    expect(now.changes).toEqual([]);
    expect(now.clock).toBeLessThan(1060);
    // Rights that went during the deploy.
    const later = await cloudAfter(shop, ["app:1", "app:2"], { 1: { loses: ["mailer"] } });
    expect(later.log).toMatch(
      /worker mailer didn't get the new version::HTTP 403.*no rights on .*run this workflow again some minutes later, and a single worker that this run stopped stays stopped until then/,
    );
    expect(later.imageOf("web")).toBe("app:1");
    expect(later.now.clock - 1000).toBeLessThan(900);
  });

  it.skipIf(process.platform === "win32")("says so for the web process, too", async () => {
    const { workflow } = await provisioned(undefined);
    const { run = "" } = stepsOf(workflow).find(({ name }) => /^Deploy container/.test(name)) ?? {};
    const deployed = async (answer: string, status: number) => {
      const temp = await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-run-"));
      made.push(temp);
      const fakes = `gcloud() { echo "${answer}" >&2; return ${status}; }\n`;
      const env = { ...process.env, RUNNER_TEMP: temp, SERVICE_NAME: "shop", REGION: "r" };
      const ran = spawnSync("bash", ["-e", "-c", `${fakes}${run}`], {
        encoding: "utf8",
        env: { ...env, IMAGE_REF: "app:1", APP_SETTINGS: "", APP_SECRETS: "" },
      });
      return { status: ran.status, said: ran.stdout };
    };
    expect(await deployed("Done.", 0)).toEqual({ status: 0, said: "Done.\n" });
    const other = await deployed("The container failed to start.", 1);
    expect(other).toEqual({ status: 1, said: "The container failed to start.\n" });
    const refused = await deployed("PERMISSION_DENIED: Permission 'run.services.get' denied", 1);
    expect(refused.status).toBe(1);
    expect(refused.said).toMatch(
      /::error title=The deploy has no rights::.*run this workflow again some minutes later.*opscrew provision/,
    );
  });

  it("looks again right before it changes a worker, which a provision may have made single", async () => {
    const shop = await provisioned(DECLARED);
    const { now, running, changes, log } = await cloudAfter(shop, ["app:1", "app:2"], {
      1: { turns: ["mailer"] },
    });
    expect(log).toMatch(/The worker mailer didn't get the new version.*merge the deploy workflow/);
    expect(running("mailer")).toEqual(["app:1"]);
    expect(changes).toEqual(["release web", "release web"]);
    expect(now.twice).toEqual([]);
  });

  it("checks that before the release command, which may change the database", async () => {
    const project = await managedCloudProject("gcp", {
      deployed: false,
      facts: { build: { releaseCommand: "node migrate.js" } },
    });
    const { plan } = await design(project.deps, { declared: DECLARED });
    await provisionManagedCloud("gcp", project.deps, {
      plan,
      engine: project.engine,
      secrets: [],
    });
    const file = join(project.deps.paths.root, plan.cicd.workflowPath);
    const names = stepsOf(await readFile(file, "utf8")).map(({ name }) => name.split(" ")[0]);
    expect(names.slice(-5)).toEqual(["Check", "Run", "Deploy", "Give", "Put"]);
  });

  it("changes a job also when a run of it starts right before", async () => {
    const shop = await provisioned(DECLARED);
    const { imageOf, failed, log } = await cloudAfter(shop, ["app:1", "app:2"], {
      0: { starts: ["tick"] },
      1: { starts: ["tick"], fails: ["mailer app:2"] },
    });
    expect(failed).toBe(true);
    expect(log).not.toContain("changed meanwhile");
    expect(log).toContain("The scheduled job tick gets app:2.");
    expect(imageOf("tick"), log).toBe("app:1");
  });

  it("doesn't count a worker as running when Google Cloud doesn't say so", async () => {
    const shop = await provisioned(DECLARED);
    const { failed, log } = await cloudAfter(shop, ["app:1", "app:2"], {
      1: { silent: ["mailer"] },
    });
    expect(failed).toBe(true);
    expect(log).toContain("Google Cloud didn't say how it is: HTTP 503");
    expect(log).toContain("mailer may not run");
    expect(log).not.toContain("mailer is back");
  });

  it("puts the others back when Google Cloud's answer about one breaks off", async () => {
    const shop = await provisioned(DECLARED);
    const { running, imageOf, log } = await cloudAfter(shop, ["app:1", "app:2"], {
      1: { breaks: ["mailer"] },
    });
    expect(log).toContain("no answer (IncompleteRead)");
    expect(log).toContain("mailer may not run");
    for (const worker of ["beat", "clock"]) expect(running(worker)).toEqual(["app:1"]);
    for (const other of ["web", "report", "tick"]) expect(imageOf(other)).toBe("app:1");
  });

  it("goes back to the last version that started, not to one an earlier run left", async () => {
    const shop = await provisioned(DECLARED);
    const { running, imageOf, there, log } = await cloudAfter(shop, ["app:1", "app:2", "app:3"], {
      1: { fails: ["mailer app:2", "clock app:2"], ends: true },
      2: { fails: ["mailer app:2", "clock app:2", "clock app:3"] },
    });
    for (const name of ["mailer", "clock"]) expect(running(name), log).toEqual(["app:1"]);
    expect(there("mailer")?.template.serviceAccount).toBe("runtime");
    // Those of the run before that did start.
    expect(running("beat")).toEqual(["app:2"]);
    expect(imageOf("web")).toBe("app:2");
    expect(log).toContain("mailer is back");
    const web = await cloudAfter(shop, ["app:1", "app:2", "app:3"], {
      1: { fails: ["web app:2"], ends: true },
      2: { fails: ["web app:2", "web app:3"] },
    });
    expect(web.imageOf("web")).toBe("app:1");
    expect(web.log).toContain("The web process is back");
  });

  it("says that one is back only when it is", async () => {
    const shop = await provisioned(DECLARED);
    // The version before it doesn't start any more.
    const { log } = await cloudAfter(shop, ["app:1", "app:2"], {
      1: { fails: ["beat app:1", "beat app:2"] },
    });
    expect(log).toContain("mailer is back");
    expect(log).not.toContain("beat is back");
    expect(log).toContain("beat may not run");
    // Before the first release, all had only Google's sample.
    const first = await cloudAfter(shop, ["app:1"], { 0: { fails: ["clock app:1"] } });
    expect(first.log).not.toContain("is back");
    expect(first.log).toContain("No version of clock ran before it");
    expect(first.running("clock")).toEqual([]);
    expect(first.log).toContain("The web process keeps the new version, which runs.");
    expect(first.log).not.toContain("may be down");
    const web = await cloudAfter(shop, ["app:1"], { 0: { fails: ["web app:1"] } });
    expect(web.log).toContain("The app may be down until a deploy works");
  });
});
