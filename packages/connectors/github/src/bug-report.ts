import type { CommandRunner } from "@opscrew/contracts";
import {
  BUG_REPORT_FORM_BASE_URL,
  BUG_REPORT_LABEL,
  BUG_REPORT_REPO,
  type BugReportDraft,
  buildDuplicateSearchQuery,
  collectBugReportPersonalRedactions,
  computeReviewHash,
  GITHUB_USERNAME_PATTERN,
  isLikelyDuplicateTitle,
  NodeCommandRunner,
  OpsCrewError,
  type PreparedBugReport,
  prepareBugReport,
  type RedactBugReportOptions,
  readSavedBugReportAccount,
  redactBugReportQuery,
  sanitizeExternalIssueTitle,
  saveBugReportAccount,
  type UserSettingsOptions,
} from "@opscrew/core";

export const GH_LOGIN_COMMAND = "gh auth login --hostname github.com";

export type GitHubEnvTokenVar = "GH_TOKEN" | "GITHUB_TOKEN";

export interface GitHubAccountInfo {
  username: string;
  active: boolean;
  tokenSource?: string;
}

export type GitHubCliProbe =
  | { status: "missing"; reason: string }
  | { status: "blocked"; reason: string }
  | { status: "signed-out"; loginCommand: string; reason: string }
  | {
      status: "ready";
      accounts: readonly GitHubAccountInfo[];
      activeAccount?: string;
      envTokenVar?: GitHubEnvTokenVar;
    };

export type PostingAccountDecision =
  | { action: "skip-offer"; status: "missing" | "blocked"; reason: string }
  | {
      action: "offer-login";
      loginCommand: string;
      keepDraft: true;
      savedAccountUnavailable: boolean;
      unavailableAccount?: string;
      reason: string;
    }
  | {
      action: "reuse-saved";
      account: string;
      accounts: readonly GitHubAccountInfo[];
      canChangeAccount: true;
      loginCommand: string;
      envTokenVar?: GitHubEnvTokenVar;
    }
  | {
      action: "preselect-single";
      account: string;
      accounts: readonly GitHubAccountInfo[];
      canChangeAccount: true;
      loginCommand: string;
      envTokenVar?: GitHubEnvTokenVar;
    }
  | {
      action: "choose-or-login";
      reason: "first-use-multiple" | "saved-account-unavailable";
      unavailableAccount?: string;
      accounts: readonly GitHubAccountInfo[];
      keepDraft: true;
      loginCommand: string;
      envTokenVar?: GitHubEnvTokenVar;
    };

export interface BugReportRunnerDeps {
  runner?: CommandRunner;
  env?: Record<string, string | undefined>;
  homedir?: string;
  cwd?: string;
}

export interface DuplicateIssueMatch {
  number: number;
  title: string;
  url: string;
  state: string;
}

export type EffectiveIdentityResult =
  | { ok: true; username: string; previousActiveAccount?: string }
  | {
      ok: false;
      expectedUsername: string;
      effectiveUsername?: string;
      envTokenVar?: GitHubEnvTokenVar;
      reason: string;
    };

export type PublishBugReportResult =
  | {
      outcome: "declined";
      reason: string;
    }
  | {
      outcome: "changed-since-review";
      expectedReviewHash: string;
      actualReviewHash: string;
      reason: string;
      keepDraft: true;
    }
  | {
      outcome: "identity-mismatch";
      expectedUsername: string;
      effectiveUsername?: string;
      envTokenVar?: GitHubEnvTokenVar;
      reason: string;
      keepDraft: true;
    }
  | {
      outcome: "duplicate-found";
      duplicates: readonly DuplicateIssueMatch[];
      reason: string;
      keepDraft: true;
    }
  | {
      outcome: "manual-form-fallback";
      account: string;
      title: string;
      body: string;
      formUrl: string;
      formUrlTooLong: boolean;
      reason: string;
    }
  | {
      outcome: "published";
      account: string;
      url: string;
      title: string;
      body: string;
      settingsFile: string;
    };

function detectEnvTokenVar(env: Record<string, string | undefined>): GitHubEnvTokenVar | undefined {
  if (env.GH_TOKEN && env.GH_TOKEN.trim().length > 0) return "GH_TOKEN";
  if (env.GITHUB_TOKEN && env.GITHUB_TOKEN.trim().length > 0) return "GITHUB_TOKEN";
  return undefined;
}

