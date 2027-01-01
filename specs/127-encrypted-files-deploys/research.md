# Research for 127: deploys that decrypt more kinds of encrypted files

Date: 2027-01-01. All sources were read on this date. Official sources only. No tool was installed or run: every statement about behaviour comes from docs or from reading source code. "Read in code" means not documented and not tested. "Inference" is my own reasoning. Feature 116's research (`specs/116-encrypted-repo-files/research.md`) is not repeated here.

Short names (URL prefixes):

- DX = https://github.com/dotenvx/dotenvx/blob/v2.38.2 (v2.38.2, released 2026-10-20)
- PRIM = https://registry.npmjs.org/@dotenvx/primitives/-/primitives-3.3.1.tgz (3.3.1, the version DX locks; only a minified bundle; the GitHub repository it names could not be downloaded)
- GC = https://github.com/AGWA/git-crypt/blob/0.8.0 (0.8.0, released 2025-09)
- GS = https://github.com/sobolevn/git-secret/blob/v0.5.0 (v0.5.0, released 2022-06-05)
- SOPS = https://github.com/getsops/sops/blob/v3.13.3 (v3.13.3, released 2026-07-23)
- DOCS = https://github.com/docker/docs/blob/main/content (main branch)
- BK = https://github.com/moby/buildkit/blob/v0.35.2 (v0.35.2)
- DC = https://github.com/docker/compose/blob/v5.8.1 (v5.8.1)

## 1. Comparison

| | SOPS + age | dotenvx | git-crypt | git-secret |
|---|---|---|---|---|
| Version, licence | 3.13.3, MPL-2.0; age 1.4.0, BSD-3 | 2.38.2, BSD-3 | 0.8.0, GPL-3.0 | 0.5.0, MIT |
| Activity (GitHub API last push) | 2026-12-31 | 2026-12-31 | 2025-09-24, slow | 2026-12-30, no release since 2022 |
| Scheme | age or PGP wraps a data key, AES-256-GCM values | secp256k1 ECIES, AES-256-GCM, per value | AES-256-CTR, one repository key | OpenPGP per file |
| Several recipients | yes | no, one public key per file | GPG mode: yes; key file: shared | yes |
| Key pair made on the runner | yes | yes, one key per file | GPG mode only | yes |
| Files | yaml, json, dotenv, ini, binary | dotenv | any | any |
| One file to stdout | `sops decrypt` | `decrypt --stdout`, `get` | `smudge` | `cat` |
| Pinned Linux amd64 / arm64 | yes / yes | yes / yes | amd64 only | no binary (shell script) |

Sources: https://github.com/getsops/sops/releases/tag/v3.13.3 , https://github.com/FiloSottile/age/releases/tag/v1.4.0 , https://github.com/dotenvx/dotenvx/releases/tag/v2.38.2 , https://github.com/AGWA/git-crypt/releases/tag/0.8.0 , https://github.com/sobolevn/git-secret/releases/tag/v0.5.0 , the `api.github.com/repos/<owner>/<repo>` record of each, and the sections below.

## 2. dotenvx

**Keys.** `encrypt` writes `DOTENV_PUBLIC_KEY[_ENV]` into the file and the private key into `.env.keys` as `DOTENV_PRIVATE_KEY[_ENV]`. The suffix comes from the file name (`.env.production` gives `_PRODUCTION`); a public key name already in the file wins (DX/src/lib/conventions/keynames.js). In CI or without a terminal, a new key is stored in the file, not in an OS keychain (DX/src/lib/helpers/selectKeyStorage.js). `-fk` names another keys file (DX/src/cli/dotenvx.js). The keyring takes every `DOTENV_PRIVATE_KEY*` variable and keys-file entry and matches them by derived public key (PRIM, read in code).

**Scheme.** secp256k1 ECIES with AES-256-GCM; values read `encrypted:<base64>` (PRIM README and bundle; DX/src/lib/helpers/cryptography/decryptKeyValue.js). The `DOTENV-CIPHERTEXT-3-…` prefix that 116 left unverified does not appear in the 3.3.1 bundle.

