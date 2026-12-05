import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { BUG_REPORT_REPO, userSettingsFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";
import type { UiPrompts } from "../ui/prompts";

const CANCEL = Symbol("cancel");

function fakeConfirmPrompts(
  answer: boolean | symbol,
  recorded: Array<{ message: string; initialValue?: boolean }> = [],
): UiPrompts {
  return {
    async select() {
      throw new Error("unexpected select");
    },
    async multiselect() {
      throw new Error("unexpected multiselect");
    },
    async text() {
      throw new Error("unexpected text");
    },
    async confirm(options) {
      recorded.push(options);
      return answer;
    },
    async password() {
      throw new Error("unexpected password");
    },
    isCancel(value): value is symbol {
      return value === CANCEL;
    },
  };
}

const argv = (...args: string[]) => ["node", "opscrew", ...args];

interface CliGhFixture {
  installed?: boolean;
  accounts: Array<{ username: string; active: boolean }>;
  effectiveLogin?: string;
  issues?: Array<{ number: number; title: string; url: string; state: string }>;
  searchQueries: string[];
  created: Array<{ args: readonly string[]; body: string }>;
}

function ghRunner(fixture: CliGhFixture): CommandRunner {
  return {
    async run(
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ): Promise<CommandResult> {
      if (command !== "gh") throw new Error(`unexpected ${command}`);
      if (fixture.installed === false) {
        const err = new Error("spawn gh ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (args[0] === "--version") {
        return { exitCode: 0, stdout: "gh version 2.75.0\n", stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "status") {
        return {
          exitCode: fixture.accounts.length > 0 ? 0 : 1,
          stdout: JSON.stringify({
            hosts: {
              "github.com": fixture.accounts.map((a) => ({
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
        for (const a of fixture.accounts) a.active = a.username === target;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "api" && args[1] === "user") {
        const active = fixture.effectiveLogin ?? fixture.accounts.find((a) => a.active)?.username;
        return active
          ? { exitCode: 0, stdout: `${active}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "401" };
      }
      if (args[0] === "issue" && args[1] === "create") {
        fixture.created.push({ args, body: options?.input ?? "" });
        return {
          exitCode: 0,
          stdout: `https://github.com/${BUG_REPORT_REPO}/issues/777\n`,
          stderr: "",
        };
      }
      if (args[0] === "issue" && args[1] === "list") {
        const idx = args.indexOf("--search");
        if (idx >= 0 && args[idx + 1] !== undefined) {
          fixture.searchQueries.push(args[idx + 1] as string);
        }
        return { exitCode: 0, stdout: JSON.stringify(fixture.issues ?? []), stderr: "" };
      }
      throw new Error(`unhandled gh ${args.join(" ")}`);
    },
  };
}

let dir: string;
let homeDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-cli-bug-"));
  homeDir = await mkdtemp(path.join(tmpdir(), "opscrew-cli-bug-home-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

describe("opscrew bug-report CLI", () => {
  it("auto-redacts personal details, binds publish to reviewHash, restores previous gh account, and reuses saved account across sessions", async () => {
    const token = fakeSecret("hcloud-token");
    await mkdir(path.join(dir, ".git"), { recursive: true });
    await mkdir(path.join(dir, ".opscrew"), { recursive: true });
    await writeFile(
      path.join(dir, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:secret-org/private-app.git\n',
    );
    await writeFile(
      path.join(dir, ".opscrew", "server.json"),
      JSON.stringify({ own: { host: "203.0.113.55" } }),
    );

    // Keep draft in OS temp outside the repo (matching references/bug-reporting.md hygiene).
    const draftPath = path.join(homeDir, "draft.json");
    const baseDraft = {
      title: "opscrew_verify fails on IPv6-only home server",
      opscrewVersion: "0.2.13",
      commandOrTool: `opscrew_verify --env prod --cwd ${dir}`,
      harness: "Google Antigravity 1.5.20",
      environment: "Windows 11, Node.js 22, home server",
      expected: "opscrew_verify checks the AAAA record.",
      actual: `opscrew_verify failed on 203.0.113.55 for secret-org/private-app (${homeDir})`,
      reproduction: "Run opscrew_verify with target.home.ipv4: false.",
      redactedOutput: `HCLOUD_TOKEN=${token} DNS lookup failed for private.internal.corp`,
    };
    await writeFile(draftPath, JSON.stringify(baseDraft));

    const fixture: CliGhFixture = {
      accounts: [
        { username: "alice", active: true },
        { username: "bob", active: false },
      ],
      searchQueries: [],
      created: [],
    };
    const runner = ghRunner(fixture);
    const env = { OPSCREW_HOME: homeDir };

    // 1. First session status sees two accounts -> choose-or-login.
    const ctx1 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx1)).toBe(0);
    expect(JSON.parse(ctx1.output).decision).toMatchObject({
      action: "choose-or-login",
      reason: "first-use-multiple",
    });

    // 2. Search automatically redacts local repo/remote/server details from the query.
    const ctxSearch = withServices(createTestContext({ cwd: dir, env }), {
      runner,
      homedir: homeDir,
    });
    expect(
      await main(
        argv(
          "bug-report",
          "search",
          `opscrew_verify secret-org/private-app 203.0.113.55 ${dir}`,
          "--json",
        ),
        ctxSearch,
      ),
    ).toBe(0);
    expect(fixture.searchQueries[0]).not.toContain("secret-org");
    expect(fixture.searchQueries[0]).not.toContain("private-app");
    expect(fixture.searchQueries[0]).not.toContain("203.0.113.55");
    expect(fixture.searchQueries[0]).not.toContain(dir);

    // 3. Prepare validates fields, auto-redacts personal info + token + --private, and emits reviewHash.
    const ctx2 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(
      await main(
        argv(
          "bug-report",
          "prepare",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctx2,
      ),
    ).toBe(0);
    const prepared = JSON.parse(ctx2.output);
    expect(prepared.title).toBe("[Bug] opscrew_verify fails on IPv6-only home server");
    expect(prepared.reviewHash).toMatch(/^[0-9a-f]{64}$/);
    for (const leaked of [
      token,
      "private.internal.corp",
      "secret-org",
      "private-app",
      "203.0.113.55",
      dir,
      homeDir,
    ]) {
      expect(prepared.body).not.toContain(leaked);
    }
    expect(prepared.approvalText).toContain("Posting GitHub.com account: @bob");
    expect(prepared.approvalText).toContain(`Review hash: ${prepared.reviewHash}`);

    // 4a. Publish with --input - is refused cleanly (stdin carries confirmation) and posts nothing.
    const ctxStdin = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(true),
    });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          "-",
          "--account",
          "bob",
          "--approve",
          prepared.reviewHash,
          "--private",
          "private.internal.corp",
        ),
        ctxStdin,
      ),
    ).toBe(2);
    expect(ctxStdin.errors).toContain("--input -");
    expect(fixture.created).toHaveLength(0);

    // 4b. Publish without a terminal (isInteractive: false) posts nothing and exits 1.
    const ctxNonInteractive = withServices(
      createTestContext({ cwd: dir, env, isInteractive: false }),
      { runner, homedir: homeDir },
    );
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--approve",
          prepared.reviewHash,
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctxNonInteractive,
      ),
    ).toBe(1);
    expect(JSON.parse(ctxNonInteractive.output)).toMatchObject({
      outcome: "declined",
      keepDraft: true,
    });
    expect(fixture.created).toHaveLength(0);

    // 4c. Publish in a terminal without --approve declines and posts nothing.
    const ctx3 = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(true),
    });
    expect(
      await main(
        argv("bug-report", "publish", "--input", draftPath, "--account", "bob", "--json"),
        ctx3,
      ),
    ).toBe(1);
    expect(JSON.parse(ctx3.output).outcome).toBe("declined");
    expect(fixture.created).toHaveLength(0);

    // 5. Publish with a different --private set or account fails with changed-since-review.
    const ctxChanged = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(true),
    });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--approve",
          prepared.reviewHash,
          "--json",
        ),
        ctxChanged,
      ),
    ).toBe(1);
    expect(JSON.parse(ctxChanged.output).outcome).toBe("changed-since-review");
    expect(fixture.created).toHaveLength(0);

    // 5b. Publish in a terminal where the user answers "no" (false) posts nothing and keeps the draft.
    const declinedPrompts: Array<{ message: string; initialValue?: boolean }> = [];
    const ctxNo = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(false, declinedPrompts),
    });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--approve",
          prepared.reviewHash,
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctxNo,
      ),
    ).toBe(1);
    expect(declinedPrompts).toEqual([
      {
        message: `Post this issue as @bob to ${BUG_REPORT_REPO}? (review hash ${prepared.reviewHash}) [y/N]`,
        initialValue: false,
      },
    ]);
    expect(JSON.parse(ctxNo.output)).toMatchObject({ outcome: "declined", keepDraft: true });
    expect(fixture.created).toHaveLength(0);

    // 6. Publish in a terminal with exact --approve <reviewHash> and "yes" posts under @bob, restores @alice, and saves ONLY username.
    const acceptedPrompts: Array<{ message: string; initialValue?: boolean }> = [];
    const ctx4 = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(true, acceptedPrompts),
    });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--approve",
          prepared.reviewHash,
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctx4,
      ),
    ).toBe(0);
    expect(acceptedPrompts).toHaveLength(1);
    const published = JSON.parse(ctx4.output);
    expect(published).toMatchObject({
      outcome: "published",
      account: "bob",
      url: `https://github.com/${BUG_REPORT_REPO}/issues/777`,
    });
    expect(fixture.created).toHaveLength(1);
    expect(fixture.created[0]?.body).not.toContain(token);
    expect(fixture.created[0]?.body).not.toContain("private.internal.corp");
    expect(fixture.created[0]?.body).not.toContain("203.0.113.55");
    // Previously active account @alice was restored in finally.
    expect(fixture.accounts.find((a) => a.active)?.username).toBe("alice");
    expect(JSON.parse(await readFile(userSettingsFile({ env }), "utf8"))).toEqual({
      schemaVersion: 1,
      bugReport: { githubAccount: "bob" },
    });

    // 7. New session automatically reuses @bob without a separate account-selection question.
    const ctx5 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx5)).toBe(0);
    expect(JSON.parse(ctx5.output).decision).toMatchObject({
      action: "reuse-saved",
      account: "bob",
    });

    // 8. When @bob signs out, new session keeps draft and asks user to choose/sign in again.
    fixture.accounts = [{ username: "alice", active: true }];
    const ctx6 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx6)).toBe(0);
    expect(JSON.parse(ctx6.output).decision).toMatchObject({
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: "bob",
    });
  });

  it("automatically checks for duplicates in prepare and blocks open duplicates in publish unless --allow-duplicate is passed", async () => {
    const draftPath = path.join(homeDir, "dup-draft.json");
    await writeFile(
      draftPath,
      JSON.stringify({
        title: "opscrew_verify fails on IPv6-only home server",
        opscrewVersion: "0.2.14",
        commandOrTool: "opscrew_verify",
        harness: "Google Antigravity",
        environment: "Windows 11, Node.js 22",
        expected: "opscrew_verify succeeds.",
        actual: "opscrew_verify failed on IPv6-only home server.",
        reproduction: "Run opscrew_verify.",
        redactedOutput: "Error: ENODATA",
      }),
    );
    const fixture: CliGhFixture = {
      accounts: [{ username: "alice", active: true }],
      issues: [
        {
          number: 99,
          title: "[Bug] opscrew_verify fails on IPv6-only home server",
          url: `https://github.com/${BUG_REPORT_REPO}/issues/99`,
          state: "OPEN",
        },
      ],
      searchQueries: [],
      created: [],
    };
    const runner = ghRunner(fixture);
    const env = { OPSCREW_HOME: homeDir };

    const prepCtx = withServices(createTestContext({ cwd: dir, env }), {
      runner,
      homedir: homeDir,
    });
    expect(
      await main(
        argv("bug-report", "prepare", "--input", draftPath, "--account", "alice", "--json"),
        prepCtx,
      ),
    ).toBe(0);
    const prepared = JSON.parse(prepCtx.output);
    expect(prepared.possibleDuplicates).toHaveLength(1);
    expect(prepared.approvalText).toContain("Possible existing issues");
    expect(prepared.approvalText).toContain("#99 [OPEN]");

    const pubCtx = withServices(createTestContext({ cwd: dir, env, isInteractive: true }), {
      runner,
      homedir: homeDir,
      prompts: fakeConfirmPrompts(true),
    });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "alice",
          "--approve",
          prepared.reviewHash,
          "--json",
        ),
        pubCtx,
      ),
    ).toBe(1);
    expect(JSON.parse(pubCtx.output)).toMatchObject({
      outcome: "duplicate-found",
      keepDraft: true,
    });
    expect(fixture.created).toHaveLength(0);
  });
});
