/**
 * `opscrew_rollback` (096 US4, FR-9612): a dialog tool. The agents' `rollback` is a fake that asks
 * what the real one asks (the database's treatment, the app's queues, then the `promote` approval
 * with the release it returns to), so these tests show what the user sees and that nothing changes
 * without the user's answers.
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
import type {
  DatabaseQuestion,
  PhaseDeps,
  QueueQuestion,
  RollbackOptions,
  RollbackResult,
} from "@opscrew/agents";
import { forbiddenFetch, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import { type ErrorCode, OpsCrewError, resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMcpDeps } from "../deps";
import { auditText } from "./__fixtures__/audit";
import { registerRollbackTool } from "./rollback";

/** Each call of `rollback`, and the answer a test gives instead of the real agent's. */
const fake = vi.hoisted(() => ({
  calls: [] as { deps: PhaseDeps; options: RollbackOptions }[],
  answer: undefined as
    | ((deps: PhaseDeps, options: RollbackOptions) => Promise<RollbackResult>)
    | undefined,
}));

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  return {
    ...agents,
    rollback: (deps: PhaseDeps, options: RollbackOptions) => {
      fake.calls.push({ deps, options });
      if (fake.answer === undefined) throw new Error("This test gives rollback no answer.");
      return fake.answer(deps, options);
    },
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

const HASH = sha256Hex("rollback");
const TARGET = {
  digest: `sha256:${sha256Hex("image:target")}`,
  commit: sha256Hex("commit:target").slice(0, 40),
  message: "Release 7",
  builtAt: "2026-10-20T10:00:00.000Z",
};

/** What the server's rollback offers for the database, the snapshot first, keep the default. */
const DATABASE: DatabaseQuestion = {
  offers: [
    {
      choice: "snapshot",
      text: "Restore the snapshot taken 2026-10-21 09:00 UTC, when that version stopped running. Everything written since is lost.",
    },
    { choice: "keep", text: "Keep the database as it is." },
  ],
  default: "keep",
};

const QUEUES: QueueQuestion = {
  restore: "Restoring the snapshot puts jobs back as it was before the release.",
  keep: "jobs stays as it is.",
};

/** The approval the real rollback asks, the app's name typed when the database changes. */
function approval(choice: string) {
  return {
    kind: "promote" as const,
    title: `Roll prod back to ${TARGET.commit.slice(0, 7)}`,
    details: [
      `Back to: ${TARGET.commit.slice(0, 7)} "${TARGET.message}", built ${TARGET.builtAt}`,
      `Database: ${choice === "keep" ? "kept as it is" : "the snapshot is restored"}`,
      `Rollback hash: ${HASH}`,
    ].join("\n"),
    planHash: HASH,
    ...(choice === "keep" ? {} : { allowDestroy: true, confirmPhrase: "shop" }),
  };
}

/**
 * A server's rollback as the agents' asks it: the database's treatment and the queues (when it
 * restores the snapshot) through the tool's questions, then the approval; a refusal throws `code`
 * with the script's command. `changed` records whether it went on to change anything.
 */
function serverRollback(
  state: { changed: boolean; reason?: string },
  code: ErrorCode = "APPROVAL_REFUSED",
) {
  return async (deps: PhaseDeps, options: RollbackOptions): Promise<RollbackResult> => {
    const choice = (await options.chooseDatabase?.(DATABASE)) ?? DATABASE.default;
    if (choice === "snapshot") await options.chooseKeepQueues?.(QUEUES);
    const decision = await deps.approvals.request(approval(choice));
    if (!decision.approved) {
      state.reason = decision.reason;
      const confirm = choice === "keep" ? "" : " --confirm shop";
      throw new OpsCrewError(code, "The rollback was not approved. Nothing was changed.", {
        hint: `To roll back later without prompts, run: opscrew rollback --database ${choice}${confirm} --approve ${HASH}`,
      });
    }
    state.changed = true;
    return {
      kind: "rolled-back",
      status: "deployed",
      target: TARGET,
      runUrl: "https://github.com/acme/shop/actions/runs/901",
      paused: true,
      how: "image",
    };
  };
}

/**
 * The tool on prod (deployed); `answers` answer the dialogs in order (none: the client cannot
 * show one), and each dialog shown is kept with its form.
 */
async function connect(answers?: ElicitResult[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-rollback-"));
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
    clock: { now: () => new Date("2026-10-22T12:00:00.000Z") },
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerRollbackTool(server, deps);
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
        name: "opscrew_rollback",
        arguments: args,
      })) as CallToolResult;
    },
  };
}

