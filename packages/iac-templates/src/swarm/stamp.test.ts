import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  API_IMAGES,
  apiAnswer,
  type Look,
  runStamp,
  type StampShell,
  versionOf,
} from "./__fixtures__/stamp";

/*
 * The Swarm stack's stamp loop in a real shell, against recorded answers of Docker's API (see
 * __fixtures__/stamp.ts): it serves the new version only once Swarm runs it everywhere, and
 * `failed <state> <version>` only for a rollback or pause it saw begin.
 */

const { v1, v2, v3 } = API_IMAGES;

function shWorks(): boolean {
  try {
    const probe = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" });
    return probe.status === 0 && probe.stdout.trim() === "ok";
  } catch {
    return false;
  }
}

const sh: StampShell = {
  at: (work) => work.replaceAll("\\", "/"),
  run: (script, env) => {
    const result = spawnSync("sh", ["-c", script], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  },
};

const look = (service: string, tasks: string): Look => ({
  service: apiAnswer(service),
  tasks: apiAnswer(tasks),
});

/** `service` with its update state `from` changed to `to`. */
const withState = (service: string, from: string, to: string): string => {
  const text = apiAnswer(service);
  const changed = text.replace(
    `"UpdateStatus":{"State":"${from}"`,
    `"UpdateStatus":{"State":"${to}"`,
  );
  if (changed === text) throw new Error(`${service} has no update state ${from}`);
  return changed;
};

const stamp = (image: string, looks: Look[], before?: string) => {
  const run = runStamp(sh, { image, looks, ...(before === undefined ? {} : { before }) });
  expect(run.status, run.output).toBe(0);
  return run;
};

describe.skipIf(!shWorks())("the Swarm stamp's loop (sh, fake curl)", () => {
  it("writes the version once a create runs the new image, through a temporary file", () => {
    const run = stamp(v1, [look("created.service.json", "v1.tasks.json")]);
    expect(run.written).toEqual([versionOf(v1)]);
    expect(run.files).toEqual(["version"]);
  });

  it("writes the version once the update is completed and every running task runs the new image", () => {
    const run = stamp(v3, [look("completed.service.json", "v3.tasks.json")], `${versionOf(v1)}\n`);
    expect(run.written).toEqual([versionOf(v3)]);
  });

  it("writes nothing while the update runs, even with every task on the new image", () => {
    const before = `${versionOf(v1)}\n`;
    // Swarm starts the new task beside the old one (start-first): both images run.
    const updating = stamp(v2, [look("updating.service.json", "mixed.tasks.json")], before);
    expect(updating.written).toEqual([versionOf(v1)]);
    // Only new tasks left, but Swarm still watches them (monitor) and may roll back.
    const watching = stamp(
      v3,
      [
        {
          service: withState("completed.service.json", "completed", "updating"),
          tasks: apiAnswer("v3.tasks.json"),
        },
      ],
      before,
    );
    expect(watching.written).toEqual([versionOf(v1)]);
  });

  it("writes nothing while a task still runs another image, or none runs, even once the update says completed", () => {
    const completed = withState("updating.service.json", "updating", "completed");
    const mixed = stamp(v2, [{ service: completed, tasks: apiAnswer("mixed.tasks.json") }]);
    expect(mixed.written).toEqual(["-"]);
    const none = stamp(v2, [{ service: completed, tasks: "[]\n" }]);
    expect(none.written).toEqual(["-"]);
  });

  it("writes nothing for a service whose spec is another image, whatever its tasks run", () => {
    const run = stamp(v3, [look("created.service.json", "v3.tasks.json")]);
    expect(run.written).toEqual(["-"]);
  });

  it("writes nothing for a rollback it never saw the new spec of (an earlier deploy's)", () => {
    const run = stamp(v2, [
      look("rollback-completed.service.json", "v1.tasks.json"),
      look("rollback-completed.service.json", "v1.tasks.json"),
    ]);
    expect(run.written).toEqual(["-", "-"]);
  });

  it("writes failed with Swarm's state and its version once the update it saw rolls back", () => {
    const run = stamp(
      v2,
      [
        look("updating.service.json", "mixed.tasks.json"),
        look("rollback-started.service.json", "v1.tasks.json"),
        look("rollback-completed.service.json", "v1.tasks.json"),
      ],
      `${versionOf(v1)}\n`,
    );
    expect(run.written).toEqual([
      versionOf(v1),
      `failed rollback_started ${versionOf(v2)}`,
      `failed rollback_completed ${versionOf(v2)}`,
    ]);
    expect(run.files).toEqual(["version"]);
  });

  it("writes failed paused once Swarm pauses the update to the new spec (stop-first)", () => {
    const run = stamp(v2, [look("paused.service.json", "v2.tasks.json")], `${versionOf(v3)}\n`);
    expect(run.written).toEqual([`failed paused ${versionOf(v2)}`]);
  });

  it("writes nothing when a read fails", () => {
    const before = `${versionOf(v1)}\n`;
    const noService = stamp(v1, [{ tasks: apiAnswer("v1.tasks.json") }], before);
    expect(noService.written).toEqual([versionOf(v1)]);
    const noTasks = stamp(v1, [{ service: apiAnswer("created.service.json") }], before);
    expect(noTasks.written).toEqual([versionOf(v1)]);
  });

  it("drops an earlier stamp's failure when it starts, and writes its version once Swarm runs it", () => {
    // The rollback's redeploy: the same spec again, so Swarm resets the update state.
    const run = stamp(
      v1,
      [{}, look("redeployed.service.json", "v1.tasks.json")],
      `failed rollback_completed ${versionOf(v2)}\n`,
    );
    expect(run.written).toEqual(["-", versionOf(v1)]);
    // A version stays until it is replaced.
    const kept = stamp(v1, [{}], `${versionOf(v3)}\n`);
    expect(kept.written).toEqual([versionOf(v3)]);
  });

  it("reads only the app's service and its running tasks, through swarm-status", () => {
    const run = stamp(v1, [look("created.service.json", "v1.tasks.json")]);
    const filters = encodeURIComponent(
      JSON.stringify({
        service: { "opscrew-shop_app": true },
        "desired-state": { running: true },
      }),
    );
    expect(run.urls).toEqual([
      "http://swarm-status:8080/services/opscrew-shop_app",
      `http://swarm-status:8080/tasks?filters=${filters}`,
    ]);
  });
});
