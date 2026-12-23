import type { PhaseDeps } from "@opscrew/agents";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withServices } from "../deps";
import { run } from "../ui/__fixtures__/harness";
import { type AgentCall, asking, lastCall, stagingProjects } from "../ui/__fixtures__/snapshots";

/** Each call of a promotion or rebuild, and the answer a test gives instead of the real agent's. */
const fake = vi.hoisted(() => ({
  calls: [] as AgentCall[],
  answers: {} as Record<
    string,
    ((deps: PhaseDeps, ...args: unknown[]) => Promise<unknown>) | undefined
  >,
}));

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  const faked = <K extends keyof typeof agents>(name: K) =>
    ((deps: PhaseDeps, ...args: unknown[]) => {
      fake.calls.push({ name, deps, args });
      const answer = fake.answers[name];
      return answer === undefined
        ? (agents[name] as (...all: unknown[]) => unknown)(deps, ...args)
        : answer(deps, ...args);
    }) as (typeof agents)[K];
  return {
    ...agents,
    promoteReplica: faked("promoteReplica"),
    rebuildReplica: faked("rebuildReplica"),
    retirePostgresSource: faked("retirePostgresSource"),
  };
});

const { setup } = stagingProjects();
beforeEach(() => {
  fake.calls.length = 0;
  fake.answers = {};
});

const HASH = "c".repeat(64);
const OTHER = "d".repeat(64);

/** The promotion, as `promoteReplica` asks it: destroy-grade, the standby's server, its hash. */
const PROMOTE: ApprovalRequest = {
  kind: "remote-exec",
  title: "Promote the standby of db on the server standby and switch shop-staging to it",
  details: `How far behind the standby was at its last reading: 0 B.\nTyping standby approves it.\nPromotion hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "standby",
};

/** The second approval when the old primary's server can't be reached: its name, same hash. */
const OFF: ApprovalRequest = {
  kind: "remote-exec",
  title: "Confirm that the server data is off before db is promoted",
  details: `Turn the server data off first. Typing data confirms it is off.\nPromotion hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "data",
};

/** The rebuild, as `rebuildReplica` asks it: destroy-grade, the standby's server, its hash. */
const REBUILD: ApprovalRequest = {
  kind: "remote-exec",
  title: "Copy the standby of db on the server data again, deleting its data there",
  details: `Typing data approves it.\nRebuild hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "data",
};

/** The source retirement, as `retirePostgresSource` asks it: destroy-grade, the db name, its hash. */
const RETIRE: ApprovalRequest = {
  kind: "remote-exec",
  title: "Retire retained PostgreSQL rebuild folders and archives for db",
  details: `Typing db approves it.\nSource retirement hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "db",
};

/**
 * What the agent throws for a refused approval, with its hint for a script: the standby's server
 * with --confirm, and for the second approval the old server's with --confirm-off too.
 */
function refusedError(request: ApprovalRequest, reason: string | undefined): OpsCrewError {
  const script =
    request === OFF
      ? `--confirm ${PROMOTE.confirmPhrase} --confirm-off ${OFF.confirmPhrase}`
      : `--confirm ${request.confirmPhrase}`;
  return new OpsCrewError(
    "APPROVAL_REFUSED",
    `db was not promoted: ${reason}. Nothing was changed.`,
    {
      hint: `Run \`npx opscrew db promote --env staging\` again and type ${request.confirmPhrase} (in a script: ${script} --approve ${HASH}).`,
    },
  );
}

/** A promotion whose old primary can't be reached: both approvals, as the agent asks them. */
function unreachable(decisions: (string | undefined)[]) {
  return async (deps: PhaseDeps) => {
    for (const request of [PROMOTE, OFF]) {
      const decision = await deps.approvals.request(request);
      decisions.push(decision.approved ? "approved" : decision.reason);
      if (!decision.approved) throw refusedError(request, decision.reason);
    }
    return {};
  };
}