function classifySpawnFailure(err: unknown): "missing" | "blocked" {
  const code =
    (err as { code?: string; cause?: { code?: string } } | undefined)?.cause?.code ??
    (err as { code?: string } | undefined)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    /permission denied|blocked|not allowed|EACCES|EPERM/i.test(msg)
  ) {
    return "blocked";
  }
  return "missing";
}

function dedupeAccounts(accounts: readonly GitHubAccountInfo[]): GitHubAccountInfo[] {
  const byLower = new Map<string, GitHubAccountInfo>();
  for (const acc of accounts) {
    const clean = acc.username.trim();
    if (!GITHUB_USERNAME_PATTERN.test(clean)) continue;
    const key = clean.toLowerCase();
    const existing = byLower.get(key);
    if (!existing || (acc.active && !existing.active)) {
      byLower.set(key, {
        username: clean,
        active: acc.active,
        ...(acc.tokenSource ? { tokenSource: acc.tokenSource } : {}),
      });
    }
  }
  return [...byLower.values()];
}

const NETWORK_BLOCKED_PATTERN =
  /dial tcp|operation not permitted|proxy|could not resolve|connection refused|timeout|network is unreachable|no such host/i;

interface GhAuthStatusInspection {
  accounts: GitHubAccountInfo[];
  networkBlocked: boolean;
}

function inspectGhAuthStatusJson(stdout: string): GhAuthStatusInspection | undefined {
  try {
    const parsed = JSON.parse(stdout) as {
      hosts?: Record<
        string,
        Array<{
          login?: string;
          active?: boolean;
          state?: string;
          error?: string;
          tokenSource?: string;
        }>
      >;
    };
    const entries = parsed.hosts?.["github.com"];
    if (!Array.isArray(entries)) return { accounts: [], networkBlocked: false };
    const accounts: GitHubAccountInfo[] = [];
    for (const entry of entries) {
      if (typeof entry.login !== "string") continue;
      if (entry.state !== undefined && entry.state !== "success") continue;
      accounts.push({
        username: entry.login,
        active: entry.active === true,
        ...(typeof entry.tokenSource === "string" ? { tokenSource: entry.tokenSource } : {}),
      });
    }
    const deduped = dedupeAccounts(accounts);
    const networkBlocked =
      deduped.length === 0 &&
      entries.length > 0 &&
      entries.some(
        (entry) =>
          entry.state === "timeout" ||
          (typeof entry.error === "string" && NETWORK_BLOCKED_PATTERN.test(entry.error)),
      );
    return { accounts: deduped, networkBlocked };
  } catch {
    return undefined;
  }
}

/** Parses `gh auth status --hostname github.com --json hosts` output without reading tokens. */
export function parseGhAuthStatusJson(stdout: string): GitHubAccountInfo[] | undefined {
  return inspectGhAuthStatusJson(stdout)?.accounts;
}

/**
 * Checks whether `gh` is installed, runnable, and signed in to `github.com` (never exposes tokens).
 * Requires a GitHub CLI release supporting `gh auth status --json hosts`.
 */
