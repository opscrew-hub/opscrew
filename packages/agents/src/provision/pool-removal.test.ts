// Feature 100, T10021 (ADR 0042, amendment of 2026-12-23, points 15 and 16): taking away the servers
// on demand that the plan doesn't have (any more), or all of them.
import { join } from "node:path";
import {
  HostApplyError,
  type HostPlan,
  POOL_EMPTIED_TEXT,
  POOL_ROTATION_TEXT,
  parseAutoscaleFacts,
  poolDropInPath,
  poolRecipePath,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, PoolResource, RemoteExec } from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownProject, provisionOwn } from "../drift/__fixtures__/own-project";
import {
  ADDON_ROTATION_HASH,
  keepPendingRotation,
  type PendingRotation,
} from "../rotate/values-pending";
import { namedPauseHash } from "../shared/deploy-pause";
import {
  clearPoolRecord,
  type PoolRecord,
  readPoolFile,
  readPoolRecord,
  writePoolRecord,
} from "../shared/pool-record";
import { readApprovedControllerHashes, recordApprovedControllerHash } from "../status/controllers";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  createdServer,
  FakeServerPool,
  NO_ANSWER,
  NO_PROGRAM,
  POOL_ID,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  createdServersLine,
  deletePoolOfLostServer,
  type PoolRemovalInput,
  previewCreatedServers,
  removeCreatedServers,
  removeLeftPoolOfSilentApp,
  requireNoRotationNeedsPool,
} from "./pool-removal";
import { runProvision } from "./run";
import type { NotChecked } from "./types";

const DELETION = "the deletion of the servers on demand";

const PLAN = testPlan({ deployed: true });
const PROGRAM: Partial<CommandResult> = { stdout: "pool_program:yes\n" };
/** The record while the program on a silent `app` may still make servers. */
const EMPTIED: PoolRecord = { ...POOL_RECORD, emptied: true };

/** The hash of a rotation's plan. */
const ROTATION = "b".repeat(64);
const PAUSED = { reason: "rotation", since: "2026-12-24T08:00:00.000Z", hash: ROTATION } as const;

/** `app` with the program and the recipe of `location` with web-9 and job-9. */
const installed = (location = "nbg1", poolId = POOL_ID) =>
  parseAutoscaleFacts(
    [
      `pool ${poolDropInPath("shop")} 644 root ${"a".repeat(64)}`,
      "pool-token shop",
      `pool-recipe shop ${poolId} hetzner ${location} web-9 job-9`,
    ].join("\n"),
  );

async function world(
  options: {
    app?: Partial<CommandResult>;
    record?: PoolRecord | null;
    fails?: string;
    location?: string;
    /** The id in the recipe on `app`. */
    poolId?: string;
    /** What the read-only look finds on `app` (default: {@link installed}). */
    facts?: string;
    approve?: boolean;
    /** No client of the provider and no token on this computer. */
    noToken?: boolean;
    /** What the provider has (default web-9). */
    resources?: readonly PoolResource[];
    /** The credential rotation this computer has on record. */
    rotation?: Partial<PendingRotation>;
    /** What pauses the deploys, as GitHub says it. */
    paused?: PoolRemovalInput["paused"];
  } = {},
) {
  const handler = new ScriptedApprovalHandler(() => options.approve ?? true);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  if (options.record !== null) await writePoolRecord(deps.paths, options.record ?? POOL_RECORD);
  await recordApprovedControllerHash(deps.paths, "pool", "c".repeat(64));
  if (options.rotation !== undefined) {
    await keepPendingRotation(deps, {
      names: ["db"],
      services: {},
      hash: ROTATION,
      step: "started",
      ...options.rotation,
    });
  }
  const app = await recordedApp(deps.paths, options.app ?? PROGRAM);
  const pool = new FakeServerPool(options.resources ?? createdServer("web-9", 1));
  const applied: HostPlan[] = [];
  const input = (plan: DeployPlan, what: "left" | "everything" = "left"): PoolRemovalInput => ({
    plan,
    what,
    command: "opscrew provision",
    phase: "provision",
    ...(options.paused === undefined ? {} : { paused: options.paused }),
    inspect: async () =>
      options.facts === undefined
        ? installed(options.location, options.poolId)
        : parseAutoscaleFacts(options.facts),
    services: {
      remote: app.remote,
      ...(options.noToken === true ? {} : { serverPool: pool.open }),
      sleep: async () => undefined,
      own: {
        host: {
          apply: async (_remote, plan) => {
            applied.push(plan);
            if (options.fails !== undefined) {
              throw new HostApplyError("COMMAND_FAILED", options.fails, []);
            }
            return { applied: plan.steps.map((step) => step.id), skipped: [] };
          },
        },
      },
    },
  });
  const run = (plan: DeployPlan, what: "left" | "everything" = "left") =>
    removeCreatedServers(deps, input(plan, what));
  const approvedPool = async () => (await readApprovedControllerHashes(deps.paths)).pool;
  return { deps, handler, app, pool, applied, input, run, approvedPool };
}

