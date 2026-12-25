import { readFile } from "node:fs/promises";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { portainerSnapshotsVolume } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  readServerAddresses,
  recordPortainerConnection,
  serverAddressesFile,
  updateServerAddresses,
} from "../shared";
import { NEW_IPV4, type PairHarness, PORTAINER, pairHarness } from "./__fixtures__/pairs";
import { abortRetarget } from "./abort";
import { moveOf, saveMove } from "./session";
import { startMove } from "./start";
import type { RetargetOptions } from "./types";
import { maintenanceWindow, restartOldApp } from "./window";

/** The snapshot of the data from just before the restore that failed. */
const SAVED = "20261224T100000Z";
const CACHE = `part cache ${SAVED}`;

/** What the snapshots volume says, which each test may change while it runs. */
interface Note {
  lines: string[];
  exitCode: number;
  reads: number;
}

/**
 * Gives the old side's Portainer a snapshots volume whose list says `lines`, and the app the state a
 * failed restore leaves it in: stopped, and not started since.
 */
function noted(h: PairHarness, lines: string[], o: { app?: "running" } = {}): Note {
  const docker = h.hosts.docker(PORTAINER);
  const volume = portainerSnapshotsVolume(h.plan);
  docker.addVolume(volume);
  if (o.app !== "running") {
    for (const container of docker.containers.values()) {
      if (container.labels["com.docker.compose.service"] === "app") container.state = "exited";
    }
  }
  const note: Note = { lines, exitCode: 0, reads: 0 };
  const before = docker.onStart;
  docker.onStart = (container) => {
    if (!container.mounts.some((mount) => mount.source === volume)) return before?.(container);
    note.reads++;
    return { exitCode: note.exitCode, stdout: note.lines.map((line) => `${line}\n`).join("") };
  };
  return note;
}

const caught = async (run: Promise<unknown>): Promise<OpsCrewError> => {
  const error = await run.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
};

const askedForWindow = (h: PairHarness) =>
  h.handler.requests.some((request) => request.title.startsWith("Maintenance window"));

/** What the move did on the new side, and what it stopped on the old one. */
const touched = (h: PairHarness) => ({
  written: h.hosts.host(h.newHost).db,
  oldServices: [...h.hosts.docker(PORTAINER).containers.values()]
    .filter((c) => ["db", "cache"].includes(c.labels["com.docker.compose.service"] ?? ""))
    .map((c) => c.state),
});

describe.skipIf(!findExecutable("git"))(
  "a move away from Portainer whose data a restore left partly changed (#571)",
  () => {
    it("is refused before the first copy, with the restore that puts the data back", async () => {
      const h = await pairHarness("portainer", "own", { cache: true });
      const before = touched(h);
      noted(h, [CACHE]);
      const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        "An earlier restore left cache partly changed in your Portainer",
      );
      // A restore is refused while the app moves, so the move is undone first.
      expect(error.hint).toMatch(
        /`opscrew retarget --abort`.*`opscrew restore 20261224T100000Z --only cache`/,
      );
      expect(error.hint).toContain("To keep what it wrote instead, start the app's container");
      expect(h.handler.requests).toEqual([]);
      expect(touched(h)).toEqual(before);
      expect(h.session.plan.retarget?.step).toBe("deployed");
    });

    it("is refused once the window is approved, before anything stops, when it happened meanwhile", async () => {
      const h = await pairHarness("portainer", "own", { cache: true });
      const note = noted(h, []);
      h.handler.answer = (request) => {
        if (request.title.startsWith("Maintenance window")) note.lines = [CACHE];
        return true;
      };
      const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
      expect(askedForWindow(h)).toBe(true);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("An earlier restore left cache partly changed");
      expect(h.session.plan.retarget?.oldAppStoppedAt).toBeUndefined();
      expect(h.session.plan.retarget?.step).toBe("deployed");
      expect(touched(h).oldServices).toEqual(["running", "running"]);
    });

    it.each([
      { when: "before the first copy", readable: false },
      { when: "once the window is approved", readable: true },
    ])("is refused $when while the list can't be read", async ({ readable }) => {
      const h = await pairHarness("portainer", "own", { cache: true });
      const note = noted(h, []);
      if (!readable) note.exitCode = 1;
      h.handler.answer = (request) => {
        if (request.title.startsWith("Maintenance window")) note.exitCode = 1;
        return true;
      };
      const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
      expect(askedForWindow(h)).toBe(readable);
      expect(error.message).toContain(
        "OpsCrew can't tell whether an earlier restore left the app's data in your Portainer partly changed",
      );
      expect(error.hint).toContain("`opscrew retarget`");
      expect(h.session.plan.retarget?.oldAppStoppedAt).toBeUndefined();
      expect(touched(h).oldServices).toEqual(["running", "running"]);
    });

    it.each([
      { what: "the list is empty", lines: [], app: undefined },
      // Whoever ran the app on that data took it as it is.
      { what: "the app ran on that data since", lines: [CACHE], app: "running" as const },
    ])("goes on when $what", async ({ lines, app }) => {
      const h = await pairHarness("portainer", "own", { cache: true });
      const note = noted(h, lines, app === undefined ? {} : { app });
      expect(await maintenanceWindow(h.session, { allowDowntime: true })).toBe("done");
      expect(note.reads).toBe(2);
      expect(h.session.plan.retarget?.step).toBe("migrated");
    });

    it("reads nothing of the kind when the app leaves a server", async () => {
      const h = await pairHarness("own", "portainer", { cache: true });
      const note = noted(h, [CACHE], { app: "running" });
      expect(await maintenanceWindow(h.session, { allowDowntime: true })).toBe("done");
      expect(note.reads).toBe(0);
    });
  },
);

