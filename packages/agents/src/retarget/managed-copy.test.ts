import { dockerClient } from "@opscrew/connector-docker";
import { FakeDocker } from "@opscrew/connector-docker/testing";
import type { ManagedCloudDataTaskRun } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { DATA_TASK_MARK, IMAGES } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { MemoryReporter } from "../testing";
import { DATA_TASK_OUTPUTS, fakeCloud } from "../testing/managed-cloud";
import {
  type CloudDatabase,
  clearCloud,
  finishCloud,
  loadCloud,
  MOVE_RUNS,
  requireCloudRoom,
} from "./managed-copy";

/** The cloud's data task, whose `look` says `found`; the jobs it ran, in order. */
function world(kind: "postgres" | "mysql", found: string) {
  const jobs: string[] = [];
  const connector = fakeCloud("aws", {
    runDataTask: async ({ run, variables, lookOnly }: ManagedCloudDataTaskRun) => {
      if (lookOnly === true) return { lines: [] };
      const job = variables.DATA_JOB ?? "";
      if (job !== "look") jobs.push(`${job} ${run}`);
      return { lines: [`${DATA_TASK_MARK} done job=${job}${job === "look" ? ` ${found}` : ""}`] };
    },
    startDumpUpload: async ({ file, bytes }) => ({
      parts: [{ url: `https://bucket.example/${file}`, headers: {}, offset: 0, bytes }],
      finish: async () => void jobs.push(`sent ${file}`),
      cancel: async () => undefined,
    }),
    deleteDump: async () => undefined,
  });
  const db: CloudDatabase = {
    deps: { reporter: new MemoryReporter(), redactor: new Redactor() },
    connector: connector as unknown as CloudDatabase["connector"],
    kind,
    appName: "shop",
    environment: "prod",
    region: "eu-central-1",
    outputs: DATA_TASK_OUTPUTS,
    password: "p".repeat(32),
    diskGb: 20,
    cloud: "AWS",
    sleep: async () => undefined,
  };
  const docker = new FakeDocker();
  docker.images.add(IMAGES.nodeAlpine.ref);
  docker.onStart = () => ({ exitCode: 0, stdout: '{"part":0}\n' });
  return { db, jobs, old: { client: dockerClient(docker) } };
}
const state = (run: string, at: string, back = "yes") =>
  `run=${run} at=${at} app=in back=${back} free=no bytes=8000000 others=8000000`;

describe("a move's copy in the cloud's database (feature 104)", () => {
  it.each([
    ["part", ["undo move-trial"]],
    ["ready", ["undo move-trial"]],
    ["loaded", ["undo move-trial"]],
    ["-", []],
  ])("goes back to the empty PostgreSQL database from %s", async (at, jobs) => {
    const one = world("postgres", state(at === "-" ? "-" : "move-trial", at));
    await clearCloud(one.db, one.old, true);
    expect(one.jobs).toEqual(jobs);
  });

  it.each([
    // A load that was cut goes on, with the empty dump; a whole one is finished first.
    ["part", ["sent move-empty.sql", "load move-window", "finish move-window"]],
    [
      "loaded",
      ["finish move-window", "sent move-empty.sql", "load move-empty", "finish move-empty"],
    ],
    // A finished one leaves no mark, and what this computer noted says that it is there.
    ["-", ["sent move-empty.sql", "load move-empty", "finish move-empty"]],
  ])("empties MySQL with a dump of nothing from %s", async (at, jobs) => {
    const one = world("mysql", state(at === "-" ? "-" : "move-window", at, "no"));
    await clearCloud(one.db, one.old, true);
    expect(one.jobs).toEqual(jobs);
  });

  it("leaves a restore alone that isn't the move's", async () => {
    const one = world("postgres", state("snap-1", "loaded"));
    await expect(clearCloud(one.db, one.old, true)).rejects.toThrow(
      "something else than this move",
    );
    await finishCloud(one.db);
    expect(one.jobs).toEqual([]);
  });

  it("deletes what a load kept beside the database once the move is finished", async () => {
    const one = world("postgres", state("move-window", "loaded"));
    await finishCloud(one.db);
    expect(one.jobs).toEqual(["finish move-window"]);
  });

  it("deletes the dump in Azure's registry also after a failed load, and names what is left", async () => {
    const one = world("postgres", state("move-window", "loaded"));
    const reporter = new MemoryReporter();
    const deleted: string[] = [];
    const connector = {
      ...one.db.connector,
      runDataTask: async () => ({ lines: [`${DATA_TASK_MARK} failed reason=other-file app=in`] }),
      deleteDump: async ({ file }: { file: string }) => {
        deleted.push(file);
        throw Object.assign(new Error("The registry is busy"), {
          code: "COMMAND_FAILED",
          hint: "Remove what is left yourself with `az acr repository delete`.",
        });
      },
    };
    const db = {
      ...one.db,
      connector,
      deps: { reporter, redactor: new Redactor() },
      outputs: { ...DATA_TASK_OUTPUTS, data_task: { task: "data", registry: "shop.azurecr.io" } },
    } as unknown as CloudDatabase;
    const dump = { volume: "v", name: "app.dump" };
    await expect(
      loadCloud(db, MOVE_RUNS.window, { dump, sha256: "a".repeat(64), sourceBytes: 100 }),
    ).rejects.toThrow("didn't take the copy");
    expect(deleted).toEqual(["move-window.dump"]);
    const said = JSON.stringify(reporter);
    expect(said).toContain("The registry is busy");
    expect(said).toContain("az acr repository delete");
    expect(said).not.toContain("after a week");
  });

  it("stops where the new database's disk has no room for the copy", () => {
    const GB = 1024 ** 3;
    const db = { kind: "postgres", diskGb: 20, cloud: "AWS" } as const;
    const found = { bytes: 8_000_000, others: 8_000_000 };
    expect(() => requireCloudRoom(db, found, 5 * GB, "It serves.")).not.toThrow();
    expect(() => requireCloudRoom(db, found, 25 * GB, "It serves.")).toThrow(
      /has 25\.0 GB.*a disk of 20 GB.*It serves\./,
    );
  });
});
