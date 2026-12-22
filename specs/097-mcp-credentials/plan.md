# Implementation Plan: 097 Provider tokens a running MCP server can load

**Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) · **Issue:** #493

## Summary

One per-user `credentials.env` (owner-only) holds OpsCrew's tokens. A small `core` module reads
it with the environment first, on every use, and registers each secret value with the redactor. The CLI
gets `opscrew credentials set|remove|list`. The MCP server and the CLI build their token
environment through the same lookup, so a token stored while the server runs works at the next
tool call.

## Constitution check

- **I (plans and approvals):** no infrastructure path changes. Storing a token on the user's own
  computer is not an infrastructure change; no approval or hash changes.
- **IV (secrets):** values go only into `credentials.env`. Secret ones are registered with the redactor
  before any use, never returned by a tool, never in arguments, logs, audit entries, reports or
  generated files. No MCP tool can write the file or take a token. Tested over every new path
  (SC-9702).
- **Injected side effects:** the reader takes the file system, the environment and the platform
  as parameters, as `paths.ts` does.

## Decisions

- **D1. Lookup:** `tokenEnv(env, store)` returns the environment overlaid onto the file's
  values: environment wins. Called where the MCP server and the CLI read tokens today, at each use.
  The MCP server must not cache it at start.
- **D2. Location:** `credentialsFile(paths)` in `core/paths.ts`: `<per-user folder>/credentials.env`.
- **D3. Allow-list (lead, 2026-12-21):** the store takes the allowed names from its caller
  (`io.allowed`). The CLI and the MCP server pass `CREDENTIAL_VARIABLES`
  (`packages/cli/src/mcp-clients/entry.ts`, read from the provider registry) minus the settings
  `OPSCREW_HOME` and `OPSCREW_APP_ENV_FILE`. `core` keeps no copy of the list: it can't read the
  registry, and a copy would make every new provider edit `core`, against ADR 0041.
- **D4. Permissions:** owner-only on write; refuse to read a file others can read (R3). The
  Windows ACL helper moves to `core` (or `core` gets its own small one) so `core` doesn't import
  `agents`.
- **D5. Redaction:** secret values (`isSecretEnvName`) registered with the context's redactor on read, labelled with their
  name, as `registerEnvSecrets` does for the environment.
- **D6. Errors:** the missing-token errors the MCP tools and CLI already raise gain the
  `npx opscrew credentials set <NAME>` hint (one shared helper).

## Open questions

- **Q1.** Where the Windows ACL helper should live once `core` needs it: move
  `restrictPrivateKeyPermissions` to `core` and re-export it from `agents`, or a second, smaller
  helper in `core`. Preference: the move, one implementation.

## Order

- **Wave 1 (core):** T9701 token-name list; T9702 the store (read, write, permissions, redaction).
- **Wave 2 (users):** T9703 CLI `credentials` commands; T9704 MCP server and CLI lookups and the
  missing-token hint; T9705 the guide.
- One pull request for the feature (AGENTS.md).