describe("opscrew db: the help", () => {
  it("shows db after restore in opscrew --help, naming both commands", async () => {
    const ctx = await setup();
    expect(await run(ctx, "--help")).toBe(0);
    const restore = ctx.output.search(/^\s+restore\b/m);
    const db = ctx.output.search(/^\s+db\b/m);
    expect(restore).toBeGreaterThan(-1);
    expect(db).toBeGreaterThan(restore);
    expect(ctx.output.search(/^\s+dns\b/m)).toBeGreaterThan(db);
    const line = ctx.output.slice(db).split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ");
    expect(line).toContain("db promote");
    expect(line).toContain("db replica rebuild");
    expect(line).toContain("db retire-source");
  });

  it("lists promote's flags", async () => {
    const ctx = await setup();
    expect(await run(ctx, "db", "promote", "--help")).toBe(0);
    for (const flag of [
      "[db]",
      "--plan-only",
      "--approve <hash>",
      "--confirm <server>",
      "--confirm-off <server>",
      "--app <key>",
      "--env <name>",
    ]) {
      expect(ctx.output).toContain(flag);
    }
  });

  it("lists the rebuild's flags, without --confirm-off", async () => {
    const ctx = await setup();
    expect(await run(ctx, "db", "replica", "rebuild", "--help")).toBe(0);
    for (const flag of ["[db]", "--plan-only", "--approve <hash>", "--confirm <server>", "--env"]) {
      expect(ctx.output).toContain(flag);
    }
    expect(ctx.output).not.toContain("--confirm-off");
  });

  it("lists retire-source's flags", async () => {
    const ctx = await setup();
    expect(await run(ctx, "db", "retire-source", "--help")).toBe(0);
    for (const flag of ["[db]", "--plan-only", "--approve <hash>", "--confirm <db>", "--env"]) {
      expect(ctx.output).toContain(flag);
    }
    expect(ctx.output).not.toContain("--confirm-off");
  });
});

describe("opscrew db: the flags, checked before any work", () => {
  it.each([
    [["promote", "--approve", "abc"], "--approve expects the 64-character SHA-256 promotion hash"],
    [
      ["replica", "rebuild", "--approve", "abc"],
      "--approve expects the 64-character SHA-256 rebuild hash",
    ],
    [["promote", "--plan-only", "--approve", HASH], "Use either --plan-only or --approve"],
    [
      ["replica", "rebuild", "--plan-only", "--approve", HASH],
      "Use either --plan-only or --approve",
    ],
    [["replica", "rebuild", "--confirm-off", "data"], "unknown option '--confirm-off'"],
    [
      ["retire-source", "--approve", "abc"],
      "--approve expects the 64-character SHA-256 source retirement hash",
    ],
    [["retire-source", "--plan-only", "--approve", HASH], "Use either --plan-only or --approve"],
    [["retire-source", "--yes"], "unknown option '--yes'"],
    [["promote", "--yes"], "unknown option '--yes'"],
  ])("refuses %j with exit code 2", async (flags, message) => {
    const ctx = await setup();
    expect(await run(ctx, "db", ...flags, "--env", "staging")).toBe(2);
    expect(ctx.errors).toContain(message);
    expect(fake.calls).toEqual([]);
  });
});

