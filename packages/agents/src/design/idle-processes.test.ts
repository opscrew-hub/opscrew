import { type DeclaredApp, DeclaredAppSchema, type ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { idleProcesses } from "./idle-processes";

const evidence = ["Procfile"];
const NONE = {} as ProjectFacts;
const FOUND = {
  workers: [
    { name: "worker", command: "node w.js", source: "procfile", single: false, evidence },
    { name: "bullmq", source: "library", single: false, evidence: ["dependency:bullmq"] },
  ],
  cronJobs: [{ schedule: "0 3 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
} as unknown as ProjectFacts;

const declared = (processes: unknown): DeclaredApp =>
  DeclaredAppSchema.parse({ schemaVersion: 1, processes });

describe("the workers and cron jobs a managed cloud doesn't run", () => {
  it("names the ones found on Azure and Google Cloud", () => {
    const rest =
      "OpsCrew runs only the web process of an app: the workers worker and bullmq and the cron job cleanup won't run there. Run them somewhere else, or choose a server, where OpsCrew runs them too.";
    expect(idleProcesses("azure", FOUND, undefined)).toBe(`On Azure, ${rest}`);
    expect(idleProcesses("gcp", FOUND, undefined)).toBe(`On Google Cloud, ${rest}`);
  });

  it("names only the cron jobs on AWS, where OpsCrew runs the workers", () => {
    expect(idleProcesses("aws", FOUND, undefined)).toBe(
      "On AWS, OpsCrew runs no scheduled jobs: the cron job cleanup won't run there. Run them somewhere else, or choose a server, where OpsCrew runs them too.",
    );
    const { workers } = FOUND;
    expect(idleProcesses("aws", { ...NONE, workers }, undefined)).toBeUndefined();
  });

  it("names the declared ones too, and none that is turned off", () => {
    const own = declared({
      workers: [
        { name: "worker", command: "node w.js", enabled: false },
        { name: "mailer", command: "node m.js" },
      ],
      cron: [
        { name: "cleanup", schedule: "@daily", command: "node c.js", enabled: false },
        { name: "report", schedule: "@daily", command: "node r.js" },
      ],
    });
    for (const cloud of ["azure", "gcp"] as const) {
      const text = idleProcesses(cloud, FOUND, own);
      expect(text).toContain("the workers bullmq and mailer and the cron job report won't run");
    }
    expect(idleProcesses("aws", FOUND, own)).toContain("the cron job report won't run");
    expect(idleProcesses("aws", NONE, own)).toContain("the cron job report won't run");
  });

  it("says nothing when there are none, or all are turned off", () => {
    const off = declared({
      cron: [{ name: "cleanup", schedule: "@daily", command: "node c.js", enabled: false }],
    });
    const { cronJobs } = FOUND;
    for (const cloud of ["aws", "azure", "gcp"] as const) {
      expect(idleProcesses(cloud, NONE, undefined)).toBeUndefined();
      expect(idleProcesses(cloud, { ...NONE, cronJobs }, off)).toBeUndefined();
    }
  });
});
