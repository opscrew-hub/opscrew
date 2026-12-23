# Feature Specification: 097 Provider tokens a running MCP server can load

**Feature Branch**: `claude/493-credentials-file`
**Created**: 2026-12-21
**Status**: Draft
**Input**: Issue [#493](https://github.com/opscrew-hub/opscrew/issues/493). Founder, 2026-12-21: next after 096, ships in 0.2.18.

## Why

OpsCrew's MCP server reads provider tokens (`CLOUDFLARE_API_TOKEN`, `HCLOUD_TOKEN`, …) only from
the environment its AI app started it with. A token the user adds afterwards never reaches it,
so the user has to quit and restart the AI app. In a live Codex run on 2026-12-21 the agent fell
back to the terminal for the whole deployment instead. The server's rules forbid the only other
ways (a token as a tool input, or pasted into the chat), and they stay forbidden.

## User Scenarios & Testing

### User Story 1: add a token without restarting the AI app (P1)

A user deploying from Codex, Claude Code or another MCP client hits "CLOUDFLARE_API_TOKEN is not
set". They run `npx opscrew credentials set CLOUDFLARE_API_TOKEN` in their own terminal, paste the
token at a hidden prompt, and ask the AI app to try again. The next tool call works, with no
restart.

**Independent test:** a running MCP server whose environment lacks a token; the token is written
to the credentials file; the next tool call that needs it succeeds, and no tool result, log or
audit entry contains the value.

**Acceptance scenarios:**
1. **Given** a running MCP server without `CLOUDFLARE_API_TOKEN`, **when** the user sets it with
   `opscrew credentials set` and the AI app calls the tool again, **then** the tool uses it.
2. **Given** a token in both the environment and the file, **when** a tool runs, **then** the
   environment's value is used.
3. **Given** a tool needs a token neither source has, **then** its error names the variable and
   the exact `npx opscrew credentials set <NAME>` command to run in a terminal, and says to call
   the tool again.

### User Story 2: see and remove stored tokens (P2)

`npx opscrew credentials list` shows each token name OpsCrew can use and where it comes from
(environment, file, or missing), never a value. `npx opscrew credentials remove <NAME>` deletes one
from the file.

### User Story 3: the CLI reads the same file (P2)

The CLI falls back to the same file, so a token stored once works in the terminal and in every AI
app on that computer.

### Edge cases

- A name that isn't one of OpsCrew's token names: `set` refuses it, naming the accepted list's
  command (`opscrew credentials list`); a line with such a name in the file is ignored, with a
  warning naming its line number only.
- A file other users can read: OpsCrew refuses to read it and says how to fix the permissions
  (POSIX mode 0600; on Windows, the owner-only ACL OpsCrew gives private keys).
- An empty value, or a value with a line break: `set` refuses it.
- `set` from a pipe (`… | npx opscrew credentials set NAME`) reads one line from stdin; with
  neither a TTY nor a pipe it refuses.
- `OPSCREW_HOME` set: the file lives there.
- The file changes while the MCP server runs: the next tool call reads the new value; a removed
  token is gone at the next call.

## Requirements

- **FR-9701**: OpsCrew keeps provider tokens the user stores in one per-user file,
  `credentials.env` in OpsCrew's per-user folder (`OPSCREW_HOME`, else `<home>/.opscrew`), never
  inside a repository.
- **FR-9702**: The file accepts only OpsCrew's token names, the same list the MCP server is
  forwarded by its AI apps (the plugin's `env_vars`). Other lines are ignored with a warning that
  names the line number, never the line.
- **FR-9703**: The file is owner-only: mode 0600 on POSIX, an owner-only ACL on Windows. OpsCrew
  writes it that way and refuses to read one that others can read, with a fix hint.
- **FR-9704**: Every tool call and CLI command that reads a token reads the environment first,
  then the file, each time it needs the token. The environment always wins.
- **FR-9705**: Every secret value read from the file (a name the environment's redaction treats as
  secret) is registered with the redactor before use, so a value is masked the same way whether it
  comes from the file or the environment; plain settings such as an SFTP user stay readable. No
  secret value appears in any tool result, CLI output, log, audit entry, report or error.
- **FR-9706**: `opscrew credentials set <NAME>` stores a value from a hidden prompt (a TTY) or one
  line of stdin (a pipe), never from an argument. `remove <NAME>` deletes it. `list` shows names
  and sources only. Each write is atomic (a temp file in the same folder, then a rename).
- **FR-9707**: No MCP tool writes the file, takes a token, or takes the file's path. The MCP
  server's instructions say tokens come from the environment or from
  `npx opscrew credentials set` in the user's terminal.
- **FR-9708**: A tool that needs a missing token names the variable and the
  `npx opscrew credentials set <NAME>` command, and says to call the tool again.
- **FR-9709**: The repository's `.env` and `OPSCREW_APP_ENV_FILE` are never read for tokens.
- **FR-9710**: The user guide documents the file, the three commands, the precedence, and the
  MCP restart-free flow (the AI-app plugin pages and `mcp-clients.md`).

## Success Criteria

- **SC-9701**: A token stored with `opscrew credentials set` is used by an already-running MCP
  server on its next tool call, with no restart (tested end to end against the server in-process).
- **SC-9702**: Synthetic token values never appear in any captured output, tool result, audit
  entry or written file other than `credentials.env` (tested over every new path).
- **SC-9703**: Every refusal (unknown name, readable-by-others file, empty value, no TTY and no
  pipe) says what to do next.

## Assumptions

- An OS keychain store could come later; it's out of scope.
- The token list is the existing one the plugin forwards; this feature adds no new token names.
