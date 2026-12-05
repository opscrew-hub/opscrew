import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { forbiddenFetch } from "@opscrew/agents/testing";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import {
  BUG_REPORT_REPO,
  type BugReportDraft,
  collectBugReportPersonalRedactions,
  computeReviewHash,
  prepareBugReport,
  userSettingsFile,
} from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerBugReportTool } from "./bug-report";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

interface FakeGh {
  accounts: Array<{ username: string; active: boolean }>;
  issues?: Array<{ number: number; title: string; url: string; state: string }>;
  created: Array<{ args: readonly string[]; body: string }>;
  calls: string[];
}

function fakeGh(state: FakeGh): CommandRunner {
  return {
    async run(
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ): Promise<CommandResult> {
      state.calls.push(`${command} ${args.join(" ")}`);
      if (command !== "gh") throw new Error(`unexpected ${command}`);
      if (args[0] === "--version")
        return { exitCode: 0, stdout: "gh version 2.75.0\n", stderr: "" };
      if (args[0] === "auth" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            hosts: {
              "github.com": state.accounts.map((a) => ({
                login: a.username,
                active: a.active,
                state: "success",
              })),
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "auth" && args[1] === "switch") {
        const target = args[args.indexOf("--user") + 1];
        for (const a of state.accounts) a.active = a.username === target;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "api" && args[1] === "user") {
        const active = state.accounts.find((a) => a.active)?.username;
        return active
          ? { exitCode: 0, stdout: `${active}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "401" };
      }
      if (args[0] === "issue" && args[1] === "list") {
        return { exitCode: 0, stdout: JSON.stringify(state.issues ?? []), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "create") {
        state.created.push({ args, body: options?.input ?? "" });
        return {
          exitCode: 0,
          stdout: `https://github.com/${BUG_REPORT_REPO}/issues/901\n`,
          stderr: "",
        };
      }
      throw new Error(`unhandled gh ${args.join(" ")}`);
    },
  };
}

function sampleDraft(overrides: Partial<BugReportDraft> = {}): BugReportDraft {
  return {
    title: "opscrew_plan crashes on empty portainer env",
    opscrewVersion: "0.2.13",
    commandOrTool: "opscrew_plan --env staging",
    harness: "Google Antigravity",
    environment: "Linux, Node.js 22, cloud server",
    expected: "opscrew_plan returns a readable validation error.",
    actual: "opscrew_plan threw a TypeError when connecting to 198.51.100.88 or 203.0.113.200.",
    reproduction: "Run opscrew_plan on a staging environment with empty portainer env.",
    redactedOutput: "TypeError: Cannot read properties of undefined",
    ...overrides,
  };
}

describe("opscrew_bug_report_publish", () => {
  it("declares public-write annotations, refuses non-matching reviewHash without calling gh, and publishes once when hash matches", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-bug-report-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, ".opscrew", "environments", "staging"), { recursive: true });
    await writeFile(
      path.join(dir, ".opscrew", "server.json"),
      JSON.stringify({ deployment: { ipv4: "198.51.100.88" } }),
    );
    await writeFile(
      path.join(dir, ".opscrew", "environments", "staging", "server.json"),
      JSON.stringify({ deployment: { ipv4: "203.0.113.200" } }),
    );

    const home = path.join(dir, "home");
    const env = { OPSCREW_HOME: home };
    const ghState: FakeGh = {
      accounts: [
        { username: "work-user", active: true },
        { username: "personal-user", active: false },
      ],
      created: [],
      calls: [],
    };
    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env,
      fetch: forbiddenFetch,
      runner: fakeGh(ghState),
      cwd: dir,
      clock: { now: () => new Date("2026-12-02T12:00:00.000Z") },
    });
    const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
    registerBugReportTool(server, deps);
    const client = new Client({ name: "test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    cleanups.push(() => client.close());

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "opscrew_bug_report_publish");
    expect(tool).toBeDefined();
    expect(tool?.description).toContain("Public write");
    expect(tool?.description).toContain(BUG_REPORT_REPO);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });

    const draft = sampleDraft();
    const personal = await collectBugReportPersonalRedactions({ cwd: dir });
    const prepared = prepareBugReport(draft, { personal });
    const goodHash = computeReviewHash("personal-user", prepared.title, prepared.body);

    // 1. Non-matching reviewHash -> error result, NEVER calls gh, and NEVER mutates deps.redactor.
    const badHashRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: prepared.title,
        reviewHash: "0".repeat(64),
        draft,
      },
    })) as CallToolResult;
    expect(badHashRes.isError).toBe(true);
    expect(ghState.created).toHaveLength(0);
    expect(ghState.calls).toEqual([]);
    expect(deps.redactor.redact("198.51.100.88")).toBe("198.51.100.88");
    expect(deps.redactor.redact("203.0.113.200")).toBe("203.0.113.200");

    // 2. Top-level title disagrees with draft.title -> INVALID_INPUT, NEVER calls gh.
    const badTitleRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: "[Bug] different title",
        reviewHash: goodHash,
        draft,
      },
    })) as CallToolResult;
    expect(badTitleRes.isError).toBe(true);
    expect(ghState.created).toHaveLength(0);
    expect(ghState.calls).toEqual([]);

    // 3. Matching reviewHash -> publishes once, redacts deployment + staging server.json IPs, restores work-user, saves username.
    const okRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: prepared.title,
        reviewHash: goodHash,
        draft,
      },
    })) as CallToolResult;
    expect(okRes.isError).not.toBe(true);
    expect(textOf(okRes)).toContain(`https://github.com/${BUG_REPORT_REPO}/issues/901`);
    expect(ghState.created).toHaveLength(1);
    expect(ghState.created[0]?.body).not.toContain("198.51.100.88");
    expect(ghState.created[0]?.body).not.toContain("203.0.113.200");
    expect(ghState.accounts.find((acc) => acc.active)?.username).toBe("work-user");
    expect(deps.redactor.redact("198.51.100.88")).toBe("198.51.100.88");
    expect(deps.redactor.redact("203.0.113.200")).toBe("203.0.113.200");
    expect(JSON.parse(await readFile(userSettingsFile({ env }), "utf8"))).toEqual({
      schemaVersion: 1,
      bugReport: { githubAccount: "personal-user" },
    });

    // 4. Open duplicate issue blocks publication unless every matching issue number is acknowledged.
    ghState.issues = [
      {
        number: 901,
        title: prepared.title,
        url: `https://github.com/${BUG_REPORT_REPO}/issues/901`,
        state: "OPEN",
      },
    ];
    const dupRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: prepared.title,
        reviewHash: goodHash,
        draft,
      },
    })) as CallToolResult;
    expect(dupRes.isError).toBe(true);
    expect(textOf(dupRes)).toContain("#901");
    expect(ghState.created).toHaveLength(1);
    expect(ghState.accounts.find((acc) => acc.active)?.username).toBe("work-user");

    // Acknowledging a different issue number still refuses.
    const wrongAckRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: prepared.title,
        reviewHash: goodHash,
        draft,
        acknowledgedDuplicates: [123],
      },
    })) as CallToolResult;
    expect(wrongAckRes.isError).toBe(true);
    expect(ghState.created).toHaveLength(1);

    const forcedRes = (await client.callTool({
      name: "opscrew_bug_report_publish",
      arguments: {
        projectDir: dir,
        account: "personal-user",
        title: prepared.title,
        reviewHash: goodHash,
        draft,
        acknowledgedDuplicates: [901],
      },
    })) as CallToolResult;
    expect(forcedRes.isError).not.toBe(true);
    expect(ghState.created).toHaveLength(2);
  });
});
