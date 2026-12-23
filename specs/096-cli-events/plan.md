# Implementation Plan: A structured event mode in the CLI for GUI clients (096)

**Spec:** [spec.md](spec.md) · **Issue:** #440 · **Branch:** `claude/096-cli-events` · **Target:**
0.2.18

## Summary

A third way for the CLI to ask, beside the terminal's prompts and the non-interactive approval
handler: `--ui events --ui-client <name>` swaps in an event-backed `UiPrompts`, an event-backed
`ApprovalHandler` and an event-backed output, all over newline-delimited JSON on standard input and
output. Commands don't change; they already ask through `promptsOf(ctx)` and the approval handler
and print through `ctx.stdout`, `ctx.stderr` and `ctx.reporter`. A second wave adds two MCP dialog
tools, `opscrew_rollback` and `opscrew_restore`, on the existing `registerDialogTool` pattern.

## Technical Context

- **Language:** TypeScript strict ESM, Node 22, Vitest, zod 4.
- **Packages:** `packages/cli` (the mode), `packages/mcp-server` (the two tools), `plugin/`
  (the troubleshoot and snapshots skills name the tools), `docs/guide/` (the protocol page).
- **No new dependency.** Reading lines uses `node:readline` on the injected input stream.
- **No shared file.** The protocol's types live in `packages/cli/src/ui/events/protocol.ts`; the
  extension (another repository) follows the documented protocol, not a package import. No change
  to `packages/contracts`, `packages/plan-schema`, root configuration or the lockfile.

## Constitution Check

- **I (plan, policy, hash-bound approval):** unchanged. The event approval handler returns an
  `ApprovalDecision` exactly like the interactive one; `requireApproval` still checks the plan's
  hash, the typed name and `allowDestroy`. The mode adds no approval path: an agent with a shell can
  already approve with `--approve <hash>`.
- **IV (no secret in prompts, logs, reports):** the password answer is never echoed, the redactor
  learns it, and `showOnce` refuses in event mode (D6). A test sweeps every emitted line.
- **Plain-English errors:** every refusal says what to do next, in the `result` line.
- **Injectable side effects:** the input and output streams and the clock (time-outs) are
  injected; tests drive the protocol in memory.

## Decisions

### D1. Selecting the mode (`program.ts`, `deps.ts`, `context.ts`)

Global options `--ui <terminal|events>` (default `terminal`), `--ui-client <name>` and
`--ui-timeout <minutes>`. With `events`:
- `--ui-client` is required, `^[a-z0-9][a-z0-9-]{0,39}$`;
- `--yes` is refused before any action ("event mode never approves by itself");
- `opscrew mcp` is refused (it owns standard input and output);
- `--approve <hash>` and `--plan-only` keep working (a client may pass a hash a person typed);
- the context is rebuilt by `createEventsContext(base, session)`: `isInteractive: true`,
  `stdout`/`stderr`/`reporter` write `progress` lines, `showOnce` throws (D6), and the services get
  the event `UiPrompts` and approval handler.

Without `--ui events` nothing is constructed differently (FR-9611).

**As built in T9603 (lead, 2026-12-19, from its report):** `enterEventMode` switches the
registered `ctx` in place in `preAction` (every command holds that object; a copy would miss
them), and `eventSessionOf(ctx)` gives the session to `runProgram` and T9604. Refusals before the
session starts (`--ui-client`, `--yes`, `opscrew mcp`) go to standard error as plain text, the
contract's "before the event mode starts" case; so do `--help` and `--version`, which never start
it (T9610 says so). `--approve <hash>` behaves as in a terminal (FR-9611): unchanged, not refused.

### D2. The session (`ui/events/session.ts`)

