import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { movePlan } from "../testing";
import { movedCache, movedDatabase, requireMovable } from "./managed-check";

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

  it.each<[string, Partial<Record<keyof DeployPlan, unknown>>, string]>([
    ["an app folder", { storage: { files: { dir: "/app/uploads" } } }, "files in /app/uploads"],
    ["SQLite", { storage: { sqlite: { dir: "/data", file: "app.db" } } }, "a SQLite file in /data"],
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
      "scheduled commands (nightly)",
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