**Public key alone.** Yes. `dotenvx encrypt -f .env.production --with <public-key>` encrypts a fresh file "without creating or storing a private key". A file that already declares a public key accepts new values the same way (https://github.com/dotenvx/dotenvx/blob/v2.38.2/README.md , "Usage"; DX/src/lib/transforms/encrypt.js).

**Recipients.** One public key per file: the code takes `publickeys(src)[0]`, and `--with` a different key fails with `ALREADY_ENCRYPTED` (README; encrypt.js). There is no recipient list. Several devices that must decrypt the same file need the same private key.

**To stdout.** `dotenvx decrypt --stdout -f <file>` prints the whole file in dotenv form. A file with an error is not printed and the exit code is 1 (DX/src/cli/actions/decrypt.js). `dotenvx get [KEY]` prints JSON by default; `--format` also takes `shell`, `colon`, `eval`, `eval-export` (DX/src/cli/actions/get.js). Without `--stdout`, `decrypt` rewrites the file on disk.

**Failure behaviour.**
- A value that cannot be decrypted stays as ciphertext, and an error is collected (PRIM, read in code).
- `get` without `--strict` exits 1 but still prints the output, ciphertext included. With `--strict` it stops at the first error and prints nothing (get.js).
- `run` without `--strict` logs the error and starts the command anyway. `--strict` stops it (DX/src/cli/actions/run.js).
- A variable already in the environment wins over the file unless `--overload` (`dotenvx.js` help; PRIM).

**It runs commands from the file.** `$(command)` in a value is documented command substitution (README, "Command Substitution"). In the parser it is applied after decryption to any value not single-quoted, and `$VAR` is expanded from the process environment (PRIM, read in code). A failing command is swallowed there. `decrypt` uses the same parser, so `decrypt --stdout` very likely does this too (inference from DX/src/lib/transforms/decrypt.js and PRIM; not tested). No switch to turn it off was found. On a runner this means a pushed file, or whoever holds the public key, can run code as the runner user and read that user's key. This is the largest difference from `sops decrypt`.

**Install.** One tarball per platform plus `checksums.txt` (https://github.com/dotenvx/dotenvx/releases/download/v2.38.2/checksums.txt):
- `dotenvx-2.38.2-linux-amd64.tar.gz`: `37d8e26600b707e4ec450b1ab57571159f6ac39be736b04886a0fcc66527a1bb`
- `dotenvx-2.38.2-linux-arm64.tar.gz`: `cb0bb6e4cf3ff5ae7be8489d91ee14d1db302be20c531bfc4e18e5ff9207be3b`

**Network.** Dotenvx has a hosted service ("Armor", default `https://armor.dotenvx.com`, DX/src/db/session.js). Command events are sent to it only when a login or token exists (DX/src/lib/events/backends/armor.js, background.js). `DOTENVX_NO_ARMOR=true` or `--no-armor` turns it off. The update check against `dotenvx.sh/VERSION` is called from armor, custody and native commands, not from `get`, `run` or `decrypt` (grep of `notifyUpdate`). Values that are 1Password or Bitwarden references call those CLIs unless `--no-1password --no-bitwarden`. No telemetry statement was found in README or SECURITY.md.

## 3. git-crypt

- **State.** 0.8.0 is the latest release; its notes are OpenSSL 3 and key ID fixes (https://github.com/AGWA/git-crypt/releases/tag/0.8.0).
- **Modes.** `add-gpg-user` commits the repository key encrypted to a GPG public key; `export-key` gives a shared key file. No revocation, and no key rotation (GC/README.md, "Limitations").
- **Unlock.** `git-crypt unlock <keyfile>`, and `-` reads the key from standard input. It needs a clean working tree and writes plain files into it (GC/commands.cpp, `unlock`).
- **One file.** `git-crypt smudge --key-file=PATH` reads the blob on stdin and writes plain text to stdout (commands.cpp, `smudge`). Here stdin carries the blob, so the key must come from a path. It is a filter command; the README does not offer it for this use.
- **Trap.** Input without the header is copied through, with a warning and exit code 0 (same function). Check the header first.
- **Locked or not.** A locked file starts with the 10 bytes `\0GITCRYPT\0` (commands.cpp, `check_if_blob_is_encrypted`). An unlocked file has no marker; only `.gitattributes` shows it should be encrypted.
- **Binaries.** One release asset, `git-crypt-0.8.0-linux-x86_64`, GitHub asset digest `sha256:522683f89693ad2da1f3fa7e1076f5e8934619a55ff2e1246866eeb2ad587b0c`. No arm64 asset and no checksum or signature file among the assets.
- **Packages** (amd64 and arm64 builds on Ubuntu): Debian bullseye 0.6.0, bookworm and trixie 0.7.0, forky 0.8.0 (https://sources.debian.org/api/src/git-crypt/). Ubuntu jammy 0.6.0, noble and questing 0.7.0, resolute 0.8.0 (https://launchpad.net/ubuntu/+source/git-crypt).

**In CI.**
- A clone with no filter configured keeps the blobs as they are: Git's filter drivers are optional unless `required` is set (https://git-scm.com/docs/gitattributes , "filter"). So a fresh checkout is locked.
- `git archive` applies the same working-tree conversion as checkout (`convert_to_working_tree` in https://github.com/git/git/blob/master/archive.c). In an unlocked clone it would therefore emit plain text (inference, not tested). In an unconfigured clone it emits ciphertext.
- `actions/checkout` runs `git clean -ffdx && git reset --hard` by default on a reused folder (https://github.com/actions/checkout/blob/main/README.md , `clean`). GitLab's `fetch` strategy also reuses the working copy (https://docs.gitlab.com/ci/runners/configure_runners/). Neither removes `.git/`, where `unlock` leaves its filter settings and key (GC/commands.cpp). On a persistent runner, unlocking in the job's checkout would leave both for later jobs (inference).
- A `git-crypt` step in `actions/checkout` is not documented.

## 4. git-secret

- **State.** Last release 0.5.0 (2022). A shell script over `gpg` and `gawk` (https://github.com/sobolevn/git-secret/blob/v0.5.0/README.md).
- **Keyring.** Recipients' public keys live in `.gitsecret/keys`. Decryption uses the caller's GPG keyring, or `-d <homedir>`.
- **To stdout.** `git secret cat <file>` runs `gpg --decrypt` without `-o` (GS/src/commands/git_secret_cat.sh, GS/src/_utils/_git_secret_tools.sh `_decrypt`). `-p <passphrase>` takes the passphrase as an argument, visible in the process list (inference). `reveal` writes files. The script notes gpg may exit 0 without having decrypted (issue 238, in `_decrypt`), so check the output.
- **A key made on the runner.** `gpg --quick-generate-key`, or unattended generation with `%no-protection` for no passphrase (https://www.gnupg.org/documentation/manuals/gnupg/OpenPGP-Key-Management.html , https://www.gnupg.org/documentation/manuals/gnupg/Unattended-GPG-key-generation.html). The user imports the public half, runs `git secret tell`, then `git secret hide` again.
- **Expiry.** GnuPG still decrypts with an expired secret key and prints "secret key … expired" (https://github.com/gpg/gnupg/blob/a17cd7e9089bb4b89cb0edc5731778c4d1906a0f/g10/pubkey-enc.c). git-secret warns about expired or revoked keys in its keyring (`_git_secret_tools.sh`). That `hide` then fails for an expired recipient is the usual GnuPG behaviour, not confirmed here. The quick-generate default expiry is not zero; set it explicitly (same GnuPG manual).
- **Packages.** Debian bullseye 0.2.3, bookworm and later 0.5.0 (https://sources.debian.org/api/src/git-secret/). Ubuntu jammy 0.4.0, noble and later 0.5.0 (https://launchpad.net/ubuntu/+source/git-secret).

## 5. SOPS with other formats, and whole age files

- **Type by extension:** `.yaml`/`.yml`, `.json`, names ending `.env`, `.ini`; anything else is binary (SOPS/cmd/sops/formats/formats.go). `--input-type`, `--output-type` and `--filename-override` override it (SOPS/cmd/sops/main.go).
- **Output:** `sops decrypt` writes to stdout. `--output <file>` uses `os.Create`, so the mode follows the umask (main.go). Writing to a numbered file descriptor is not documented; use a shell pipe or redirect.
- **Binary:** the bytes are stored whole and come out unchanged (https://getsops.io/docs/usage/common-operations/).
- **`--extract '["a"]["b"]'`:** one value or branch of a YAML or JSON document (same page).
- **`exec-env`:** values go into the child's environment; nothing is written. **`exec-file`:** a FIFO by default, readable once; `--no-fifo` writes a real temporary file removed when the command ends (https://getsops.io/docs/usage/advanced/).
- In code, the temporary folder is under the system temp folder and removed by a deferred call, so a killed process leaves it. The child inherits SOPS's environment unless `--pristine` (SOPS/cmd/sops/subcommand/exec/exec.go).
- **age alone:** `age -r <recipient>` (repeatable) or `-R <file>`; `age --decrypt -i <identity> <file>` writes to stdout by default. Release binaries for linux amd64 and arm64 carry Sigsum proofs (https://github.com/FiloSottile/age/blob/v1.4.0/README.md). age files have no variable names, and recipients are not listed in a repository file, unlike `.sops.yaml` (inference).

## 6. Getting a decrypted file into a container

- **`secrets:`** mounts at `/run/secrets/<name>`, per service. Source is `file` or `environment` (DOCS/reference/compose-file/secrets.md; DOCS/manuals/compose/how-tos/use-secrets.md).
- **`file:` source** is a read-only bind mount of the host file (use-secrets.md; DC/pkg/compose/create.go). `uid`, `gid`, `mode` are ignored outside Swarm, with a warning (DC/pkg/compose/secrets.go). So the host file's owner and mode decide who can read it, and the plain file stays on the host.
- **`environment:` source** is copied into the created container's filesystem by the Docker API, default mode 0444, root-owned; `uid`, `gid`, `mode` apply. It fails for a `read_only` service (secrets.go, `createTar`, `injectFileReferences`). It is not a RAM mount: it stays on disk in the container's layer until the container is removed (inference from the copy). It is not added to the container's environment, so it should not show in `docker inspect` (inference). It is not supported by `docker stack deploy` (secrets.md).
- **Swarm secrets** are encrypted in transit and in the Raft log, and mounted in memory (DOCS/manuals/engine/swarm/secrets.md). Plain Compose makes no such promise.
- **Warnings:** environment variables "are often available to all processes" and can be logged (use-secrets.md). They persist in containers (DOCS/manuals/build/building/variables.md), so `docker inspect` shows them (inference).
- **tmpfs:** memory only and gone when the container stops, but "may be written to a swap file" (DOCS/manuals/engine/storage/tmpfs.md).
- **Host files on a tmpfs** would be lost at reboot, so restarted containers could not mount them (inference).
- **Bind mount** of a decrypted file: same as a `file:` secret, plus write access unless `:ro` (inference).

## 7. Values needed while the image is built

- `--secret id=X,env=VAR` or `id=X,src=file`; `RUN --mount=type=secret,id=X` mounts a file (default mode 0400) or, with `env=`, a variable, for that instruction only (DOCS/manuals/build/building/secrets.md; BK/frontend/dockerfile/docs/reference.md). `required` defaults to false, so a missing secret does not fail the build unless set.
- Not baked into image or build cache (reference.md, mount types table). Changing a secret's value does not invalidate the cache; its ID and path do (DOCS/manuals/build/cache/invalidation.md). A rotated value needs a cache buster.
- Provenance: secret mounts "are never included in provenance attestations". `mode=max` does expose build arguments (DOCS/manuals/build/metadata/attestations/slsa-provenance.md).
- `ARG` values show in `docker history` (reference.md); `ENV` persists in the image (https://github.com/moby/buildkit/blob/v0.35.2/frontend/dockerfile/docs/rules/secrets-used-in-arg-or-env.md).
- Whatever the `RUN` command itself writes into the filesystem stays in the layer. Bundlers do this: Next.js inlines `NEXT_PUBLIC_*` at build time (https://github.com/vercel/next.js/blob/canary/docs/01-app/02-guides/environment-variables.mdx); Vite bundles `VITE_*` into client code and says they must not hold sensitive data (https://github.com/vitejs/vite/blob/main/docs/guide/env-and-mode.md). Both read from moving branches.
- `docker/build-push-action` 7.4.0: `secrets` (inline value, through a temporary file), `secret-envs`, `secret-files` (DOCS/manuals/build/ci/github-actions/secrets.md; https://github.com/docker/build-push-action/blob/v7.4.0/README.md). It adds provenance by default: `max` for public repositories, `min` for private (DOCS/manuals/build/ci/github-actions/attestations.md).
- **Remote or hosted builder:** the client hands the secret to the build (secrets.md), so whichever builder runs the step sees the value. Build Cloud documents encryption in transit (DOCS/manuals/build-cloud/_index.md), which does not hide values from the builder. The sentence "the builder sees it" is an inference; a direct statement was not found. Docker's reusable GitHub Builder takes `build-secrets` as workflow secrets, so the values would have to be on GitHub (github-actions/secrets.md): that breaks the promise.

## 8. Which tools fit "the private half never leaves the runner"

- **SOPS + age:** fits. The user adds the runner's public recipient; others keep their own keys.
- **age alone:** fits the same way, with repeated recipients.
- **git-secret:** fits with a GPG pair made on the runner. Someone who can already decrypt must `tell` and re-`hide`. Needs `gpg`, a keyring and a passphrase decision on the runner.
- **git-crypt, GPG mode:** the private GPG key never leaves the runner. But what opens files is one shared repository key, committed wrapped to each public key. The Git host holds only that wrapped form. The runner can then open every file under that key name, in all history, with no revocation. Reading one file needs the wrapped key decrypted by `gpg` and passed to `smudge` without a file on disk; this path is not documented or tested.
- **git-crypt, key file:** does not fit. The key must be copied from the user's computer to the runner, and cannot be revoked or rotated.
- **dotenvx:** fits only if the runner's pair is the file's only pair. The user encrypts with the runner's public key (`--with`) and then cannot read the values back. A second runner or a developer who must read them needs the private key copied, which breaks the promise. A lost or moved runner means re-entering every value. One file per environment fits; one file shared by two runners does not.
- **dotenvx, copied key:** does not fit.

**What this means for the promise.** It holds unchanged for SOPS, age, git-secret and (with the shared-key caveat) git-crypt in GPG mode. It holds for dotenvx only under the one-reader rule above. Supporting a git-crypt key file or an existing dotenvx key would need different wording: "the key is copied once from your computer to your runner, and the Git host never gets it". That is a weaker promise and a product decision. Options: (a) support only runner-made pairs; (b) also allow a user-placed key with the weaker wording; (c) recognise and refuse as today.

## 9. Not established

- No behaviour was tested. In particular: dotenvx `$(…)` on `decrypt`, and `git archive` in an unlocked clone.
- dotenvx primitives source: only the minified bundle was readable.
- A documented way to turn off dotenvx command substitution, and any dotenvx telemetry policy statement.
- A documented git-crypt way to unlock from a GPG-wrapped key without writing to the working tree.
- git-secret `hide` with an expired recipient.
- Docker's statement of where an `environment:` secret is stored, whether `docker inspect` shows it, and whether a remote builder can read secrets.
- Whether the copy of an `environment:` secret lands on a tmpfs mounted at the target.
