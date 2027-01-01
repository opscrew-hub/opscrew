# Specification: Deploy secrets that stay on the app's own server (122)

**Feature:** `122` · **Target release:** 0.2.19 · **Issue:** [#764](https://github.com/opscrew-hub/opscrew/issues/764) ·
**Facts:** [research.md](research.md) · **Goes with:** [123](https://github.com/opscrew-hub/opscrew/issues/765)

## Goal

An app that deploys with a runner on its own server can keep its deploy secrets off the Git host. OpsCrew
writes them to the server, and the pipeline names none.

## What it stops, and what it doesn't

- **Stops:** reading the app's secrets out of the Git host's storage, backups or settings.
- **Doesn't stop:** anyone who can change what the runner runs. Such a job is root on the server in practice, and
  reads the same secrets there. Only 123 stops that, by removing the runner.
- **Doesn't stop:** another app on the same server. Every app there deploys with the login `deploy`, which reads
  the store.
- **Doesn't undo:** a value that was at the Git host before. It has to be rotated.

The plan's approval, design's summary and the guide say all of it in these words or plainer ones.

## Functional requirements

- **FR-12201 (the setting):** `environment.secrets: server` in the plan, set with `opscrew env set <env> --secrets
  server`. It needs `runner: server`, or 123's `runner: none`. Other values keep their meaning.
- **FR-12202 (refused, with the reason):** any other runner or target, extra servers and created copies (their
  deploy key would stay at the host), encrypted data, a build value marked secret, previews, a promoted environment, and a
  repository that has `OPSCREW_RECOVERY_KEY` stored (it opens the committed recovery copy). Each message names the
  way out. A provider token that the host stores for runs of OpsCrew is named in a warning.
- **FR-12203 (the store):** the secrets are in one folder in the app's folder on the server, readable by `deploy`
  alone. A new set replaces the old one whole, never half.
- **FR-12204 (approved by hash):** a host plan step writes them. It shows the names, which are new, changed or
  removed, and a random version id. No value, and nothing computed from a value, is in the plan, a log or the audit log. Values
  travel on standard input.
- **FR-12205 (the deploy):** the job reads the store where it read the host's secrets. A missing, damaged or incomplete
  store stops the deploy before anything changes, and names `opscrew provision`. Rollbacks keep
  working as they do.
- **FR-12206 (nothing else at the host):** the rendered pipeline names no secret but the job's own token, and, on
  Forgejo and Gitea, the optional registry token. Build values that aren't secret stay there, and the summary says
  that they are public in the image anyway.
- **FR-12207 (one place for each writer):** `provision`, `values set` and `unset`, and `rotate` write to the store when the
  plan says `server`, and never to the host. `retarget` and `cloudflare move` write a new server's store, or this one,
  the same way ([#774](https://github.com/opscrew-hub/opscrew/issues/774), "Moves" in [plan.md](plan.md)), and refuse a move
  to a target without a store.
- **FR-12208 (agent tokens):** a command takes the server agent's or the game agent's address and token at a
  hidden prompt or on standard input, writes them to the store, and keeps them for the recovery copy.
- **FR-12209 (two computers):** a command that would write values older than the store's stops, as it does today by the
  host's dates.
- **FR-12210 (moving over):** the host's secrets stay until a deploy has worked from the store. The next `provision` then
  deletes them after an approval that lists their names, and says which values to rotate. Moving back stores them
  at the host again first.
- **FR-12211 (where a secret is):** `status` and `values list` say "on your server". `verify` warns while the host still
  has a secret that the store replaced. `drift` reports a store that is missing, readable by others, or another version
  than this computer wrote. None of them reads a value.
- **FR-12212 (a lost server):** the recovery copy rebuilds the store on a new server, with the values that always come
  from the user's environment (provider tokens, a provider bucket's key) asked for as today.
- **FR-12213 (removal):** `destroy` removes the store with the app's folder.

## Out of scope

- Protection against the runner itself (123), and a key service or encryption of the store: its key would be beside it.
- The scheduled check's read-only key and the server's address in it, which stay at the host when the check is on.

## Success criteria

- **SC-12201:** for every host with a server runner, the rendered pipeline of such a plan has no secret reference beyond
  FR-12206's.
- **SC-12202:** after a move, a fake Git host holds none of the values, and a deploy, a values change, a
  rotation and a rollback all work.
- **SC-12203:** no output, plan, approval or audit entry of these commands holds a value.
- **SC-12204:** a plan without the setting renders byte for byte what it renders today.
