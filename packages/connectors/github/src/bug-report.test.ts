import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import {
  BUG_REPORT_FORM_BASE_URL,
  BUG_REPORT_REPO,
  type BugReportDraft,
  collectBugReportPersonalRedactions,
  computeReviewHash,
  OpsCrewError,
  prepareBugReport,
  readSavedBugReportAccount,
  userSettingsFile,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkBugReportAccountStatus,
  GH_LOGIN_COMMAND,
  publishBugReport,
  searchDuplicateIssues,
  verifyEffectiveIdentity,
} from "./bug-report";

function sampleDraft(overrides: Partial<BugReportDraft> = {}): BugReportDraft {
  return {
    title: "opscrew_plan crashes on empty portainer env",
    opscrewVersion: "0.2.13",
    commandOrTool: "opscrew_plan --env staging",
    harness: "Google Antigravity 1.5.20",
    environment: "Windows 11, Node.js 22.14, existing server",
    expected: "opscrew_plan returns a readable validation error naming the missing field.",
    actual: "opscrew_plan threw an unhandled TypeError while rendering the stack plan.",
    reproduction:
      "1. Run opscrew_plan in a repo with empty portainer.env. Exact stack version unknown.",
    redactedOutput: "TypeError: Cannot read properties of undefined (reading 'trim')",
    ...overrides,
  };
}

interface FakeGhState {
  installed?: boolean;
  blocked?: boolean;
  accounts: Array<{
    username: string;
    active: boolean;
    state?: string;
    error?: string;
    tokenSource?: string;
  }>;
  effectiveLogin?: string;
  unsupportedJsonFlag?: boolean;
  createStderr?: string;
  switchFails?: boolean;
  issues?: Array<{ number: number; title: string; url: string; state: string }>;
  searchQueries: string[];
  createdIssues: Array<{ args: readonly string[]; body: string; account?: string }>;
  calls: string[];
}

