/** `opscrew restore --drill` on AWS, Azure and Google Cloud (feature 104, US2, SC-10402). */
import { readFile } from "node:fs/promises";
import type { ManagedCloudConnector, ManagedCloudDatabaseCopy } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy";
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedApprovalHandler,
} from "../testing";
import { drillSnapshot } from "./drill";
import { snapshotDrillScheduleOff, snapshotDrillScheduleOn } from "./schedule";

type Cloud = (typeof MANAGED_CLOUDS)[number];

const PHRASE = "shop-api-drill";

/** The app on `id` with a data task; `cloud` answers over the fake database servers. */
async function deployed(
  id: Cloud,
  o: Parameters<typeof fakeDatabaseServers>[0] & {
    cloud?: Partial<ManagedCloudConnector>;
    project?: ManagedCloudProjectOptions;
  } = {},
) {
  const fake = fakeDatabaseServers(o);
  const { servers } = fake;
  const project = await managedCloudProject(id, {
    ...o.project,
    cloud: { ...fake.cloud, ...o.cloud },
  });
  Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS);
  const { deps, cloud } = project;
  const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
  const before = asked.length;
  return {
    ...project,
    servers,
    services: { ...project.services, sleep: async () => undefined },
    requests: () => asked.slice(before),
    called: (method: string) => cloud.calls.filter((call) => call.method === method),
    /** What `method` was first called with. */
    given: (method: string) =>
      (cloud.calls.find((call) => call.method === method)?.input ?? {}) as Record<string, unknown>,
  };
}

/** A copy that an earlier drill of the app on `id` left. */
async function leftover(id: Cloud, name: string): Promise<ManagedCloudDatabaseCopy> {
  const { deps, services, given } = await deployed(id);
  await drillSnapshot(deps, undefined, { services });
  const marks = given("makeDatabaseCopy").marks as Record<string, string>;
  return {
    id: name,
    marks: { ...marks, "opscrew-copy": name },
    createdAt: "2026-10-10T08:00:00.000Z",
  };
}

