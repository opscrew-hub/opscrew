/**
 * `opscrew_db_promote` (057 T5710): without `planHash` the promotion's plan and hash and no dialog;
 * with it, the promotion only after the user typed each name in a dialog. The promotion itself is
 * a fake that asks its approvals as `promoteReplica` does.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult, ElicitResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import type { PhaseDeps, ReplicaCommandOptions } from "@opscrew/agents";
import { forbiddenFetch, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError, resolveProjectPaths } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerDbTools } from "./db";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const HASH = "c".repeat(64);
const OTHER = "d".repeat(64);

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
// biome-ignore lint/suspicious/noExplicitAny: structured content is loosely typed JSON.
const dataOf = (result: CallToolResult) => result.structuredContent as Record<string, any>;

/** The promotion, as `promoteReplica` asks it: destroy-grade, the standby's server, its hash. */
const PROMOTE: ApprovalRequest = {
  kind: "remote-exec",
  title: "Promote the standby of db on the server standby and switch shop to it",
  details: `How far behind the standby was at its last reading: 0 B.\nTyping standby approves it.\nPromotion hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "standby",
};

/** The second approval when the old primary's server can't be reached. */
const OFF: ApprovalRequest = {
  kind: "remote-exec",
  title: "Confirm that the app's server is off before db is promoted",
  details: `Turn the app's server off first. Typing app confirms it is off.\nPromotion hash: ${HASH}`,
  planHash: HASH,
  allowDestroy: true,
  confirmPhrase: "app",
};

/** Asked after a refusal, when an earlier run left the promotion part way. */
const END: ApprovalRequest = {
  kind: "remote-exec",
  title: "End the promotion of db that stopped part way, without promoting it",
  details: `Ending hash: ${OTHER}`,
  planHash: OTHER,
};

/**
 * The tool on prod with a fake promotion that asks `requests` in turn (throwing, as the agent does,
 * on a refusal) and records each run; `typed` answers the dialogs in order (none: the client shows
 * no dialog).
 */
