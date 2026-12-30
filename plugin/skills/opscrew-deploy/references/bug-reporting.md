# User-reviewed OpsCrew bug reporting

When an OpsCrew command or MCP tool gives you **concrete evidence of a likely OpsCrew product
defect**, you may offer to prepare a redacted public bug report for `opscrew-hub/opscrew` (using the
repository's `.github/ISSUE_TEMPLATE/bug-report.yml` fields and the `bug` label).

## In your app

Run every `bug-report` command of `npx opscrew` and every `gh` command the way your app runs any
command:

- **Claude Code:** through the normal command prompt. If the sandbox refuses the network, treat it
  as `blocked`.
- **Codex:** ask for the network escalation `gh` needs. If the user declines, or `gh` still can't
  reach GitHub, treat it as `blocked`.
- **Antigravity:** through its normal command permissions.

Never ask the user to change sandbox or permission settings for a report.

## When to skip offering a public bug report

Do **not** offer to publish a public issue when:

- The failure is a normal user configuration error, missing token, wrong input, or expected safety
  refusal.
- The problem is a **potential security vulnerability**: never draft or file it publicly; give the
  user the private reporting form instead:
  https://github.com/opscrew-hub/opscrew/security/advisories/new
- An existing issue in `opscrew-hub/opscrew` already describes the same defect (link that issue
  instead of filing a duplicate).
- GitHub CLI (`gh`) is missing, or blocked by your app's permissions or sandbox (skip the public
  publishing offer silently).

## Step-by-step workflow

1. **Check GitHub CLI and remembered posting account (without exposing credentials):**

   Run, as described under "In your app":

   ```bash
   npx opscrew bug-report status --json
   ```

   Inspect `decision.action`:
   - `skip-offer` (`missing` or `blocked`): **stop here** and skip the publishing offer.
   - `offer-login` (`gh` installed, signed out of `github.com`): draft the report and **keep the
     draft**, then offer `gh auth login --hostname github.com`. If the user signs in, re-run
     `npx opscrew bug-report status --json` and continue; if they cancel login, leave the draft
     unposted.
   - `reuse-saved`: reuse `decision.account` without asking a separate account-selection question.
     You will still show `@<account>` in the approval step with **Change account** and **Sign in to
     another GitHub account** (`gh auth login --hostname github.com`).
   - `preselect-single`: preselect `decision.account` and show it with an option to sign in to
     another account (`gh auth login --hostname github.com`).
   - `choose-or-login`:
     - On first use with multiple accounts (`first-use-multiple`), ask the user which signed-in
       `github.com` account to post with, or offer **Sign in to another GitHub account**
       (`gh auth login --hostname github.com`) while keeping the draft.
     - If the remembered account became unavailable or signed out (`saved-account-unavailable`),
       **retain the draft** and ask the user to choose an available account or sign in again.
       **Never silently switch to another account.**

2. **Search for duplicates first:**

   ```bash
   npx opscrew bug-report search "<short keywords>" --json
   ```

   `search` automatically redacts tokens and local personal details (home directory, repository
   path, git remote owner/repo, and every `server.json` address under `.opscrew/`, including
   `deployment.ipv4`/`ipv6`, retarget records, environments, and further apps) before querying
   GitHub. If an existing issue matches, share its link and do not create a duplicate.