describe.skipIf(!findExecutable("git"))(
  "starting the old app again in Portainer on data a restore left partly changed (#571)",
  () => {
    const state = (h: PairHarness, service: string) =>
      [...h.hosts.docker(PORTAINER).containers.values()].find(
        (each) => each.labels["com.docker.compose.service"] === service,
      )?.state;
    const RESTORE = `\`opscrew restore ${SAVED} --only cache\``;

    /** The window stopped the old app, and then a restore left its cache partly changed. */
    async function stoppedByMove(lines: string[]) {
      const h = await pairHarness("portainer", "hetzner", { cache: true, step: "deployed" });
      await saveMove(h.session, {
        ...moveOf(h.session),
        oldAppStoppedAt: "2026-12-24T10:30:00.000Z",
      });
      const note = noted(h, lines);
      for (const each of h.hosts.docker(PORTAINER).containers.values()) {
        if (["db", "cache"].includes(each.labels["com.docker.compose.service"] ?? "")) {
          each.state = "exited";
        }
      }
      return { h, note };
    }
    const abort = (h: PairHarness) =>
      abortRetarget(h.deps, { services: h.services, confirm: async () => true });

    it("--abort starts the services only, undoes the move and names the restore", async () => {
      const { h } = await stoppedByMove([CACHE]);
      const result = await abort(h);
      expect(result).toMatchObject({ step: "aborted", done: true });
      expect([state(h, "db"), state(h, "cache"), state(h, "app")]).toEqual([
        "running",
        "running",
        "exited",
      ]);
      expect(result.next[0]).toContain(RESTORE);
      expect(result.next[0]).toContain("`opscrew restart`");
      expect(h.reporter.text()).toContain(
        "OpsCrew did not start the app on your Portainer again: An earlier restore left cache partly changed",
      );
      expect(h.reporter.text()).not.toContain("does not answer its health check");
    });

    it("--abort starts the app when its data is whole", async () => {
      const { h } = await stoppedByMove([]);
      const result = await abort(h);
      expect(state(h, "app")).toBe("running");
      expect(result.next.join(" ")).not.toContain("opscrew restore");
    });

    it("--abort finishes while the list can't be read, starts no app, and names opscrew status", async () => {
      const { h, note } = await stoppedByMove([CACHE]);
      note.exitCode = 1;
      const result = await abort(h);
      expect(result).toMatchObject({ step: "aborted", done: true });
      expect(state(h, "app")).toBe("exited");
      expect(state(h, "db")).toBe("running");
      expect(h.reporter.text()).toContain(
        "OpsCrew can't tell whether an earlier restore left the app's data on your Portainer partly changed, so it did not start the app there again",
      );
      expect(result.next[0]).toContain("`opscrew status`");
      expect(result.next[0]).toContain("`opscrew restart`");
      expect(h.reporter.text()).not.toContain("does not answer its health check");
    });

    it.each(["The maintenance window failed (x), and ", "The switch failed: x, and "])(
      "tells nobody to start the app by hand while the list can't be read: %s",
      async (before) => {
        const { h, note } = await stoppedByMove([CACHE]);
        note.exitCode = 1;
        const error = await caught(restartOldApp(h.session, before));
        expect(error.message).toContain(`${before}OpsCrew can't tell whether an earlier restore`);
        expect(error.hint).not.toContain("Start the app's stack");
        expect(error.hint).toContain("Don't start the app by hand");
        expect(error.hint).toContain("may be partly changed");
        expect(error.hint).toContain("`opscrew retarget --abort`");
        expect(state(h, "app")).toBe("exited");
        expect(h.session.plan.retarget?.oldAppStoppedAt).toBeDefined();

        // The next run looks again, and starts it on whole data.
        note.exitCode = 0;
        note.lines = [];
        await restartOldApp(h.session);
        expect(state(h, "app")).toBe("running");
      },
    );

    it("a failed window starts the services only, and names --abort and the restore", async () => {
      const h = await pairHarness("portainer", "own", { cache: true });
      const note = noted(h, []);
      h.hosts.fail = (ip, op) => {
        if (ip !== NEW_IPV4 || op !== "health" || !askedForWindow(h)) return undefined;
        note.lines = [CACHE];
        return { exitCode: 1, stdout: "", stderr: "health failed" };
      };
      const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
      expect(error.message).toContain("The maintenance window failed");
      expect(error.message).toContain("OpsCrew did not start the app on your Portainer again");
      expect(error.message).not.toContain("runs again");
      expect(error.hint).toMatch(/`opscrew retarget --abort`.*`opscrew restore .* --only cache`/);
      expect(touched(h).oldServices).toEqual(["running", "running"]);
      expect(state(h, "app")).toBe("exited");
      // The next run, or the abort, looks again.
      expect(h.session.plan.retarget?.oldAppStoppedAt).toBeDefined();
    });
  },
);

