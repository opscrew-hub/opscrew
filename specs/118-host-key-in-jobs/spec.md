# Specification: An own server's host key in a job (118)

**Feature:** `118` · **Target release:** 0.2.18 · **Origin:** item 3 of
[#403](https://github.com/opscrew-hub/opscrew/issues/403)

## Goal

A CI job or a script can run any OpsCrew command against servers the user owns. The user passes the
SSH host key fingerprints they checked, and a server that shows another key stops the job. Nothing
is trusted on first contact.

## What exists

- `--host-key SHA256:…` on `design`, `provision`, `env add`, `status`, `drift`, `logs`, `destroy`,
  `dns`, `addon`, `portainer`, `retarget` and `runner`. It must match a key the server presents, and
  it is then pinned.
- A job that restores the encrypted recovery copy (041) has the login and the pinned keys already.

## What is missing

- The other commands that log in to an own server use only a key pinned earlier. In a fresh job they
  stop, with advice that a job can't follow.
- An extra server the user owns can't be named: without a terminal, its first connection always stops.
- A job has to repeat the flag on every command.

## Functional requirements

- **FR-11801 (one value for a job):** `OPSCREW_HOST_KEY` holds the fingerprints for every command that
  connects to a server the user owns. `--host-key` on a command wins over it.
- **FR-11802 (several servers):** both take a comma-separated list. A plain `SHA256:…` is the app's own
  server; `<server>=SHA256:…` names an extra one. A malformed entry, a name given twice or a name
  the plan doesn't have stops before any connection, and the message names the entry.
- **FR-11803 (every command):** a command that needs an own server's pinned key, and finds none on this
  computer, takes the given fingerprint: it reads the server's keys, requires a match, logs in and
  pins the key, with the same checks as `--host-key` today.
- **FR-11804 (a mismatch stops):** when the server presents no key with the given fingerprint, the
  command connects no further, changes nothing, and names the presented and the given fingerprint.
- **FR-11805 (the variable never replaces a pinned key):** when a key is pinned already and the variable
  names another one, the command stops and says that only `--host-key` replaces a pinned key. An
  environment variable can outlive the server it was written for.
- **FR-11806 (nothing on first contact):** with no terminal, no pinned key and no given fingerprint, the
  command stops as today. The message shows the presented fingerprint, says to check it on the server
  itself, and names both ways to pass it.
- **FR-11807 (servers OpsCrew created):** their keys don't come from these values. A fingerprint given for
  one stops with that reason.
- **FR-11808 (the guide):** one section shows a complete job: the login from the recovery copy or from
  `interview --answers`, the variable, and how to read the fingerprint on the server.

## Out of scope

- Writing the fingerprint into a file in the repository.
- Host keys of SFTP hosting accounts, off-server snapshot machines and runner machines: each has its
  own pinned value already.
- SSH host certificates.

## Success criteria

- **SC-11801:** in an empty home folder with a recorded login, a command of each kind (read-only, host plan,
  deploy login) works with the right fingerprint, and stops with a wrong one before it logs in.
- **SC-11802:** a run with an extra own server passes when both keys are given, and names the server whose
  key is missing when only one is.
- **SC-11803:** with a pinned key, a different value in the variable leaves `known_hosts` and
  `.opscrew/server.json` byte-identical.
