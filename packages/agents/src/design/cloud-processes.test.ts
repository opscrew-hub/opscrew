/**
 * Workers and scheduled jobs on the server an app has at AWS, Azure or Google Cloud (feature 110):
 * what `design` offers, and what the next `provision` writes and names. The clouds are fakes.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import type { TestPhaseDeps } from "../testing/deps";
import {
  type ManagedCloudProject,
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";

const SERVERS = [
  { id: "aws", compute: "ec2-compose", address: "aws_instance.app", web: "ecs-fargate" },
  {
    id: "azure",
    compute: "vm-compose",
    address: "azurerm_linux_virtual_machine.app",
    web: "container-apps",
  },
  {
    id: "gcp",
    compute: "compute-engine",
    address: "google_compute_instance.app",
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

  it("keeps them out of the plan on its other compute, and says so", async () => {
    const { deps } = await managedCloudProject(id, { deployed: false, facts: FACTS });
    const { plan, warnings } = await design(id, deps);
    expect(plan.target).toMatchObject({ compute: web });
    expect(plan.processes.cron).toEqual([]);
    expect(plan.processes.workers.map(({ name }) => name)).toEqual(id === "aws" ? ["worker"] : []);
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

  it("names what it adds to an app that runs, once, and renders the same without them", async () => {
    const made = await managedCloudProject(id, {
      deployed: false,
      setFlags: [`compute=${compute}`],
      facts: { envVars: [], services: [] },
      outputs,
    });
    const { deps, engine } = made;
    engine.resources = [address];
    const provision = async (plan: DeployPlan) => {
      deps.reporter.lines.length = 0;
      await writeArtifact("plan", deps.paths.files.plan, plan);
      await provisionManagedCloud(id, deps, { plan, engine, secrets: [] });
      const said = deps.reporter.lines.map(({ message }) => message);
      return said.filter((one) => one.startsWith("This adds to the app's server"));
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

    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      processes: {
        workers: [{ name: "mailer", command: "node m.js" }],
        cron: [{ name: "report", schedule: "@daily", command: "node r.js" }],
      },
    });
    const { plan } = await design(id, deps, { setFlags: [`compute=${compute}`], declared });
    expect(await provision(plan)).toEqual([
      "This adds to the app's server, beside its web process: the worker mailer and the cron job report. They start with the next deploy.",
    ]);
    const after = await written(made);
    expect(after).toContain("mailer");
    expect(after).toContain("supercronic");
    expect(await provision(plan)).toEqual([]);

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
    const { plan, warnings } = await design("gcp", deps, { setFlags: ["compute=compute-engine"] });
    expect(plan.processes.cron).toMatchObject([{ name: "cleanup", enabled: false }]);
    expect(warnings.join("\n")).toMatch(/cleanup.*give each job a command/);
    expect(warnings.join("\n")).not.toContain("railpack");
  });
});