async function connect(
  requests: ApprovalRequest[],
  typed?: (string | true)[],
  end?: ApprovalRequest,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-db-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const paths = resolveProjectPaths(dir, { env });
  await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true }));
  const runs: { options: ReplicaCommandOptions; promoted: boolean }[] = [];
  const promoteReplica = async (deps: PhaseDeps, options: ReplicaCommandOptions = {}) => {
    const run = { options, promoted: false };
    runs.push(run);
    for (const request of requests) {
      const decision = await deps.approvals.request(request);
      if (!decision.approved) {
        if (end !== undefined && (await deps.approvals.request(end)).approved) {
          return testPlan({ deployed: true });
        }
        throw new OpsCrewError(
          "APPROVAL_REFUSED",
          `db was not promoted: ${decision.reason}. Nothing was changed.`,
          {
            hint: `Run \`npx opscrew db promote\` again and type ${request.confirmPhrase} (in a script: --confirm ${request.confirmPhrase} --approve ${HASH}).`,
          },
        );
      }
    }
    run.promoted = true;
    return testPlan({ deployed: true });
  };
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
    clock: { now: () => new Date("2026-12-03T12:00:00.000Z") },
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerDbTools(server, deps, { promoteReplica });
  const client = new Client(
    { name: "test", version: "0.0.0" },
    typed === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  const elicited: string[] = [];
  if (typed !== undefined) {
    const answers = [...typed];
    client.setRequestHandler("elicitation/create", async (request) => {
      elicited.push(String(request.params.message));
      const confirmation = answers.shift();
      const answer: ElicitResult =
        confirmation === undefined
          ? { action: "decline" }
          : confirmation === true
            ? { action: "accept", content: { approve: true } }
            : { action: "accept", content: { confirmation } };
      return answer;
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return {
    client,
    runs,
    elicited,
    async call(args: Record<string, unknown> = {}) {
      return (await client.callTool({
        name: "opscrew_db_promote",
        arguments: args,
      })) as CallToolResult;
    },
  };
}

describe("opscrew_db_promote", () => {
  it("is listed as destructive, asks the user on every call, and takes db and planHash", async () => {
    const h = await connect([PROMOTE]);
    const { tools } = await h.client.listTools();
    const tool = tools.find((each) => each.name === "opscrew_db_promote");
    expect(tool?._meta).toMatchObject({ "anthropic/requiresUserInteraction": true });
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(
      ["app", "db", "environment", "planHash", "projectDir"].sort(),
    );
  });

  it("without planHash returns the plan and its hash, with no dialog and nothing promoted", async () => {
    const h = await connect([PROMOTE], ["standby"]);
    const result = await h.call({ db: " db " });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toContain(PROMOTE.title);
    expect(textOf(result)).toContain(`Promotion hash: ${HASH}`);
    expect(textOf(result)).toContain(`planHash ${HASH}`);
    expect(dataOf(result)).toMatchObject({ promotionHash: HASH, confirm: "standby" });
    expect(h.elicited).toEqual([]);
    expect(h.runs).toEqual([{ options: { db: "db" }, promoted: false }]);
  });

  it("with planHash refuses a client without dialogs, naming the terminal command", async () => {
    const h = await connect([PROMOTE]);
    const result = await h.call({ planHash: HASH });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("cannot show OpsCrew's approval dialog");
    expect(textOf(result)).toContain("`npx opscrew db promote`");
    expect(h.runs).toEqual([]);
  });

  it("promotes once the user typed the standby's server name in the dialog", async () => {
    const h = await connect([PROMOTE], ["standby"]);
    const result = await h.call({ planHash: HASH });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
    expect(h.elicited[0]).toContain(`Promotion hash: ${HASH}`);
    expect(h.elicited[0]).toContain('type "standby" exactly');
    expect(textOf(result)).toContain(`(promotion ${HASH})`);
    expect(textOf(result)).toContain("npx opscrew provision");
    expect(dataOf(result)).toMatchObject({ promotionHash: HASH });
    expect(h.runs.map((run) => run.promoted)).toEqual([true]);
  });

  it("asks for the old server's name too when it can't be reached, each typed", async () => {
    const h = await connect([PROMOTE, OFF], ["standby", "app"]);
    const result = await h.call({ planHash: HASH.toUpperCase() });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(2);
    expect(h.elicited[1]).toContain('type "app" exactly');
    expect(h.runs.map((run) => run.promoted)).toEqual([true]);
  });

  it("promotes nothing when a typed name is wrong or the dialog is declined", async () => {
    const wrong = await connect([PROMOTE, OFF], ["standby", "standby"]);
    const result = await wrong.call({ planHash: HASH });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("The user did not approve it; nothing was changed.");
    expect(textOf(result)).toContain("`npx opscrew db promote`");
    expect(JSON.stringify(result)).not.toContain("--approve");
    expect(wrong.runs.map((run) => run.promoted)).toEqual([false]);

    const declined = await connect([PROMOTE], []);
    expect((await declined.call({ planHash: HASH })).isError).toBe(true);
    expect(declined.runs.map((run) => run.promoted)).toEqual([false]);
  });

  it("asks whether to end what an earlier run left once the user did not approve the plan", async () => {
    const h = await connect([PROMOTE], ["no", true], END);
    const result = await h.call({ planHash: HASH });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(2);
    expect(h.elicited[1]).toContain(END.title);
    expect(textOf(result)).toContain("Nothing was promoted.");
    expect(textOf(result)).not.toContain("Promoted the standby");
    expect(dataOf(result)).toMatchObject({ ended: true });

    // Without planHash the plan is only shown: neither is asked.
    const shown = await connect([PROMOTE], ["no", true], END);
    expect(dataOf(await shown.call())).toMatchObject({ promotionHash: HASH });
    expect(shown.elicited).toEqual([]);
  });

  it("reports an ending as one, whichever hash the call names", async () => {
    // The plan changed since; the hash given is the ending's own.
    const h = await connect([PROMOTE], [true], END);
    const result = await h.call({ planHash: OTHER });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
    expect(h.elicited[0]).toContain(END.title);
    expect(textOf(result)).toContain("Nothing was promoted.");
    expect(textOf(result)).not.toContain("Promoted the standby");
    expect(dataOf(result)).toMatchObject({ ended: true });
    expect(h.runs.map((run) => run.promoted)).toEqual([false]);

    // A changed plan is refused without a dialog, the ending with it.
    const changed = await connect([PROMOTE], [true], END);
    expect((await changed.call({ planHash: "e".repeat(64) })).isError).toBe(true);
    expect(changed.elicited).toEqual([]);
  });

  it("refuses without a dialog when the plan's hash is no longer the one the user reviewed", async () => {
    const h = await connect([PROMOTE], ["standby"]);
    const result = await h.call({ planHash: OTHER });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`its hash is now ${HASH}`);
    expect(textOf(result)).toContain("Call opscrew_db_promote without planHash");
    expect(h.elicited).toEqual([]);
    expect(h.runs.map((run) => run.promoted)).toEqual([false]);
  });

  it("refuses a planHash that is no hash before anything runs", async () => {
    const h = await connect([PROMOTE], ["standby"]);
    const result = await h.call({ planHash: "abc" });
    expect(result.isError).toBe(true);
    expect(h.runs).toEqual([]);
  });
});