describe("opscrew db promote", () => {
  it("passes the database when named, and provision's fakes", async () => {
    const ctx = await setup();
    const remote = () => {
      throw new Error("not used");
    };
    fake.answers.promoteReplica = async () => ({});
    expect(await run(ctx, "db", "promote", "--env", "staging"), ctx.errors).toBe(0);
    expect(lastCall(fake.calls, "promoteReplica").args).toEqual([{}]);
    expect(lastCall(fake.calls, "promoteReplica").deps.paths.environment).toBe("staging");
    withServices(ctx, { provision: { remote } });
    expect(await run(ctx, "db", "promote", " db ", "--env", "staging"), ctx.errors).toBe(0);
    expect(lastCall(fake.calls, "promoteReplica").args).toEqual([
      { db: "db", services: { remote } },
    ]);
  });

  it("with --plan-only shows the plan and its hash and changes nothing", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.promoteReplica = asking(PROMOTE, decisions, {}, "db was not promoted.");
    expect(await run(ctx, "db", "promote", "--plan-only", "--env", "staging"), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Promotion hash: ${HASH}`);
    expect(ctx.output).toContain("Typing standby approves it.");
    expect(ctx.output).toContain("Stopped after planning (--plan-only); nothing was changed.");
    expect(decisions).toEqual(["Stopped before applying (--plan-only)."]);
  });

  it("promotes in a script only with --confirm <server> and --approve <hash>", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.promoteReplica = asking(PROMOTE, decisions, {}, "db was not promoted.");
    const base = ["db", "promote", "--env", "staging"];
    expect(await run(ctx, ...base, "--confirm", "standby", "--approve", HASH), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Promotion hash: ${HASH}`);
    expect(ctx.output).toContain(`✓ ${PROMOTE.title} (confirmed with --confirm standby)`);
    expect(await run(ctx, ...base)).toBe(1);
    expect(await run(ctx, ...base, "--confirm", "standby")).toBe(1);
    expect(await run(ctx, ...base, "--approve", HASH)).toBe(1);
    expect(await run(ctx, ...base, "--confirm", "standby", "--approve", OTHER)).toBe(1);
    expect(await run(ctx, ...base, "--confirm", "data", "--approve", HASH)).toBe(1);
    expect(decisions).toEqual([
      "approved",
      "promoting the standby needs standby typed to confirm: add --confirm standby (with --approve and the plan's hash), or run the command in a terminal",
      `--confirm standby approves promoting the standby only together with --approve and that plan's hash ${HASH}`,
      "promoting the standby needs standby typed to confirm: add --confirm standby (with --approve and the plan's hash), or run the command in a terminal",
      `--confirm standby approves promoting the standby only together with --approve and that plan's hash ${HASH}`,
      "promoting the standby needs standby typed to confirm: add --confirm standby",
    ]);
  });

  it("needs --confirm-off <old server> too when the old primary can't be reached", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.promoteReplica = unreachable(decisions);
    const base = ["db", "promote", "--env", "staging", "--approve", HASH];
    expect(
      await run(ctx, ...base, "--confirm", "standby", "--confirm-off", "data"),
      ctx.errors,
    ).toBe(0);
    expect(ctx.output).toContain(`✓ ${PROMOTE.title} (confirmed with --confirm standby)`);
    expect(ctx.output).toContain(`✓ ${OFF.title} (confirmed with --confirm-off data)`);
    expect(decisions).toEqual(["approved", "approved"]);

    decisions.length = 0;
    expect(await run(ctx, ...base, "--confirm", "standby")).toBe(1);
    expect(decisions).toEqual([
      "approved",
      "confirming the old primary's server is off needs data typed to confirm: add --confirm-off data (with --approve and the plan's hash), or run the command in a terminal",
    ]);
    expect(ctx.errors).toContain(
      `(in a script: --confirm standby --confirm-off data --approve ${HASH})`,
    );

    decisions.length = 0;
    expect(await run(ctx, ...base, "--confirm", "data", "--confirm-off", "standby")).toBe(1);
    expect(decisions).toEqual([
      "promoting the standby needs standby typed to confirm: add --confirm standby",
    ]);

    decisions.length = 0;
    expect(await run(ctx, ...base, "--confirm", "standby", "--confirm-off", "standby")).toBe(1);
    expect(decisions).toEqual([
      "approved",
      "confirming the old primary's server is off needs data typed to confirm: add --confirm-off data",
    ]);
  });

  it("ends what an earlier run left in a script with --approve and that plan's own hash", async () => {
    const end: ApprovalRequest = {
      kind: "remote-exec",
      title: "End the promotion of db that stopped part way, without promoting it",
      details: `Ending hash: ${OTHER}`,
      planHash: OTHER,
    };
    const decisions: boolean[] = [];
    fake.answers.promoteReplica = async (deps) => {
      const promotion = await deps.approvals.request(PROMOTE);
      if (promotion.approved) return {};
      const decision = await deps.approvals.request(end);
      decisions.push(decision.approved);
      if (!decision.approved) throw refusedError(PROMOTE, promotion.reason);
      return {};
    };
    const base = ["db", "promote", "--env", "staging"];
    const ctx = await setup();
    expect(await run(ctx, ...base, "--approve", OTHER), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`✓ ${end.title} (approved with --approve)`);
    // Any other hash, and a run without one, only shows it.
    expect(await run(ctx, ...base, "--approve", HASH)).toBe(1);
    expect(await run(ctx, ...base)).toBe(1);
    expect(ctx.output).toContain(`Ending hash: ${OTHER}`);
    expect(await run(ctx, ...base, "--plan-only"), ctx.errors).toBe(0);
    expect(decisions).toEqual([true, false, false, false]);
  });

  it("asks a terminal, which types each name", async () => {
    const ctx = await setup({ interactive: true });
    const asked: (string | undefined)[] = [];
    withServices(ctx, {
      approvalHandler: {
        request: async (request) => {
          asked.push(request.confirmPhrase);
          return {
            approved: true,
            approver: "test",
            decidedAt: "2026-10-11T12:00:00.000Z",
            ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
          };
        },
      },
    });
    fake.answers.promoteReplica = unreachable([]);
    expect(await run(ctx, "db", "promote", "--env", "staging"), ctx.errors).toBe(0);
    expect(asked).toEqual(["standby", "data"]);
  });
});

