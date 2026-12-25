/**
 * `opscrew_restore` (096 US4, FR-9613): a dialog tool. The agents' `restoreSnapshot` and
 * `drillSnapshot` are fakes that ask what the real ones ask (a destroy-grade approval with the
 * app's name, or `<app>-drill`, typed), so these tests show what the user sees and that nothing
 * changes without the name typed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitResult,
} from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import type { PhaseDeps } from "@opscrew/agents";
import { forbiddenFetch, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import type { ApprovalRequest } from "@opscrew/contracts";
import { type ErrorCode, OpsCrewError, resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMcpDeps } from "../deps";
import { auditText } from "./__fixtures__/audit";
import { registerRestoreTool } from "./restore";

type Restore = "restoreSnapshot" | "drillSnapshot";

/** Each call of a restore, and the answer a test gives instead of the real agent's. */
const fake = vi.hoisted(() => ({
  calls: [] as { name: string; deps: PhaseDeps; args: unknown[] }[],
  answer: undefined as ((deps: PhaseDeps) => Promise<unknown>) | undefined,
}));

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  const faked =
    (name: Restore) =>
    (deps: PhaseDeps, ...args: unknown[]) => {
      fake.calls.push({ name, deps, args });
      if (fake.answer === undefined) throw new Error(`This test gives ${name} no answer.`);
      return fake.answer(deps);
    };
  return {
    ...agents,
    restoreSnapshot: faked("restoreSnapshot"),
    drillSnapshot: faked("drillSnapshot"),
  };
});

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  fake.calls.length = 0;
  fake.answer = undefined;
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
// biome-ignore lint/suspicious/noExplicitAny: structured content is loosely typed JSON.
const dataOf = (result: CallToolResult) => result.structuredContent as Record<string, any>;

const ID = "20261107T030000Z";
const HASH = sha256Hex("restore");