describe.each(MANAGED_CLOUDS)("a restore drill on %s", (id) => {
  const { name, region, database } = CLOUD_FACTS[id];

  it("restores into a throwaway server, reads it and deletes it, once approved", async () => {
    const { deps, services, servers, requests, called, cloud } = await deployed(id);
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report).toMatchObject({
      id: "backup-1",
      where: `on ${name}`,
      outcome: "healthy",
      removal: "removed",
      tables: [{ service: "postgres", count: 3 }],
      parts: [],
    });
    expect(report.summary).toContain("app (3 tables, 40 rows)");
    expect(report.summary).toContain("The app itself wasn't started");
    expect(report.proves).toContain("the app itself wasn't started");
    expect(servers).toEqual([]);

    const [request] = requests();
    expect(requests()).toHaveLength(1);
    expect(request).toMatchObject({
      kind: "remote-exec",
      allowDestroy: true,
      confirmPhrase: PHRASE,
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    for (const said of [
      "backup-1",
      "$0.02 an hour",
      "$14.60 for a whole month",
      "account-1",
      region,
      id === "aws" ? "Only OpsCrew's data task can reach it" : "in the app's own private network",
      "the terminal or AI app it runs in is closed",
      { aws: "AWS_SESSION_TOKEN", azure: "AZURE_ACCESS_TOKEN", gcp: "lasts an hour at most" }[id],
      "The app isn't started",
      "FOR REAL, for as long as it exists",
      "opscrew restore --drill --remove",
    ]) {
      expect(request?.details).toContain(said);
    }

    // The copy is a server of its own, and everything that writes names it.
    const made = called("makeDatabaseCopy")[0]?.input as { copyId: string; instance: string };
    expect(made).toMatchObject({ region, service: database, snapshotId: "backup-1" });
    expect(made.copyId).not.toBe(made.instance);
    expect(made.copyId.length).toBeLessThanOrEqual(63);
    expect(request?.details).toContain(made.copyId.replace(/[^-]+$/, ""));
    expect(called("deleteDatabaseCopy").map(({ input }) => input)).toMatchObject([
      { copyId: made.copyId, marks: { "opscrew-copy": made.copyId } },
    ]);
    expect(called("setDatabasePassword")).toMatchObject([
      { input: { instance: made.copyId, user: "opscrew" } },
    ]);
    expect(called("runDataTask")).toMatchObject([
      { input: { lookOnly: true } },
      { input: { variables: { DATA_JOB: "check", DATA_HOST: "copy.internal" } } },
    ]);
    // The account is looked at again right before the change.
    const order = cloud.calls.map(({ method }) => method);
    expect(order.lastIndexOf("verifyCredentials")).toBeLessThan(order.indexOf("makeDatabaseCopy"));
  });

  it("shows its password nowhere: not in the approval, the log, the audit or the plan", async () => {
    const { deps, services, called, given, requests } = await deployed(id);
    const report = await drillSnapshot(deps, undefined, { services });
    const password = String(given("setDatabasePassword").password);
    expect(password.length).toBeGreaterThanOrEqual(32);
    const run = called("runDataTask").at(-1)?.input as Record<string, unknown>;
    expect(run.password).toBe(password);
    const seen = [
      JSON.stringify(requests()),
      deps.reporter.text(),
      JSON.stringify(deps.audit),
      JSON.stringify(report),
      JSON.stringify(run.variables),
      JSON.stringify(called("makeDatabaseCopy")),
      await readFile(deps.paths.files.plan, "utf8"),
    ];
    for (const text of seen) expect(text).not.toContain(password);
  });

  it("makes nothing without the approval, or once the account is another", async () => {
    let approve = true;
    const refused = await deployed(id, {
      project: { approvalHandler: new ScriptedApprovalHandler(() => approve) },
    });
    approve = false;
    await expect(
      drillSnapshot(refused.deps, undefined, { services: refused.services }),
    ).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringMatching(/restore --drill backup-1` .*--confirm shop-api-drill --approve/),
    });
    let accountId = "account-1";
    let switching = false;
    const changed = await deployed(id, {
      cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      project: {
        approvalHandler: new ScriptedApprovalHandler(() => {
          if (switching) accountId = "account-2";
          return true;
        }),
      },
    });
    switching = true;
    await expect(
      drillSnapshot(changed.deps, undefined, { services: changed.services }),
    ).rejects.toThrow(/account-2/);
    for (const { called } of [refused, changed]) {
      expect(called("makeDatabaseCopy")).toEqual([]);
      expect(called("deleteDatabaseCopy")).toEqual([]);
    }
  });

  it("binds the approval to the snapshot, the account and the size, not to the time", async () => {
    const hash = async (at: string, cloud: Partial<ManagedCloudConnector> = {}) => {
      const { deps, services, requests } = await deployed(id, {
        cloud,
        project: { clock: { now: () => new Date(at) } },
      });
      await drillSnapshot(deps, undefined, { services });
      return requests()[0]?.planHash;
    };
    const first = await hash("2026-10-11T12:00:00.000Z");
    expect(await hash("2026-10-11T13:00:00.000Z")).toBe(first);
    const at = "2026-10-11T12:00:00.000Z";
    const facts = { size: "large", storageGb: 20, keepsDays: 7 };
    expect(await hash(at, { readDatabase: async () => facts })).not.toBe(first);
    expect(
      await hash(at, { verifyCredentials: async () => ({ ok: true, accountId: "other" }) }),
    ).not.toBe(first);
  });

  it("says when OpsCrew has no price for the size", async () => {
    const { deps, services, requests } = await deployed(id, {
      cloud: { readDatabase: async () => ({ size: "huge", storageGb: 500, keepsDays: 7 }) },
    });
    await drillSnapshot(deps, undefined, { services });
    expect(requests()[0]?.details).toContain("OpsCrew has no price for huge with 500 GB");
  });
});

describe("a drill that doesn't go well leaves no server (SC-10402)", () => {
  const failing: [string, Partial<ManagedCloudConnector>, string, RegExp][] = [
    [
      "the password can't be set",
      {
        setDatabasePassword: async () => {
          throw new Error("the server is busy");
        },
      },
      "not-made",
      /could not be made.*the server is busy/,
    ],
    [
      "the data task can't start",
      {
        runDataTask: async ({ lookOnly }) => {
          if (lookOnly === true) return { lines: [] };
          throw new Error("no room in the cluster");
        },
      },
      "not-read",
      /could not be read.*no room in the cluster/,
    ],
    [
      "the data task ends early",
      { runDataTask: async () => ({ lines: [], stopped: "it ran for two hours" }) },
      "stopped",
      /ended before it was done: it ran for two hours/,
    ],
  ];
  it.each(failing)("when %s", async (_what, cloud, reason, said) => {
    const { deps, services, servers } = await deployed("aws", { cloud });
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report).toMatchObject({ outcome: "failed", reason, removal: "removed" });
    expect(report.summary).toMatch(said);
    expect(report.summary).toContain("proves nothing either way");
    expect(servers).toEqual([]);
  });

  it("when the cloud fails halfway through making it", async () => {
    const project = await deployed("gcp");
    const { deps, cloud, services, servers } = project;
    const make = cloud.makeDatabaseCopy;
    cloud.makeDatabaseCopy = async (input) => {
      await make?.(input);
      throw new Error("Cloud SQL couldn't finish the restore");
    };
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report).toMatchObject({ outcome: "failed", reason: "not-made", removal: "removed" });
    expect(servers).toEqual([]);
  });

  it.each([
    [["failed reason=no-database app=in"], "no-database", "the app's database isn't in it"],
    [
      ["failed reason=error app=in text=view old is broken"],
      "error",
      "It said: view old is broken",
    ],
    [
      ["count of=live database=app tables=0 rows=0", "done tables=0 rows=0"],
      "no-table",
      "That is right while the app has made none",
    ],
    ...["locked", "unfinished", "unfinished-source"].map((reason): [string[], string, string] => [
      [`failed reason=${reason} app=out`],
      "unfinished-source",
      "taken while a restore of the app's database was running, so it doesn't have the app's whole data. Don't restore the app from it.",
    ]),
    [
      ["count of=live database=app tables=2 rows=5", "done databases=2 tables=3 rows=9"],
      "short-log",
      "the cloud's log shows 1 of them. Run `opscrew restore --drill backup-1` again in a few minutes.",
    ],
    [
      ["failed reason=permission app=in text=permission denied for table notes"],
      "permission",
      "has no right to do that. It said: permission denied for table notes Give that user the rights",
    ],
    [["failed reason=newer-engine app=in"], "newer-engine", "Update OpsCrew"],
    [["failed reason=no-space app=in"], "no-space", "a disk ran full while it was read"],
  ])(
    "when something can't be read, without calling the backup bad (%s)",
    async (lines, reason, said) => {
      const { deps, services, servers } = await deployed("azure", { lines });
      const report = await drillSnapshot(deps, undefined, { services });
      expect(report).toMatchObject({ outcome: "failed", reason, removal: "removed" });
      expect(report.summary).toContain("The snapshot backup-1 restored into a throwaway server");
      expect(report.summary).toContain(said);
      expect(report.summary).not.toMatch(/is bad|did not restore/);
      expect(servers).toEqual([]);
    },
  );

  it("when it is stopped while the password is set, without reading it", async () => {
    const controller = new AbortController();
    const { deps, services, servers, called } = await deployed("aws", {
      cloud: { setDatabasePassword: async () => controller.abort() },
    });
    const stop = () => ({ signal: controller.signal, release: () => undefined });
    const report = await drillSnapshot(deps, undefined, { services, stop });
    expect(report).toMatchObject({ outcome: "failed", reason: "stopped", removal: "removed" });
    expect(called("runDataTask")).toMatchObject([{ input: { lookOnly: true } }]);
    expect(servers).toEqual([]);
  });

  it("when it is stopped while the cloud still makes the server", async () => {
    const controller = new AbortController();
    let released = 0;
    let making = true;
    const { deps, cloud, services, servers, called } = await deployed("aws");
    const [make, remove] = [cloud.makeDatabaseCopy, cloud.deleteDatabaseCopy];
    cloud.makeDatabaseCopy = async (input) => {
      await make?.(input);
      controller.abort();
      throw new Error("The restore was stopped.");
    };
    // The cloud refuses the deletion until the server is made.
    cloud.deleteDatabaseCopy = async (input) => {
      if (making) {
        making = false;
        throw new Error("InvalidDBInstanceState: creating");
      }
      await remove?.(input);
    };
    const report = await drillSnapshot(deps, undefined, {
      services,
      stop: () => ({
        signal: controller.signal,
        release: () => {
          released += 1;
        },
      }),
    });
    expect(report).toMatchObject({ outcome: "failed", reason: "stopped", removal: "removed" });
    expect(deps.reporter.text()).toContain("Stopping: OpsCrew deletes the throwaway");
    expect(called("runDataTask")).toMatchObject([{ input: { lookOnly: true } }]);
    expect(servers).toEqual([]);
    expect(released).toBe(1);
  });

  /** A drill whose request to make the server ends as `make` does; the looks at the list. */
  const asked = async (
    id: Cloud,
    make: (
      add: (marks?: Record<string, string>) => void,
      input: Parameters<NonNullable<ManagedCloudConnector["makeDatabaseCopy"]>>[0],
    ) => Promise<never> | ReturnType<NonNullable<ManagedCloudConnector["makeDatabaseCopy"]>>,
    signal?: AbortSignal,
    onSleep: () => void = () => undefined,
  ) => {
    const project = await deployed(id, {
      cloud: {
        makeDatabaseCopy: (input) =>
          make((marks = input.marks) => servers.push({ id: input.copyId, marks }), input),
      },
    });
    const { deps, services, servers, called } = project;
    let slept = 0;
    const sleep = async (ms: number) => {
      slept += ms;
      onSleep();
    };
    const report = await drillSnapshot(deps, undefined, {
      services: { ...services, sleep },
      ...(signal === undefined ? {} : { stop: () => ({ signal, release: () => undefined }) }),
    });
    return { report, servers, deleted: called("deleteDatabaseCopy"), slept, deps };
  };

  it.each(MANAGED_CLOUDS)(
    "deletes nothing without its marks, and says that the server is still there (%s)",
    async (id) => {
      const { report, servers, deleted } = await asked(id, async (add, input) => {
        input.onRequest?.("sent");
        add({ app: "shop" });
        return { instance: input.copyId, host: "copy.internal", port: "5432" };
      });
      expect(servers).toHaveLength(1);
      expect(deleted).toEqual([]);
      expect(report).toMatchObject({ outcome: "failed", reason: "not-removed", removal: "failed" });
      expect(report.summary).toContain(
        `${servers[0]?.id} is gone (${CLOUD_FACTS[id].name} made it`,
      );
      expect(report.summary).toContain(
        `delete it in ${CLOUD_FACTS[id].name}'s console, by its name`,
      );
      expect(report.summary).not.toContain("is deleted.");
      expect(report.summary).not.toContain("--remove");
    },
  );

  it("waits for marks that come later than the server", async () => {
    const marks: Record<string, string> = {};
    let own = {};
    let sleeps = 0;
    const { report, servers } = await asked(
      "aws",
      async (add, input) => {
        input.onRequest?.("sent");
        own = input.marks;
        add(marks);
        return { instance: input.copyId, host: "copy.internal", port: "5432" };
      },
      undefined,
      () => {
        if (++sleeps === 3) Object.assign(marks, own);
      },
    );
    expect(report).toMatchObject({ outcome: "healthy", removal: "removed" });
    expect(servers).toEqual([]);
  });

  it("finds and deletes the server when the answer to its request was lost", async () => {
    const { report, servers } = await asked("azure", async (add, input) => {
      input.onRequest?.("sent");
      add();
      throw new Error("socket hang up");
    });
    expect(servers).toEqual([]);
    expect(report).toMatchObject({ reason: "not-made", removal: "removed" });
    expect(report.summary).toContain("The throwaway server is deleted.");
  });

  it("never says deleted of a server that was asked for and never listed", async () => {
    const { report, slept } = await asked("gcp", async (_add, input) => {
      input.onRequest?.("sent");
      throw new Error("socket hang up");
    });
    expect(slept).toBeGreaterThanOrEqual(120_000);
    expect(report).toMatchObject({ reason: "not-removed", removal: "failed" });
    expect(report.summary).toContain("was asked to make it and still didn't list it");
    expect(report.summary).toContain("`opscrew restore --drill --remove`");
  });

  it("says that none was made when the cloud refused it, after two minutes of looking", async () => {
    const { report, slept } = await asked("aws", async (_add, input) => {
      input.onRequest?.("sent");
      input.onRequest?.("refused");
      throw new Error("InstanceQuotaExceeded");
    });
    expect(slept).toBeGreaterThanOrEqual(120_000);
    expect(report).toMatchObject({ outcome: "failed", reason: "not-made" });
    expect(report.removal).toBeUndefined();
    expect(report.summary).toContain("InstanceQuotaExceeded");
    expect(report.summary).toContain("No throwaway server was made.");
  });

  it("looks for none when nothing was asked of the cloud yet", async () => {
    const { report, slept } = await asked("aws", async () => {
      throw new Error("the app's server isn't shown");
    });
    expect(slept).toBe(0);
    expect(report.summary).toContain("No throwaway server was made.");
  });

  it("deletes a server that appears after Ctrl-C, while its request is on the way", async () => {
    const controller = new AbortController();
    const { report, servers } = await asked(
      "aws",
      async (add, input) => {
        input.onRequest?.("sent");
        expect(input.stop).toBe(controller.signal);
        controller.abort();
        // The cloud makes it a while after OpsCrew was told to stop.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        add();
        throw new Error("The restore was stopped.");
      },
      controller.signal,
    );
    expect(servers).toEqual([]);
    expect(report).toMatchObject({ reason: "stopped", removal: "removed" });
  });

  it("ends when the request never answers after Ctrl-C, and says what isn't known", async () => {
    const controller = new AbortController();
    const { report } = await asked(
      "gcp",
      (_add, input) => {
        input.onRequest?.("sent");
        controller.abort();
        return new Promise(() => {});
      },
      controller.signal,
    );
    expect(report).toMatchObject({ reason: "not-removed", removal: "failed" });
  });

  it("lets the data task take its login back when Ctrl-C comes during the read", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const project = await deployed("gcp", {
      cloud: {
        runDataTask: async ({ lookOnly, stop }) => {
          if (lookOnly === true) return { lines: [] };
          controller.abort();
          expect(stop).toBe(controller.signal);
          await Promise.resolve();
          order.push("login taken back");
          throw new Error("OpsCrew stopped waiting for the data task.");
        },
      },
    });
    const { deps, services, servers, cloud } = project;
    const remove = cloud.deleteDatabaseCopy;
    cloud.deleteDatabaseCopy = async (input) => {
      order.push("server deleted");
      await remove?.(input);
    };
    const report = await drillSnapshot(deps, undefined, {
      services,
      stop: () => ({ signal: controller.signal, release: () => undefined }),
    });
    expect(report).toMatchObject({ outcome: "failed", reason: "stopped", removal: "removed" });
    expect(order).toEqual(["login taken back", "server deleted"]);
    expect(servers).toEqual([]);
  });

  it("or says that it is still there, with its name, its cost and the command", async () => {
    const { deps, services, servers } = await deployed("aws", {
      cloud: {
        deleteDatabaseCopy: async () => {
          throw new Error("InvalidDBInstanceState");
        },
      },
    });
    const report = await drillSnapshot(deps, undefined, { services });
    expect(servers).toHaveLength(1);
    expect(report).toMatchObject({ outcome: "failed", reason: "not-removed", removal: "failed" });
    // What the drill proved is still said.
    expect(report.summary).toContain("The snapshot backup-1 restored");
    expect(report.summary).toContain(servers[0]?.id);
    expect(report.summary).toContain("costs money until it is deleted");
    expect(report.summary).toContain("`opscrew restore --drill --remove`");
    expect(JSON.stringify(deps.audit)).toContain("not confirmed as removed");
  });

  it("never takes a list that can't be read for a server that is gone", async () => {
    let made = false;
    const { deps, cloud, services } = await deployed("gcp");
    const [list, make] = [cloud.listDatabaseCopies, cloud.makeDatabaseCopy];
    cloud.makeDatabaseCopy = async (input) => {
      made = true;
      return (await make?.(input)) as { instance: string; host: string; port: string };
    };
    cloud.listDatabaseCopies = async (input) => {
      if (made) throw new Error("the token has expired");
      return (await list?.(input)) ?? [];
    };
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report).toMatchObject({ outcome: "failed", removal: "failed" });
    expect(report.summary).toContain("the token has expired");
  });
});

