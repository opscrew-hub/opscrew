# Tasks: 096 A structured event mode in the CLI for GUI clients

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>"), [data-model.md](data-model.md),
[contracts/events-protocol.md](contracts/events-protocol.md), [quickstart.md](quickstart.md).
**Issue:** #440.

**Numbering:** T9601-T9699. `[P]` marks a task that can run beside the others of its wave. `[USn]`
is the spec's user story n.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **In memory.** The protocol is driven through injected streams (a `PassThrough` for input, a
  collected writer for output) and a fake clock for time-outs; no test spawns a process, opens a
  TTY or reaches a network.
- **No secret-shaped literal.** Passwords and tokens in tests come from `fakeSecret(kind)`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, `packages/contracts`,
  `packages/plan-schema`, a `package.json`'s dependencies or the lockfile.
- **Unchanged without the flag (FR-9611, SC-9604).** Every existing CLI and MCP test passes
  unchanged, and no existing snapshot changes.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- FR-9601 (flag): T9603. FR-9602 (stream): T9601, T9603, T9604. FR-9603 (questions): T9602.
- FR-9604 (checks in the CLI): T9602, T9606. FR-9605 (nothing granted): T9601, T9603, T9606.
- FR-9606 (approver): T9602. FR-9607 (passwords): T9605, T9606. FR-9608 (shown once): T9605.
- FR-9609 (output): T9603. FR-9610 (the end): T9604. FR-9611 (unchanged): every task.
- FR-9612, FR-9613 (MCP tools): T9607, T9608, T9609. FR-9614 (guide): T9610.
- SC-9601: T9606. SC-9602: T9606. SC-9603: T9601, T9606. SC-9604: every task. SC-9605: T9607,
  T9608.

## Wave 1: the mode

- [x] T9601 [US1] [US2] The protocol and the session in `packages/cli/src/ui/events/`
  - **Owns:** `ui/events/protocol.ts`, `ui/events/session.ts`, their tests.
  - **Reads:** D2; contracts/events-protocol.md; data-model.md.
  - **Accept:**
    - zod schemas for every `EventLine` and `AnswerLine` of the contract; `AnswerLine` strict,
      `id` a positive integer;
    - `EventSession` writes `hello` first (`protocol: 1`, the version, the client), numbers asks
      from 1, keeps one ask open (a second `ask` while one is open throws);
    - an answer for the open id resolves it; a malformed line, an unknown id, a second answer and
      a line when nothing is open each get `invalid` (with `id` when known) and resolve nothing;
    - the time-out (fake clock) and the input closing resolve the open ask as a cancel, each with
      its own reason; after the input closes, every later ask resolves as a cancel at once;
    - every line written is one JSON object followed by `\n`, with no raw newline inside.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events`.
  - **Effort:** high.

- [x] T9602 [US1] Prompts and approvals over the session in `packages/cli/src/ui/events/`
  - **Owns:** `ui/events/prompts.ts`, `ui/events/approval.ts`, their tests.
  - **Reads:** D3, D4; R1, R4; `ui/prompts.ts`, `approval.ts` (`InteractiveApprovalHandler`,
    `askTypedName`, `approvalRequestLines`).
  - **Depends:** T9601.
  - **Accept:**
    - `eventPrompts(session)` implements `UiPrompts`: each method sends one `ask` of its kind with
      the contract's fields; a `value` of the wrong type for the kind is `invalid` and asked again;
      `validate` runs on the answer, a failure sends `invalid` with its message and the same id;
      a cancel returns a symbol `isCancel` recognises;
    - `EventApprovalHandler` sends `kind: "approval"` with the title, `approvalRequestLines`,
      `planHash` and `phrase` when present; a phrase answer is compared exactly as the terminal
      compares it (trimmed, equal), a mismatch is a refused decision with the typed text, as the
      terminal's; a boolean answer approves or declines; a cancel is `CANCELLED_BY_USER`;
    - the approver is `<name> via <client>`, `<name>` found as the interactive handler finds it
      (injected runner and OS user name in tests);
    - one test per kind and one per approval outcome (approved, declined, wrong phrase, cancel).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events`.
  - **Effort:** high.