export async function probeGitHubCli(deps: BugReportRunnerDeps = {}): Promise<GitHubCliProbe> {
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 15_000 };

  try {
    const version = await runner.run("gh", ["--version"], runOpts);
    if (version.exitCode !== 0) {
      const combined = `${version.stdout}\n${version.stderr}`.trim();
      const blocked = /permission denied|blocked|not allowed|EACCES|EPERM/i.test(combined);
      return blocked
        ? { status: "blocked", reason: "GitHub CLI (`gh`) cannot run under current permissions." }
        : { status: "missing", reason: "GitHub CLI (`gh`) is not available." };
    }
  } catch (err) {
    const status = classifySpawnFailure(err);
    return {
      status,
      reason:
        status === "blocked"
          ? "GitHub CLI (`gh`) is blocked under current permissions."
          : "GitHub CLI (`gh`) is not installed or not on PATH.",
    };
  }

  let accounts: GitHubAccountInfo[] | undefined;
  try {
    const jsonStatus = await runner.run(
      "gh",
      ["auth", "status", "--hostname", "github.com", "--json", "hosts"],
      runOpts,
    );
    if (jsonStatus.timedOut) {
      return {
        status: "blocked",
        reason: "GitHub CLI (`gh`) cannot reach github.com under current network permissions.",
      };
    }
    const inspected = inspectGhAuthStatusJson(jsonStatus.stdout);
    if (inspected === undefined) {
      const combined = `${jsonStatus.stderr}\n${jsonStatus.stdout}`.trim();
      if (/unknown flag.*--json/i.test(combined)) {
        return {
          status: "missing",
          reason:
            "Installed GitHub CLI (`gh`) does not support `gh auth status --json hosts`; upgrade `gh` to report bugs from OpsCrew.",
        };
      }
      if (NETWORK_BLOCKED_PATTERN.test(combined)) {
        return {
          status: "blocked",
          reason: "GitHub CLI (`gh`) cannot reach github.com under current network permissions.",
        };
      }
      return {
        status: "signed-out",
        loginCommand: GH_LOGIN_COMMAND,
        reason: "GitHub CLI is installed but not signed in to github.com.",
      };
    }
    if (inspected.networkBlocked) {
      return {
        status: "blocked",
        reason: "GitHub CLI (`gh`) cannot reach github.com under current network permissions.",
      };
    }
    accounts = inspected.accounts;
  } catch (err) {
    const status = classifySpawnFailure(err);
    return {
      status,
      reason:
        status === "blocked"
          ? "GitHub CLI (`gh auth status`) is blocked under current permissions."
          : "Could not inspect GitHub CLI authentication status.",
    };
  }

  if (accounts.length === 0) {
    return {
      status: "signed-out",
      loginCommand: GH_LOGIN_COMMAND,
      reason: "GitHub CLI is installed but not signed in to github.com.",
    };
  }

  const activeAccount = accounts.find((a) => a.active)?.username ?? accounts[0]?.username;
  const envTokenVar = detectEnvTokenVar(env);
  return {
    status: "ready",
    accounts,
    ...(activeAccount ? { activeAccount } : {}),
    ...(envTokenVar ? { envTokenVar } : {}),
  };
}

/**
 * Applies the posting-account policy:
 * - missing/blocked `gh` -> skip public publishing offer;
 * - signed-out `gh` -> offer `gh auth login --hostname github.com` and keep draft;
 * - saved username still available -> reuse without a separate account-selection question;
 * - saved username unavailable/signed out -> keep draft and ask user to choose or sign in (never silently switch);
 * - first use with 1 account -> preselect and show it;
 * - first use with multiple accounts -> ask user to choose or sign in to another.
 */
export function resolvePostingAccount(
  probe: GitHubCliProbe,
  savedUsername?: string,
): PostingAccountDecision {
  if (probe.status === "missing" || probe.status === "blocked") {
    return { action: "skip-offer", status: probe.status, reason: probe.reason };
  }
  if (probe.status === "signed-out") {
    return {
      action: "offer-login",
      loginCommand: probe.loginCommand,
      keepDraft: true,
      savedAccountUnavailable: savedUsername !== undefined,
      ...(savedUsername !== undefined ? { unavailableAccount: savedUsername } : {}),
      reason:
        savedUsername !== undefined
          ? `Remembered GitHub.com account @${savedUsername} is signed out. Sign in with \`${probe.loginCommand}\` to keep and publish this draft.`
          : probe.reason,
    };
  }

  const envMeta = probe.envTokenVar ? { envTokenVar: probe.envTokenVar } : {};

  if (savedUsername !== undefined) {
    const match = probe.accounts.find(
      (a) => a.username.toLowerCase() === savedUsername.toLowerCase(),
    );
    if (match) {
      return {
        action: "reuse-saved",
        account: match.username,
        accounts: probe.accounts,
        canChangeAccount: true,
        loginCommand: GH_LOGIN_COMMAND,
        ...envMeta,
      };
    }
    return {
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: savedUsername,
      accounts: probe.accounts,
      keepDraft: true,
      loginCommand: GH_LOGIN_COMMAND,
      ...envMeta,
    };
  }

  if (probe.accounts.length === 1 && probe.accounts[0]) {
    return {
      action: "preselect-single",
      account: probe.accounts[0].username,
      accounts: probe.accounts,
      canChangeAccount: true,
      loginCommand: GH_LOGIN_COMMAND,
      ...envMeta,
    };
  }

  return {
    action: "choose-or-login",
    reason: "first-use-multiple",
    accounts: probe.accounts,
    keepDraft: true,
    loginCommand: GH_LOGIN_COMMAND,
    ...envMeta,
  };
}

