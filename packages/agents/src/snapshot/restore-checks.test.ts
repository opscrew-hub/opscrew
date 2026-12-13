/**
 * The restore's approval text for a PostgreSQL with a standby (057, plan 22.): a restore that
 * runs as SQL on the primary says the standby follows it; a cold restore into a new data
 * generation, which the standby can't follow, says to copy the standby again.
 */
import { IMAGES } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { splitStagingPlan } from "./__fixtures__/world";
import type { ColdPostgres } from "./cold-postgres";
import { approveRestore, type Holder, partWords } from "./restore-checks";
import { type About, aboutOf } from "./store";

const ID = "20261106T190000Z";
const FOLLOWS =
  "The standby of db on the app's server follows this restore through replication: it needs nothing more.";
const REBUILD =
  "The standby of db on the app's server can't follow this restore: it replaces db's data folder with a new one. Copy the standby again afterwards with `npx opscrew db replica rebuild`.";

/** `db` on the server `data` with its standby on the app's server; the approval's text. */
async function approvalText(coldPostgres?: ColdPostgres): Promise<string> {
  const base = splitStagingPlan();
  const db = base.services.find((s) => s.name === "db");
  const plan = DeployPlanSchema.parse({
    ...base,
    services: base.services.map((s) => (s === db ? { ...s, replica: { server: "app" } } : s)),
    deployment: {
      ...base.deployment,
      replicas: { db: { server: "app", major: Number.parseInt(db?.version ?? "", 10) } },
    },
  });
  const handler = new ScriptedApprovalHandler();
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  const about: About = {
    id: ID,
    kind: "manual",
    taken: "2026-11-06T19:00:00Z",
    version: "",
    services: [
      { name: "db", kind: "postgres", file: "db.dump", size: 100, image: IMAGES.postgres.ref },
    ],
  };
  const part = { name: "db", kind: "postgres", file: "db.dump", online: true } as const;
  const holder: Holder = {
    server: "data",
    name: "server data",
    about,
    text: JSON.stringify(about),
    images: new Map(),
    planParts: [part],
    parts: [part],
  };
  await approveRestore(
    { deps, plan, environment: "staging", flags: "", services: {} },
    {
      id: ID,
      holders: [holder],
      where: "on server data",
      options: { only: "db" },
      approvalFile: true,
      ...(coldPostgres === undefined ? {} : { coldPostgres }),
    },
  );
  return handler.requests.at(-1)?.details ?? "";
}

describe("the restore's approval for a PostgreSQL with a standby (057)", () => {
  it("says the standby follows a restore that runs on the primary", async () => {
    const details = await approvalText();
    expect(details).toContain(FOLLOWS);
    expect(details).not.toContain("db replica rebuild");
  });

  it("says a cold restore into a new generation needs the standby copied again", async () => {
    const details = await approvalText({
      service: "db",
      generation: "a".repeat(32),
      compose: "b".repeat(64),
      machine: "c".repeat(64),
    });
    expect(details).toContain(REBUILD);
    expect(details).not.toContain(FOLLOWS);
    expect(details).not.toContain("it needs nothing more");
  });
});

describe("a part in words", () => {
  it("names the game-server agent's world backups", () => {
    expect(partWords({ name: "game-backups", kind: "game-backups" })).toBe(
      "game-backups (the game-server agent's world backups)",
    );
  });

  it("names the game's shared data folder", () => {
    expect(partWords({ name: "game-data", kind: "game-data" })).toBe(
      "game-data (the game's data folder)",
    );
  });

  it("names the storage server's files", () => {
    expect(partWords({ name: "files", kind: "storage-files" })).toBe(
      "files (the storage server's files)",
    );
  });
});

describe("storage server snapshot records (feature 076, T7617)", () => {
  it("parses storage-files count, bytes, and sha256 from about.json", () => {
    const sha = "a".repeat(64);
    const parsed = aboutOf(
      JSON.stringify({
        id: ID,
        kind: "manual",
        taken: "2026-11-06T19:00:00Z",
        version: "",
        services: [
          {
            name: "files",
            kind: "storage-files",
            file: "storage-files.tar",
            size: 4096,
            files: 12,
            bytes: 3200,
            sha256: sha,
          },
        ],
      }),
    );
    expect(parsed?.services[0]).toEqual({
      name: "files",
      kind: "storage-files",
      file: "storage-files.tar",
      size: 4096,
      files: 12,
      bytes: 3200,
      sha256: sha,
    });
  });

  it("parses Garage s3 bucket objects and objectSize from about.json", () => {
    const parsed = aboutOf(
      JSON.stringify({
        id: ID,
        kind: "manual",
        taken: "2026-11-06T19:00:00Z",
        version: "",
        services: [
          {
            name: "bucket",
            kind: "garage",
            file: "bucket.tar",
            size: 8192,
            objects: 5,
            objectSize: "1.2 KiB (1234 B)",
          },
        ],
      }),
    );
    expect(parsed?.services[0]).toEqual({
      name: "bucket",
      kind: "garage",
      file: "bucket.tar",
      size: 8192,
      objects: 5,
      objectSize: "1.2 KiB (1234 B)",
    });
  });
});
