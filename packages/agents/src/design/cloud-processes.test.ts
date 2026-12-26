/**
 * Workers and scheduled jobs on the server an app has at AWS, Azure or Google Cloud (feature 110):
 * what `design` offers, and what the next `provision` writes and names. The clouds are fakes.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  type ProjectFacts,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAwsDesign } from "../aws/design";
import { runAzureDesign } from "../azure/design";
import { runGcpDesign } from "../gcp/design";
import { generatedValuesFile } from "../shared/app-secrets";
import type { TestPhaseDeps } from "../testing/deps";
import {
  type ManagedCloudProject,
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";
import { requireCronInImage } from "./cloud-processes";

const SERVERS = [
  {
    id: "aws",
    compute: "ec2-compose",
    address: "aws_instance.app",
    // Runs both too, and Lambda refuses a worker (../aws/processes.test.ts).
    web: "ecs-fargate",
  },
  {
    id: "azure",
    compute: "vm-compose",
    address: "azurerm_linux_virtual_machine.app",
    // Its Container Apps runs both too (../azure/processes.test.ts).
    web: "app-service",
  },
  {
    id: "gcp",
    compute: "compute-engine",
    address: "google_compute_instance.app",
    // Runs both too (../gcp/processes.test.ts), so no compute of Google Cloud drops both.
    web: "cloud-run",
  },
] as const;
type Cloud = (typeof SERVERS)[number]["id"];

function design(
  id: Cloud,
  deps: TestPhaseDeps,
  options: { setFlags?: string[]; preset?: string; declared?: DeclaredApp } = {},
) {
  const { preset = "balanced", ...rest } = options;
  const input = { optionId: `${id}-${preset}`, allowWorkspaceFallback: true, ...rest };
  if (id === "aws") return runAwsDesign(deps, input);
  return id === "azure" ? runAzureDesign(deps, input) : runGcpDesign(deps, input);
}

const FACTS: Partial<ProjectFacts> = {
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

const jobs = (...cron: { name: string; schedule: string; command?: string; route?: string }[]) =>
  DeclaredAppSchema.parse({ schemaVersion: 1, processes: { cron } });

const text = (plan: DeployPlan, deps: TestPhaseDeps) =>
  readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");

describe.each(SERVERS)("design of an app with workers and jobs on $id's $compute", (cloud) => {
  const { id, compute, web } = cloud;
  const setFlags = [`compute=${compute}`];
  const onWeb = { setFlags: [`compute=${web}`] };
  const whereDropped = it.runIf(id === "azure");

  it("plans both, with the jobs' secret and a server that is large enough", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
    const { plan, warnings, lines } = await design(id, deps, { setFlags });
    expect(plan.target).toMatchObject({ provider: id, compute });
    expect(plan.processes.workers).toMatchObject([{ name: "worker", enabled: true }]);
    expect(plan.processes.cron).toMatchObject([
      { name: "cleanup", schedule: "0 3 * * *", route: "/api/cron/cleanup", enabled: true },
    ]);
    expect(plan.app.env).toContainEqual({ name: "CRON_SECRET", secret: true, source: "generated" });
    // What starts the jobs is added to the image, and the renderer needs to know its tools.
    expect(plan.app.build).toBeDefined();
    expect(warnings.join("\n")).not.toMatch(/won't run there|too little memory/);
    expect(lines.join("\n")).toMatch(/^The server \(.*\) also runs worker \(\d+ MB\) and /m);
  });

  it("refuses a schedule that no target runs, and names the job", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false });
    const declared = jobs({ name: "report", schedule: "0 0 * * 07", command: "node r.js" });
    await expect(design(id, deps, { setFlags, declared })).rejects.toThrow(/report/);
  });

  it("leaves the plan without build and secret when the app has neither", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false });
    const { plan, lines } = await design(id, deps, { setFlags });
    expect(plan.processes).toEqual({ workers: [], cron: [] });
    expect(plan.app.build).toBeUndefined();
    expect(plan.app.env.map(({ name }) => name)).not.toContain("CRON_SECRET");
    expect(lines.join("\n")).not.toContain("also runs");
  });

  it("keeps the size of the server that runs the app, and says what to choose", async () => {
    const small = {
      aws: "compute.instanceType=t4g.micro",
      azure: "compute.vmSize=Standard_B2ats_v2",
      gcp: "compute.machineType=e2-micro",
    }[id];
    const made = await managedCloudProject(id, { deployed: false, setFlags: [...setFlags, small] });
    await writeManagedState(made.deps, made.plan);
    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      processes: { workers: [{ name: "mailer", command: "node m.js", memoryMb: 512 }] },
    });
    const { plan, warnings } = await design(id, made.deps, { declared });
    const [setting = "", size = ""] = small.split("=");
    const key = setting.replace("compute.", "");
    if (!("components" in plan.target)) throw new Error("not a cloud's plan");
    expect(plan.target.components.compute?.config[key]).toBe(size);
    expect(warnings.join("\n")).toMatch(
      new RegExp(
        `The server \\(${size}, 1 GB\\) has too little memory .*mailer .*--set ${setting}=`,
      ),
    );
  });

  it("keeps the size of the server that runs the app once its last worker is off, and says so", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false });
    const mailer = (enabled: boolean) =>
      DeclaredAppSchema.parse({
        schemaVersion: 1,
        processes: { workers: [{ name: "mailer", command: "node m.js", memoryMb: 3000, enabled }] },
      });
    const sizeOf = ({ target }: DeployPlan) => {
      const { config = {} } = ("components" in target && target.components.compute) || {};
      return { aws: config.instanceType, azure: config.vmSize, gcp: config.machineType }[id];
    };
    const alone = await design(id, deps, { setFlags, declared: mailer(false) });
    const beside = await design(id, deps, { setFlags, declared: mailer(true) });
    expect(sizeOf(beside.plan)).not.toBe(sizeOf(alone.plan));
    await writeManagedState(deps, beside.plan);
    // Said by each design, until the user chooses one of the two.
    for (const _again of [1, 2]) {
      const { plan, lines } = await design(id, deps, { declared: mailer(false) });
      expect(sizeOf(plan)).toBe(sizeOf(beside.plan));
      const said = lines.filter((line) =>
        line.startsWith("The app keeps what it is deployed with"),
      );
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`=${sizeOf(beside.plan)}`);
      const [, would] = /would choose compute\.\w+=(\S+) for it now/.exec(said[0] ?? "") ?? [];
      expect([undefined, sizeOf(beside.plan)]).not.toContain(would);
    }
  });

  whereDropped(
    "keeps the plan's own ones in a move to it, and says what another compute drops",
    async () => {
      const { deps } = await managedCloudProject(id, { deployed: false });
      const { plan } = await design(id, deps, onWeb);
      expect(plan.target).toMatchObject({ compute: web });
      const processes = {
        workers: [
          {
            ...{ name: "mailer", command: "node m.js", source: "user" as const, count: 1 },
            ...{ single: false, stopGraceSeconds: 30, memoryMb: 256, enabled: true },
          },
        ],
        cron: [{ name: "report", schedule: "@daily", command: "node r.js", enabled: true }],
      };
      await writeArtifact("plan", deps.paths.files.plan, { ...plan, processes });
      const moved = await design(id, deps, { setFlags });
      expect(moved.plan.processes).toMatchObject(processes);

      await writeArtifact("plan", deps.paths.files.plan, { ...plan, processes });
      const stayed = await design(id, deps, onWeb);
      expect(stayed.plan.processes.cron).toEqual([]);
      const dropped = "mailer (node m.js) and report (@daily, node r.js)";
      expect(stayed.warnings.join("\n")).toContain(
        `Only opscrew/plan.yaml had ${dropped}, and this design takes them out of it.`,
      );
      expect(stayed.warnings.join("\n")).toContain("in opscrew/declared.yaml (processes) to keep");
    },
  );

  whereDropped(
    "names what the user changed of the ones it finds, where it takes them out",
    async () => {
      const cronJobs = [
        { schedule: "* * * * *", command: "php cron.php", source: "cron.php" as const },
      ];
      const facts = { ...FACTS, cronJobs };
      const { deps } = await managedCloudProject(id, { deployed: false, facts });
      const { plan } = await design(id, deps, { setFlags });
      const keep = async (processes: DeployPlan["processes"]) => {
        await writeArtifact("plan", deps.paths.files.plan, { ...plan, processes });
        return (await design(id, deps, onWeb)).warnings.join("\n");
      };
      expect(await keep(plan.processes)).not.toContain("Only opscrew/plan.yaml had");
      const changes = { count: 3, memoryMb: 640, stopGraceSeconds: 90 };
      const said = await keep({
        workers: plan.processes.workers.map((worker) => ({ ...worker, ...changes })),
        cron: plan.processes.cron.map((job) => ({ ...job, schedule: "@hourly" })),
      });
      const cron = "cron (@hourly)";
      expect(said).toContain(
        `Only opscrew/plan.yaml had your changes to worker (3 copies, 640 MB, 90 seconds to stop) and ${cron}, and this design takes them out of it.`,
      );
    },
  );

  it("says when it takes out a job on a route that vercel.json doesn't call", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
    const { plan } = await design(id, deps, { setFlags });
    const own = { name: "own", schedule: "@daily", route: "/api/own", enabled: true };
    const withOwn = { ...plan, processes: { ...plan.processes, cron: [own] } };
    const removed = "This design takes the cron job own out of opscrew/plan.yaml";
    for (const flags of [{ setFlags }, onWeb]) {
      await writeArtifact("plan", deps.paths.files.plan, withOwn);
      expect((await design(id, deps, flags)).warnings.join("\n")).toContain(removed);
    }
    await writeArtifact("plan", deps.paths.files.plan, withOwn);
    const declared = jobs({ name: "own", schedule: "@daily", route: "/api/own" });
    const kept = await design(id, deps, { setFlags, declared });
    expect(kept.warnings.join("\n")).not.toContain(removed);
    expect(kept.plan.processes.cron.map(({ name }) => name)).toContain("own");
  });

  whereDropped("keeps them out of the plan on its other compute, and says so", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
    const { plan, warnings } = await design(id, deps, onWeb);
    expect(plan.target).toMatchObject({ compute: web });
    expect(plan.processes.cron).toEqual([]);
    expect(plan.processes.workers.map(({ name }) => name)).toEqual([]);
    expect(warnings.filter((one) => one.includes("won't run there"))).toEqual([
      expect.stringContaining(`opscrew design --set compute=${compute}`),
    ]);
  });
});

describe("the lean design of an app with workers and jobs", () => {
  it.each(["azure", "aws"] as const)("is a server on %s", async (id) => {
    const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
    const { plan } = await design(id, deps, { preset: "lean" });
    expect(plan.target).toMatchObject({ compute: id === "aws" ? "ec2-compose" : "vm-compose" });
    expect(plan.processes.cron).toHaveLength(1);
  });

  it.each(["azure", "aws"] as const)(
    "prices the option on %s with the server that holds them, whose size then stays",
    async (id) => {
      const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
      const { options, plan } = await design(id, deps, { preset: "production-ha" });
      const offered = options.find((one) => one.id === `${id}-lean`);
      const lean = await design(id, deps, { preset: "lean" });
      expect(lean.plan.cost.monthly).toEqual(offered?.cost.monthly);
      expect(plan.cost.monthly).not.toEqual(offered?.cost.monthly);

      // Fewer of them later don't change the server that runs.
      const size = (one: DeployPlan) =>
        "components" in one.target ? one.target.components.compute?.config : undefined;
      const key = id === "aws" ? "instanceType" : "vmSize";
      expect(size(lean.plan)?.[key]).not.toMatch(/micro|B2ats/);
      await writeManagedState(deps, lean.plan);
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        processes: {
          workers: [{ name: "worker", command: "node dist/worker.js", enabled: false }],
        },
      });
      const again = await design(id, deps, { preset: "lean", declared });
      expect(size(again.plan)?.[key]).toBe(size(lean.plan)?.[key]);
    },
  );

  it.each(["azure", "aws"] as const)(
    "stays as it is on %s for a job no image can run",
    async (id) => {
      const { deps } = await managedCloudProject(id, {
        deployed: false,
        facts: { cronJobs: FACTS.cronJobs, services: [], docker: { dockerfile: "Dockerfile" } },
      });
      await writeFile(join(deps.paths.root, "Dockerfile"), "FROM scratch\n");
      // The project's own design is of a compute that runs jobs on Azure, and has said it already.
      await rm(deps.paths.files.plan);
      for (const _again of [1, 2]) {
        const { plan, warnings } = await design(id, deps, { preset: "lean" });
        const { compute } = plan.target as { compute?: string };
        expect(compute).not.toMatch(/compose/);
        const said = warnings.join("\n");
        if (id === "aws") {
          // A function of OpsCrew's calls the route, whatever the image has.
          expect(plan.processes.cron).toMatchObject([{ name: "cleanup", enabled: true }]);
          expect(said).not.toContain("cleanup");
          continue;
        }
        expect(said).toMatch(
          /cron job cleanup calls the app's routes, .*no compute runs such a job/,
        );
        expect(said).not.toContain("won't run there");
      }
    },
  );

  it("leaves an app that runs on App Service there, and says what doesn't run", async () => {
    const { deps } = await managedCloudProject("azure", { deployed: false });
    const { plan: first } = await design("azure", deps, { preset: "lean" });
    expect(first.target).toMatchObject({ compute: "app-service" });
    const web = { mode: "managed", type: "azurerm_linux_web_app", name: "app" };
    await writeManagedState(deps, first, {
      resources: [{ ...web, instances: [{ attributes: {} }] }],
    });
    const declared = jobs({ name: "report", schedule: "@daily", command: "node r.js" });
    const { plan, warnings } = await design("azure", deps, { preset: "lean", declared });
    expect(plan.target).toMatchObject({ compute: "app-service" });
    expect(plan.processes.cron).toEqual([]);
    expect(warnings.join("\n")).toMatch(
      /On Azure App Service, .*the cron job report won't run there.*--set compute=vm-compose/,
    );
  });
});

describe.each(SERVERS)("provision of an app on $id's $compute", ({ id, compute, address }) => {
  const outputs = { app_endpoint: "app.example.com", instance_public_ip: "203.0.113.7" };

  /** The files a deploy reads for the workers and the jobs. */
  const written = async ({ deps, plan }: ManagedCloudProject) =>
    id === "aws"
      ? await readFile(join(deps.paths.root, "opscrew/runtime/compose.yaml"), "utf8")
      : await text(plan, deps);

  it("names what it adds to an app that runs until it is there, and renders the same without them", async () => {
    const made = await managedCloudProject(id, {
      deployed: false,
      setFlags: [`compute=${compute}`],
      facts: { envVars: [], services: [] },
      outputs,
    });
    const { deps, engine } = made;
    engine.resources = [address];
    const provision = async (plan: DeployPlan, options: { planOnly?: boolean } = {}) => {
      deps.reporter.lines.length = 0;
      await writeArtifact("plan", deps.paths.files.plan, plan);
      await provisionManagedCloud(id, deps, { plan, engine, secrets: [], ...options });
      const said = deps.reporter.lines.map(({ message }) => message);
      return said.filter((one) => one.includes("this adds to the app's server"));
    };
    expect(await provision(made.plan)).toEqual([]);
    const before = await written(made);
    expect(before).not.toMatch(/PROCESSES|supercronic/);
    if (id === "gcp") {
      // Without it, Google Cloud refuses every other size for the server.
      const hcl = join(deps.paths.root, made.plan.infra.dir, "compute.tf");
      expect(await readFile(hcl, "utf8")).toContain("allow_stopping_for_update = true");
    }
    const [type = "", name = ""] = address.split(".");
    await writeManagedState(deps, made.plan, {
      resources: [{ mode: "managed", type, name, instances: [{ attributes: {} }] }],
    });

    // Also a key of a workflow, a Compose file and the crontab's job, which is no worker of the app.
    const workers = ["mailer", "jobs", "services", "report"].map((name) => ({
      name,
      command: "node m.js",
    }));
    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      processes: {
        workers,
        cron: [{ name: "nightly", schedule: "@daily", command: "node r.js" }],
      },
    });
    const { plan } = await design(id, deps, { setFlags: [`compute=${compute}`], declared });
    const added = [
      "Since the last provision from this computer, this adds to the app's server, beside its web process: the workers mailer, jobs, services and report and the cron job nightly. They start with the next deploy.",
    ];
    // A plan alone already writes the files, and the run that asks for its approval says it again.
    expect(await provision(plan, { planOnly: true })).toEqual(added);
    expect(await provision(plan)).toEqual(added);
    const after = await written(made);
    expect(after).toContain("mailer");
    expect(after).toContain("supercronic");
    expect(await provision(plan)).toEqual([]);
    // On another computer, the files say what runs.
    await rm(generatedValuesFile(deps), { force: true });
    expect(await provision(plan, { planOnly: true })).toEqual([]);

    expect(
      await provision({ ...plan, app: made.plan.app, processes: made.plan.processes }),
    ).toEqual([]);
    expect(await written(made)).toBe(before);
  });
});