/** A data restore, as `restoreSnapshot` asks it: destroy-grade, the app's name, its hash. */
const RESTORE: ApprovalRequest = {
  kind: "remote-exec",
  title: `Restore the snapshot ${ID} of prod on the app's server`,
  details: `What is lost: everything written to db since 2026-11-07 03:00 UTC.\nRestore hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "shop",
};

const RESTORED = {
  id: ID,
  where: "on the app's server",
  services: [{ name: "db", server: "app" }],
  saved: { app: "20261107T080000Z" },
};

/** A drill, as `drillSnapshot` asks it: destroy-grade, `<app>-drill` typed. */
const DRILL: ApprovalRequest = {
  kind: "remote-exec",
  title: `Drill the snapshot ${ID} of prod in a throwaway copy on the app's server`,
  details: `The copy has no internet and none of prod's .env; the app's data stays as it is.\nDrill hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "shop-drill",
};

const DRILLED = {
  id: ID,
  where: "on the app's server",
  outcome: "healthy",
  summary: `The snapshot ${ID} restores: the app answered healthy on the copy, which is removed.`,
  proves: "that the snapshot's data restores and the app starts on it",
  parts: [{ name: "db", size: 2048, seconds: 3 }],
  tables: [{ service: "db", count: 12 }],
  removal: "removed",
  ownLogins: [],
};

/**
 * A restore that asks `request` as the agents' do and reports in `state` whether it went on to
 * change anything, and why not: on a refusal it throws `code` with a hint for a script.
 */
function asking(
  request: ApprovalRequest,
  result: unknown,
  state: { changed: boolean; reason?: string },
  code: ErrorCode = "APPROVAL_REFUSED",
) {
  return async (deps: PhaseDeps) => {
    const decision = await deps.approvals.request(request);
    if (!decision.approved) {
      state.reason = decision.reason;
      throw new OpsCrewError(code, "The restore was not approved. Nothing was changed.", {
        hint: `In a script, run it with --confirm ${request.confirmPhrase} --approve ${HASH}.`,
      });
    }
    state.changed = true;
    return result;
  };
}

/**
 * The tool on prod (deployed); `answers` answer the dialogs in order (none: the client cannot
 * show one), and each dialog shown is kept with its form.
 */
async function connect(answers?: ElicitResult[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-restore-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  await writeArtifact(
    "plan",
    resolveProjectPaths(dir, { env }).files.plan,
    testPlan({ deployed: true }),
  );
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
    clock: { now: () => new Date("2026-11-07T12:00:00.000Z") },
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerRestoreTool(server, deps);
  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    answers === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  const elicited: { message: string; schema: ElicitRequestFormParams["requestedSchema"] }[] = [];
  if (answers !== undefined) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as ElicitRequestFormParams;
      elicited.push({ message: params.message, schema: params.requestedSchema });
      return answers.shift() ?? { action: "cancel" };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return {
    root: dir,
    env,
    client,
    elicited,
    async call(args: Record<string, unknown> = {}) {
      return (await client.callTool({
        name: "opscrew_restore",
        arguments: args,
      })) as CallToolResult;
    },
  };
}

const typed = (name: string): ElicitResult => ({
  action: "accept",
  content: { confirmation: name },
});

describe("opscrew_restore", () => {
  it("is a dialog tool the user must answer, taking a snapshot id or drill", async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const tool = tools.find((one) => one.name === "opscrew_restore");
    expect(tool?._meta).toMatchObject({ "anthropic/requiresUserInteraction": true });
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "app",
      "drill",
      "environment",
      "id",
      "projectDir",
    ]);
  });

  it("needs the snapshot's id unless it drills, before anything is asked", async () => {
    const h = await connect([]);
    const result = await h.call();
    expect(result.isError).toBe(true);
    expect(dataOf(result).error.code).toBe("INVALID_INPUT");
    expect(textOf(result)).toContain("opscrew_snapshots");
    expect(h.elicited).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  const terminals: [Record<string, unknown>, string][] = [
    [{ id: ID }, `\`npx opscrew restore ${ID}\``],
    [{ drill: true }, "`npx opscrew restore --drill`"],
    [{ id: ID, drill: true }, `\`npx opscrew restore --drill ${ID}\``],
  ];
  it.each(terminals)(
    "refuses %j without dialogs, with the terminal command, and calls no restore",
    async (input, terminal) => {
      const h = await connect();
      const result = await h.call(input);
      expect(result.isError).toBe(true);
      expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
      expect(textOf(result)).toContain("cannot show OpsCrew's approval dialog");
      expect(textOf(result)).toContain(terminal);
      expect(fake.calls).toEqual([]);
    },
  );

  it("restores once the user typed the app's name, calling restoreSnapshot as `opscrew restore <id>` does", async () => {
    const state = { changed: false };
    fake.answer = asking(RESTORE, RESTORED, state);
    const h = await connect([typed(" shop ")]);
    const result = await h.call({ id: ` ${ID} ` });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(state.changed).toBe(true);
    expect(fake.calls.map(({ name, args }) => ({ name, args }))).toEqual([
      { name: "restoreSnapshot", args: [ID, {}] },
    ]);
    expect(fake.calls[0]?.deps.paths.environment).toBe("prod");
    // The dialog shows what is restored and lost, and asks for the app's name.
    expect(h.elicited).toHaveLength(1);
    expect(h.elicited[0]?.message).toContain(RESTORE.title);
    expect(h.elicited[0]?.message).toContain("What is lost: everything written to db since");
    expect(h.elicited[0]?.message).toContain('To approve, type "shop" exactly.');
    expect(Object.keys(h.elicited[0]?.schema.properties ?? {})).toEqual(["confirmation"]);
    expect(textOf(result)).toContain(`Restored the snapshot ${ID} on the app's server: db.`);
    expect(textOf(result)).toContain("call opscrew_verify");
    expect(textOf(result)).toContain(
      "The data as it was at 2026-11-07 08:00 UTC, before the change: `npx opscrew restore 20261107T080000Z`. What the app wrote after that and before the change isn't in it.",
    );
    expect(dataOf(result).approvals).toEqual([{ kind: "remote-exec", approved: true }]);
    expect(await auditText(h.root, h.env)).toContain(
      "(by user via opscrew-test-client (elicitation))",
    );
  });

  it("says of when each way back is, on several servers and at a cloud", async () => {
    const wayBack = "opscrew-shop-prod-db-before-restore-20261107t080000z";
    const isnt = "What the app wrote after that and before the change isn't in it.";
    for (const [saved, savedAt, expected] of [
      [
        { app: "20261107T080000Z", data: "20261107T080000Z" },
        undefined,
        [
          `The data as it was at 2026-11-07 08:00 UTC, before the change: \`npx opscrew restore 20261107T080000Z\`. ${isnt}`,
        ],
      ],
      [
        { data: "20261107T075900Z", app: "20261107T080000Z" },
        undefined,
        [
          "The data of server data as it was at 2026-11-07 07:59 UTC, before the change: `npx opscrew restore 20261107T075900Z`.",
          `The data of the app's server as it was at 2026-11-07 08:00 UTC, before the change: \`npx opscrew restore 20261107T080000Z\`. ${isnt}`,
        ],
      ],
      [
        { files: "20261107T075900Z" },
        undefined,
        [
          `The data as it was at 2026-11-07 07:59 UTC, before the change: \`npx opscrew restore 20261107T075900Z\`. ${isnt}`,
        ],
      ],
      [
        { app: "1760000001" },
        "2026-11-07T08:00:00Z",
        [
          `The data as it was at 2026-11-07 08:00 UTC, before the change: \`npx opscrew restore 1760000001\`. ${isnt}`,
        ],
      ],
      [
        { app: wayBack, files: "2026-11-07T08:05:00.000Z" },
        "2026-11-07T08:00:00Z",
        [
          `The data as it was at 2026-11-07 08:00 UTC, before the change: \`npx opscrew restore ${wayBack}\`. ${isnt}`,
          "The files as they were at 2026-11-07 08:05 UTC, before the change: `npx opscrew restore 2026-11-07T08:05:00.000Z --only files`.",
        ],
      ],
    ] as const) {
      fake.answer = asking(
        RESTORE,
        { ...RESTORED, saved, ...(savedAt === undefined ? {} : { savedAt }) },
        { changed: false },
      );
      const h = await connect([typed("shop")]);
      const text = textOf(await h.call({ id: ID }));
      for (const line of expected) expect(text.split("\n")).toContain(line);
      expect(text).not.toContain("just before");
    }
  });

  const refusals: [string, ElicitResult, string][] = [
    ["a wrong name", typed("shop-staging"), "confirmation phrase did not match"],
    ["the drill's name", typed("shop-drill"), "confirmation phrase did not match"],
    ["a decline", { action: "decline" }, "declined by the user"],
    ["a cancel", { action: "cancel" }, "cancelled by the user"],
  ];
  it.each(refusals)("changes nothing after %s", async (_, answer, reason) => {
    const state: { changed: boolean; reason?: string } = { changed: false };
    fake.answer = asking(RESTORE, RESTORED, state);
    const h = await connect([answer]);
    const result = await h.call({ id: ID });
    expect(result.isError).toBe(true);
    expect(state).toEqual({ changed: false, reason });
    expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
    expect(textOf(result)).toContain("Call opscrew_restore again only when the user asks");
    expect(textOf(result)).toContain(`\`npx opscrew restore ${ID}\``);
    expect(textOf(result)).not.toContain("--approve");
  });

  const refusedCodes: ErrorCode[] = [
    "PLAN_NOT_APPROVED",
    "PLAN_HASH_MISMATCH",
    "DESTROY_NOT_APPROVED",
  ];
  it.each(refusedCodes)(
    "gives no script's --confirm or --approve when a wrong name ends as %s",
    async (code) => {
      const state: { changed: boolean; reason?: string } = { changed: false };
      fake.answer = asking(RESTORE, RESTORED, state, code);
      const h = await connect([typed("shop-staging")]);
      const result = await h.call({ id: ID });
      expect(result.isError).toBe(true);
      expect(state).toEqual({ changed: false, reason: "confirmation phrase did not match" });
      expect(dataOf(result).error).toMatchObject({
        code,
        message: "The restore was not approved. Nothing was changed.",
      });
      expect(dataOf(result).error.hint).toContain(
        "Call opscrew_restore again only when the user asks",
      );
      for (const shown of [textOf(result), JSON.stringify(dataOf(result))]) {
        expect(shown).not.toContain("--confirm");
        expect(shown).not.toContain("--approve");
      }
    },
  );

  const drills: [Record<string, unknown>, unknown[]][] = [
    [{ drill: true }, [undefined, {}]],
    [{ drill: true, id: ID }, [ID, {}]],
  ];
  it.each(drills)(
    "drills %j once the user typed <app>-drill, calling drillSnapshot as `opscrew restore --drill` does",
    async (input, expected) => {
      const state = { changed: false };
      fake.answer = asking(DRILL, DRILLED, state);
      const h = await connect([typed("shop-drill")]);
      const result = await h.call(input);
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(state.changed).toBe(true);
      expect(fake.calls.map(({ name, args }) => ({ name, args }))).toEqual([
        { name: "drillSnapshot", args: expected },
      ]);
      expect(h.elicited[0]?.message).toContain('To approve, type "shop-drill" exactly.');
      expect(textOf(result)).toContain(DRILLED.summary);
      expect(dataOf(result).report).toMatchObject({ outcome: "healthy" });
    },
  );

  it("returns a drill that didn't pass as an error, with its summary, as the terminal exits 1", async () => {
    const state = { changed: false };
    const failed = {
      ...DRILLED,
      outcome: "unhealthy",
      summary: `The snapshot ${ID} restored, but the app didn't answer healthy on the copy.`,
    };
    fake.answer = asking(DRILL, failed, state);
    const h = await connect([typed("shop-drill")]);
    const result = await h.call({ drill: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(failed.summary);
    // What the drill found stays readable: its report and the approval, beside the error.
    expect(dataOf(result).error.code).toBe("COMMAND_FAILED");
    expect(dataOf(result).report).toMatchObject({ outcome: "unhealthy", summary: failed.summary });
    expect(dataOf(result).approvals).toEqual([{ kind: "remote-exec", approved: true }]);
  });

  it("changes nothing when the user types the app's name for a drill", async () => {
    const state: { changed: boolean; reason?: string } = { changed: false };
    fake.answer = asking(DRILL, DRILLED, state);
    const h = await connect([typed("shop")]);
    const result = await h.call({ drill: true });
    expect(result.isError).toBe(true);
    expect(state).toEqual({ changed: false, reason: "confirmation phrase did not match" });
    expect(textOf(result)).toContain("`npx opscrew restore --drill`");
    expect(textOf(result)).not.toContain("--approve");
  });
});
