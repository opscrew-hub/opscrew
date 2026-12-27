# Implementation plan: An own server's host key in a job (118)

## Decisions (lead, 2026-12-27)

- **D1, one parser:** `packages/agents/src/shared` gets one function that reads `--host-key` and
  `OPSCREW_HOST_KEY` into a map from server name to fingerprint, each with its origin (`flag` or
  `variable`). The CLI's own check of the flag uses it, so both forms fail with the same words.
- **D2, one string:** the flag stays a single string holding a comma-separated list. A fingerprint has no
  comma, and no command's types change.
- **D3, one seam:** `connectPinnedLogin` stays the only place that trusts a new key. `connectOwnServer`
  and `connectExtraServer` look their server up in the map. `serverRemote` and `appServerShell`,
  which use a pinned key, first go through it when the server is the user's own and has no pinned key.
  No second place scans and compares keys.
- **D4, the variable is weaker than the flag:** the flag is typed for one command and may replace a pinned
  key, as today. The variable may only fill in a missing one.
- **D5, no new file:** a fingerprint isn't a secret, but recording it in the repository would let anyone
  who can push choose the server a job trusts.

## Constitution check

No approval, plan hash or secret handling changes. The fingerprint is public data. The rule that a host
key is confirmed by the user before anything trusts it holds: the user passes the fingerprint they read
on the server, and a mismatch stops. No address goes into the audit log or a message that is audited.