/** Probes `gh` and resolves the posting account against local per-user OpsCrew settings. */
export async function checkBugReportAccountStatus(deps: BugReportRunnerDeps = {}): Promise<{
  probe: GitHubCliProbe;
  savedAccount?: string;
  decision: PostingAccountDecision;
}> {
  const settingsOpts: UserSettingsOptions = {
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.homedir ? { homedir: deps.homedir } : {}),
  };
  const [probe, savedAccount] = await Promise.all([
    probeGitHubCli(deps),
    readSavedBugReportAccount(settingsOpts),
  ]);
  return {
    probe,
    ...(savedAccount ? { savedAccount } : {}),
    decision: resolvePostingAccount(probe, savedAccount),
  };
}

/**
 * Searches existing `opscrew-hub/opscrew` issues to avoid filing duplicates.
 * Automatically redacts secrets and local personal details (home/repo paths, git remote owner/repo,
 * `.opscrew/server.json` addresses) from the query before sending it to GitHub.
 */
export async function searchDuplicateIssues(
  query: string,
  deps: BugReportRunnerDeps & {
    redactOptions?: RedactBugReportOptions;
    state?: "open" | "closed" | "all";
  } = {},
): Promise<DuplicateIssueMatch[]> {
  const personal = await collectBugReportPersonalRedactions({
    ...(deps.cwd ? { cwd: deps.cwd } : {}),
    ...(deps.homedir ? { homedir: deps.homedir } : {}),
  });
  const redactedQuery = redactBugReportQuery(query, {
    ...deps.redactOptions,
    personal,
  });
  if (!redactedQuery) return [];
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 20_000 };
  let result: { exitCode: number; stdout: string };
  try {
    result = await runner.run(
      "gh",
      [
        "issue",
        "list",
        "--repo",
        BUG_REPORT_REPO,
        "--search",
        redactedQuery,
        "--state",
        deps.state ?? "all",
        "--limit",
        "5",
        "--json",
        "number,title,url,state",
      ],
      runOpts,
    );
  } catch {
    return [];
  }
  if (result.exitCode !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout) as Array<Partial<DuplicateIssueMatch>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DuplicateIssueMatch =>
        typeof item.number === "number" &&
        typeof item.title === "string" &&
        typeof item.url === "string" &&
        typeof item.state === "string",
    );
  } catch {
    return [];
  }
}

async function restoreGhAccount(
  runner: CommandRunner,
  previousAccount: string | undefined,
  runOpts: { cwd?: string; env: Record<string, string | undefined>; timeoutMs: number },
): Promise<void> {
  if (!previousAccount) return;
  await runner
    .run("gh", ["auth", "switch", "--hostname", "github.com", "--user", previousAccount], runOpts)
    .catch(() => {});
}

/**
 * Switches `gh` to `expectedUsername` when needed (and no env token overrides it), then rechecks
 * the real effective GitHub.com identity (`gh api user --hostname github.com --jq .login`) right
 * before publishing. If this function switched accounts and verification fails, it immediately
 * restores the previously active account; when verification succeeds, `previousActiveAccount` is
 * returned so the caller can restore it in a `finally` block after publishing.
 */