describe("opscrew_rollback", () => {
  it("is a dialog tool the user must answer, naming to and allowOldSecrets as the user's to give", async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const tool = tools.find((one) => one.name === "opscrew_rollback");
    expect(tool?._meta).toMatchObject({ "anthropic/requiresUserInteraction": true });
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "allowOldSecrets",
      "app",
      "environment",
      "projectDir",
      "to",
    ]);
    expect(tool?.description).toContain("only when the user gives them");
    expect(JSON.stringify(tool?.inputSchema.properties?.to)).toContain("user-named");
    expect(JSON.stringify(tool?.inputSchema.properties?.allowOldSecrets)).toContain("user");
  });

  it("refuses without dialogs, with the terminal command, and never calls the rollback", async () => {
    const h = await connect();
    const result = await h.call({ to: " abc1234 ", allowOldSecrets: ["API_KEY"] });
    expect(result.isError).toBe(true);
    expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
    expect(textOf(result)).toContain("cannot show OpsCrew's approval dialog");
    expect(textOf(result)).toContain(
      "`npx opscrew rollback --to abc1234 --allow-old-secrets API_KEY`",
    );
    expect(fake.calls).toEqual([]);
  });

  it("shows the database's treatment and the release it returns to, and rolls back only once the user chose and typed the app's name", async () => {
    const state = { changed: false };
    fake.answer = serverRollback(state);
    const h = await connect([
      { action: "accept", content: { choice: "snapshot" } },
      { action: "accept", content: { choice: "keep" } },
      { action: "accept", content: { confirmation: " shop " } },
    ]);
    const result = await h.call({ to: " abc1234 ", allowOldSecrets: ["API_KEY"] });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(state.changed).toBe(true);

    // The CLI's own questions and choices, as the terminal asks them.
    expect(h.elicited[0]?.message).toContain("How should the rollback treat the database?");
    expect(h.elicited[0]?.schema.properties.choice).toMatchObject({
      oneOf: DATABASE.offers.map((offer) => ({ const: offer.choice, title: offer.text })),
      default: "keep",
    });
    expect(h.elicited[1]?.message).toContain("The snapshot holds the app's queues too.");
    expect(h.elicited[1]?.schema.properties.choice).toMatchObject({
      oneOf: [
        { const: "restore", title: QUEUES.restore },
        { const: "keep", title: QUEUES.keep },
      ],
      default: "restore",
    });
    // The approval shows the release and the database, and asks for the app's name.
    expect(h.elicited[2]?.message).toContain(`Back to: ${TARGET.commit.slice(0, 7)}`);
    expect(h.elicited[2]?.message).toContain("Database: the snapshot is restored");
    expect(h.elicited[2]?.message).toContain('To approve, type "shop" exactly.');
    expect(h.elicited).toHaveLength(3);

    // The CLI's options: the user's inputs as given (trimmed), the questions asked in dialogs,
    // and never a hash, a database or a queue choice the model could pass.
    const options = fake.calls[0]?.options;
    expect(options).toMatchObject({ to: "abc1234", allowOldSecrets: ["API_KEY"] });
    expect(Object.keys(options ?? {}).sort()).toEqual([
      "allowOldSecrets",
      "chooseDatabase",
      "chooseKeepQueues",
      "to",
    ]);
    expect(fake.calls[0]?.deps.paths.environment).toBe("prod");

    expect(textOf(result)).toContain(`Rolled prod back to ${TARGET.commit.slice(0, 7)}`);
    expect(textOf(result)).toContain("`npx opscrew rollback --resume`");
    expect(textOf(result)).toContain("call opscrew_verify");
    expect(dataOf(result).approvals).toEqual([{ kind: "promote", approved: true }]);
    // Recorded as every dialog tool records the user.
    expect(await auditText(h.root, h.env)).toContain(
      "(by user via opscrew-test-client (elicitation))",
    );
  });

  const refusals: [string, ElicitResult, string][] = [
    ["a declined approval", { action: "decline" }, "declined by the user"],
    ["a cancelled approval", { action: "cancel" }, "cancelled by the user"],
  ];
  it.each(refusals)(
    "changes nothing after %s, without a hash to approve it by",
    async (_, answer, reason) => {
      const state: { changed: boolean; reason?: string } = { changed: false };
      fake.answer = serverRollback(state);
      const h = await connect([{ action: "accept", content: { choice: "keep" } }, answer]);
      const result = await h.call();
      expect(result.isError).toBe(true);
      expect(state).toEqual({ changed: false, reason });
      expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
      expect(textOf(result)).toContain("Call opscrew_rollback again only when the user asks");
      expect(textOf(result)).toContain("`npx opscrew rollback`");
      expect(textOf(result)).not.toContain("--approve");
    },
  );

  it("changes nothing when the user types another name", async () => {
    const state: { changed: boolean; reason?: string } = { changed: false };
    fake.answer = serverRollback(state);
    const h = await connect([
      { action: "accept", content: { choice: "snapshot" } },
      { action: "accept", content: { choice: "restore" } },
      { action: "accept", content: { confirmation: "shop-staging" } },
    ]);
    const result = await h.call();
    expect(result.isError).toBe(true);
    expect(state).toEqual({ changed: false, reason: "confirmation phrase did not match" });
    expect(await auditText(h.root, h.env)).toContain('"decision":"refused"');
  });

  const refusedCodes: ErrorCode[] = [
    "APPROVAL_REFUSED",
    "PLAN_NOT_APPROVED",
    "PLAN_HASH_MISMATCH",
    "DESTROY_NOT_APPROVED",
  ];
  it.each(refusedCodes)(
    "gives no script's --confirm or --approve when a wrong name ends as %s",
    async (code) => {
      const state: { changed: boolean; reason?: string } = { changed: false };
      fake.answer = serverRollback(state, code);
      const h = await connect([
        { action: "accept", content: { choice: "snapshot" } },
        { action: "accept", content: { choice: "restore" } },
        { action: "accept", content: { confirmation: "shop-staging" } },
      ]);
      const result = await h.call();
      expect(result.isError).toBe(true);
      expect(state).toEqual({ changed: false, reason: "confirmation phrase did not match" });
      expect(dataOf(result).error).toMatchObject({
        code,
        message: "The rollback was not approved. Nothing was changed.",
      });
      expect(dataOf(result).error.hint).toContain(
        "Call opscrew_rollback again only when the user asks",
      );
      for (const shown of [textOf(result), JSON.stringify(dataOf(result))]) {
        expect(shown).not.toContain("--confirm");
        expect(shown).not.toContain("--approve");
      }
    },
  );

  const unanswered: [string, ElicitResult][] = [
    ["declines", { action: "decline" }],
    ["cancels", { action: "cancel" }],
    ["answers with a choice not offered", { action: "accept", content: { choice: "migrations" } }],
  ];
  it.each(unanswered)(
    "changes nothing and asks no approval when the user %s the database's question",
    async (_, answer) => {
      const state = { changed: false };
      fake.answer = serverRollback(state);
      const h = await connect([answer]);
      const result = await h.call();
      expect(result.isError).toBe(true);
      expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
      expect(textOf(result)).toContain("cancelled the choice of how to treat the database");
      expect(h.elicited).toHaveLength(1);
      expect(state.changed).toBe(false);
    },
  );

  it("passes on the refusal when the app has no earlier release, asking nothing", async () => {
    fake.answer = async () => {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "prod has no version to go back to: it has run only one version. Nothing was changed.",
        { hint: "Deploy a second version first." },
      );
    };
    const h = await connect([]);
    const result = await h.call();
    expect(result.isError).toBe(true);
    expect(dataOf(result).error.code).toBe("PHASE_PRECONDITION");
    expect(textOf(result)).toContain("it has run only one version");
    expect(h.elicited).toEqual([]);
  });
});