3. **Draft and redact against `.github/ISSUE_TEMPLATE/bug-report.yml`:**

   Fill every required field from `.github/ISSUE_TEMPLATE/bug-report.yml` with only publicly
   shareable details (say which reproduction details are unknown if you could not reproduce it;
   never include raw logs, tokens, passwords, private keys, or private repo/host names):

   - `title` (prefixed with `[Bug] `)
   - `opscrewVersion` (CLI or plugin version)
   - `commandOrTool` (command or MCP tool name and sanitized options)
   - `harness` (the app you run in and its version, as you know them, e.g. `Claude Code`,
     `Codex`, `Google Antigravity`)
   - `environment` (OS, runtime, generic deployment target)
   - `expected` (expected behavior)
   - `actual` (actual behavior and impact)
   - `reproduction` (smallest shareable example; state unknown details plainly)
   - `redactedOutput` (short redacted excerpt, or `"OpsCrew produced no output."`)

   **Draft file hygiene:** Always pipe the draft JSON via `--input -` (stdin) or write it to a
   temporary file inside the OS temp directory (`$TMPDIR` / `%TEMP%`) and delete that temp file as
   soon as the report is published or declined. **Never** write a draft file inside the user's
   repository (where later commits could accidentally include it).

   Run `prepare` (personal paths, git remote owner/repo, and all `.opscrew/**/server.json`
   addresses are redacted automatically; pass `--private <value>` for any additional private
   domain, host, or name):

   ```bash
   npx opscrew bug-report prepare --input - --account <username> [--reused] [--private <value>] --json
   ```

   `prepare` automatically runs a redacted duplicate-issue search against `opscrew-hub/opscrew` and
   returns `possibleDuplicates`, `reviewHash` (the SHA-256 hash of `account`, redacted `title`, and
   redacted `body`), and `approvalText` (which lists any matching existing issues). If
   `possibleDuplicates` already covers the bug, stop and share that link instead of asking to file.

4. **Ask for explicit user approval before publishing:**

   Show the user the exact approval block (`approvalText`):
   - the selected `github.com` posting username (`@<username>`),
   - the public destination (`https://github.com/opscrew-hub/opscrew`, label `bug`),
   - the `reviewHash`,
   - the complete redacted title and body,
   - explicit choices to **Approve and publish**, **Change account**, **Sign in to another GitHub
     account** (`gh auth login --hostname github.com`), or **Decline**.

   If the user edits the report, changes accounts, or signs in to another account, keep the draft,
   refresh `npx opscrew bug-report status --json`, re-run `prepare` for a fresh `reviewHash`, and
   show the updated approval block. If the user declines, delete any temp draft file and create no
   issue.

5. **Recheck identity and publish once through the `opscrew_bug_report_publish` MCP tool:**

   **Never run `opscrew bug-report publish` in a shell from an agent.** (The CLI `publish` command
   is strictly for a human running in an interactive terminal with a temp file, where it refuses
   non-interactive runs and `--input -`, and asks for `[y/N]` confirmation.)

   Only after explicit user approval, publish **exclusively** by calling the
   `opscrew_bug_report_publish` MCP tool with the exact `account`, `title`, `reviewHash`, `draft`,
   and `privateValues` from step 4 so the host app's own permission form shows the user the exact
   public write to `opscrew-hub/opscrew` before allowing it:

   - `opscrew_bug_report_publish` re-prepares the draft and verifies that the recomputed
     `reviewHash` matches the supplied `reviewHash` (and that top-level `title` matches
     `draft.title`). If anything changed since review, it refuses without calling `gh` and keeps the
     draft unposted.
   - It switches `gh` only when needed, rechecks the effective `github.com` identity via
     `gh api user --hostname github.com --jq .login` right before submission (catching `GH_TOKEN` /
     `GITHUB_TOKEN` overrides), rechecks `opscrew-hub/opscrew` for open duplicate issues (refusing
     with `duplicate-found` unless every matching open issue number is explicitly confirmed by the
     user in `acknowledgedDuplicates`), and restores the user's previously active `gh` account
     afterwards even if publishing fails. On any identity mismatch or duplicate refusal, it leaves
     the draft unposted.
   - If the account cannot apply the `bug` label through `gh` (`outcome: "manual-form-fallback"`),
     give the user the returned `formUrl` (or, if `formUrlTooLong` is true, instruct them to open
     `https://github.com/opscrew-hub/opscrew/issues/new?template=bug-report.yml` and paste the
     redacted body).
   - On success (`outcome: "published"`), OpsCrew saves **only** the `github.com` username in local
     per-user OpsCrew settings (`~/.opscrew/settings.json` / `$OPSCREW_HOME/settings.json`,
     preserving any unknown top-level keys from other plugins, never tokens) and returns the direct
     link to the created issue. Delete any temp draft file and share the issue link with the user.
