# Reporting an OpsCrew bug from your AI app

When an OpsCrew command or tool fails in a way that points to a bug in OpsCrew, the OpsCrew plugin
can help you report it. It works the same way in Claude Code, Codex and Google Antigravity. It
doesn't offer a report for a normal setup problem (a missing token, a wrong input, a safety
refusal) or for a bug someone has already reported. For an existing report it gives you that
report's link instead.

Nothing is posted until you approve the exact report.

## What happens

1. **GitHub CLI.** OpsCrew posts through GitHub CLI (`gh`). It checks `gh` first:
   - **`gh` not installed, or not allowed to run:** no offer is made.
   - **Signed out:** your draft is kept, and the agent offers `gh auth login --hostname github.com`.
2. **A search for an existing report.** The search terms are redacted first.
3. **The draft.** It uses the fields of the repository's
   [bug form](https://github.com/opscrew-hub/opscrew/issues/new?template=bug-report.yml): the
   OpsCrew version, the command or tool, the app, the environment, what you expected, what
   happened, how to reproduce it and a short output excerpt. Before you see it, OpsCrew removes:
   - tokens;
   - your home folder and the repository's path;
   - your Git remote;
   - every server address, SSH login, shared root, and allowed SSH range in your `.opscrew/` files
     (across environments, retarget records, and further apps);
   - any remaining public IPv4 or IPv6 addresses (replaced with `<ip>`).
4. **Your approval.** You see the full title and text, the public repository
   (`opscrew-hub/opscrew`) and the GitHub account that will post. You can change the account or
   sign in to another one. If you decline, nothing is posted.
5. **Posting.**
   - Just before posting, OpsCrew checks that GitHub sees the account you approved; if not, it
     stops with the draft unposted.
   - It posts one issue and gives you its link.
   - If your account can't add the `bug` label, you get a link to the bug form, filled in, to
     submit yourself.

## In each app

- **Claude Code:** the agent runs `npx opscrew bug-report …` and Claude Code asks you to allow each
  command as usual. With Claude Code's sandbox on, `gh` can't reach GitHub unless `api.github.com`
  is allowed; the plugin then makes no offer.
- **Codex:** Codex's default sandbox has no network, so the agent asks your permission to run `gh`
  outside it. If you decline, no offer is made. Codex asks again when the report is posted.
- **Google Antigravity:** commands run under Antigravity's usual permissions. You review the
  redacted report in the agent's approval block first; posting then opens Antigravity's MCP
  tool-permission dialog showing the draft and any private values passed to the tool.

## The account it remembers

After a successful post, OpsCrew remembers the GitHub **username** (never a token) in your user
settings (`~/.opscrew/settings.json`, or `$OPSCREW_HOME/settings.json`). Every app on that
computer uses the same setting.

- **The next report:** it offers that account, shown with the draft, and you can still change it.
- **When that account is signed out or removed:** OpsCrew keeps the draft and asks you to choose.
  It never switches accounts by itself.

## Security problems

Don't report a security problem as a public issue. Use the repository's
[private reporting form](https://github.com/opscrew-hub/opscrew/security/advisories/new) instead
(see the [security policy](https://github.com/opscrew-hub/opscrew/blob/main/SECURITY.md)). The
plugin points you there and never drafts a public report for one.

## From a terminal

`npx opscrew bug-report status`, `search`, `prepare` and `publish` run the same steps by hand.
`publish` asks for a typed `y` and refuses to run without a terminal.
