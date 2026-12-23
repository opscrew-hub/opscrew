# Implementation plan: PuTTY private keys (099)

## Decisions (lead, 2026-12-23)

- **D1, where:** `packages/core/src/ppk.ts` parses and converts (pure functions over text and
  bytes). `packages/core/src/ssh-key-file.ts` exports `withOpenSshKeyFile(keyFile, deps, use)`: it
  calls `use(keyFile)` as is for any other key, and otherwise `use(<converted file>)`.
- **D2, per process:** the wrapper goes around each `ssh`, `scp` or `sftp` run, not around a
  session, so the long-running MCP server never keeps a converted key. The call sites are
  `SshRemoteExec` (`packages/agents/src/shared/remote.ts`), the SFTP connector
  (`packages/connectors/sftp/src/files.ts`), and any other place that passes a user's key with `-i`.
- **D3, owner-only files:** `restrictPrivateKeyPermissions` moves into `@opscrew/core` with 097
  (#497), so this branch is stacked on that one.
- **D4, sweep:** converted files live in `<OpsCrew home>/tmp-keys/`, named by process id and a
  random part. A conversion first removes files there whose process no longer runs. The name also
  holds the computer's name, and another computer's files go only after a day (review of #510).
- **D5, no dependency:** version 3's Argon2 lines are read only to recognise an encrypted file. An
  unencrypted file's MAC needs no key derivation: HMAC-SHA-1 keyed from a fixed string for version
  2, HMAC-SHA-256 with an empty key for version 3.

The format's reference is [PuTTY's manual, appendix C](https://the.earth.li/~sgtatham/putty/latest/htmldoc/AppendixC.html).

## Constitution check

IV: the private key is written to disk only inside the user's own OpsCrew folder, owner-only, for as
long as one process needs it. The key it is made from already lies unencrypted on the same disk.