/** The same app before its move: it runs in the user's Portainer, and nothing moves yet. */
async function beforeMove(): Promise<{ h: PairHarness; plan: DeployPlan }> {
  const h = await pairHarness("portainer", "own", { cache: true });
  const { retarget, ...rest } = h.plan;
  const plan = DeployPlanSchema.parse({ ...rest, target: retarget?.from.target });
  await writeArtifact("plan", h.paths.files.plan, plan);
  const local = (await readServerAddresses(h.paths)).retarget;
  if (local?.fromPortainer === undefined) throw new Error("no Portainer on record");
  await recordPortainerConnection(h.paths, local.fromPortainer);
  await updateServerAddresses(h.paths, ({ own: _own, retarget: _move, ...current }) => ({
    ...current,
    ...(local.from === undefined ? {} : { deployment: local.from }),
  }));
  return { h, plan };
}

describe.skipIf(!findExecutable("git"))(
  "the start of a move away from Portainer with partly changed data (#571)",
  () => {
    const start = (h: PairHarness, plan: DeployPlan, options: RetargetOptions = {}) =>
      startMove(h.deps, plan, {
        services: h.services,
        to: "own",
        ownServer: {
          host: NEW_IPV4,
          port: 22,
          user: "root",
          agent: true,
          reachable: true,
          serve: "dns-only",
        },
        ...options,
      });
    const files = async (h: PairHarness) => [
      await readFile(h.paths.files.plan, "utf8"),
      JSON.parse(await readFile(serverAddressesFile(h.paths), "utf8")),
    ];

    it.each([
      {
        what: "a part is listed",
        lines: [CACHE],
        exitCode: 0,
        says: "An earlier restore left cache partly changed in your Portainer",
        hint: `\`opscrew restore ${SAVED} --only cache\``,
      },
      {
        what: "every part is listed",
        lines: [`part db ${SAVED}`, CACHE],
        exitCode: 0,
        says: "An earlier restore left db and cache partly changed in your Portainer",
        hint: `\`opscrew restore ${SAVED}\``,
      },
      {
        what: "the list can't be read",
        lines: [],
        exitCode: 1,
        says: "OpsCrew can't tell whether an earlier restore left the app's data in your Portainer partly changed",
        hint: "start the move again",
      },
    ])("is refused with nothing recorded when $what", async ({ lines, exitCode, says, hint }) => {
      const { h, plan } = await beforeMove();
      noted(h, lines).exitCode = exitCode;
      const before = await files(h);
      let asked = 0;
      const error = await caught(
        start(h, plan, {
          confirmStart: async () => {
            asked++;
            return true;
          },
        }),
      );
      expect(error.message).toContain(says);
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain(hint);
      expect(error.hint).not.toContain("--abort");
      expect(asked).toBe(0);
      expect(await files(h)).toEqual(before);
    });

    it("starts when the list is empty", async () => {
      const { h, plan } = await beforeMove();
      const note = noted(h, []);
      const session = await start(h, plan);
      expect(note.reads).toBe(1);
      expect(session.plan.retarget).toMatchObject({ step: "started" });
    });
  },
);