describe("removeCreatedServers", () => {
  it("has the program on app delete a pool that left the plan, then forgets it", async () => {
    const w = await world();
    const approvals = await w.run(PLAN);
    expect(approvals).toHaveLength(1);
    expect(w.applied.map((plan) => plan.steps.map((step) => [step.id, step.params]))).toEqual([
      [["pool", { remove: true, app: "shop", shared: true }]],
    ]);
    expect(w.handler.requests).toMatchObject([
      { kind: "host-apply", allowDestroy: true, confirmPhrase: "shop-prod" },
    ]);
    expect(w.pool.lists).toBe(0);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
    expect(await w.approvedPool()).toBeUndefined();
  });

  it("leaves a pool alone that the plan has as it is, or with more slots", async () => {
    const w = await world({ record: { ...POOL_RECORD, servers: POOL_RECORD.servers.slice(0, 1) } });
    expect(await w.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(w.app.commands).toEqual([]);
  });

  it("empties the old one before a slot is dropped or the pool moves", async () => {
    const dropped = await world();
    await dropped.run(withCreatedCopies(PLAN, { worker: false }));
    expect(dropped.applied).toHaveLength(1);
    const moved = await world({ record: { ...POOL_RECORD, location: "fsn1" } });
    await moved.run(withCreatedCopies(PLAN));
    expect(moved.applied).toHaveLength(1);
  });

  it("names what is left, what it costs and what to run, and keeps the record", async () => {
    const w = await world({
      fails:
        "OpsCrew stopped while deleting shop's servers on demand: The servers on demand aren't all gone: web-9. Their program and credential stay on app, and it goes on deleting them every minute. Hetzner said no.",
    });
    await expect(w.run(PLAN)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/web-9 may still cost money, at most .*7\.\d+/),
      hint: expect.stringMatching(/`opscrew provision` again.*opscrew rotate controller-token/),
    });
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
    expect(await w.approvedPool()).toBe("c".repeat(64));
  });

  it("deletes them from this computer when app is lost, or was made anew", async () => {
    for (const app of [NO_ANSWER, NO_PROGRAM]) {
      const w = await world({ app });
      expect(await w.run(PLAN)).toHaveLength(1);
      expect(w.pool.deleted).toEqual(["web-9"]);
      expect(w.applied).toEqual([]);
      // The program on an app that doesn't answer may still make servers.
      expect(await readPoolFile(w.deps.paths)).toEqual(app === NO_ANSWER ? EMPTIED : "gone");
    }
  });

  it("goes by the mark of a removal on app that ended elsewhere, without the token", async () => {
    for (const what of ["left", "everything"] as const) {
      const w = await world({
        app: { stdout: "pool_program:no\npool_gone:yes\n" },
        noToken: true,
      });
      expect(await w.run(PLAN, what)).toEqual([]);
      expect(w.handler.requests).toEqual([]);
      expect(await readPoolFile(w.deps.paths)).toBe("gone");
      expect(await w.approvedPool()).toBeUndefined();
    }
  });

  /** A pool that was empty before, or whose removal on `app` ended, and `app` makes no more. */
  const marked = [
    ["app has the mark of a removal", POOL_RECORD, { stdout: "pool_program:no\npool_gone:yes\n" }],
    ["app was made anew", EMPTIED, NO_PROGRAM],
    ["app was deleted", EMPTIED, undefined],
  ] as const;

  it.each(marked)("reads the list again with the token when %s", async (_what, record, app) => {
    const removal = async (options: Parameters<typeof world>[0]) => {
      const w = await world({ record, app: app ?? NO_ANSWER, ...options });
      const input = w.input(PLAN, "everything");
      const run = () =>
        removeCreatedServers(w.deps, { ...input, ...(app ? {} : { appDeleted: true }) });
      return { ...w, run };
    };
    // Nothing there: the mark saves the typed word.
    const empty = await removal({ resources: [] });
    expect(await empty.run()).toEqual([]);
    expect([empty.pool.lists, empty.handler.requests]).toEqual([1, []]);
    expect(await readPoolFile(empty.deps.paths)).toBe("gone");
    expect(await empty.approvedPool()).toBeUndefined();

    // Made since: deleted, with an approval that names it.
    const made = await removal({});
    expect(await made.run()).toHaveLength(1);
    expect(made.pool.deleted).toEqual(["web-9"]);
    expect(made.handler.requests).toMatchObject([
      { allowDestroy: true, details: expect.stringContaining("server web-9 (cx23, nbg1, id 1)") },
    ]);
    expect(await readPoolFile(made.deps.paths)).toBe("gone");

    const refused = await removal({ approve: false });
    await expect(refused.run()).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(refused.pool.deleted).toEqual([]);
    // It isn't on record as empty any more.
    expect(await readPoolFile(refused.deps.paths)).toEqual(POOL_RECORD);

    // A token that is refused by now, or is another project's, says nothing.
    const unread = await removal({ resources: [] });
    unread.pool.onList = () => {
      throw new OpsCrewError("PROVIDER_ERROR", "HTTP 401");
    };
    await expect(unread.run()).rejects.toMatchObject({
      message: expect.stringContaining("HTTP 401"),
      hint: expect.stringMatching(/deleted it.*take OPSCREW_CONTROLLER_HCLOUD_TOKEN out/),
    });
    const other = await removal({ resources: [] });
    other.pool.probed = { ok: false, reason: "It reads the server db." };
    await expect(other.run()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    for (const w of [unread, other]) {
      expect(await readPoolFile(w.deps.paths)).toEqual(record);
    }
  });

  it("asks for the typed word without the token when app may have made servers since", async () => {
    for (const app of [NO_PROGRAM, undefined]) {
      for (const approve of [false, true]) {
        const w = await world({ record: EMPTIED, app: app ?? NO_ANSWER, noToken: true, approve });
        const input = w.input(PLAN, "everything");
        const run = removeCreatedServers(w.deps, {
          ...input,
          ...(app === undefined ? { appDeleted: true } : {}),
        });
        if (approve) expect(await run).toHaveLength(1);
        else await expect(run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(w.handler.requests).toMatchObject([
          {
            title: "Confirm that shop's servers on demand are gone",
            confirmPhrase: "shop-prod",
            details: expect.stringMatching(/may have made.*since.*no server named web-9 and/s),
          },
        ]);
        expect(await readPoolFile(w.deps.paths)).toEqual(approve ? "gone" : EMPTIED);
      }
    }
  });

  it("asks nothing about an emptied pool while app goes next: the look after it counts", async () => {
    const denied = { exitCode: 255, stderr: "Permission denied (publickey)." };
    for (const app of [NO_ANSWER, denied]) {
      const w = await world({ record: EMPTIED, app });
      const input = { ...w.input(PLAN, "everything"), appGoesNext: true };
      expect(await removeCreatedServers(w.deps, input)).toEqual([]);
      expect([w.pool.lists, w.handler.requests]).toEqual([0, []]);
      expect(await readPoolFile(w.deps.paths)).toEqual(EMPTIED);
      expect(w.deps.reporter.text()).toContain("once the server app is deleted");
    }
  });

  it("leaves an emptied pool of an app that stays silent as it is", async () => {
    // Still silent: `provision` neither asks nor forgets.
    const silent = await world({ record: EMPTIED, app: NO_ANSWER, noToken: true });
    expect(await silent.run(PLAN)).toEqual([]);
    expect(silent.handler.requests).toEqual([]);
    expect(await readPoolFile(silent.deps.paths)).toEqual(EMPTIED);
  });

  it("has the user confirm, typed, that an app which stays silent is gone", async () => {
    const denied = { exitCode: 255, stderr: "deploy@203.0.113.10: Permission denied (publickey)." };
    for (const app of [NO_ANSWER, denied]) {
      const no = await world({ record: EMPTIED, app, noToken: true, approve: false });
      await expect(no.run(PLAN, "everything")).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(await readPoolFile(no.deps.paths)).toEqual(EMPTIED);

      const yes = await world({ record: EMPTIED, app, noToken: true });
      expect(await yes.run(PLAN, "everything")).toHaveLength(1);
      expect(yes.handler.requests).toMatchObject([
        {
          title: "Confirm that the server app of shop is gone for good",
          confirmPhrase: "shop-prod",
          details: expect.stringContaining("no server named web-9 and job-9"),
        },
      ]);
      expect(await readPoolFile(yes.deps.paths)).toBe("gone");
      expect(await yes.approvedPool()).toBeUndefined();
    }
  });

  it("reads the list with the token too when it can't look at app", async () => {
    const app = { exitCode: 255, stderr: "deploy@203.0.113.10: Permission denied (publickey)." };
    // The program may be at work there, so nothing is deleted from here.
    const made = await world({ record: EMPTIED, app });
    await expect(made.run(PLAN, "everything")).rejects.toMatchObject({
      message: expect.stringMatching(/Permission denied.*lists server web-9 .* address of web-9/),
      hint: expect.stringContaining("delete .opscrew/pool.json"),
    });
    expect([made.pool.deleted, made.handler.requests]).toEqual([[], []]);

    // And once more after the user's word, which may have taken hours.
    const since = await world({ record: EMPTIED, app, resources: [] });
    since.pool.onList = (count) => {
      if (count === 1) since.pool.resources = createdServer("web-9", 1);
    };
    await expect(since.run(PLAN, "everything")).rejects.toThrow("lists server web-9");
    expect(since.handler.requests).toHaveLength(1);
    for (const w of [made, since]) expect(await readPoolFile(w.deps.paths)).toEqual(POOL_RECORD);

    const empty = await world({ record: EMPTIED, app, resources: [] });
    expect(await empty.run(PLAN, "everything")).toHaveLength(1);
    expect(empty.pool.lists).toBe(2);
    expect(await readPoolFile(empty.deps.paths)).toBe("gone");
  });

  it("names a way out for a token the provider refuses that works on this computer", async () => {
    const fails =
      "OpsCrew stopped: The servers on demand aren't all gone: web-9. Hetzner refused the token.";
    const known = await world({ fails });
    await expect(known.run(PLAN)).rejects.toMatchObject({
      hint: expect.stringMatching(/a new one on app first: `opscrew rotate controller-token`\.$/),
    });
    // Neither the record nor the plan has the pool here, so `rotate` finds none.
    const unknown = await world({ record: null, fails });
    await expect(unknown.run(PLAN)).rejects.toMatchObject({
      hint: expect.stringMatching(
        /on the computer that set the pool up.*rotate controller-token.*put scaling\.pool back in/,
      ),
    });
  });

  it("stops when the program is there and the look at app doesn't show it", async () => {
    for (const what of ["left", "everything"] as const) {
      const w = await world({ facts: "" });
      await expect(w.run(PLAN, what)).rejects.toMatchObject({
        code: "COMMAND_FAILED",
        message: expect.stringContaining("couldn't read what it has of it"),
        hint: expect.stringContaining("Run `opscrew provision` again"),
      });
      expect(w.applied).toEqual([]);
      expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
    }
  });

  it("deletes the unused token an earlier OpsCrew left on app, with no servers to name", async () => {
    for (const what of ["left", "everything"] as const) {
      for (const token of ["yes", "unknown"]) {
        const w = await world({
          record: null,
          app: { stdout: `pool_program:no\npool_token:${token}\n` },
          facts: "pool-token shop",
        });
        expect(await w.run(PLAN, what)).toHaveLength(1);
        expect(w.applied).toHaveLength(1);
        const [request] = w.handler.requests;
        expect(request?.title).toBe('Delete the unused controller token of "shop"');
        expect(request?.allowDestroy).not.toBe(true);
        expect(w.pool.lists).toBe(0);
      }
    }
  });

  it("refuses for an app that was renamed: the servers carry its old name", async () => {
    for (const what of ["left", "everything"] as const) {
      const w = await world();
      const renamed = { ...PLAN, app: { ...PLAN.app, name: "store" } };
      await expect(w.run(renamed, what)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("carry the name shop (prod) at hetzner"),
        hint: expect.stringContaining("Put shop back as app.name"),
      });
      expect([w.app.commands, w.pool.lists]).toEqual([[], 0]);
      expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
    }
  });

  it("finds a pool that another computer installed", async () => {
    const w = await world({ record: null });
    expect(await w.run(PLAN)).toHaveLength(1);
    expect(w.applied).toHaveLength(1);
    // The plan has it: nothing to do.
    const kept = await world({ record: null });
    expect(await kept.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(kept.applied).toEqual([]);
    const moved = await world({ record: null, location: "fsn1" });
    expect(await moved.run(withCreatedCopies(PLAN))).toHaveLength(1);
  });

  // Another project of the user can have servers with the same names and labels (T10008).
  it("deletes from this computer only what has the pool's own id", async () => {
    for (const what of ["left", "everything"] as const) {
      const w = await world({ app: NO_PROGRAM });
      w.pool.others = createdServer("web-9", 41);
      expect(await w.run(PLAN, what)).toHaveLength(1);
      expect(w.pool.deleted).toEqual(["web-9"]);
      expect(w.pool.others).toHaveLength(2);
      expect(w.handler.requests[0]?.details).toContain("server web-9 (cx23, nbg1, id 1)");
      expect(w.handler.requests[0]?.details).not.toContain("id 41");
    }
  });

  it("stops before it asks when the program on app is another pool's than the record's", async () => {
    const OTHER = "f0e1d2c3b4a5";
    for (const what of ["left", "everything"] as const) {
      const w = await world({ poolId: OTHER });
      await expect(w.run(PLAN, what)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          new RegExp(`${POOL_ID} here, and ${OTHER} on app.*Nothing was changed`, "s"),
        ),
        hint: expect.stringMatching(/other computer.*delete \.opscrew\/pool\.json/s),
      });
      expect([w.applied, w.handler.requests, w.pool.deleted]).toEqual([[], [], []]);
      expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
      // A computer without a record of its own goes by app's.
      const without = await world({ poolId: OTHER, record: null });
      expect(await without.run(PLAN, what)).toHaveLength(1);
    }
  });

  it("asks an app without a pool one question, and changes nothing", async () => {
    for (const app of [NO_PROGRAM, NO_ANSWER]) {
      for (const what of ["left", "everything"] as const) {
        const w = await world({ record: null, app });
        expect(await w.run(PLAN, what)).toEqual([]);
        expect(w.app.commands).toHaveLength(1);
        expect(w.handler.requests).toEqual([]);
        expect(w.pool.lists).toBe(0);
        // It couldn't be asked, and no other file of this computer's would say it.
        const said = w.deps.reporter.text().includes("couldn't ask the server app of shop");
        expect(said).toBe(app === NO_ANSWER);
      }
    }
  });

  it("takes everything when the app goes, also a pool only the plan knows of", async () => {
    const w = await world();
    await w.run(withCreatedCopies(PLAN), "everything");
    expect(w.applied).toHaveLength(1);

    // With app's id lost too, OpsCrew can't tell whose they are: the user deletes them.
    const plan = withCreatedCopies(PLAN, { installed: true });
    const lost = await world({ record: null, app: NO_ANSWER });
    await expect(lost.run(plan, "everything")).rejects.toMatchObject({
      message: expect.stringMatching(/server web-9 \(id 1\).*Nothing was deleted/s),
    });
    expect([lost.pool.deleted, lost.handler.requests]).toEqual([[], []]);
    lost.pool.resources = [];
    // The program on it may still make some, so the next run looks again, and the user's word ends it.
    expect(await lost.run(plan, "everything")).toHaveLength(1);
    expect(await lost.run(plan, "everything")).toHaveLength(1);
    expect(await readPoolFile(lost.deps.paths)).toBe("gone");
    // From then on neither the provider nor the token is needed.
    const lists = lost.pool.lists;
    expect(await lost.run(plan, "everything")).toEqual([]);
    expect(lost.pool.lists).toBe(lists);
  });
});