describe("what an earlier drill left", () => {
  it.each(MANAGED_CLOUDS)("is named, then deleted first by the next drill (%s)", async (id) => {
    const old = await leftover(id, "old-copy");
    const other = { id: "another-app", marks: { ...old.marks, "opscrew-copy-of": "another" } };
    // Marks taken over from a copy, as a clone of one has them, don't make a server OpsCrew's.
    const clone = { id: "my-own-clone", marks: old.marks };
    const { deps, services, servers, requests, cloud } = await deployed(id, {
      found: [old, other, clone],
    });
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report.outcome).toBe("healthy");
    expect(requests()[0]?.details).toContain("old-copy (made 2026-10-10 08:00 UTC)");
    expect(requests()[0]?.details).not.toContain("my-own-clone");
    const order = cloud.calls.map(({ method }) => method);
    expect(order.indexOf("deleteDatabaseCopy")).toBeLessThan(order.indexOf("makeDatabaseCopy"));
    expect(servers).toEqual([other, clone]);
  });

  it("stops the drill when it can't be deleted: never two paid servers", async () => {
    const old = await leftover("aws", "old-copy");
    const { deps, services, called } = await deployed("aws", {
      found: [old],
      cloud: {
        deleteDatabaseCopy: async () => {
          throw Object.assign(new Error("not allowed"), { hint: "Add the permission." });
        },
      },
    });
    const report = await drillSnapshot(deps, undefined, { services });
    expect(report).toMatchObject({ outcome: "failed", reason: "leftovers" });
    expect(report.summary).toContain("old-copy");
    expect(called("makeDatabaseCopy")).toEqual([]);
  });

  it("--remove deletes it after an approval that names it, and nothing else", async () => {
    const old = await leftover("azure", "old-copy");
    const clone = { id: "my-own-clone", marks: old.marks };
    const { deps, services, servers, requests, called } = await deployed("azure", {
      found: [old, clone],
    });
    const report = await drillSnapshot(deps, undefined, { services, remove: true });
    expect(report).toMatchObject({ outcome: "removed", removal: "removed" });
    expect(requests()).toMatchObject([
      { allowDestroy: true, confirmPhrase: PHRASE, details: expect.stringContaining("old-copy") },
    ]);
    expect(servers).toEqual([clone]);
    expect(called("makeDatabaseCopy")).toEqual([]);
  });

  it("--remove without one asks nothing", async () => {
    const { deps, services, requests } = await deployed("aws");
    const report = await drillSnapshot(deps, undefined, { services, remove: true });
    expect(report.outcome).toBe("none");
    expect(requests()).toEqual([]);
  });

  it("--remove keeps it when it isn't approved", async () => {
    const old = await leftover("aws", "old-copy");
    let approve = true;
    const { deps, services, servers } = await deployed("aws", {
      found: [old],
      project: { approvalHandler: new ScriptedApprovalHandler(() => approve) },
    });
    approve = false;
    await expect(drillSnapshot(deps, undefined, { services, remove: true })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(servers).toEqual([old]);
  });
});

