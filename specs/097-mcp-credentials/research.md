# Research: 097 Provider tokens a running MCP server can load

Sources: OpsCrew's own code (paths cited), and the live Codex run reported on #493.

## R1. How tokens reach the MCP server today

- `packages/mcp-server/src/stdio.ts` starts the server with `options.env ?? process.env`, and
  `deps.ts` registers that environment's secrets with the redactor once, at start.
- AI apps pass the server only the variables they're told to: Codex its plugin's `env_vars`
  (`plugin/.codex-plugin/plugin.json`, 57 names, generated with the provider lists), the others
  through their MCP entry (`docs/guide/mcp-clients.md`).
- Confirmed live (2026-12-21): editing the checkout's `.env` doesn't reach the running server;
  `OPSCREW_APP_ENV_FILE` supplies the app's own settings only.

**Decision:** keep the environment first, and add one file read on each use as the fallback.

## R2. Where the file lives

- `packages/core/src/paths.ts` resolves OpsCrew's per-user folder: `OPSCREW_HOME`, else
  `<homedir>/.opscrew`. OpsCrew already keeps user-level data there.

**Decision:** `credentials.env` in that folder. Outside every repository by construction.

## R3. Owner-only permissions

- `packages/agents/src/shared/key-permissions.ts` (`restrictPrivateKeyPermissions`) already gives
  a private key an owner-only ACL on Windows (`icacls`, owner and SYSTEM only), where
  `chmod(0o600)` leaves inherited entries.

**Decision:** reuse it for the credentials file on Windows; `0600` on POSIX. Checking on read: POSIX
mode bits for group and others; on Windows, the same ACL inspection the helper uses, or refuse
when it can't be read. The plan's Q1 settles where the shared helper lives, since `core` can't
import `agents`.

## R4. Which names are allowed

- `isSecretEnvName` (`packages/core/src/env.ts`) recognises secret-looking names, too broad for an
  allow-list.
- The plugin's `env_vars` is the exact list of tokens OpsCrew reads.

**Decision:** one exported list of token names, from the same source `pnpm gen:providers` writes
the plugin's `env_vars` from, used by the file reader, `set`, and the generator. T9701 finds that
source, or makes one if the list is only written into the manifest.

## R5. File format

**Decision:** dotenv lines, `NAME=value`, one per token, no quoting or expansion; `#` comments and
blank lines kept on rewrite. The CLI's `parseDotenv` (`packages/cli/src/commands/values.ts`
imports it) is the reader if it's in `core`; values with line breaks are refused.