- [x] T9603 [US1] [US2] The flags, the context and the output in `packages/cli/src/`
  - **Owns:** `program.ts` (the `--ui`, `--ui-client`, `--ui-timeout`, `--ui-passwords` global
    options and their refusals), `context.ts` (`ui?: "terminal" | "events"` on `CliContext`),
    `deps.ts` (the event services), `ui/events/context.ts`, `ui/events/output.ts`, their tests;
    `approval.ts` (export the approver-name helper) and `ui/events/approval.ts` (use it instead of
    its copy; lead, 2026-12-19).
  - **Reads:** D1, D7; R2, R3.
  - **Depends:** T9602.
  - **Accept:**
    - without `--ui events` the context, prompts, approval handler and reporter are exactly
      today's (a test compares them);
    - `--ui events` needs `--ui-client` matching `^[a-z0-9][a-z0-9-]{0,39}$`; `--ui-timeout`
      takes 1 to 120 (default 15); each bad value is refused before any action, in plain English;
    - `--ui events` with `--yes` is refused, and `opscrew mcp` with it is refused, before anything
      runs; `--approve <hash>` and `--plan-only` are accepted;
    - in event mode `isInteractive` is true, `promptsOf(ctx)` is the event prompts, the approval
      handler is the event one, and `ctx.stdout`, `ctx.stderr` and the reporter write `progress`
      lines (split on newlines, redacted, ANSI codes stripped, `stream` set);
    - nothing else is written to standard output in event mode (a test runs `opscrew status`
      through the protocol and parses every line).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events src/program src/deps`.
  - **Effort:** xhigh.

- [x] T9604 [US1] The `result` line in `packages/cli/src/bin.ts` and `exit.ts`
  - **Owns:** `bin.ts`, `exit.ts` (event-mode result only), `ui/events/result.ts`, their tests.
  - **Reads:** D8.
  - **Depends:** T9603.
  - **Accept:**
    - every run in event mode that ends by itself ends with exactly one `result` line and nothing
      after it (a process the client stops with a signal may end without one): success
      `{ ok: true, exitCode: 0 }` (with `plans` and, when the terminal prints one, `approve` under
      `--plan-only`), and for a failure `ok:
      false`, the terminal's exit code for that error, `code`, `message` and `hint`, redacted;
    - an unexpected (non-OpsCrew) error is a `result` with `code: "INTERNAL"` and no stack;
    - the terminal's error output is unchanged without the flag.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events src/exit src/bin`.
  - **Effort:** high.

