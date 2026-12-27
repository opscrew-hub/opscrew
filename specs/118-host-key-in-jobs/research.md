# Research: An own server's host key in a job (118)

Read in the code of `main` at `dcd800607`, 2026-12-27.

- **R1, the check that exists is the right one.** `connectPinnedLogin`
  (`packages/agents/src/shared/own-server.ts`) scans the server's keys, requires one whose SHA-256
  fingerprint equals the given one, writes that whole key to `known_hosts`, and logs in with only that
  file. An intercepted connection can't present the same key, so the scan itself needs no trust.
- **R2, a flag that differs from the pinned key replaces it,** with a warning. That is meant for a
  reinstalled server.
- **R3, extra servers have no way in.** `connectExtraServer` passes no fingerprint on, so with no
  terminal a first connection always stops.
- **R4, the other commands read `known_hosts` directly.** `serverRemote` and `appServerShell`
  (`packages/agents/src/shared/server-address.ts`) open SSH with the project's file. Without an entry,
  ssh itself refuses, or `pinPrivateName` stops and advises using the first computer.
- **R5, jobs with the recovery copy are complete.** 041 restores `known_hosts` and
  `.opscrew/server.json` (its research, R7). This feature is for jobs without that copy, and for a
  copy made before a server was added.
- **R6, the deploy login needs more than a host key.** Commands that log in with the project's deploy key
  still need that key, which only the recovery copy or the first computer has. They keep saying so
  before any connection.
