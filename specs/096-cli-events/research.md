# Research: a structured event mode in the CLI (096)

All findings are from OpsCrew's own code; no outside source was needed.

## R1. Every question already goes through two interfaces

- `UiPrompts` (`packages/cli/src/ui/prompts.ts`): `select`, `multiselect`, `text`, `confirm`,
  `password`, `isCancel`. Commands get it with `promptsOf(ctx)` (`deps.ts`), so a service override
  replaces every prompt.
- `ApprovalHandler`: `InteractiveApprovalHandler` (`approval.ts`) asks a `confirm`, or a `text`
  when the request has `confirmPhrase`; `askTypedName` asks through `UiPrompts.text`.
- `@clack/prompts` is imported only by `ui/prompts.ts` and `approval.ts`.

**Decision:** event-backed implementations of both, swapped in through `CliServices` (plan D1–D4);
no command changes for the questions themselves.

## R2. Output goes through the context

- `ctx.stdout`, `ctx.stderr` (redacted) and `ctx.reporter` (`TerminalReporter`) carry all output;
  the only other writer to `process.stdout` is `ui/stop.ts`'s flush of an empty string.
- `ctx.showOnce` writes unredacted text, used by `opscrew vpn grant` (a device's database
  password) and `opscrew wordpress` (the administrator's password).

**Decision:** in event mode the three channels write `progress` lines; `showOnce` refuses, and
its two callers refuse before any change (plan D6), so no generated secret reaches a client.

## R3. `isInteractive` gates prompting

`ctx.isInteractive` is true only on a TTY without `CI`; commands that would prompt otherwise refuse
or ask for flags. **Decision:** event mode sets it true, since a person answers through the client.

## R4. The approver

`InteractiveApprovalHandler` records `git config user.name`, else the OS user name;
`NonInteractiveApprovalHandler` records `--approve flag` or `--yes flag`. The audit log shows the
approver beside the plan hash. **Decision:** `<name> via <client>` (plan D4).

## R5. MCP dialog tools

`registerDialogTool` (`packages/mcp-server/src/tools/dialog-tool.ts`) gives elicitation forms,
`REQUIRES_USER` and refusal without forms; `opscrew_promote` already says "Rollbacks stay in
`npx opscrew rollback`". The CLI's `rollback` calls `rollback(deps, options)` from
`@opscrew/agents`; restore lives in `agents/src/snapshot`. **Decision:** the two tools call the
same agents functions, with typed names checked by the CLI's `checkConfirmName` logic.