One `EventSession` per run owns the output stream, the input line reader, the next ask id and the
open ask. `ask(event)` writes the `ask` line and waits for the answer with that id, or the
time-out, or the input closing. Answers are parsed with the zod schemas of `protocol.ts`; a line
that fails, names another id or comes when nothing is open gets an `invalid` line (`id` when
known) and is ignored. One ask is open at a time: `ask` while another is open throws (a bug, never
a client's doing). Time-out and input closed both resolve as a cancel with their own reason.

### D3. Prompts (`ui/events/prompts.ts`)

`eventPrompts(session): UiPrompts`. `select`, `multiselect`, `text`, `confirm`, `password` each
send one `ask` of that kind with the message, choices and defaults; `validate` runs in the CLI on
the answer and a failure sends `invalid` with its message and asks again with the same id. A cancel
returns the cancel symbol, so `isCancel` and every command's existing cancel path apply.

### D4. Approvals (`ui/events/approval.ts`)

`EventApprovalHandler` mirrors `InteractiveApprovalHandler.request`: an `ask` of kind `approval`
with the request's title, its lines (`approvalRequestLines`), `planHash` when the request has one,
and `phrase` when it has `confirmPhrase`. The answer is a string (the typed phrase) or a boolean;
the CLI compares the phrase exactly as the terminal does. `askTypedName` already goes through
`UiPrompts.text`, so typed names elsewhere are `text` asks.

**The approver** is `"<name> via <client>"`, where `<name>` is the terminal's approver name (`git
config user.name`, else the OS user name) and `<client>` the `--ui-client` value: the audit log's
existing approver field, shown beside the plan hash (FR-9606).

**As built in T9601 and T9602 (lead, 2026-12-19, from their report):**
- `EventSession` also exposes `send(line)` (progress and result lines), `client`, `cancelReason`
  (`timeout`, `closed` or `cancelled`), `close()`, the `passwords: "answer" | "decline"` option
  and an injected `setTimer(ms, fn)` (`Clock` has only `now()`). T9603 to T9605 use these and
  don't edit `session.ts`.
- An answer to an id that isn't open gets `invalid` with that id, and nothing is asked again; only
  a refused answer to the open ask repeats that ask. After the input closes, later asks aren't
  written. The time limit restarts each time an ask is sent again.
- A wrong phrase on an approval is a refused decision (`PHRASE_MISMATCH`), as in the terminal, not
  an `invalid` with a repeat: the phrase is the safeguard, and a repeat would let a client guess.
- Approval titles and lines go through the redactor, as the terminal prints them through
  `ctx.stdout`; a line with newlines in it becomes several lines. A multiselect's `required`
  defaults to true and is always sent.
- Until T9605, a declined password ends as a cancel (fails closed); T9605 replaces that with
  D5's `INTERACTIVE_REQUIRED` refusal and adds the redactor step.
- The approver-name lookup is copied from `src/approval.ts`. T9603 exports one helper from
  `approval.ts` and removes the copy (added to T9603's Owns).

### D5. Passwords (`ui/events/prompts.ts`)

`password` sends an `ask` of kind `password` with only the message. The answer:
- is added to `ctx.redactor` before it is returned, so any later output, error or report redacts it;
- is never written back: `invalid` for a password never includes the value.

The client sends no `hello` of its own, so it declines password questions for the whole run with
the flag `--ui-passwords decline`, or one at a time with `{"id":n,"decline":true}`. Either way `password` throws `OpsCrewError("INTERACTIVE_REQUIRED", …)` with the hint naming the same
command without the `--ui` options (`terminalCommand`, from the run's arguments).

**Declining partway (lead, 2026-12-20, from T9605's report):** most commands ask a password
before any change, and T9605 tests each of them. Provision and `dns` (environment values, the
storage key), retarget, the Cloudflare move's finish and `vpn mesh` (the auth key) ask after a
first change, where a cancel in a terminal stops them too and running the command again resumes.
A decline there ends the same way, with nothing more changed and the terminal command in the
hint. Reordering those flows would change five features' specified behaviour for no safety gain.
`INTERACTIVE_REQUIRED` exits 1, as a refusal.

### D6. Secrets shown once

`ctx.showOnce` in event mode throws `INTERACTIVE_REQUIRED` naming the terminal command. Its two
callers, `opscrew vpn grant` and `opscrew wordpress install`, check `ctx.ui === "events"` at their start
and refuse before any change, so a generated password is never made and then lost.

### D7. Output (`ui/events/output.ts`)

`ctx.stdout` and `ctx.stderr` text is split into lines and sent as `progress` with `stream:
"stdout" | "stderr"`, after the redactor; ANSI control codes are stripped. The reporter in event
mode is the `TerminalReporter` with colour off writing through the same functions. Nothing else
writes to `process.stdout` in event mode; the `ui/stop.ts` flush stays (it writes an empty string).

### D8. The end (`bin.ts` / `exit.ts`)

The top-level error handler, in event mode, writes one `result` line (`ok`, `exitCode`,
and for an `OpsCrewError` its `code`, `message` and `hint`, redacted) instead of the terminal's
error text, and the success path writes `{ ok: true, exitCode: 0 }`. The exit codes are the
terminal's (`exit.ts`'s mapping).

**As built in T9604 (lead, 2026-12-19):** `printError` keeps the error for the result in event
mode (commands print it and throw `CliExit`, so `runProgram` never sees it), and `runProgram`
sends the line after the report is written, then closes the session. A `--plan-only` success
carries `plans` (every plan, each with its own approval, as the terminal lists them) and
`approve`, not one `planHash`: a run on a server of the user's own makes two plans. They come from
`printPlanHashes`, retarget's plan hash and the `--plan-only` approval handler (`deps.ts`). No
`text`: the output already went out as `progress` lines.

### D9. The MCP tools (`mcp-server/src/tools/rollback.ts`, `restore.ts`)

Both use `registerDialogTool`, `REQUIRES_USER` and the elicitation approval handler, as
`opscrew_promote` does, and call the same agents functions the CLI commands call (`rollback`, the
snapshot restore). `opscrew_rollback`'s form shows the release it returns to and the database's
treatment; `opscrew_restore`'s form has a text field for the typed app name (`<app>-drill` with
`drill: true`), checked with the CLI's `checkConfirmName`. `opscrew_promote`'s description, which
says rollbacks stay in the terminal, is updated. The troubleshoot and snapshots skills name the
tools; the generated tool lists are regenerated.


**As built in T9607 and T9608 (lead, 2026-12-20, from their report):** the typed name is checked
by `ElicitationApprovalHandler` and `ApprovalGate`, the same exact comparison as the terminal's
handler (the MCP server can't import the CLI's `checkConfirmName`). `opscrew_restore` takes only
`id` or `drill: true`, as the founder's decision names; `--only`, `--allow-other-version`,
`--server`, `--from offsite`, `--keep` and `--remove` stay terminal-only. A drill whose outcome
isn't one the terminal ends with exit 0 (`healthy`, `removed`, `none`) is an error result with
its summary. The approver is `user via <client> (elicitation)`.
## Security model

- **Who can answer:** whoever controls the process's standard input. That is already true of the
  terminal and of `--approve <hash>`; the mode records the client in the approver.
- **What a client can't do:** skip a typed name, approve another plan's hash, turn `allowDestroy`
  on, or get a password echoed back. All checks run in the CLI.
- **Time-outs:** every ask ends; nothing waits forever, and a time-out is a refusal.
- **Secrets:** a typed password goes to the redactor at once; a generated password is never made
  in event mode.

## Order

1. **Wave 1 (US1, US2, US3): the mode.** T9601 protocol and session, T9602 prompts and approvals,
   T9603 context, flags and output, T9604 the result line, T9605 passwords and secrets shown once.
2. **Wave 2 (US1): every command.** T9606, a sweep driving one command of each kind of question
   through the protocol, and the secret sweep over every line.
3. **Wave 3 (US4): the MCP tools.** T9607 `opscrew_rollback`, T9608 `opscrew_restore`, T9609
   skills and generated lists.
4. **Wave 4: the guide and the gate.** T9610 the protocol page, T9611 the gate (the lead's).

One pull request for the feature; no wave touches a shared file.

## Not settled here

- Whether the extension shows `progress` lines in a panel or a log: the extension's choice, within
  the password rules of the guide page.