describe("a job on a route", () => {
  it("is off when the app's own Dockerfile leaves its tools unknown, and says what to write", async () => {
    const { deps } = await managedCloudProject("gcp", {
      deployed: false,
      facts: { ...FACTS, docker: { dockerfile: "Dockerfile" } },
    });
    const file = join(deps.paths.root, "Dockerfile");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "FROM scratch\n");
    // The project's own design has said it already.
    await rm(deps.paths.files.plan);
    const { plan, warnings } = await design("gcp", deps, { setFlags: ["compute=compute-engine"] });
    expect(plan.processes.cron).toMatchObject([{ name: "cleanup", enabled: false }]);
    expect(warnings.join("\n")).toMatch(/cleanup.*give each job a command/);
    expect(warnings.join("\n")).not.toContain("railpack");
  });
});

describe("the Dockerfile that OpsCrew wrote before the app had jobs", () => {
  it("stops provision on EC2, where nothing else adds what starts the jobs", async () => {
    const setFlags = ["compute=ec2-compose"];
    const made = await managedCloudProject("aws", { deployed: false, setFlags, facts: FACTS });
    const { deps, engine } = made;
    const { plan } = await design("aws", deps, { setFlags });
    expect(plan.app.build?.builder).toBe("generated-dockerfile");
    const file = join(deps.paths.root, plan.app.dockerfile);
    const provision = () => provisionManagedCloud("aws", deps, { plan, engine, secrets: [] });

    await writeFile(file, "FROM node\n");
    await expect(provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("lacks supercronic"),
      hint: expect.stringMatching(/`opscrew adapt`.*\bADD --checksum=sha256:\S+ .*supercronic/),
    });
    await expect(provision()).rejects.toMatchObject({
      // An image that a base image or an install script gives it to proves that with one line.
      hint: expect.stringContaining("RUN supercronic -version"),
    });
    const wordpress = {
      ...plan,
      processes: {
        ...plan.processes,
        cron: [
          { name: "wp-cron", schedule: "*/5 * * * *", command: "php wp-cron.php", enabled: true },
        ],
      },
    };
    await expect(requireCronInImage(deps.paths.root, wordpress)).rejects.toMatchObject({
      hint: expect.stringContaining("Without wp-cron, WordPress's scheduled posts"),
    });
    expect(engine.applied).toBe(0);

    await writeFile(file, "FROM node\nADD supercronic /usr/local/bin/supercronic\n");
    await expect(provision()).resolves.toMatchObject({ planSummary: {} });
  });

  it("is written again by adapt once it is deleted", async () => {
    const { deps } = await managedCloudProject("aws", { deployed: false, facts: FACTS });
    const { plan } = await design("aws", deps);
    const codeChanges = plan.codeChanges.map((one) => ({ ...one, status: "applied" as const }));
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, codeChanges });
    const statusOf = async () => {
      const again = await design("aws", deps);
      return again.plan.codeChanges.find(({ kind }) => kind === "dockerfile")?.status;
    };
    const file = join(deps.paths.root, plan.app.dockerfile);
    await writeFile(file, "FROM node\n");
    expect(await statusOf()).toBe("applied");
    await rm(file);
    expect(await statusOf()).toBe("pending");
  });
});
