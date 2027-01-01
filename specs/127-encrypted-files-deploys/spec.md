# Specification: More kinds of encrypted repository files in deploys (127)

**Feature:** `127` · **Target release:** 0.2.19 · **Issue:**
[#769](https://github.com/opscrew-hub/opscrew/issues/769), the open part of 116 · **Facts:** [research.md](research.md)

## Goal

A user keeps the app's settings and key files encrypted in the repository with the tool they already use. Their own
runner decrypts them in each deploy. Today that works only for one dotenv file encrypted with SOPS and age; every
other kind is refused with the next step.

## What stays from 116

The Git host never gets a key or a decrypted value. A hosted runner never decrypts. The repository is private. A
missing key, damaged file or plain value stops the deploy before anything changes; nothing falls back to plain text.
OpsCrew's own values still come from where they come from today.

## What is new about keys

With SOPS, age and git-secret the runner makes its own key, as in 116, and the private half never leaves it. dotenvx
and a git-crypt key file don't allow that: everyone who reads the file holds the same key. For those two the user
gives OpsCrew the key once, and OpsCrew writes it to their own runner by a host plan they approve. It goes over SSH on
standard input; the plan, its hash, the audit log and OpsCrew's folder never hold it. The Git host still never gets it.
`design`, the approval and the guide say this difference plainly.

## Functional requirements

### Wave 1: the values of the app, from any of the five tools

- **FR-12701 (the same setting):** `environment.encryptedEnvFile` also takes a dotenv file encrypted with dotenvx,
  git-crypt, git-secret (`<file>.secret`) or age alone. OpsCrew tells the tool from the file's content. Every refusal
  of 116 stays: a public repository, a hosted or local runner, previews, a mail server, the user's own Swarm.
- **FR-12702 (nothing in a file runs):** a value is data. dotenvx's own program runs `$(command)` inside values and
  expands `$NAME`; OpsCrew never does. A decrypted dotenvx value that dotenvx would run or expand stops the deploy and
  names the variable. Writing it in single quotes, which dotenvx takes as it is, is the way on.
- **FR-12703 (the runner's key):** for age and git-secret, a host plan makes the key on the runner and OpsCrew prints its
  public half and the command that adds it. For dotenvx and git-crypt, `provision` takes the key from the variable the
  tool itself uses (`DOTENV_PRIVATE_KEY…`), a key file the user names, or a hidden prompt. It checks that the key opens
  the committed file before it asks for approval. A second `provision` with the same key changes nothing.
- **FR-12704 (the deploy and the rollback):** they work as in 116: through pipes, with the log masks, the check for names
  on both sides, and the file of the commit that a rollback goes back to.
- **FR-12705 (whole files):** a file that is encrypted as a whole has no readable names. `provision` and `values` can't
  tell which variables it has, so they say that they don't know them, and the deploy's check for names on both sides
  decides. They never guess.
- **FR-12706 (removing):** taking the setting or the runner away removes the key there, and says which key to take out
  of the repository and that the values the runner could read need replacing. With a shared key it says that replacing
  the key means encrypting the files again.

### Wave 2: files that aren't dotenv

- **FR-12707 (the setting):** the plan lists encrypted files for the app, each with its path in the repository and its
  path in the container: SOPS YAML, JSON, INI and binary files, and any file of git-crypt, git-secret and age.
- **FR-12708 (where they are):** the app's container reads the file at that path, read-only. On the server it is in a
  folder only the deploy login can enter. It isn't in the image, in a Compose file, in `docker inspect` or in a log.
  Every server and every worker that runs the app's image gets it. The guide says that the plain file is on the
  server's disk, as the app's values are today.
- **FR-12709 (versions):** a deploy replaces all files together with the app's version; a failed deploy and a rollback
  bring back those of the version they go back to. A changed file alone also restarts the app.

### Wave 3: values the image's build needs

- **FR-12710 (build secrets):** a variable that the plan marks as a build secret may come from the encrypted file when
  the image is built on the user's own runner (`environment.build: runner`). It reaches the build as a BuildKit secret, so
  it isn't in a layer, the history, the cache or the provenance. A build on a hosted runner is refused with the reason.
- **FR-12711 (a changed value counts):** a changed encrypted file builds again instead of using the cached step, without
  putting anything that is derived from a value into the image or its history.
- **FR-12712 (said plainly):** a build variable that ends up in the browser's files (`NEXT_PUBLIC_…`, `VITE_…`) is no secret.
  A plan that marks such a name as a build secret is refused as today.

## Out of scope

- Keys in a cloud's key service (the issue).
- Encrypted files on a target without a runner of the user's own.
- git-crypt with GPG users: the runner takes the repository's key file instead, which opens the same files.

## Success criteria

- **SC-12701:** for each of the five tools, a file made by the real tool gives the app the same values in a deploy and a
  rollback. No job log and no Git host secret holds one of them.
- **SC-12702:** a dotenvx value with `$(touch x)` or `$HOME` runs and expands nothing, and stops the deploy.
- **SC-12703:** a wrong key, a cut-off file, a plain file in the encrypted one's place, and a changed byte each stop the
  deploy before the server changes.
- **SC-12704:** an app reads a decrypted JSON file at its path as its own user, also after a restart and a rollback.
- **SC-12705:** a build secret from the encrypted file is in no layer, history entry or provenance, and a changed one
  reaches the next image.
- **SC-12706:** a plan without these settings renders exactly what it did before.