export async function verifyEffectiveIdentity(
  expectedUsername: string,
  deps: BugReportRunnerDeps = {},
): Promise<EffectiveIdentityResult> {
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 20_000 };
  const envTokenVar = detectEnvTokenVar(env);
  const expected = expectedUsername.trim();

  const probe = await probeGitHubCli(deps);
  if (probe.status !== "ready") {
    return {
      ok: false,
      expectedUsername: expected,
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Cannot verify GitHub.com account @${expected}: ${probe.reason}`,
    };
  }

  const matched = probe.accounts.find((a) => a.username.toLowerCase() === expected.toLowerCase());
  if (!matched && !envTokenVar) {
    return {
      ok: false,
      expectedUsername: expected,
      reason: `Selected GitHub.com account @${expected} is no longer signed in to gh. Keep the draft and choose an available account or sign in again.`,
    };
  }

  let switchedFrom: string | undefined;
  if (matched && !matched.active && !envTokenVar) {
    const prev = probe.activeAccount;
    const switched = await runner.run(
      "gh",
      ["auth", "switch", "--hostname", "github.com", "--user", matched.username],
      runOpts,
    );
    if (switched.exitCode !== 0) {
      return {
        ok: false,
        expectedUsername: expected,
        reason: `Could not switch GitHub CLI to @${matched.username}. Leave the draft unposted until the account is active.`,
      };
    }
    if (prev && prev.toLowerCase() !== matched.username.toLowerCase()) {
      switchedFrom = prev;
    }
  }

  const whoami = await runner.run(
    "gh",
    ["api", "user", "--hostname", "github.com", "--jq", ".login"],
    runOpts,
  );
  if (whoami.exitCode !== 0) {
    await restoreGhAccount(runner, switchedFrom, runOpts);
    return {
      ok: false,
      expectedUsername: expected,
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Could not verify effective GitHub.com identity for @${expected} before publishing.`,
    };
  }

  const effective = whoami.stdout.trim();
  if (!effective || effective.toLowerCase() !== expected.toLowerCase()) {
    await restoreGhAccount(runner, switchedFrom, runOpts);
    const overrideNote = envTokenVar
      ? ` (${envTokenVar} in the environment takes precedence over gh's active account)`
      : "";
    return {
      ok: false,
      expectedUsername: expected,
      ...(effective ? { effectiveUsername: effective } : {}),
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Effective GitHub.com identity is @${effective || "unknown"}, which differs from approved account @${expected}${overrideNote}. Paused with the draft unposted.`,
    };
  }

  return {
    ok: true,
    username: effective,
    ...(switchedFrom ? { previousActiveAccount: switchedFrom } : {}),
  };
}

/**
 * Matches only specific label-application failures from `gh issue create`, never generic HTTP 403 /
 * Forbidden / Resource-not-accessible errors (which can come from SSO, rate limits, or blocked accounts).
 */
function isLabelPermissionFailure(stderr: string): boolean {
  return /could not add label|not allowed to set labels|label.*permission/i.test(stderr);
}

function extractIssueUrl(stdout: string): string | undefined {
  const match = /https:\/\/github\.com\/opscrew-hub\/opscrew\/issues\/\d+/.exec(stdout);
  return match?.[0];
}

export interface PublishBugReportInput {
  draft: BugReportDraft;
  account: string;
  /** Exact SHA-256 reviewHash shown by `opscrew bug-report prepare`; omit/empty to decline. */
  approveHash?: string;
  redactOptions?: RedactBugReportOptions;
  /** Skip the pre-publish open-duplicate refusal after the user explicitly confirms this is a separate bug. */
  allowDuplicate?: boolean;
  /** Specific open issue numbers the user reviewed and confirmed are not duplicates of this report. */
  acknowledgedDuplicates?: readonly number[];
}

/**
 * Publishes at most one user-reviewed OpsCrew bug report to `opscrew-hub/opscrew` with label `bug`.
 * - Refuses when `approveHash` is missing (`declined`) or does not match the re-prepared
 *   `sha256(account + "\n" + title + "\n" + body)` (`changed-since-review`, keeping the draft).
 * - Automatically redacts local personal details (home/repo paths, git remote, `.opscrew/server.json`).
 * - Restores the user's previously active `gh` account in a `finally` block whenever it switched.
 * - Falls back to the prefilled `bug-report.yml` web form URL only on label-application errors.
 * - Saves ONLY the GitHub.com username on successful publication.
 */
export async function publishBugReport(
  input: PublishBugReportInput,
  deps: BugReportRunnerDeps = {},
): Promise<PublishBugReportResult> {
  const expectedHash = input.approveHash?.trim().toLowerCase();
  if (!expectedHash) {
    return {
      outcome: "declined",
      reason:
        "Publication was not approved (missing --approve <reviewHash>); no GitHub issue was created.",
    };
  }

  const personal = await collectBugReportPersonalRedactions({
    ...(deps.cwd ? { cwd: deps.cwd } : {}),
    ...(deps.homedir ? { homedir: deps.homedir } : {}),
  });
  const prepared: PreparedBugReport = prepareBugReport(input.draft, {
    ...input.redactOptions,
    personal,
  });

  const actualHash = computeReviewHash(input.account, prepared.title, prepared.body);
  if (actualHash !== expectedHash) {
    return {
      outcome: "changed-since-review",
      expectedReviewHash: expectedHash,
      actualReviewHash: actualHash,
      reason:
        "Bug report content, private redactions, or posting account changed since review. Re-run `opscrew bug-report prepare` and get fresh approval before publishing.",
      keepDraft: true,
    };
  }

  const identity = await verifyEffectiveIdentity(input.account, deps);
  if (!identity.ok) {
    return {
      outcome: "identity-mismatch",
      expectedUsername: identity.expectedUsername,
      ...(identity.effectiveUsername ? { effectiveUsername: identity.effectiveUsername } : {}),
      ...(identity.envTokenVar ? { envTokenVar: identity.envTokenVar } : {}),
      reason: identity.reason,
      keepDraft: true,
    };
  }

  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const switchRunOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 20_000 };

  try {
    if (input.allowDuplicate !== true) {
      const searchQuery = buildDuplicateSearchQuery(prepared.title);
      if (searchQuery) {
        const matches = await searchDuplicateIssues(searchQuery, {
          ...deps,
          state: "open",
          ...(input.redactOptions ? { redactOptions: input.redactOptions } : {}),
        });
        const acknowledged = new Set(input.acknowledgedDuplicates ?? []);
        const duplicates = matches.filter(
          (issue) =>
            issue.state.toUpperCase() === "OPEN" &&
            !acknowledged.has(issue.number) &&
            isLikelyDuplicateTitle(prepared.title, issue.title),
        );
        if (duplicates.length > 0) {
          const list = duplicates
            .map(
              (issue) =>
                `#${issue.number} (${sanitizeExternalIssueTitle(issue.title)} — ${issue.url})`,
            )
            .join(", ");
          return {
            outcome: "duplicate-found",
            duplicates,
            reason: `An open issue in ${BUG_REPORT_REPO} already looks like the same bug: ${list}. Link that issue instead of filing a duplicate, or confirm with the user that this is a separate defect and acknowledge those issue number(s).`,
            keepDraft: true,
          };
        }
      }
    }

    const created = await runner.run(
      "gh",
      [
        "issue",
        "create",
        "--repo",
        BUG_REPORT_REPO,
        "--title",
        prepared.title,
        "--label",
        BUG_REPORT_LABEL,
        "--body-file",
        "-",
      ],
      {
        ...(deps.cwd ? { cwd: deps.cwd } : {}),
        env,
        input: prepared.body,
        timeoutMs: 30_000,
      },
    );

    if (created.exitCode !== 0) {
      const combined = `${created.stderr}\n${created.stdout}`.trim();
      if (isLabelPermissionFailure(combined)) {
        const reason = prepared.formUrlTooLong
          ? `GitHub CLI could not apply the \`bug\` label with this account's repository permissions, and the prefilled URL may exceed GitHub's URL length limit (${prepared.formUrl.length} chars). Open ${BUG_REPORT_FORM_BASE_URL} and paste the redacted title and body below.`
          : "GitHub CLI could not apply the `bug` label with this account's repository permissions. Open the prefilled OpsCrew bug form URL so the form applies the `bug` label.";
        return {
          outcome: "manual-form-fallback",
          account: identity.username,
          title: prepared.title,
          body: prepared.body,
          formUrl: prepared.formUrl,
          formUrlTooLong: prepared.formUrlTooLong,
          reason,
        };
      }
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Could not create GitHub issue via gh (${combined || `exit ${created.exitCode}`}). Your draft was kept unposted.`,
        {
          hint: `Check \`gh auth status --hostname github.com\` and your network or repository permissions, or open ${BUG_REPORT_FORM_BASE_URL} manually with the redacted report.`,
        },
      );
    }

    const url = extractIssueUrl(created.stdout) ?? created.stdout.trim();
    const settingsFile = await saveBugReportAccount(identity.username, {
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.homedir ? { homedir: deps.homedir } : {}),
    });

    return {
      outcome: "published",
      account: identity.username,
      url,
      title: prepared.title,
      body: prepared.body,
      settingsFile,
    };
  } finally {
    await restoreGhAccount(runner, identity.previousActiveAccount, switchRunOpts);
  }
}
