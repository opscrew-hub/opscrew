# Quickstart: checking 096

## Automated

- `packages/cli`: the event tests drive commands in memory through the protocol (an input stream
  of answer lines, an output stream collected as lines): one per kind of question, an approval
  with a typed phrase, a destroy with a wrong name, a time-out, a cancel, a malformed line, a
  declined password, and the secret sweep over every line.
- `packages/mcp-server`: `opscrew_rollback` and `opscrew_restore` with a form-capable fake client
  and without forms.
- Every existing CLI and MCP test passes unchanged.

## By hand (no cloud needed)

In a project folder with an OpsCrew plan, run:

```bash
npx opscrew status --ui events --ui-client manual
```

Expect `hello`, `progress` lines and a final `result` with `ok: true`. Then run a command that
asks questions (for example `npx opscrew interview --ui events --ui-client manual`) and answer each
`ask` by typing `{"id":<n>,"value":…}` and Enter. For a command that ends with an approval, check
that the audit log's approver reads `<your name> via manual`.
