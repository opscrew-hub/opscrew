import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { keptHealthTimeout } from "../design/strategy";
import { movePlan } from "../testing";
import {
  isMoveCompute,
  movedCache,
  movedDatabase,
  requireMovable,
  requireOlderDatabase,
} from "./managed-check";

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

  it.each(["aws", "azure", "gcp"] as const)("takes workers and scheduled commands: %s", (cloud) => {
    const entry = (name: string) => ({ name, enabled: true });
    const processes = { workers: [entry("mailer")], cron: [entry("nightly")] };
    const plan = { ...base, processes } as unknown as DeployPlan;
    expect(() => requireMovable(plan, cloud, "the cloud")).not.toThrow();
  });

  it("takes a database up to the version that the cloud's package makes, and no newer one (#664)", () => {
    const at = (version: string) => ({ ...base, services: [{ ...db, version }] }) as DeployPlan;
    const versions = { postgres: "17", mysql: "8.4" };
    for (const version of ["16", "17"]) {
      expect(() => requireOlderDatabase(at(version), versions, "AWS")).not.toThrow();
    }
    expect(() => requireOlderDatabase(at("18"), versions, "AWS")).toThrow(
      "db is version 18, and the new database on AWS would be 17",
    );
    // The number is the package's own; one that names none leaves it to the trial copy.
    expect(() =>
      requireOlderDatabase(at("18"), { ...versions, postgres: "18" }, "AWS"),
    ).not.toThrow();
    expect(() => requireOlderDatabase(at("18"), undefined, "AWS")).not.toThrow();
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