- [x] T9605 [US3] Passwords and secrets shown once
  - **Owns:** `ui/events/prompts.ts` (the `password` method), `ui/events/context.ts`
    (`showOnce`), the event-mode refusal at the start of `commands/vpn.ts`'s `grant` and of
    `commands/wordpress.ts`, the event-mode refusal of the standard-input readers (`values set`
    reading stdin in `commands/values.ts`, `--basic-auth-stdin` in `commands/env.ts`,
    `commands/bug-report.ts`'s input), `INTERACTIVE_REQUIRED` in `packages/core/src/errors.ts`'s
    `ERROR_CODES` (lead, 2026-12-19: additive), their tests.
  - **Reads:** D5, D6; R2.
  - **Depends:** T9603.
  - **Accept:**
    - `password` sends `kind: "password"` with the message only; its answer is added to
      `ctx.redactor` before it is returned, and never appears in any later line (a test prints it
      through `ctx.stdout` and through an error and finds only the redaction);
    - `{"id":n,"decline":true}`, or `--ui-passwords decline`, makes `password` throw
      `INTERACTIVE_REQUIRED` whose hint names the same command without the event flags;
    - each command that asks a password before any change: one test per command that calls
      `prompts.password` there (found by search), declining at once and checking nothing was
      written or called; the commands that ask partway (plan.md D5) stop there as a terminal
      cancel does;
    - `opscrew vpn grant` and `opscrew wordpress` in event mode refuse before any change with
      `INTERACTIVE_REQUIRED` naming the terminal command; `ctx.showOnce` in event mode throws
    `INTERACTIVE_REQUIRED` (T9603 left it as `INVALID_INPUT` until the code exists);
    - the commands that read standard input themselves refuse in event mode before reading it or
      changing anything, with `INTERACTIVE_REQUIRED` naming the terminal command (standard input
      carries the protocol's answers there).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events src/commands/vpn src/commands/wordpress`.
  - **Effort:** high.

## Wave 2: every command

- [x] T9606 [US1] [US2] [US3] The sweep in `packages/cli/src/ui/events/commands.test.ts`
  - **Owns:** `ui/events/commands.test.ts`.
  - **Reads:** spec's acceptance scenarios; the existing command tests' fixtures.
  - **Depends:** T9601-T9605.
  - **Accept:**
    - drives real commands through the protocol with the existing fakes: one with a `select`, one
      with a `multiselect`, one with a `text` with `validate` (a refused answer, then a good one),
      one approval with a plan hash, one destroy whose typed name is wrong (nothing destroyed)
      and right, one with a password;
    - a time-out and a cancel each change nothing and end with a `result` naming the cause;
    - **the secret sweep:** in every run of this file, no `fakeSecret` value used (a typed
      password, a token in the environment, a generated password) appears in any line written,
      the audit log or a `--report` file;
    - the audit log of the approved runs names `<name> via <client>` beside the plan hash.
  - **Verify:** `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/ui/events`.
  - **Effort:** xhigh.

## Wave 3: the MCP tools (US4)

- [x] T9607 [P] [US4] `opscrew_rollback` in `packages/mcp-server/src/tools/rollback.ts`
  - **Owns:** `tools/rollback.ts`, its test, its registration in the tools index, and in
    `tools/environments.ts` only `opscrew_promote`'s description sentence about rollbacks.
  - **Reads:** D9; R5; `tools/dialog-tool.ts`, `tools/environments.ts` (`opscrew_promote`),
    `packages/cli/src/commands/rollback.ts`.
  - **Accept:**
    - a dialog tool (`registerDialogTool`, `REQUIRES_USER`) that resolves the release it returns
      to and the database's treatment as the CLI's rollback shows them, puts them in the form, and
      calls the agents' `rollback` only after the user accepts;
    - refused, changing nothing, when the client can't show forms, when the user declines or
      cancels, and when the app has no earlier release;
    - the inputs that are the user's choice in the CLI (`allowOldSecrets` and the like) are taken
      only as the CLI takes them, and named in the tool's description as the user's to give;
    - the approver is recorded as other dialog tools record it.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/mcp-server`, then `pnpm --filter @opscrew/mcp-server exec vitest run --maxWorkers=2 src/tools/rollback`.
  - **Effort:** high.

- [x] T9608 [P] [US4] `opscrew_restore` in `packages/mcp-server/src/tools/restore.ts`
  - **Owns:** `tools/restore.ts`, its test, its registration in the tools index.
  - **Reads:** D9; R5; `packages/cli/src/commands/restore.ts`, `agents/src/snapshot`.
  - **Accept:**
    - input: a snapshot id, or `drill: true`; the dialog shows what is restored and asks the app's
      name typed (`<app>-drill` for the drill), checked exactly as the CLI checks it;
    - a wrong name, a decline, a cancel, or a client without forms changes nothing;
    - calls the same agents functions as `opscrew restore` with the same options.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/mcp-server`, then `pnpm --filter @opscrew/mcp-server exec vitest run --maxWorkers=2 src/tools/restore`.
  - **Effort:** high.

- [x] T9609 [US4] The skills and the generated lists
  - **Owns:** `plugin/skills/opscrew-troubleshoot/SKILL.md`, `plugin/skills/opscrew-snapshots/SKILL.md`,
    the MCP server's instructions text, and the files the tool-list generator writes; also (lead,
    2026-12-20, from T9607/T9608's report) the descriptions of `opscrew_status`
    (`tools/status.ts`) and `opscrew_snapshots` (`tools/snapshots.ts`, and `snapshots.test.ts`'s
    `npx opscrew restore <id>` assertion), which still say rollbacks and restores stay in the
    terminal, `plugin/skills/opscrew-deploy/SKILL.md` and its references, and
    `plugin/mcpb/manifest.json`'s snapshots prompt.
  - **Depends:** T9607, T9608.
  - **Accept:** the troubleshoot skill offers `opscrew_rollback` and the snapshots skill
    `opscrew_restore` instead of the terminal where a dialog is available, the terminal command
    staying the fallback; the server instructions' terminal-only list no longer names rollback
    and restore; generated lists are regenerated, not hand-edited. (As built: no generator writes
    tool names; the list is what `server.ts` registers, pinned by `tool-list-size.test.ts`.)
  - **Verify:** `pnpm --filter @opscrew/mcp-server exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

## Wave 4: the guide and the gate

- [x] T9610 The protocol page in `docs/guide/cli-events.md`
  - **Owns:** `docs/guide/cli-events.md`, its link in the guide's index, and `docs/guide/snapshots.md`'s line on restores staying in the terminal (lead, 2026-12-20).
  - **Reads:** contracts/events-protocol.md.
  - **Accept:** a client author can write a client from the page alone: the flags, each line with
    an example, the password rules a client must follow, time-outs, refusals, and the approver.
  - **Verify:** the docs check, if one exists for the guide.
  - **Effort:** medium.

- [x] T9611 (lead) The gate
  - **Accept:** the full check passes on the pull request's head; the review's findings are all
    fixed; `CHANGELOG.md`'s upcoming section names the mode and the two tools; the extension's
    session is told when it merges.
  - **Effort:** medium.

## Order

- **Wave 1:** T9601, then T9602, then T9603, then T9604 and T9605.
- **Wave 2:** T9606 after wave 1.
- **Wave 3:** T9607 and T9608 any time (they don't touch the CLI), then T9609.
- **Wave 4:** T9610 any time after the contract is final; T9611 last.
- **One pull request** for the feature; no wave edits a shared file.
- **MVP:** wave 1 and T9606 (user stories 1 to 3).
