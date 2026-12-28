# Implementation plan: Repositories that keep their sensitive files encrypted (116)

## Decisions (lead, 2026-12-27)

- **D1, one recogniser:** one module in `@opscrew/core` says for a path and its content which tool encrypted it, which
  names it has, and which values are plain. `scan`, `detect`, `publish` and `provision` all use it. The check that
  `publish` has for `secrets.sops.json` moves there. It never decrypts.
- **D2, plain values allowed on purpose:** SOPS's `unencrypted_*` settings and dotenvx's `_PLAIN` names are allowed only
  while neither the name nor the value looks like a secret under `scan`'s existing rules.
- **D3, opened files:** paths under `filter=git-crypt` in `.gitattributes` and in git-secret's `mapping.cfg` join the paths
  `policy.ts` keeps from the agents, and the entries of `.dockerignore`. When a `.dockerignore` of the user's own
  lets one through, design stops.
- **D4, SOPS with age only for deploys:** OpsCrew already pins `sops`, and each machine has a key of its own there. dotenvx
  needs the same private key on every machine; it can follow when somebody asks.
- **D5, the runner makes its own key,** never the user's computer. So no private key is ever carried. Removing the
  runner removes the key; the message says to take its public half out of `.sops.yaml` and to change the values.
- **D6, how the values join:** the encrypted file brings the user's values. OpsCrew's own still come as today, through the
  Git host's secrets. A name on both sides stops the deploy instead of one winning unseen.
- **D7, `sops` on the runner** is the pinned version, verified by its SHA-256, from the code that already fetches it.
- **D8, decrypting:** `sops decrypt` to standard output, into the same steps that write `app.env` and the log mask today.
  Never `exec-file`, which can leave a file on disk. A file whose name doesn't end in `.env` gets its type
  given, because SOPS would otherwise read it as binary.

## Shared files

`packages/plan-schema`: one optional field for the encrypted file, in wave 2. No contract and no dependency changes.

## Constitution check

- **I:** the key on the runner is made by a host plan approved by hash. No standing approval is added.
- **IV:** decrypted values go through pipes, are masked in logs, and stay out of prompts, plans, state and the Git host.
- **X:** no new dependency; `sops` is already pinned.
