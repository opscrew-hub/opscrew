import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { keptHealthTimeout } from "../design/strategy";
import { movePlan } from "../testing";
import { isMoveCompute, movedCache, movedDatabase, requireMovable } from "./managed-check";

const base = movePlan();
const [db] = base.services;
const withServices = (...services: object[]) =>
  ({ ...base, services: [...base.services, ...services] }) as unknown as DeployPlan;
const service = (kind: string, name = kind, options = {}) => ({
  ...db,
  kind,
  name,
  version: "8",
  options,
});

describe("what a move to a cloud takes (feature 104)", () => {
  it("takes one database, a cache and files in a bucket", () => {
    const plan = withServices(service("valkey", "cache"));
    expect(() => requireMovable(plan, "aws", "AWS")).not.toThrow();
    expect(movedDatabase(plan)?.name).toBe("db");
    expect(movedCache(plan)?.name).toBe("cache");
    expect(() => requireMovable(DeployPlanSchema.parse(base), "aws", "AWS")).not.toThrow();
  });

  it("takes a health check's longer wait, which the new plan leaves out (#617)", () => {
    const { deploy } = base;
    const plan = { ...base, deploy: { ...deploy, healthTimeoutSeconds: 600 } } as DeployPlan;
    expect(() => requireMovable(plan, "aws", "AWS")).not.toThrow();
    expect(keptHealthTimeout({ provider: "aws" }, plan.deploy)).toEqual({});
  });

  it.each<[string, Partial<Record<keyof DeployPlan, unknown>>, string]>([
    ["an app folder", { storage: { files: { dir: "/app/uploads" } } }, "files in /app/uploads"],
    ["SQLite", { storage: { sqlite: { dir: "/data", file: "app.db" } } }, "a SQLite file in /data"],
    [
      "a folder that is in no snapshot (#617)",
      { storage: { volumes: [{ name: "cache", dir: "/app/cache", snapshot: "none" }] } },
      "files in /app/cache",
    ],
    [
      "a companion the release command needs (#617)",
      { companions: [{ name: "pg" }], app: { ...base.app, dependsOn: ["pg"] } },
      "it has companions (companions)",
    ],
    ["a private network", { network: {} }, "a private network"],
    ["a game server", { gameServer: {} }, "a game server"],
    [
      "its image from buildpacks",
      { app: { ...base.app, build: { builder: "railpack" } } },
      "built without a Dockerfile",
    ],
    [
      "another DNS manager",
      { dns: { ...base.dns, provider: "dnssrv" } },
      "manages its DNS at dnssrv",
    ],
    [
      "scheduled commands",
      { processes: { ...base.processes, cron: [{ name: "nightly", enabled: true }] } },
      "scheduled commands (nightly), which OpsCrew doesn't run on Amazon ECS yet",
    ],
  ])("refuses %s, and names the way that exists", (_what, change, said) => {
    const plan = { ...base, ...change } as unknown as DeployPlan;
    expect(() => requireMovable(plan, "aws", "AWS")).toThrow(said);
    try {
      requireMovable(plan, "aws", "AWS");
    } catch (error) {
      expect(error).toMatchObject({
        message: expect.stringContaining("Nothing was changed."),
        hint: expect.stringContaining("opscrew retarget --to"),
      });
    }
  });

  const process = (name: string, more = {}) => ({ name, enabled: true, ...more });
  const running = (processes: object) =>
    ({ ...base, processes: { workers: [], cron: [], ...processes } }) as unknown as DeployPlan;

  it("takes only what it can stop there", () => {
    const worker = running({ workers: [process("mailer")] });
    // Azure couldn't start this one either: no schedule is read for a move that is refused.
    const job = running({ cron: [process("nightly", { schedule: "0 0 1 * 1" })] });
    const why = /mailer beside its web process, and OpsCrew can't stop it on Azure yet, so both/;
    expect(() => requireMovable(worker, "aws", "AWS")).not.toThrow();
    expect(() => requireMovable(worker, "azure", "Azure")).toThrow(why);
    expect(() => requireMovable(job, "azure", "Azure")).toThrow("can't stop it on Azure yet");
    for (const plan of [worker, job]) {
      expect(() => requireMovable(plan, "gcp", "Google Cloud")).toThrow(
        "can't stop it on Google Cloud yet",
      );
    }
    const off = running({ cron: [process("nightly", { enabled: false })] });
    expect(() => requireMovable(off, "azure", "Azure")).not.toThrow();
    expect(() => requireMovable(off, "gcp", "Google Cloud")).not.toThrow();
  });

  it("goes to no server, whose workers and jobs are containers of its own", () => {
    for (const compute of ["ec2-compose", "vm-compose", "compute-engine", "lambda-web"]) {
      expect((["aws", "azure", "gcp"] as const).some((id) => isMoveCompute(id, compute))).toBe(
        false,
      );
    }
  });

  it("names every reason at once", () => {
    const plan = withServices(service("mysql", "shop-db"), service("meilisearch", "search"));
    expect(() => requireMovable(plan, "aws", "AWS")).toThrow(
      /2 databases \(db and shop-db\)[\s\S]*search \(meilisearch\)/,
    );
  });

  it("asks before a queue's jobs are lost", () => {
    const plan = withServices(service("redis", "jobs", { mode: "queue" }));
    expect(() => requireMovable(plan, "aws", "AWS")).toThrow("--empty jobs");
    expect(() => requireMovable(plan, "aws", "AWS", ["jobs"])).not.toThrow();
    expect(() => requireMovable(plan, "aws", "AWS", ["db"])).toThrow("--empty db");
  });
});