// `rotate` and its `--undo` read the created copies' settings on `app`, which the removal deletes.
describe("while a credential rotation is unfinished", () => {
  const HELD: Partial<CommandResult> = { stdout: "pool_program:yes\npool_held:rotation\n" };
  const PUT_BACK =
    /^Put opscrew\/ back as it was when the rotation began.*with scaling\.pool out of opscrew\/plan\.yaml, run/;

  /** Each way OpsCrew learns of one, and what it says to do. */
  const ways: [string, Parameters<typeof world>[0], RegExp, RegExp][] = [
    [
      "begun on this computer",
      { rotation: {} },
      /^The rotation of db in prod is unfinished/,
      /`opscrew rotate db`.*`opscrew rotate db --undo`.*`opscrew provision`/,
    ],
    [
      "on this computer that can't be undone any more",
      { rotation: { step: "switched" }, app: HELD },
      /^The rotation of db in prod is unfinished/,
      /`opscrew rotate db`(?!.*--undo).*`opscrew provision`/,
    ],
    [
      "of another computer, which pauses the deploys",
      { paused: PAUSED },
      /^The deploys of shop\/prod are paused since 2026-12-24.*begun on another computer/,
      /^Finish or undo the rotation first, then run `opscrew provision` again\.$/,
    ],
    [
      "of another computer, which holds app",
      { app: HELD },
      /begun on another computer/,
      /`--undo`.*there.*`opscrew provision`/,
    ],
  ];

  it.each(ways)("deletes nothing during one %s", async (_what, options, message, hint) => {
    for (const record of [POOL_RECORD, null]) {
      const w = await world({ ...options, record });
      const refusal = {
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(message),
        hint: expect.stringMatching(hint),
      };
      const said = await w.run(PLAN).catch((error) => error);
      expect(said).toMatchObject(refusal);
      expect(said.message).toContain("settings that the rotation still needs");
      if (options?.rotation !== undefined) expect(said.hint).toMatch(PUT_BACK);
      expect([w.applied, w.handler.requests, w.pool.deleted]).toEqual([[], [], []]);
      expect(await readPoolFile(w.deps.paths)).toEqual(record ?? undefined);
    }
  });

  it.each(ways)(
    "says it before anything changes during one %s",
    async (_what, options, message) => {
      const w = await world(options);
      await expect(requireNoRotationNeedsPool(w.deps, w.input(PLAN))).rejects.toThrow(message);
      expect([w.applied, w.handler.requests, w.deps.reporter.text()]).toEqual([[], [], ""]);
    },
  );

  it("names the plan of the environment it runs for", async () => {
    const w = await world({ rotation: {}, app: HELD });
    const plan = join(w.deps.paths.root, "opscrew", "environments", "staging", "plan.yaml");
    const paths = { ...w.deps.paths, files: { ...w.deps.paths.files, plan } };
    await expect(
      requireNoRotationNeedsPool({ ...w.deps, paths }, w.input(PLAN)),
    ).rejects.toMatchObject({
      hint: expect.stringContaining("out of opscrew/environments/staging/plan.yaml, run"),
    });
  });

  it.each(ways)("shows no plan during one %s", async (_what, options, message) => {
    const w = await world(options);
    const notChecked: NotChecked[] = [];
    const shown = await previewCreatedServers(w.deps, { ...w.input(PLAN), notChecked });
    expect([shown, notChecked]).toEqual([
      undefined,
      [
        {
          text: expect.stringContaining("The deletion of"),
          plan: DELETION,
          when: "if there are any",
        },
      ],
    ]);
    expect(w.deps.reporter.text()).toMatch(new RegExp(message.source.replace("^", "")));
  });

  it.each(ways)("goes on when the whole app goes during one %s", async (_what, options) => {
    const w = await world(options);
    expect(await w.run(PLAN, "everything")).toHaveLength(1);
    expect(w.applied[0]?.steps[0]?.params).toMatchObject({ wholeApp: true });
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("goes on for one that never began, or that changes nothing of the copies'", async () => {
    const token = { ...PAUSED, hash: namedPauseHash("access-token", "prod", "shop") };
    const edge = { ...PAUSED, hash: namedPauseHash("edge-origin-token", "prod", "shop") };
    const others: Parameters<typeof world>[0][] = [
      { rotation: { step: "planned" } },
      { rotation: { hash: ADDON_ROTATION_HASH, names: ["monitoring"] } },
      { rotation: { target: "portainer" } },
      { paused: token },
      { paused: edge },
      { paused: { reason: "rollback", since: PAUSED.since, image: "sha256:1", commit: "1" } },
    ];
    for (const options of others) {
      const w = await world(options);
      await requireNoRotationNeedsPool(w.deps, w.input(PLAN));
      expect(await w.run(PLAN)).toHaveLength(1);
      expect(w.applied).toHaveLength(1);
    }
  });

  it("keeps a pool that the plan has, and asks app nothing about it", async () => {
    const w = await world({ rotation: {} });
    await requireNoRotationNeedsPool(w.deps, w.input(withCreatedCopies(PLAN)));
    expect(await w.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(w.app.commands).toEqual([]);
    // Nor does an app without one, or without a rotation, cost a question more.
    const none = await world({ record: null });
    await requireNoRotationNeedsPool(none.deps, none.input(PLAN));
    expect(none.app.commands).toEqual([]);
  });

  it("deletes them from this computer when app is lost: nothing of the rotation's is there", async () => {
    for (const app of [NO_ANSWER, NO_PROGRAM]) {
      const w = await world({ rotation: {}, paused: PAUSED, app });
      await requireNoRotationNeedsPool(w.deps, w.input(PLAN));
      expect(await w.run(PLAN)).toHaveLength(1);
      expect(w.pool.deleted).toEqual(["web-9"]);
    }
  });

  it("leaves another reason that OpsCrew can't look to the step that needs it", async () => {
    const denied = { exitCode: 255, stderr: "deploy@203.0.113.10: Permission denied (publickey)." };
    const w = await world({ rotation: {}, app: denied });
    await requireNoRotationNeedsPool(w.deps, w.input(PLAN));
    await expect(w.run(PLAN)).rejects.toThrow("Permission denied");
  });

  it("keeps the reason that a run stopped for when app comes back meanwhile", async () => {
    const w = await world({ app: HELD });
    const stopped = new OpsCrewError("COMMAND_FAILED", "app didn't get ready.");
    await expect(deletePoolOfLostServer(w.deps, w.input(PLAN), stopped)).rejects.toBe(stopped);
  });

  it("says so when it began after the approval", async () => {
    const began = await world({
      fails: `OpsCrew stopped: ${POOL_ROTATION_TEXT} began, so no server was deleted.`,
    });
    await expect(began.run(PLAN)).rejects.toMatchObject({
      message: expect.stringMatching(
        /no server was deleted\. web-9 and job-9 may still cost money/,
      ),
      hint: expect.stringMatching(/^Finish the rotation.*--undo.*`opscrew provision` again/),
    });
    const later = await world({
      fails: `OpsCrew stopped: ${POOL_EMPTIED_TEXT}, but ${POOL_ROTATION_TEXT} began.`,
    });
    const error = await later.run(PLAN).catch((stop) => stop);
    expect(error.message).not.toContain("cost money");
    expect(error.hint).toMatch(/^Finish the rotation/);
    for (const w of [began, later]) expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });
});

describe("what a removal that was cut off left on app", () => {
  const CUT: Partial<CommandResult> = {
    stdout: "pool_program:no\npool_gone:yes\npool_left:yes\npool_token:unknown\n",
  };
  const LEFT = [`pool ${poolRecipePath("shop")} 644 root ${"a".repeat(64)}`, "pool-set shop"];

  it("doesn't say that deleted servers cost money when the end of it couldn't be done", async () => {
    const w = await world({ fails: `OpsCrew stopped: ${POOL_EMPTIED_TEXT}, but app is busy.` });
    const error = await w.run(PLAN).catch((stop) => stop);
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("busy"),
    });
    expect(error.message).not.toContain("cost money");
    expect(error.hint).toMatch(/^Run `opscrew provision` again/);
    expect(error.hint).not.toContain("controller-token");
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });

  it.each([true, false])("goes before the record does (without the token: %s)", async (noToken) => {
    const w = await world({ app: CUT, facts: LEFT.join("\n"), noToken, resources: [] });
    expect(await w.run(PLAN)).toHaveLength(1);
    expect(w.pool.lists).toBe(noToken ? 0 : 1);
    expect(w.applied.map((plan) => plan.steps.map((step) => step.params))).toEqual([
      [{ remove: true, app: "shop", shared: true }],
    ]);
    const [request] = w.handler.requests;
    expect(request?.title).toBe("Remove what is left on app of shop's servers on demand");
    // It deletes no server.
    expect(request?.allowDestroy).not.toBe(true);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
    expect(await w.approvedPool()).toBeUndefined();
  });

  it("stays on record until it is gone", async () => {
    const w = await world({ app: CUT, facts: LEFT.join("\n"), noToken: true, approve: false });
    await expect(w.run(PLAN)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });

  it("is found without a record, also when only the copies' settings are left", async () => {
    const only = { stdout: "pool_program:no\npool_left:yes\n" };
    const w = await world({ record: null, app: only, facts: "pool-set shop" });
    expect(await w.run(PLAN)).toHaveLength(1);
    expect(w.applied[0]?.steps[0]?.params).toEqual({ remove: true, app: "shop", shared: false });
    expect(w.pool.lists).toBe(0);
    // With servers on demand in the plan those are what the copies run with.
    const kept = await world({ record: null, app: only, facts: "pool-set shop" });
    expect(await kept.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(kept.handler.requests).toEqual([]);
    // And with the app its folder goes.
    const whole = await world({ record: null, app: only, facts: "pool-set shop" });
    expect(await whole.run(PLAN, "everything")).toEqual([]);
  });

  it("stays while a rotation may need the settings", async () => {
    const w = await world({
      record: null,
      app: { stdout: "pool_program:no\npool_left:yes\npool_held:rotation\n" },
      facts: "pool-set shop",
    });
    await expect(w.run(PLAN)).rejects.toThrow("settings that the rotation still needs");
    expect(w.applied).toEqual([]);
  });
});

describe("previewCreatedServers", () => {
  it("shows the plan and what a script gives for it, and changes nothing", async () => {
    for (const app of [PROGRAM, NO_ANSWER, NO_PROGRAM]) {
      const w = await world({ app });
      const shown = await previewCreatedServers(w.deps, w.input(PLAN));
      expect(shown).toEqual({
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        confirm: "shop-prod",
      });
      expect(w.deps.reporter.text()).toContain("web-9");
      expect([w.applied, w.pool.deleted, w.handler.requests]).toEqual([[], [], []]);
      expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
      // The run that follows asks for that very hash.
      await w.run(PLAN);
      expect(w.handler.requests[0]?.planHash).toBe(shown?.hash);
    }
  });

  it("says why it can't show it, and stops nothing", async () => {
    const w = await world({ app: NO_ANSWER });
    w.pool.onList = () => {
      throw new OpsCrewError("PROVIDER_ERROR", "HTTP 503");
    };
    expect(await previewCreatedServers(w.deps, w.input(PLAN))).toBeUndefined();
    expect(w.deps.reporter.text()).toMatch(/go first, and OpsCrew can't show that plan now.*503/);
    const none = await world({ record: null, app: NO_PROGRAM });
    const notChecked: NotChecked[] = [];
    const nothing = { ...none.input(PLAN), notChecked };
    expect(await previewCreatedServers(none.deps, nothing)).toBeUndefined();
    expect(notChecked).toEqual([]);
  });

  it("names a look that couldn't be made in notChecked, and warns", async () => {
    const silent = { app: NO_ANSWER };
    const unread = { facts: `pool ${poolDropInPath("shop")} 644 root ${"a".repeat(64)}` };
    for (const [options, named, warned] of [
      [silent, /couldn't be asked/, /couldn't ask the server app of shop/],
      [unread, /couldn't be read/, /couldn't read which servers.*may still exist and cost money/],
    ] as const) {
      const w = await world({ record: null, ...options });
      const notChecked: NotChecked[] = [];
      const input = { ...w.input(PLAN), notChecked };
      expect(await previewCreatedServers(w.deps, input)).toBeUndefined();
      expect(notChecked).toEqual([
        { text: expect.stringMatching(named), plan: DELETION, when: "if there are any" },
      ]);
      expect(notChecked[0]?.text).toContain("may still cost money");
      expect(w.deps.reporter.text()).toMatch(warned);
      expect([w.applied, w.handler.requests]).toEqual([[], []]);
    }
  });
});

describe("removeLeftPoolOfSilentApp", () => {
  it("deletes them before the wait for an app that never answers, and else leaves them to app", async () => {
    const lost = await world({ app: NO_ANSWER });
    expect(await removeLeftPoolOfSilentApp(lost.deps, lost.input(PLAN))).toHaveLength(1);
    expect(lost.pool.deleted).toEqual(["web-9"]);
    // Marked by now: the next run doesn't ask again.
    expect(await removeLeftPoolOfSilentApp(lost.deps, lost.input(PLAN))).toEqual([]);

    const denied = { exitCode: 255, stderr: "Permission denied (publickey)." };
    for (const app of [PROGRAM, NO_PROGRAM, denied]) {
      const w = await world({ app });
      expect(await removeLeftPoolOfSilentApp(w.deps, w.input(PLAN))).toEqual([]);
      expect([w.applied, w.pool.lists]).toEqual([[], 0]);
    }
    const kept = await world({ app: NO_ANSWER });
    expect(await removeLeftPoolOfSilentApp(kept.deps, kept.input(withCreatedCopies(PLAN)))).toEqual(
      [],
    );
    expect(kept.app.commands).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("provision", () => {
  it("doesn't go on over servers that left the plan, and finishes once they are gone", async () => {
    const s = await ownProject();
    await provisionOwn(s);
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "opscrew/deploy-setup");
    await writePoolRecord(s.deps.paths, POOL_RECORD);
    const pool = new FakeServerPool(createdServer("web-9", 1));
    pool.keeps.add("2");
    const services = {
      ...s.services,
      serverPool: pool.open,
      remote: (host: string): RemoteExec => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stdout: command.includes("pool_program") ? "pool_program:no\n" : "",
          stderr: "",
        }),
      }),
    };
    await expect(runProvision(s.deps, { services })).rejects.toMatchObject({
      message: expect.stringContaining("address of web-9 (id 2)"),
      hint: expect.stringContaining("Then run `opscrew provision"),
    });
    expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);

    pool.keeps.clear();
    await runProvision(s.deps, { services });
    expect(await readPoolFile(s.deps.paths)).toBe("gone");
    const { approvals } = await readArtifact("plan", s.deps.paths.files.plan);
    const deletion = s.handler.requests.findLast((r) => r.title.includes("servers on demand"));
    expect(approvals.map((approval) => approval.planHash)).toContain(deletion?.planHash);
  });
});

describe("createdServersLine", () => {
  it("names the servers that go too, until they are gone", async () => {
    const deps = await createTestPhaseDeps();
    expect(await createdServersLine(deps, PLAN)).toBeUndefined();
    await writePoolRecord(deps.paths, POOL_RECORD);
    expect(await createdServersLine(deps, PLAN)).toContain("those of web-9 and job-9");
    await clearPoolRecord(deps.paths);
    expect(
      await createdServersLine(deps, withCreatedCopies(PLAN, { installed: true })),
    ).toBeUndefined();
  });
});