function fakeGhRunner(state: FakeGhState): CommandRunner {
  return {
    async run(
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ): Promise<CommandResult> {
      state.calls.push(`${command} ${args.join(" ")}`);
      if (command !== "gh") {
        throw new Error(`Unexpected command ${command}`);
      }
      if (state.blocked) {
        const err = new Error("spawn gh EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      if (state.installed === false) {
        const err = new Error("spawn gh ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (args[0] === "--version") {
        return { exitCode: 0, stdout: "gh version 2.75.0 (2026-10-01)\n", stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "status") {
        if (state.unsupportedJsonFlag) {
          return { exitCode: 1, stdout: "", stderr: "unknown flag: --json" };
        }
        if (state.accounts.length === 0) {
          return { exitCode: 1, stdout: JSON.stringify({ hosts: {} }), stderr: "not logged in" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            hosts: {
              "github.com": state.accounts.map((a) => ({
                login: a.username,
                active: a.active,
                state: a.state ?? "success",
                ...(a.error !== undefined ? { error: a.error } : {}),
                tokenSource: a.tokenSource ?? "keyring",
              })),
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "auth" && args[1] === "switch") {
        if (state.switchFails) {
          return { exitCode: 1, stdout: "", stderr: "failed to switch account" };
        }
        const userIndex = args.indexOf("--user");
        const target = userIndex >= 0 ? args[userIndex + 1] : undefined;
        let found = false;
        for (const a of state.accounts) {
          a.active = a.username.toLowerCase() === target?.toLowerCase();
          if (a.active) found = true;
        }
        return found
          ? { exitCode: 0, stdout: `Switched active account to ${target}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: `account ${target} not found` };
      }
      if (args[0] === "api" && args[1] === "user") {
        const active = state.accounts.find((a) => a.active)?.username;
        const login = state.effectiveLogin ?? active;
        if (!login) return { exitCode: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
        return { exitCode: 0, stdout: `${login}\n`, stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "list") {
        const searchIdx = args.indexOf("--search");
        if (searchIdx >= 0 && args[searchIdx + 1] !== undefined) {
          state.searchQueries.push(args[searchIdx + 1] as string);
        }
        return { exitCode: 0, stdout: JSON.stringify(state.issues ?? []), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "create") {
        if (state.createStderr) {
          return { exitCode: 1, stdout: "", stderr: state.createStderr };
        }
        const active = state.effectiveLogin ?? state.accounts.find((a) => a.active)?.username;
        state.createdIssues.push({ args, body: options?.input ?? "", account: active });
        const num = 500 + state.createdIssues.length;
        return {
          exitCode: 0,
          stdout: `https://github.com/${BUG_REPORT_REPO}/issues/${num}\n`,
          stderr: "",
        };
      }
      throw new Error(`Unhandled gh args: ${args.join(" ")}`);
    },
  };
}

function makeState(overrides: Partial<FakeGhState> = {}): FakeGhState {
  return {
    accounts: [],
    searchQueries: [],
    createdIssues: [],
    calls: [],
    ...overrides,
  };
}

async function approvalHashFor(
  draft: BugReportDraft,
  account: string,
  options: { cwd?: string; homedir?: string; privateValues?: readonly string[] } = {},
): Promise<string> {
  const personal = await collectBugReportPersonalRedactions({
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.homedir ? { homedir: options.homedir } : {}),
  });
  const prepared = prepareBugReport(draft, {
    ...(options.privateValues ? { privateValues: options.privateValues } : {}),
    personal,
  });
  return computeReviewHash(account, prepared.title, prepared.body);
}

let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(tmpdir(), "opscrew-gh-bug-report-"));
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

describe("GitHub CLI bug-report adapter (@opscrew/connector-github)", () => {
  it("skips the publishing offer when gh is missing, blocked, or lacks --json hosts support", async () => {
    const missing = await checkBugReportAccountStatus({
      runner: fakeGhRunner(makeState({ installed: false })),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(missing.decision).toMatchObject({ action: "skip-offer", status: "missing" });

    const blocked = await checkBugReportAccountStatus({
      runner: fakeGhRunner(makeState({ blocked: true })),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(blocked.decision).toMatchObject({ action: "skip-offer", status: "blocked" });

    const oldGh = await checkBugReportAccountStatus({
      runner: fakeGhRunner(makeState({ unsupportedJsonFlag: true })),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(oldGh.decision).toMatchObject({ action: "skip-offer", status: "missing" });
  });

  it("offers gh auth login and keeps the draft when gh is installed but signed out", async () => {
    const status = await checkBugReportAccountStatus({
      runner: fakeGhRunner(makeState()),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(status.decision).toMatchObject({
      action: "offer-login",
      loginCommand: GH_LOGIN_COMMAND,
      keepDraft: true,
      savedAccountUnavailable: false,
    });
  });

  it("treats network-blocked gh auth status entries (sandbox/offline) as blocked, not signed out", async () => {
    const sandboxed = await checkBugReportAccountStatus({
      runner: fakeGhRunner(
        makeState({
          accounts: [
            {
              username: "dev-user",
              active: true,
              state: "error",
              error:
                'Get "https://api.github.com/": dial tcp: lookup api.github.com: operation not permitted',
            },
          ],
        }),
      ),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(sandboxed.probe.status).toBe("blocked");
    expect(sandboxed.decision).toMatchObject({ action: "skip-offer", status: "blocked" });

    const timedOut = await checkBugReportAccountStatus({
      runner: fakeGhRunner(
        makeState({
          accounts: [{ username: "dev-user", active: true, state: "timeout" }],
        }),
      ),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(timedOut.probe.status).toBe("blocked");
    expect(timedOut.decision).toMatchObject({ action: "skip-offer", status: "blocked" });

    // A non-network auth failure (e.g. revoked token) still offers login.
    const invalidToken = await checkBugReportAccountStatus({
      runner: fakeGhRunner(
        makeState({
          accounts: [
            {
              username: "dev-user",
              active: true,
              state: "error",
              error: "HTTP 401: Bad credentials",
            },
          ],
        }),
      ),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(invalidToken.probe.status).toBe("signed-out");
    expect(invalidToken.decision).toMatchObject({ action: "offer-login" });
  });

  it("binds publish to exact reviewHash: refuses edited draft, different --private set, or different account without creating an issue", async () => {
    const env = { OPSCREW_HOME: homeDir };
    const state = makeState({
      accounts: [
        { username: "work-user", active: true },
        { username: "personal-user", active: false },
      ],
    });
    const runner = fakeGhRunner(state);
    const originalDraft = sampleDraft({ actual: "Crash on secret-host.internal" });
    const hash = await approvalHashFor(originalDraft, "personal-user", {
      homedir: homeDir,
      privateValues: ["secret-host.internal"],
    });

    // Missing approveHash -> declined, 0 issues created.
    const declined = await publishBugReport(
      { draft: originalDraft, account: "personal-user" },
      { runner, env, homedir: homeDir },
    );
    expect(declined.outcome).toBe("declined");

    // Edited draft -> changed-since-review, draft kept, 0 issues created.
    const edited = await publishBugReport(
      {
        draft: { ...originalDraft, title: "tampered title" },
        account: "personal-user",
        approveHash: hash,
        redactOptions: { privateValues: ["secret-host.internal"] },
      },
      { runner, env, homedir: homeDir },
    );
    expect(edited).toMatchObject({ outcome: "changed-since-review", keepDraft: true });

    // Different --private set -> changed-since-review, draft kept, 0 issues created.
    const diffPrivate = await publishBugReport(
      {
        draft: originalDraft,
        account: "personal-user",
        approveHash: hash,
        redactOptions: { privateValues: [] },
      },
      { runner, env, homedir: homeDir },
    );
    expect(diffPrivate).toMatchObject({ outcome: "changed-since-review", keepDraft: true });

    // Different account -> changed-since-review, draft kept, 0 issues created.
    const diffAccount = await publishBugReport(
      {
        draft: originalDraft,
        account: "work-user",
        approveHash: hash,
        redactOptions: { privateValues: ["secret-host.internal"] },
      },
      { runner, env, homedir: homeDir },
    );
    expect(diffAccount).toMatchObject({ outcome: "changed-since-review", keepDraft: true });

    expect(state.createdIssues).toHaveLength(0);
    expect(state.calls).toEqual([]);
  });

  it("restores the user's previous active gh account in finally on both success and failure, and remembers ONLY username", async () => {
    const env = { OPSCREW_HOME: homeDir };
    const state = makeState({
      accounts: [
        { username: "work-user", active: true },
        { username: "personal-user", active: false },
      ],
    });
    const runner = fakeGhRunner(state);

    // 1. Successful publish under non-active account restores work-user afterwards.
    const draft = sampleDraft();
    const hash = await approvalHashFor(draft, "personal-user", { homedir: homeDir });
    const posted = await publishBugReport(
      { draft, account: "personal-user", approveHash: hash },
      { runner, env, homedir: homeDir },
    );
    expect(posted).toMatchObject({
      outcome: "published",
      account: "personal-user",
      url: `https://github.com/${BUG_REPORT_REPO}/issues/501`,
    });
    expect(state.createdIssues).toHaveLength(1);
    expect(state.createdIssues[0]?.account).toBe("personal-user");
    expect(state.accounts.find((a) => a.active)?.username).toBe("work-user");
    expect(state.calls).toContain("gh auth switch --hostname github.com --user personal-user");
    expect(state.calls).toContain("gh auth switch --hostname github.com --user work-user");

    const savedRaw = await readFile(userSettingsFile({ env }), "utf8");
    expect(JSON.parse(savedRaw)).toEqual({
      schemaVersion: 1,
      bugReport: { githubAccount: "personal-user" },
    });

    // 2. New session reuses remembered account without a separate account-selection prompt.
    const newSession = await checkBugReportAccountStatus({ runner, env });
    expect(newSession.savedAccount).toBe("personal-user");
    expect(newSession.decision).toMatchObject({
      action: "reuse-saved",
      account: "personal-user",
      canChangeAccount: true,
    });

    // 3. When gh issue create fails, it throws a user-facing OpsCrewError with hint and STILL restores previous account.
    state.createStderr = "HTTP 500 Internal Server Error";
    let caught: unknown;
    try {
      await publishBugReport(
        { draft, account: "personal-user", approveHash: hash },
        { runner, env, homedir: homeDir },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpsCrewError);
    expect((caught as OpsCrewError).code).toBe("COMMAND_FAILED");
    expect((caught as OpsCrewError).message).toContain("HTTP 500");
    expect((caught as OpsCrewError).message).toContain("draft was kept unposted");
    expect((caught as OpsCrewError).hint).toContain("gh auth status");
    expect(state.accounts.find((a) => a.active)?.username).toBe("work-user");

    // 4. Saved account signs out -> keeps draft and asks again (never silently switches).
    state.accounts = [{ username: "work-user", active: true }];
    const afterSignOut = await checkBugReportAccountStatus({ runner, env });
    expect(afterSignOut.decision).toMatchObject({
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: "personal-user",
      keepDraft: true,
    });
  });

  it("pauses with draft unposted when effective identity differs (GH_TOKEN override)", async () => {
    const env = { OPSCREW_HOME: homeDir, GH_TOKEN: fakeSecret("github-pat") };
    const state = makeState({
      accounts: [{ username: "approved-user", active: true }],
      effectiveLogin: "env-token-bot",
    });
    const runner = fakeGhRunner(state);

    const check = await verifyEffectiveIdentity("approved-user", { runner, env });
    expect(check).toMatchObject({
      ok: false,
      expectedUsername: "approved-user",
      effectiveUsername: "env-token-bot",
      envTokenVar: "GH_TOKEN",
    });

    const draft = sampleDraft();
    const hash = await approvalHashFor(draft, "approved-user", { homedir: homeDir });
    const published = await publishBugReport(
      { draft, account: "approved-user", approveHash: hash },
      { runner, env, homedir: homeDir },
    );
    expect(published).toMatchObject({
      outcome: "identity-mismatch",
      expectedUsername: "approved-user",
      effectiveUsername: "env-token-bot",
      envTokenVar: "GH_TOKEN",
      keepDraft: true,
    });
    expect(state.createdIssues).toHaveLength(0);
  });

  it("narrows label fallback: generic 403/SSO/rate-limit throws, while label-application failure falls back and warns on long formUrl", async () => {
    const env = { OPSCREW_HOME: homeDir };
    const state = makeState({
      accounts: [{ username: "public-contrib", active: true }],
      createStderr: "HTTP 403: Resource protected by organization SAML enforcement (forbidden)",
    });
    const runner = fakeGhRunner(state);
    const draft = sampleDraft();
    const hash = await approvalHashFor(draft, "public-contrib", { homedir: homeDir });

    // Generic 403 / SAML / forbidden must NOT silently fall back as a label error.
    await expect(
      publishBugReport(
        { draft, account: "public-contrib", approveHash: hash },
        { runner, env, homedir: homeDir },
      ),
    ).rejects.toThrow(/SAML/);

    // Explicit label-application error triggers manual-form-fallback.
    state.createStderr = "could not add label: 'bug' — not allowed to set labels";
    const fallback = await publishBugReport(
      { draft, account: "public-contrib", approveHash: hash },
      { runner, env, homedir: homeDir },
    );
    expect(fallback).toMatchObject({
      outcome: "manual-form-fallback",
      account: "public-contrib",
      formUrlTooLong: false,
    });
    if (fallback.outcome === "manual-form-fallback") {
      expect(fallback.formUrl).toContain(BUG_REPORT_FORM_BASE_URL);
    }

    // Oversized report warns about GitHub's URL length limit and instructs pasting the body.
    const longText = "detail with chars <>&?=#/%\n".repeat(140);
    const largeDraft = sampleDraft({
      expected: longText,
      actual: longText,
      reproduction: longText,
    });
    const largeHash = await approvalHashFor(largeDraft, "public-contrib", { homedir: homeDir });
    const longFallback = await publishBugReport(
      { draft: largeDraft, account: "public-contrib", approveHash: largeHash },
      { runner, env, homedir: homeDir },
    );
    expect(longFallback).toMatchObject({
      outcome: "manual-form-fallback",
      formUrlTooLong: true,
    });
    if (longFallback.outcome === "manual-form-fallback") {
      expect(longFallback.reason).toContain("URL length limit");
      expect(longFallback.reason).toContain(BUG_REPORT_FORM_BASE_URL);
    }
    expect(await readSavedBugReportAccount({ env })).toBeUndefined();
  });

  it("auto-redacts homedir, repo root, git remote owner/repo, and .opscrew/server.json in search queries", async () => {
    const repoRoot = path.join(homeDir, "my-secret-repo");
    const fakeUserHome = path.join(homeDir, "home-alice");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".opscrew", "environments", "staging"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/private-corp/secret-saas.git\n',
    );
    await writeFile(
      path.join(repoRoot, ".opscrew", "server.json"),
      JSON.stringify({
        own: { host: "203.0.113.99" },
        deployment: { ipv4: "198.51.100.44", ipv6: "2001:db8:prod::9" },
      }),
    );
    await writeFile(
      path.join(repoRoot, ".opscrew", "environments", "staging", "server.json"),
      JSON.stringify({
        deployment: { ipv4: "198.51.100.77", ipv6: "2001:db8:stage::7" },
      }),
    );

    const state = makeState({
      accounts: [{ username: "alice", active: true }],
      issues: [
        {
          number: 42,
          title: "[Bug] opscrew_plan crashes on empty portainer env",
          url: `https://github.com/${BUG_REPORT_REPO}/issues/42`,
          state: "OPEN",
        },
      ],
    });
    const dupes = await searchDuplicateIssues(
      `opscrew_plan crash in ${repoRoot} ${fakeUserHome} private-corp/secret-saas 203.0.113.99 198.51.100.44 2001:db8:prod::9 198.51.100.77 2001:db8:stage::7`,
      {
        runner: fakeGhRunner(state),
        env: { OPSCREW_HOME: homeDir },
        cwd: repoRoot,
        homedir: fakeUserHome,
      },
    );
    expect(dupes).toHaveLength(1);
    expect(state.searchQueries).toHaveLength(1);
    const sent = state.searchQueries[0] ?? "";
    expect(sent).not.toContain(repoRoot);
    expect(sent).not.toContain(fakeUserHome);
    expect(sent).not.toContain("private-corp");
    expect(sent).not.toContain("secret-saas");
    expect(sent).not.toContain("203.0.113.99");
    expect(sent).not.toContain("198.51.100.44");
    expect(sent).not.toContain("2001:db8:prod::9");
    expect(sent).not.toContain("198.51.100.77");
    expect(sent).not.toContain("2001:db8:stage::7");
    expect(sent).toContain("opscrew_plan crash");
  });

  it("refuses publishBugReport when an open duplicate issue already exists (restoring active gh account), allows closed issues, and honors allowDuplicate", async () => {
    const draft = sampleDraft();
    const prepared = prepareBugReport(draft);
    const hash = computeReviewHash("bob", prepared.title, prepared.body);

    const openState = makeState({
      accounts: [
        { username: "alice", active: true },
        { username: "bob", active: false },
      ],
      issues: [
        {
          number: 42,
          title: "[Bug] opscrew_plan crashes on empty portainer env",
          url: `https://github.com/${BUG_REPORT_REPO}/issues/42`,
          state: "OPEN",
        },
      ],
    });
    const blocked = await publishBugReport(
      { draft, account: "bob", approveHash: hash },
      { runner: fakeGhRunner(openState), env: { OPSCREW_HOME: homeDir }, cwd: homeDir },
    );
    expect(blocked).toMatchObject({
      outcome: "duplicate-found",
      keepDraft: true,
    });
    expect(openState.createdIssues).toHaveLength(0);
    // Previously active @alice must be restored even when duplicate-found aborts publish.
    expect(openState.accounts.find((a) => a.active)?.username).toBe("alice");

    // Explicit allowDuplicate: true proceeds and creates the issue.
    const allowed = await publishBugReport(
      { draft, account: "bob", approveHash: hash, allowDuplicate: true },
      { runner: fakeGhRunner(openState), env: { OPSCREW_HOME: homeDir }, cwd: homeDir },
    );
    expect(allowed.outcome).toBe("published");
    expect(openState.createdIssues).toHaveLength(1);

    // Closed issues do not block a fresh report.
    const closedState = makeState({
      accounts: [{ username: "bob", active: true }],
      issues: [
        {
          number: 41,
          title: "[Bug] opscrew_plan crashes on empty portainer env",
          url: `https://github.com/${BUG_REPORT_REPO}/issues/41`,
          state: "CLOSED",
        },
      ],
    });
    const reopened = await publishBugReport(
      { draft, account: "bob", approveHash: hash },
      { runner: fakeGhRunner(closedState), env: { OPSCREW_HOME: homeDir }, cwd: homeDir },
    );
    expect(reopened.outcome).toBe("published");
  });
});