describe.each(MANAGED_CLOUDS)("opscrew destroy while a drill's server is there (%s)", (id) => {
  const destroying = async (o: Parameters<typeof deployed>[1]) => {
    const project = await deployed(id, o);
    project.engine.pending = [
      { address: "example.app", type: "example", name: "app", action: "delete", destroys: true },
    ] as unknown as typeof project.engine.pending;
    return project;
  };

  it("stops before anything is deleted, with the command that removes it", async () => {
    const old = await leftover(id, "old-copy");
    const { deps, services, engine, requests } = await destroying({ found: [old] });
    await expect(runDestroy(deps, { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/old-copy.*Nothing was deleted/),
      hint: "Run `opscrew restore --drill --remove` first, then this command again.",
    });
    expect(engine.applied).toBe(0);
    expect(requests()).toEqual([]);
  });

  it("goes on without one, and with a warning when it can't look", async () => {
    const free = await destroying({});
    await runDestroy(free.deps, { services: free.services });
    expect(free.engine.applied).toBe(1);
    const blind = await destroying({
      cloud: {
        listDatabaseCopies: async () => {
          throw new Error("not allowed");
        },
      },
    });
    await runDestroy(blind.deps, { services: blind.services });
    expect(blind.engine.applied).toBe(1);
    expect(blind.deps.reporter.text()).toContain("couldn't look for throwaway database servers");
  });
});