describe("opscrew db replica rebuild", () => {
  it("passes the database when named", async () => {
    const ctx = await setup();
    fake.answers.rebuildReplica = async () => ({});
    expect(await run(ctx, "db", "replica", "rebuild", "db", "--env", "staging"), ctx.errors).toBe(
      0,
    );
    expect(lastCall(fake.calls, "rebuildReplica").args).toEqual([{ db: "db" }]);
    expect(lastCall(fake.calls, "rebuildReplica").deps.paths.environment).toBe("staging");
  });

  it("with --plan-only shows the plan and its hash and changes nothing", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.rebuildReplica = asking(REBUILD, decisions, {}, "not copied again.");
    const args = ["db", "replica", "rebuild", "--plan-only", "--env", "staging"];
    expect(await run(ctx, ...args), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Rebuild hash: ${HASH}`);
    expect(ctx.output).toContain("Stopped after planning (--plan-only); nothing was changed.");
    expect(decisions).toEqual(["Stopped before applying (--plan-only)."]);
  });

  it("rebuilds in a script only with --confirm <server> and --approve <hash>", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.rebuildReplica = asking(REBUILD, decisions, {}, "not copied again.");
    const base = ["db", "replica", "rebuild", "--env", "staging"];
    expect(await run(ctx, ...base, "--confirm", "data", "--approve", HASH), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`✓ ${REBUILD.title} (confirmed with --confirm data)`);
    expect(await run(ctx, ...base, "--approve", HASH)).toBe(1);
    expect(await run(ctx, ...base, "--confirm", "data", "--approve", OTHER)).toBe(1);
    expect(decisions[0]).toBe("approved");
    expect(decisions.slice(1).every((decision) => decision !== "approved")).toBe(true);
    expect(decisions[1]).toContain("copying the standby again needs data typed to confirm");
  });
});

describe("opscrew db retire-source", () => {
  it("passes the database when named", async () => {
    const ctx = await setup();
    fake.answers.retirePostgresSource = async () => ({});
    expect(await run(ctx, "db", "retire-source", "db", "--env", "staging"), ctx.errors).toBe(0);
    expect(lastCall(fake.calls, "retirePostgresSource").args).toEqual([{ db: "db" }]);
    expect(lastCall(fake.calls, "retirePostgresSource").deps.paths.environment).toBe("staging");
  });

  it("with --plan-only shows the plan and its hash and changes nothing", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.retirePostgresSource = asking(
      RETIRE,
      decisions,
      {},
      "artifacts were not removed.",
    );
    const args = ["db", "retire-source", "--plan-only", "--env", "staging"];
    expect(await run(ctx, ...args), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Source retirement hash: ${HASH}`);
    expect(ctx.output).toContain("Stopped after planning (--plan-only); nothing was changed.");
    expect(decisions).toEqual(["Stopped before applying (--plan-only)."]);
  });

  it("retires in a script only with --confirm <db> and --approve <hash>", async () => {
    const ctx = await setup();
    const decisions: (string | undefined)[] = [];
    fake.answers.retirePostgresSource = asking(
      RETIRE,
      decisions,
      {},
      "artifacts were not removed.",
    );
    const base = ["db", "retire-source", "--env", "staging"];
    expect(await run(ctx, ...base, "--confirm", "db", "--approve", HASH), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`✓ ${RETIRE.title} (confirmed with --confirm db)`);
    expect(await run(ctx, ...base, "--approve", HASH)).toBe(1);
    expect(await run(ctx, ...base, "--confirm", "db", "--approve", OTHER)).toBe(1);
    expect(decisions[0]).toBe("approved");
    expect(decisions.slice(1).every((decision) => decision !== "approved")).toBe(true);
    expect(decisions[1]).toContain(
      "retiring retained PostgreSQL rebuild artifacts needs db typed to confirm",
    );
  });
});