describe("a server with a drill's name and without its marks", () => {
  it.each([{}, { remove: true }])("is named and left alone (%o)", async (options) => {
    const first = await deployed("azure");
    await drillSnapshot(first.deps, undefined, { services: first.services });
    const { copyId } = first.given("makeDatabaseCopy") as { copyId: string };
    const stray = { marks: {}, id: copyId.replace(/[^-]+$/, "0ld") };
    const { deps, services, servers } = await deployed("azure", { found: [stray] });
    await drillSnapshot(deps, undefined, { services, ...options });
    expect(servers).toEqual([stray]);
    expect(deps.reporter.text()).toContain(`Azure has the database server ${stray.id}`);
    expect(deps.reporter.text()).toContain("delete it in Azure's console");
  });
});

describe("a sign-in that ends", () => {
  const now = new Date("2026-10-11T12:00:00.000Z");
  const endsIn = (minutes: number) => ({
    cloud: {
      signInEndsAt: async () => new Date(now.getTime() + minutes * 60_000).toISOString(),
    },
    project: { clock: { now: () => now } },
  });

  it("is shown in the approval when it lasts for a drill", async () => {
    const { deps, services, requests } = await deployed("gcp", endsIn(58));
    expect((await drillSnapshot(deps, undefined, { services })).outcome).toBe("healthy");
    expect(requests()[0]?.details).toContain("access token ends 2026-10-11 12:58 UTC");
  });

  it("stops the drill before the approval when it can't", async () => {
    const { deps, services, requests, called } = await deployed("gcp", endsIn(20));
    await expect(drillSnapshot(deps, undefined, { services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
      message: expect.stringContaining("ends in 20 minutes"),
      hint: expect.stringContaining("gcloud auth login"),
    });
    expect(requests()).toEqual([]);
    expect(called("makeDatabaseCopy")).toEqual([]);
  });
});

describe("a drill that can't start says why, and asks nothing", () => {
  const refused = async (
    id: Cloud,
    o: Parameters<typeof deployed>[1],
    run: (project: Awaited<ReturnType<typeof deployed>>) => Promise<unknown>,
  ) => {
    const project = await deployed(id, o);
    const error = await run(project).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(project.requests()).toEqual([]);
    expect(project.called("makeDatabaseCopy")).toEqual([]);
    return error;
  };

  it("while another run of the data task is under way", async () => {
    const cloud: Partial<ManagedCloudConnector> = {
      runDataTask: async () => {
        throw Object.assign(new Error("Another check still runs, so nothing was started."), {
          hint: "Wait until it ends and run this command again.",
        });
      },
    };
    const error = await refused("aws", { cloud }, ({ deps, services }) =>
      drillSnapshot(deps, undefined, { services }),
    );
    expect(error).toMatchObject({ message: expect.stringContaining("Another check still runs") });
    // A drill that died while it read left a server that costs money.
    const old = await leftover("aws", "old-copy");
    await refused("aws", { cloud, found: [old] }, async ({ deps, services }) => {
      await drillSnapshot(deps, undefined, { services }).catch(() => undefined);
      expect(deps.reporter.text()).toMatch(/old-copy.*costs money.*restore --drill --remove/);
    });
  });

  it("for a snapshot the cloud doesn't have, or one that isn't finished", async () => {
    const listSnapshots = async () => [
      {
        id: "backup-2",
        service: "rds-postgres",
        engine: "postgres",
        createdAt: "2026-10-11T10:00:00.000Z",
        status: "creating",
      },
    ];
    const drill =
      (snapshot?: string) =>
      ({ deps, services }: Awaited<ReturnType<typeof deployed>>) =>
        drillSnapshot(deps, snapshot, { services });
    const cloud = { listSnapshots };
    expect(await refused("aws", { cloud }, drill("nope"))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("no snapshot nope on AWS"),
    });
    expect(await refused("aws", { cloud }, drill("backup-2"))).toMatchObject({
      message: expect.stringContaining("isn't a finished one: AWS says creating"),
    });
    expect(await refused("aws", { cloud }, drill())).toMatchObject({
      message: expect.stringContaining("no finished snapshot"),
    });
  });

  it.each(["SKIPPED", "OVERDUE"])("for a backup that Google says is %s", async (status) => {
    const cloud = {
      listSnapshots: async () => [
        {
          id: "17",
          service: "cloud-sql-postgres",
          engine: "postgres",
          createdAt: "2026-10-11T10:00:00.000Z",
          status,
        },
      ],
    };
    for (const snapshot of ["17", undefined]) {
      const error = await refused("gcp", { cloud }, ({ deps, services }) =>
        drillSnapshot(deps, snapshot, { services }),
      );
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    }
  });

  it("without the data task, with what adds it and its price on Azure's other designs", async () => {
    const without = async (id: Cloud, setFlags?: string[]) =>
      refused(id, setFlags === undefined ? {} : { project: { setFlags } }, async (project) => {
        delete project.engine.outputs.data_task;
        return drillSnapshot(project.deps, undefined, { services: project.services });
      });
    expect(await without("aws")).toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("Run `opscrew provision`"),
    });
    expect(await without("azure", ["compute=app-service"])).toMatchObject({
      hint: expect.stringMatching(/22 USD a month.*network\.dataSubnetCidr=10\.42\.14\.0\/27/),
    });
  });

  it("with an older package of the cloud's", async () => {
    const error = await refused("gcp", {}, async (project) => {
      delete project.cloud.makeDatabaseCopy;
      return drillSnapshot(project.deps, undefined, { services: project.services });
    });
    expect(error).toMatchObject({ hint: expect.stringContaining("opscrew plugin add gcp") });
  });

  it("for the options a cloud's drill doesn't take", async () => {
    for (const option of [{ keep: true }, { only: "db" }, { allowOtherVersion: true }]) {
      const error = await refused("aws", {}, ({ deps, services }) =>
        drillSnapshot(deps, undefined, { services, ...option }),
      );
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it.each(MANAGED_CLOUDS)("on a schedule (%s)", async (id) => {
    for (const command of [snapshotDrillScheduleOn, snapshotDrillScheduleOff]) {
      expect(await refused(id, {}, ({ deps }) => command(deps))).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: `OpsCrew can't schedule restore drills on ${CLOUD_FACTS[id].name}. Nothing was changed.`,
        hint: expect.stringContaining("needs your approval every time"),
      });
    }
  });
});
