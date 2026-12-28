# Research: repositories that keep their sensitive files encrypted (116)

Feature **`116` Repositories that keep their sensitive files encrypted** (the open part of
[#384](https://github.com/opscrew-hub/opscrew/issues/384) deferred from
[102](../102-publish-to-git-hosts/spec.md)).

Official sources only. Every external fact was read on **2026-12-27** from the URL cited beside it,
except where Forgejo documentation is cited through OpsCrew's own
[102 research](../102-publish-to-git-hosts/research.md) (read **2026-12-23**; live fetches of
`code.forgejo.org` on 2026-12-27 returned an Anubis proof-of-work gate and were not bypassed).
Anything not confirmed from an official source is marked **`UNVERIFIED`** and collected in the
final table.

Codebase audit baseline: OpsCrew `main` at commit `dcd800607228ef4b5717bd7261f9e69c4ffe6e83`
(`dcd800607`), inspected in `D:/opscrew-wt/ag-111-116-research`. No code was modified and no
decryption was executed.

---

## R0. Short Names for Official Sources

- **GH** = `https://docs.github.com/en` (read 2026-12-27)
- **GL** = `https://gitlab.com/gitlab-org/gitlab/-/raw/master` (read 2026-12-27)
- **SOPS** = `https://raw.githubusercontent.com/getsops/sops/v3.13.3` (v3.13.3, released 2026-07-23; last commit `fd3a76f4` 2026-12-27; MPL-2.0; read 2026-12-27)
- **AGE** = `https://raw.githubusercontent.com/C2SP/C2SP/main/age.md` and `https://github.com/FiloSottile/age/releases/tag/v1.4.0` (v1.4.0, released 2026-12-01; BSD-3-Clause; read 2026-12-27)
- **GC** = `https://raw.githubusercontent.com/AGWA/git-crypt/0.8.0` (v0.8.0, released 2025-09-23; GPL-3.0; read 2026-12-27)
- **GS** = `https://raw.githubusercontent.com/sobolevn/git-secret/master` (latest tag v0.5.0, released 2022-06-05; last commit `46cc385a` 2026-12-21; MIT; read 2026-12-27)
- **DX** = `https://raw.githubusercontent.com/dotenvx/dotenvx/v2.38.2` and `https://dotenvx.com/docs` (v2.38.2, released 2026-10-20; last commit `0fcb45a1` 2026-12-27; BSD-3-Clause; read 2026-12-27)
- **GLK** = `https://raw.githubusercontent.com/gitleaks/gitleaks/v8.30.1` (v8.30.1, released 2026-03-21; MIT; read 2026-12-27)
- **ANS** = `https://raw.githubusercontent.com/ansible/ansible/devel` (read 2026-12-27)
- **R102** = [specs/102-publish-to-git-hosts/research.md](../102-publish-to-git-hosts/research.md) (read 2026-12-23)

---

## R1. Threat Model (Who May See Plain Text, and Where)

Feature 116's roadmap mandate (`specs/roadmap.md:140-144`) is explicit:

> `scan`, `design` and deploys work with files that the user's own tool encrypts, and the key stays
> with the user and their own runner. The Git host never gets it, and nothing falls back to plain
> text unseen. Starts with a threat model. Trust grants for further devices follow only if that
> model needs them.

This threat model assumes a **semi-trusted or untrusted Git host** (GitHub, GitLab, Bitbucket,
Azure DevOps, or a Forgejo/Gitea instance the user does not want holding production secrets in its
database or object storage). The Git host is trusted for code transport, access control over who
triggers workflows on protected/private branches, and container registry storage for non-secret image
layers — **not** for confidentiality of sensitive repository files or the key that opens them.

### R1.1 Trust Boundary Matrix

| Boundary / Location | May hold decryption key? | May hold decrypted plain text? | Allowed operations & hard invariants |
|---|---|---|---|
| **1. User's computer** (local CLI: `scan`, `analyze`, `design`, `adapt`, `provision`, `publish`) | **Yes** (user-managed key outside repo, e.g. `~/.config/sops/age/keys.txt`, env var, or hardware/keychain) | **In-memory / pipe only** when the user explicitly opts in or already runs their own tool locally; OpsCrew MUST NOT write decrypted plain text into the repo working tree, `.git/` objects, or index | `scan`, `detect`, and `design` should work **without decrypting** wherever structural keys are readable (SOPS, `dotenvx`). When local decryption is required (e.g. supplying runtime env values in `provision` or validating encrypted files), decrypt via stdin/stdout pipes only, register every decrypted literal with `@opscrew/core`'s `Redactor`, and never leave plaintext files in the working tree. For `git-crypt` (whose unlocked working tree holds plaintext on disk), OpsCrew must warn and never silently commit plaintext via filter-bypassing `git` calls (see R2.5). |
| **2. User's own self-hosted runner** (102: `runner: server`, `runner: host`, `runner: local` on GitHub/GitLab/Forgejo/Gitea) | **Yes — runner-local only** (stored on the runner host as an owner-only file `0600` or systemd `$CREDENTIALS_DIRECTORY`, never fetched from Git host CI secrets) | **Ephemeral during deploy job only** (piped to `docker`/SSH/target `app.env` over stdin or `0600` temp file in `$RUNNER_TEMP` with `EXIT` trap, never committed, never baked into container image layers or provenance/SBOM, never uploaded as CI artifacts) | The deploy job runs exclusively on the user's own runner (`runs-on` / `tags` pinned to that environment's runner). **Crucial boundary note (Constitution I & R102 §3):** on `runner: server` or a shared `runner: host`, any workflow job executing on that runner as the runner user can read files owned by that user (including the runner's token and any decryption key readable by the runner user). Therefore: (a) repository MUST be private (consistent with 102 FR-10215); (b) untrusted PR/fork workflows MUST NOT run on the key-holding runner; (c) on `runner: server`, production build jobs already stay off the server (102 FR-10218), so if build-time encrypted files are needed, the build must run on `runner: host` (a dedicated runner machine) or `runner: local`, NOT on a hosted runner. |
| **3. Git host** (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, Gitea — repo storage, PR diffs, archive downloads, CI secret store) | **NEVER** | **NEVER** | Must NEVER receive: (a) the repo decryption key (no upload to GitHub Actions secrets, GitLab CI/CD variables, Forgejo/Gitea/Bitbucket/Azure secrets); (b) plaintext contents of files marked encrypted (neither in commits, PR diffs, repo archive downloads `.tar.gz`/`.zip`, nor pushed into `OPSCREW_APP_ENV` / `OPSCREW_BUILD_SECRETS` on the Git host!). Note: Git host archive downloads (`git archive` / GitHub tarball download) and web PR diffs serve raw Git blob objects without running client smudge filters — encrypted blobs stay ciphertext on the host, while any accidentally uncommitted/unfiltered plaintext commit is permanently exposed across Git history, forks, PR diffs, and archive downloads. |
| **4. Hosted runners** (GitHub-hosted `ubuntu-latest` / `ubuntu-24.04-arm`, GitLab.com shared runners, Bitbucket Cloud runners, Microsoft-hosted Azure agents) | **NEVER** | **NEVER** | A hosted runner is operated by the Git host (or its cloud) and can only receive keys by uploading them to the Git host's secret store — directly violating "the Git host never gets it". Therefore, any deploy or build job that must decrypt repository files **MUST refuse hosted runners** with a plain-English error directing the user to `environment.runner: server`, `host`, or `local`. **Never fall back silently** to a hosted runner or to pushing plaintext values into Git host CI secrets. |
| **5. Logs, CI job output, AI prompts & audit log** (Constitution Principle IV) | **NEVER** | **NEVER** | Decrypted plain text and decryption keys MUST NEVER enter: (a) LLM prompts (`analyze` Analyst, `adapt` Code-change agent, MCP tool outputs); (b) terminal stdout/stderr, CI job logs, or `::warning::`/`::error::` annotations; (c) `.opscrew/audit.jsonl`, `report.json`, or scan reports; (d) Grafana Alloy logs (`mask.re` must include runtime values written to `app.env`, as `env-files.ts` does). **Platform masking is NOT a security boundary:** official docs explicitly warn that CI log masking fails on multi-line values, transformed/base64-encoded strings, or short strings — GitHub warns against structured/JSON secrets (`GH /actions/security-for-github-actions/security-guides/using-secrets-in-github-actions`, read 2026-12-27); GitLab requires masked variables to be single-line, >= 8 characters, no spaces, and warns "Masking a CI/CD variable is not a guaranteed way to prevent malicious users from accessing variable values" (`GL /doc/ci/variables/_index.md`, read 2026-12-27). Decryption commands in CI MUST suppress stdout/xtrace (`set +x`) and pipe values directly into target files/stdin. |
| **6. OpsCrew's own files** (`opscrew/requirements.yaml`, `opscrew/architecture.json`, `opscrew/ARCHITECTURE.md`, `opscrew/plan.yaml`, `opscrew/rendered/**`, `.opscrew/`, `terraform.tfstate`, `opscrew/secrets.sops.json`) | Only user's **public recipient** (`age1pq1…` / `age1…`) may appear in `opscrew/.sops.yaml` or `opscrew/plan.yaml`; **private key NEVER** | **NEVER** in any committed `opscrew/**` file or Terraform/OpenTofu HCL/state. Local `.opscrew/` (`generated.json`, `app_values.json`) and `opscrew/secrets.sops.json` must NOT copy decrypted values from user-encrypted repo files unnecessarily (keep the repo's encrypted file as the single source of truth on the runner) | OpsCrew's own committed files (`opscrew/architecture.json`, `opscrew/plan.yaml`, `opscrew/rendered/**`) are pushed to the Git host and MUST contain only variable **names** and file **paths/metadata** (never decrypted values). Terraform/OpenTofu `.tf` and state files must not receive decrypted app secrets. OpsCrew's own recovery copy (`opscrew/secrets.sops.json`, feature 014/078) holds OpsCrew-generated infra state/passwords sealed to the user's age key and is orthogonal; it must not weaken the user's repo key boundary. |

### R1.2 Critical Threat Model Consequence for Current OpsCrew Deployments

Today, OpsCrew deploys app secrets by reading `.env` / prompting locally in `opscrew provision` and
**uploading the assembled plaintext `app.env` and `buildSecrets` to the Git host's CI secret store**
(`OPSCREW_APP_ENV`, `OPSCREW_BUILD_SECRETS`, `OPSCREW_SERVICE_*_ENV` — see R2.4). Under feature
116's threat model, if the user keeps their sensitive files encrypted in the repository so the Git
host never sees them, **uploading decrypted values from those files into Git host CI secrets would
defeat the entire purpose of encrypting the repository**.

Consequently, feature 116 introduces a distinct secret-delivery path on the user's own runner:
1. The encrypted file travels inside the Git checkout (ciphertext only on the Git host).
2. The user's own runner holds the decryption key locally (provisioned out-of-band or via a
   hash-approved host plan / local setup — never via Git host CI secrets).
3. At deploy time on the user's runner, the runner decrypts the repository's encrypted file in
   memory / via pipe and writes/merges the resulting runtime env (or mounts BuildKit secrets on
   `runner: host`) without sending plaintext or the key back to the Git host.
4. For OpsCrew-generated service passwords (`db.env`, `app.env` database URLs), either those stay on
   the server/runner or are themselves kept encrypted in the repository / sealed to the runner's age
   recipient — **this interaction between user-encrypted repo files and OpsCrew-managed `OPSCREW_*`
   CI secrets is a primary design decision for `spec.md` / `plan.md` (see R4.3).**

### R1.3 Trust Grants for Further Devices — Does the Threat Model Need Them?

The roadmap (`specs/roadmap.md:143-144`) states: *"Trust grants for further devices follow only if
that model needs them."*

Let's test this against each tool's actual key-sharing model:

| Tool | Multi-device / runner key model | Adding a new laptop or runner | Revoking a lost device / runner | Needs an OpsCrew device trust-grant protocol in v1? |
|---|---|---|---|---|
| **SOPS + `age`** | **Native multi-recipient asymmetric wrapping.** `.sops.yaml` lists multiple public recipients (`age1pq1…` per developer device + one per self-hosted runner). SOPS wraps the symmetric data key separately for each recipient (`sops.age[]`). | Add the new device's or runner's public `age1pq1…` recipient to `.sops.yaml` and run `sops updatekeys <file>` (no private key ever leaves its device!). | Remove the lost recipient from `.sops.yaml`, run `sops updatekeys` + `sops rotate` (rotates the data key), and rotate the underlying secrets (old Git commits stay decryptable by the old key). | **No.** Native asymmetric multi-recipient lists already solve per-device and per-runner trust without sharing any private key. OpsCrew only needs to document / optionally assist with showing a runner's public `age1pq1…` recipient so the user can add it to `.sops.yaml`. |
| **`git-crypt`** | **Two modes:** (1) GPG multi-recipient (`git-crypt add-gpg-user <ID>` stores GPG-encrypted copies of the symmetric key in `.git-crypt/keys/default/0/<fingerprint>.gpg`); or (2) shared symmetric key file (`git-crypt export-key`). | `git-crypt add-gpg-user` (requires GPG keyring + trust) or out-of-band transfer of symmetric key file to the runner. | **No built-in revocation.** Official `README.md` (`GC /README.md`, read 2026-12-27): once a user had the symmetric key, they can decrypt all past and future files encrypted with that key until a new key/repo rotation. | **No OpsCrew protocol fixes this** — the limitation is in `git-crypt`'s single-symmetric-key architecture, not in OpsCrew. |
| **`git-secret`** | **GPG multi-recipient.** `git secret tell <email>` imports GPG public keys into `.gitsecret/keys/pubring.kbx`; `git secret hide` encrypts each file to all listed GPG keys. | `git secret tell` + `git secret hide`. | `git secret killperson` + `git secret hide` (re-encrypts new commits; old commits remain readable by removed key). | **No.** Managed by `git-secret` + GPG itself. |
| **`dotenvx`** | **Single secp256k1 keypair per `.env*` file** (verified in `DX /src/lib/transforms/encrypt.js`, read 2026-12-27: `publickeys(row.envSrc)[0]`). No native multi-recipient list in OSS `.env` encryption. | The **same** `DOTENV_PRIVATE_KEY*` must be copied out-of-band to every developer machine and self-hosted runner (or managed via dotenvx's proprietary/paid Ops/armor sync). | Must generate a new keypair, re-encrypt, and redistribute the new private key to every device and runner. | **Not in v1.** Because `dotenvx` uses a single private key per env file, an OpsCrew device-grant protocol would have to invent a key-escrow/wrapping layer around `DOTENV_PRIVATE_KEY` (essentially reinventing SOPS+age). Users who need per-device/per-runner revocation should use SOPS+age. |

**Conclusion on trust grants for further devices:** **No custom OpsCrew device trust-grant protocol
is needed in v1.** For the recommended tool (**SOPS + `age`**), each device and each self-hosted
runner can generate its own local `age` identity (`age1pq1…`) whose private key never leaves that
machine; granting trust is simply adding that machine's public `age1pq1…` recipient to `.sops.yaml`
and running `sops updatekeys` (reviewed in Git like any other change). If OpsCrew installs a
runner's local age key during a hash-approved host plan, OpsCrew can print the runner's public
recipient (`age1pq1…`) once for the user to add to `.sops.yaml` — zero private-key transfer, zero
new trust-grant state machine.

---

## R2. Exact Codebase Audit (`main` at `dcd800607`)

Every place in OpsCrew's current codebase where `scan`, `detect`/`analyze`, `design`, `adapt`,
`provision`, `publish`, or rendered deploy workflows read, ignore, or forward repository files that
could be encrypted:

### R2.1 `opscrew scan` (`packages/secops/src/**`)

| File & lines | Current behaviour | What happens today on encrypted repo files |
|---|---|---|
| `packages/secops/src/scan/context.ts:124-127` | `readFile` reads every listed file as UTF-8 text (`readFileFs(..., "utf8")`). | Binary encrypted files (`git-crypt`, `git-secret` `*.secret`, raw `*.age`) decode with `\0` / replacement chars. |
| `packages/secops/src/scan/text.ts:52-58` | `isEnvFile(file)` returns `true` for every `.env` and `.env.*` **except** `.env.example`/`.sample`/`.template` and **`.env.vault`** (legacy dotenv-vault). | **False positive (Critical):** a committed SOPS-encrypted `.env` / `.env.production` or `dotenvx`-encrypted `.env` is treated as a plaintext `.env` file! |
| `packages/secops/src/scan/text.ts:94-112` | `plainText(raw)` returns `undefined` if there is a `\0` byte in the first 8,000 chars (unless UTF-16 heuristic triggers). | `git-crypt` blobs start with `\0GITCRYPT\0` (byte 0 is `\0`), so `readText()` returns `undefined` — **silently skipped** (cannot tell whether it is properly `git-crypt`-encrypted or an uninspected binary, and if unlocked in the working tree it is plaintext and scanned as a leaked secret!). |
| `packages/secops/src/rules/secrets.ts:183-195, 250-290` | `isGenericSecret(value, quoted, envFile)` checks entropy >= 3.0 + character mix + `looksRandom`. Unquoted `[` / `]` are rejected (`if (!quoted && /[.[\]]/.test(value)) return false`), **but quoted values containing `[` / `]` are NOT rejected**. Neither SOPS `ENC[AES256_GCM,...]` nor `dotenvx` `encrypted:...` is excluded. | **False positives:** (1) Quoted SOPS values in JSON (`"DB_PASS": "ENC[AES256_GCM,...]"`) and quoted YAML/dotenv trigger `secrets/generic-high-entropy` (high severity). (2) `dotenvx` values (`DB_PASSWORD=encrypted:B...`, quoted or unquoted — no spaces or brackets) trigger `secrets/generic-high-entropy`. (3) Meanwhile, `secrets.ts` has **no rule** to verify that a SOPS or `dotenvx` file has *all* secret values encrypted — a partially unencrypted SOPS file (someone forgot `sops -e` or added a plaintext line) is only caught if it happens to match a generic rule. (4) `secrets.ts` does **not** detect `AGE-SECRET-KEY-` / `AGE-SECRET-KEY-PQ-` or `DOTENV_PRIVATE_KEY` (only `publish/contents.ts:104` checks `AGE_KEY`!). |
| `packages/secops/src/rules/secrets.ts:360-405` | `envFinding()` flags every non-example, non-`.env.vault` dotenv file with non-placeholder values as `secrets/committed-env` (**critical**) if git-tracked, or `secrets/env-not-ignored` (**high**) if untracked. | **False positive (Critical):** committed SOPS `.env` and `dotenvx` `.env` files fail `opscrew scan` with critical `secrets/committed-env` (listing `DOTENV_PUBLIC_KEY` and `sops_mac` as "leaked values"!). Conversely, if a `git-crypt`-protected `.env` is **locked** (`\0GITCRYPT\0`), `readText` returns `undefined` at line 456 so `envFinding` is skipped; if **unlocked**, `envFinding` fires critical `secrets/committed-env` even though git stores ciphertext! |
| `packages/secops/src/external/gitleaks.ts:28-88` | Runs `gitleaks dir <rootDir>` with default config (`GLK /config/gitleaks.toml`), keeping only findings in `context.files`. | Verified in `GLK /config/gitleaks.toml` (read 2026-12-27): gitleaks has **no allowlist** for SOPS `ENC[...]` or `dotenvx` `encrypted:...`, and its `age-secret-key` rule only matches legacy `AGE-SECRET-KEY-1...` (not `AGE-SECRET-KEY-PQ-1...`). High-entropy `generic-api-key` matches on encrypted ciphertexts can fire unless allowlisted or filtered. |

### R2.2 `detect` & `analyze` (`packages/detect/src/**`, `packages/agents/src/analyze/**`)

| File & lines | Current behaviour | What happens today on encrypted repo files |
|---|---|---|
| `packages/detect/src/files.ts:75-154` | `listProjectFiles` walks non-gitignored files up to 1 MB. | Committed encrypted files (`.sops.yaml`, `secrets.enc.yaml`, `config/prod.env`, `.env.production`, `*.secret`) are listed; gitignored `.env.keys` is skipped. |
| `packages/detect/src/connections.ts:15-21` | `isCommittedEnvFile(path)` matches only `isEnvExampleFile(path)`, `docker/**/.env*`, and `*.env` (e.g. `prod.env`, `secrets.enc.env`). A root `.env` or `.env.production` is **never** read by `detect`. | (1) `dotenvx`-encrypted `.env` / `.env.production` is completely invisible to `detect` (keys aren't extracted into `facts.envVars`). (2) SOPS-encrypted `config/prod.env` or `docker/.env` **is** matched by `isCommittedEnvFile`! |
| `packages/detect/src/connections.ts:89-125` | `envFileUrls` / `envFileValue` / `parseEnvExampleKeys` (`packages/detect/src/env.ts:400-408`) parse every `KEY=VALUE` line blindly. | **Corrupted detection:** if `config/prod.env` is SOPS-encrypted, `envFileValue` reads `DB_CONNECTION=ENC[AES256_GCM,...]` as the literal database driver name (breaking Laravel/SQLite detection at `detect.ts:624-631`), `envFileUrls` misses `postgres://` / `redis://` schemes because values are ciphertext, and `parseEnvExampleKeys` (if matched as example or Flask-prefixed) would treat SOPS flattened metadata keys (`sops_mac`, `sops_version`, `sops_age__list_0__map_recipient`) or `DOTENV_PUBLIC_KEY` as application environment variables! |
| `packages/detect/src/detect.ts:346-353, 550-563, 1200-1255` | Reads `config/database.yml`, `settings.py`, `compose.yaml`, `package.json`, `*.env` as plain UTF-8 text without checking for encryption headers. | If `config/database.yml`, `compose.yaml`, or `appsettings.json` is encrypted (SOPS YAML/JSON or locked `git-crypt`), YAML/JSON parsing either silently fails (`catch` -> empty) or reads `ENC[AES256_GCM,...]` as literal config strings, causing `detect` to miss databases, Redis, SQLite paths, or Spring Boot health routes (`sources.ts:575-691`). |
| `packages/agents/src/analyze/prompts.ts:10-12` & `packages/core/src/policy.ts:60-143` | Analyst prompt tells the LLM not to read `.env` files or private keys; `policy.ts` `isSecretPath()` enforces hard denials on `.env`, `.env.*` (except `example`/`sample`/`template`/`dist`), `*.pem`, `*.key`, `.opscrew`, `.git`, etc. | **Gap for unlocked `git-crypt` and custom encrypted paths:** `policy.ts:116-123` does **NOT** block: (1) `*.env` (like `prod.env`), `secrets.yaml`, `config/secrets.json`, or arbitrary paths listed in `.gitattributes` `filter=git-crypt` (which are **plaintext on disk** when the user's repo is unlocked!); (2) `.env.keys` (wait: `isSecretBasename(".env.keys")` DOES match `.env.` since `"keys"` is not in `ENV_TEMPLATE_SUFFIXES` — good! Confirmed at `policy.ts:118`!); (3) `age/keys.txt` or `*.agekey` (not in `SECRET_NAMES` or `SECRET_EXTENSIONS` at `policy.ts:80-110`!). An LLM running `Read`/`Grep` in an unlocked `git-crypt` repo can read plaintext secrets out of `config/secrets.yaml` and send them straight to the model API (violating Constitution IV)! |

### R2.3 `design` & `adapt` (`packages/agents/src/design/**`, `packages/agents/src/adapt/**`, `packages/iac-templates/src/docker/index.ts`)

| File & lines | Current behaviour | What happens today on encrypted repo files |
|---|---|---|
| `packages/iac-templates/src/docker/index.ts:353-395` & `packages/agents/src/design/dockerignore.ts:46-60` | `SECRET_FILE_PATTERNS` excludes `.env`, `.env.*` (with `!.env.example`), `*.pem`, `*.key`, `opscrew`, `.opscrew`, `.terraform`. | **Two opposite failures:** (1) In an **unlocked `git-crypt`** repo, plaintext secret files with non-`.env` names (`config/secrets.yaml`, `credentials.json`) are **NOT** in `.dockerignore`, so `docker build` silently bakes plaintext secrets into the container image! (2) Conversely, if a repo uses SOPS `*.enc.yaml` or `dotenvx` `.env.production` or `.env.keys`: `.env.keys` is excluded by `.env.*`, `.env.production` is excluded by `.env.*`, while `secrets.enc.yaml` / `secrets.sops.json` **is copied into the Docker build context** (ciphertext baked into image layers, unnecessary attack surface). |
| `packages/agents/src/adapt/prompts.ts:31-37` & `packages/agents/src/adapt/run.ts` | Code-change agent runs with `edit-repo` profile under `policy.ts`. | Same `policy.ts` gap as Analyst: in an unlocked `git-crypt` repo, non-`.env` decrypted files (`secrets.yaml`, `config/prod.json`) are readable by the Code-change agent and could enter LLM prompts. Also `adapt` has no awareness of `.sops.yaml`, `.gitattributes` `filter=git-crypt`, or `.env.keys`. |

### R2.4 `provision` & Deploy Workflows (`packages/agents/src/provision/**`, `packages/iac-templates/src/workflow/**`)

| File & lines | Current behaviour | What happens today on encrypted repo files |
|---|---|---|
| `packages/agents/src/provision/secrets.ts:241-285` | `buildAppEnvironment()` reads `.env` (prod) or `.env.<env>` (other envs) directly from the repo root (or `OPSCREW_APP_ENV_FILE`) and passes raw text to `assembleAppEnv()`. | **Fails unseen (ciphertext deployed as live env!):** if `.env` or `.env.production` is encrypted with SOPS or `dotenvx`, `assembleAppEnv` treats `DB_URL=ENC[AES256_GCM,...]` or `DB_URL=encrypted:...` as the **literal secret value**, offers it to the user, saves it in `.opscrew/app_values.json`, and uploads the ciphertext to `OPSCREW_APP_ENV` on the Git host — the deployed container starts with `ENC[...]` strings and crashes! If locked `git-crypt`, binary bytes fail parsing silently. |
| `packages/agents/src/provision/secrets.ts:508-799` & `packages/agents/src/provision/git-platform.ts:75-115` | `provision` uploads `OPSCREW_APP_ENV`, `OPSCREW_BUILD_SECRETS`, `OPSCREW_SERVICE_*_ENV`, `OPSCREW_SSH_PRIVATE_KEY`, etc. directly to the Git host's secret store (GitHub Actions / GitLab CI/CD variables / Forgejo / Gitea / Bitbucket / Azure DevOps). | **Violates R1 threat model if used for repo-encrypted secrets:** the Git host receives plaintext secret values. Today there is no mode where deploy jobs decrypt repo-committed encrypted files on the user's runner instead of pulling plaintext `OPSCREW_APP_ENV` from the Git host. |
| `packages/iac-templates/src/workflow/shared.ts:386-393, 557-579` & `packages/iac-templates/src/workflow/gitlab.ts:199-245` & `forgejo-gitea.ts:68-117` | `buildRunner(plan)` defaults to **GitHub-hosted** `ubuntu-latest` / `ubuntu-24.04-arm` unless `environment.build: runner` (`buildsOnRunner`); on GitLab, `runner: server` still runs `build` on GitLab's Docker-in-Docker hosted runners (`gitlab.ts:207-244`). | **Silent hosted-runner fallback:** if a project has encrypted repo files needed at build or deploy time and the user does not set `runner: host` (or `runner: server` for deploy-only), workflows run on hosted runners (which cannot hold the user's local key without uploading it to the Git host). |
| `packages/iac-templates/src/workflow/build.ts:547-576` & `packages/iac-templates/src/workflow/pipeline-shell.ts:285-350` | Build steps pass `OPSCREW_BUILD_ENV` and `OPSCREW_BUILD_SECRETS` from Git host secrets; Buildpacks (`removeSecretFiles`) strips `.env*`, `*.pem`, `*.key` from checkout. | Does not strip encrypted files (`*.enc.yaml`, `*.secret`, `.git-crypt/`) or decrypt build-time secrets on a self-hosted runner. In `pipeline-shell.ts:300-349`, `dockerBuildLines` writes secrets to `umask 077` files in `mktemp -d` with `EXIT` trap (`--secret id=...,src=...`) — a clean pattern that feature 116 can reuse when decrypting on `runner: host`! |
| `packages/iac-templates/src/workflow/env-files.ts:86-152` | Writes `app.env`, service `.env` files, and Grafana Alloy's `mask.re` directly from `$OPSCREW_APP_ENV` CI secrets. | If runtime env comes from decrypting an encrypted repo file on the runner instead of `$OPSCREW_APP_ENV`, `env-files.ts` and `maskFileWrite` need to read from the runner-decrypted stream (never echoing plaintext to logs) so `mask.re` still masks every secret in Grafana Alloy logs. |

### R2.5 `opscrew publish` (`packages/agents/src/publish/contents.ts` & `packages/connectors/github/src/git.ts`)

| File & lines | Current behaviour | What happens today on encrypted repo files |
|---|---|---|
| `packages/agents/src/publish/contents.ts:82-111` | `NEVER_SENT` blocks `.opscrew/`, `*.tfstate`, `.git-credentials`, `age/keys.txt`, `*.agekey`, private keys, and **every `.env*` file** except `PUBLIC_ENV_FILE` (`.env.example`/`.sample`/`.template`, `.env.vault`, `.env.d.ts`, `*.env.ts`). Only `secrets.sops.json` (`SOPS_COPY`) has an encrypted-verification exemption (`readablePart`, lines 494-544). | (1) **Blocks legitimate encrypted `.env` files:** SOPS-encrypted `.env` / `prod.env` and `dotenvx`-encrypted `.env` / `.env.production` are unconditionally blocked by `neverSent()`. (2) **`.env.keys` is blocked** (good — matches `ENV_FILE`!). (3) **`secrets.sops.json` verification (`SopsSectionSchema`, lines 460-481) is already an excellent template** for verifying that every leaf value in a SOPS JSON file is `ENC[AES256_GCM,...]` with no duplicate keys and no secret-shaped key names — but it only runs on `secrets.sops.json`, not on user SOPS YAML/JSON/dotenv files! |
| `packages/agents/src/publish/contents.ts:144-160, 211-251` & `packages/connectors/github/src/git.ts:75-100, 396-408` | For a repo with no commits yet (`firstCommit`), `publish` creates a temporary empty Git dir with `isolatedGitEnv` (`GIT_DIR=<tmp>`, `GIT_WORK_TREE=<root>`), which **intentionally ignores the project's `.git/config`** (so `filter.git-crypt.clean` is **NOT** active!), then runs `git add` (`treeOf`) directly on the working tree! | **CRITICAL SILENT PLAINTEXT LEAK RISK:** if a folder has `.gitattributes` with `filter=git-crypt` and no commit yet (or is initialized fresh), `firstCommit` using `isolatedGitEnv` bypasses `git-crypt clean` and would stage **raw plaintext** into the first commit! (If commits already exist, `publish` reads existing Git blob objects from `.git/objects` via `GIT_ALTERNATE_OBJECT_DIRECTORIES`, which are already encrypted if `git-crypt clean` ran when committed — unless a file was committed before `.gitattributes` took effect.) |
| `packages/agents/src/publish/contents.ts:328-358` | `checkContents` scans every blob across history with `secretsIn()` and counts `isUncheckedBinary(path, text)`. | `git-crypt` blobs (`\0GITCRYPT\0`), `git-secret` `*.secret`, and raw `*.age` files are counted as `binaries` (not scanned), without telling the user which ones are encrypted vs ordinary binary assets. User SOPS YAML/JSON files (`secrets.enc.yaml`) are NOT covered by `SOPS_COPY`, so quoted `ENC[...]` values trigger false-positive `secrets/generic-high-entropy` blocks in `publish`! |

### R2.6 Summary: What Fails Unseen Today

1. **Silent ciphertext deployment:** `provision` reads SOPS/`dotenvx` `.env` files as literal values and pushes `ENC[AES256_GCM,...]` or `encrypted:...` into `OPSCREW_APP_ENV` -> container crashes at boot with opaque errors.
2. **Silent plaintext exposure to LLM agents:** In an unlocked `git-crypt` repo, plaintext files not matching `.env*` / `*.pem` / `*.key` (e.g., `config/secrets.yaml`, `credentials.json`) bypass `policy.ts:isSecretPath()` and can be read by `analyze` or `adapt` LLM agents.
3. **Silent plaintext baked into Docker images:** Unlocked `git-crypt` non-`.env` files are not in `.dockerignore` (`SECRET_FILE_PATTERNS`) and get copied into container images by `COPY . .`.
4. **Silent plaintext first-commit leak in `opscrew publish`:** `isolatedGitEnv` disables `.git/config` filter drivers, so a pre-first-commit `git-crypt` repo would commit plaintext instead of ciphertext (partially mitigated only if secret rules happen to fire on the plaintext).
5. **Silent detection degradation:** `detect` silently drops encrypted YAML/JSON configs or parses `DB_CONNECTION=ENC[...]` as a literal string, missing services or producing wrong `plan.yaml` variables.
6. **Noisy critical false positives in `scan` & `publish`:** Properly encrypted SOPS `.env`/JSON and `dotenvx` `.env` files fail `opscrew scan` with critical `secrets/committed-env` and high `secrets/generic-high-entropy` (and `gitleaks`), teaching users to ignore scan errors or add broad `scan.yaml` ignores that hide real leaks!
7. **Silent fallback to Git-host secrets / hosted runners:** Nothing stops a workflow from using hosted runners or storing decrypted values in Git host CI secrets when the repo holds encrypted files.

---

## R3. Tools People Use (Official Sources, Read 2026-12-27)

### R3.1 SOPS (with `age`; plus PGP / KMS notes)

- **Official sources:** `SOPS /README.rst`, `SOPS /cmd/sops/subcommand/exec/exec.go`, `SOPS /cmd/sops/subcommand/exec/exec_unix.go`, `SOPS /cmd/sops/formats/formats.go`, `SOPS /stores/dotenv/store.go`, `SOPS /stores/flatten.go`, `SOPS /stores/json/store.go`, `SOPS /config/config.go`; `AGE /age.md`, `FiloSottile/age` v1.4.0 release notes (all read 2026-12-27); OpsCrew's existing [078 research](../078-post-quantum-age/research.md) & `packages/core/src/tools/sops.ts`.
- **Status & licence:** Active (`getsops/sops` v3.13.3 released 2026-07-23, commits through 2026-12-27; MPL-2.0). OpsCrew **already pins and uses `sops` v3.13.3** and `age` (including post-quantum `age1pq1…` / `AGE-SECRET-KEY-PQ-1…` X-Wing keys, feature 078).
- **How a file is recognised:**
  - **Config:** `.sops.yaml` at repo root or parent directories with `creation_rules:` (`path_regex`, `age`, `pgp`, `kms`, `gcp_kms`, `azure_keyvault`, `hc_vault_transit_uri`, `key_groups`, `encrypted_regex`, `unencrypted_regex`, `encrypted_suffix`, `unencrypted_suffix`, `mac_only_encrypted` — `SOPS /config/config.go`).
  - **YAML / JSON / INI:** top-level `sops` metadata object containing `mac: ENC[AES256_GCM,...]`, `version`, `lastmodified`, and at least one key source (`age`, `kms`, `gcp_kms`, `azure_kv`, `hc_vault`, `pgp`); encrypted leaf values have the exact form `ENC[AES256_GCM,data:<b64>,iv:<b64>,tag:<b64>,type:<str|int|float|bool|bytes|comment>]` (`SOPS /README.rst`; OpsCrew already validates the age subset in `packages/agents/src/publish/contents.ts:454-481`).
  - **Dotenv (`.env`):** SOPS flattens the `sops` metadata object into flat env lines prefixed `sops_` using `__map_` and `__list_` separators (`SOPS /stores/dotenv/store.go`, `SOPS /stores/flatten.go`), e.g. `sops_age__list_0__map_recipient=age1...`, `sops_age__list_0__map_enc=...`, `sops_mac=ENC[AES256_GCM,...]`, `sops_version=3.13.3`. Note from `SOPS /cmd/sops/formats/formats.go:46-48`: `IsEnvFile(path)` checks `strings.HasSuffix(path, ".env")` ONLY — so `.env.production` is treated as **Binary** unless `--input-type dotenv --output-type dotenv` is passed!
  - **Binary:** Any file whose extension is not `.yaml`/`.yml`/`.json`/`.env`/`.ini` defaults to `BinaryStore` (`SOPS /stores/json/store.go`), which wraps the entire raw bytes inside a JSON envelope with a single `"data": "ENC[AES256_GCM,...]"` key plus the `"sops"` metadata object.
- **How it is opened without writing plain text to disk:**
  - **`sops decrypt` (`sops -d`):** writes decrypted content to **`stdout`**; reads key from `SOPS_AGE_KEY` (env var, never disk or argv), `SOPS_AGE_KEY_FILE`, or `SOPS_AGE_KEY_CMD`. OpsCrew already uses this exact pipe pattern in `packages/core/src/tools/sops.ts:68-105` (stripping inherited `SOPS_*` vars first).
  - **`sops exec-env <file> <cmd>`** (`SOPS /cmd/sops/subcommand/exec/exec.go:123-173`): decrypts in memory and passes key-value pairs directly in `cmd.Env` — **never touches disk**. Works on Linux, macOS, and Windows (`--same-process` uses `syscall.Exec` on Unix and is refused on Windows).
  - **`sops exec-file <file> <cmd>`** (`SOPS /cmd/sops/subcommand/exec/exec.go:57-121`, `exec_unix.go:25-44`): creates a temp dir via `os.MkdirTemp("", ".sops")` (under `$TMPDIR`, **not** `/dev/shm` unless `TMPDIR=/dev/shm`). On Unix, default mode creates a **named pipe (FIFO)** via `syscall.Mkfifo(tmpfn, 0600)` and streams plaintext asynchronously (`go WritePipe`), so plaintext does not hit disk blocks. **Caveats:** (1) tools that seek or read a file twice (such as Docker `--env-file` in some versions or multi-pass readers) fail on a FIFO and require `--no-fifo`; (2) `--no-fifo` writes plaintext to a real `0600` temp file in `os.MkdirTemp("", ".sops")` removed via `defer os.RemoveAll(dir)` (which does **not** run if the process is `SIGKILL`ed); (3) **on Windows**, `exec.go:64-67` logs a warning (`no fifos on windows, use --no-fifo next time`) and **silently falls back to writing a real temp file on disk**!
- **Key visibility without decrypting:** **YES** for YAML, JSON, INI, and dotenv! SOPS encrypts *values* while keeping **structural keys in plain text** (`DATABASE_URL=ENC[...]`). This is a major advantage for OpsCrew: `detect` and `design` can extract every variable name (and verify every value is encrypted) **without ever holding the decryption key**. (Exception: `BinaryStore` hides everything under `"data"`.)
- **Multi-device / runner sharing & PQ readiness:** Native multi-recipient `age` list in `.sops.yaml`; supports hybrid post-quantum `age1pq1…` keys (v3.12.0+, verified in [078 research](../078-post-quantum-age/research.md)). PGP and cloud KMS (`kms`, `gcp_kms`, `azure_kv`, `hc_vault`) also exist in SOPS, though cloud KMS keys imply trusting that cloud's IAM/KMS rather than keeping the key solely on the user's runner; PGP requires a GPG keyring on the runner.
- **What fails unseen today:**
  1. Forgetting `sops -e` before committing -> plaintext committed silently (must be caught by `scan` and `publish`).
  2. Partial encryption: adding a new plaintext key-value line to an already-encrypted SOPS file, or misconfigured `unencrypted_regex` / `encrypted_regex` in `.sops.yaml` leaving a secret unencrypted (SOPS's MAC only detects tampering of encrypted/MAC-covered fields; a new unencrypted key added before `sops` runs or under `unencrypted_suffix` stays plaintext).
  3. Naming a file `.env.production` without `--input-type dotenv`: SOPS silently encrypts it as a JSON `BinaryStore` blob (`{"data":"ENC[...]","sops":{...}}`), breaking dotenv expectations.
  4. Mixing legacy X25519 (`age1…`) and hybrid PQ (`age1pq1…`) recipients in `.sops.yaml`: SOPS calls `age.Encrypt` per recipient so age's mixing guard does not trigger, silently downgrading confidentiality to classical X25519 (verified in [078 research](../078-post-quantum-age/research.md) R4).
  5. `sops exec-file` on Windows silently falls back from FIFO to a disk temp file (`exec.go:64-67`).

### R3.2 `git-crypt`

- **Official sources:** `GC /README.md`, `GC /crypto.hpp`, `GC /commands.cpp` (v0.8.0, released 2025-09-23; GPL-3.0; read 2026-12-27).
- **Status & licence:** Maintained slowly (v0.8.0 released 2025-09-23, latest commit `8c7a90ff`). **GPL-3.0** — per Constitution Technology & Security Constraints, may only be invoked as an optional external binary, never linked.
- **How a file is recognised:**
  1. **`.gitattributes`** rules matching path patterns with `filter=git-crypt diff=git-crypt` (or named key `filter=git-crypt-<name> diff=git-crypt-<name>`).
  2. **10-byte magic header in encrypted Git blobs:** `\x00GITCRYPT\x00` followed by a 12-byte synthetic IV / nonce (`Aes_ctr_encryptor::NONCE_LEN = 12`, derived from HMAC-SHA1 of the plaintext, then AES-256-CTR ciphertext; verified in `GC /crypto.hpp` & `GC /commands.cpp`).
  3. **`.git-crypt/` directory** in the repo holding GPG-encrypted symmetric key files (`.git-crypt/keys/default/0/<fpr>.gpg`) when using GPG mode.
- **How it opens files (disk vs in-memory):**
  - **Normal workflow (`git-crypt unlock`):** decrypts the symmetric key into `.git/git-crypt/keys/default`, configures `.git/config` clean/smudge filters, and runs `git checkout` — **writing decrypted plain text directly into the working tree on disk!** This directly exposes plaintext on disk to `docker build`, `opscrew scan`, and LLM agents (`analyze`/`adapt`).
  - **No-disk / pipe decryption (`git-crypt smudge`):** Verified directly in `GC /commands.cpp` (`int smudge`): `git-crypt smudge [--key-name=NAME] [--key-file=PATH]` reads ciphertext from `stdin` and calls `decrypt_file_to_stdout(...)`, writing decrypted bytes to **`stdout`** without unlocking the working tree! Thus `git show HEAD:<path> | git-crypt smudge --key-file=<runner-key-file>` CAN decrypt a single file in memory/pipe without touching the working tree.
- **Key visibility without decrypting:** **NO.** `git-crypt` encrypts the entire file blob opaquely (deterministic AES-256-CTR). When locked, OpsCrew cannot read variable names, YAML structure, or even distinguish keys from values.
- **What fails unseen today:**
  1. **Silent exit-0 passthrough in `git-crypt smudge`!** Verified in `GC /commands.cpp`: if `stdin` does NOT begin with `\0GITCRYPT\0`, `smudge` logs a warning to stderr (`git-crypt: Warning: file not encrypted`), **copies the plaintext verbatim to `stdout`, and returns exit code `0`!** Any automation checking only exit code silently accepts unencrypted files.
  2. **Forgetting or misordering `.gitattributes` rules** -> `git add` silently commits plaintext; `git-crypt status` must be run to detect unencrypted files that should have been encrypted.
  3. **Bypassing `.git/config` filters** (as OpsCrew's own `publish` `isolatedGitEnv` does today — see R2.5!) -> silently commits plaintext working-tree files into Git objects!
  4. **Unlocked working tree leaves plaintext on disk** -> `docker build`, `opscrew scan`, and `analyze`/`adapt` LLM tools can read or bake plaintext secrets.
  5. **No cryptographic key revocation** (`GC /README.md` Limitations): all collaborators share one symmetric key per key-name; removing a GPG user requires rotating to a new key and rewriting/re-encrypting history.
  6. **Metadata leakage** (`GC /README.md`): does not hide file names, file lengths, when a file changes, or whether two files are identical (deterministic IV).

### R3.3 `git-secret`

- **Official sources:** `GS /README.md`, `GS /src/commands/git_secret_cat.sh`, `GS /src/_utils/_git_secret_tools.sh` (latest release v0.5.0 on 2022-06-05; commits through `46cc385a` on 2026-12-21; MIT; read 2026-12-27).
- **Status & licence:** MIT, bash-based wrapper around GnuPG (`gpg`). **No tagged release in 4.5 years** (v0.5.0 was June 2022), though sporadic maintenance commits continue on `master` (latest 2026-12-21).
- **How a file is recognised:**
  1. **`.gitsecret/paths/mapping.cfg`** listing tracked secret file paths (with optional SHA-256 checksums for `hide -m`).
  2. **`.gitsecret/keys/`** containing the GPG public keyring (`pubring.kbx` / `pubring.gpg`, `trustdb.gpg`).
  3. **Encrypted sibling files** ending in `.secret` (configurable via `SECRETS_EXTENSION`, default `.secret` — `GS /src/_utils/_git_secret_tools.sh`), containing standard OpenPGP encrypted data; plaintext counterparts must be listed in `.gitignore`.
- **How it opens files:**
  - **`git secret reveal`:** decrypts every mapped `*.secret` file and **writes plaintext files to disk** in the working tree.
  - **`git secret cat <filename>`** (`GS /src/commands/git_secret_cat.sh`): calls `_decrypt "$path" "0" ...` (`write-to-file = 0`), printing decrypted plaintext to **`stdout`** without writing a plaintext file to disk. Requires a local GPG keyring (`gpg`) with the private key (and passphrase/gpg-agent if protected).
- **Key visibility without decrypting:** **NO.** Each `*.secret` file is an opaque OpenPGP-encrypted blob.
- **What fails unseen today:**
  1. Plaintext left on disk after `git secret reveal` (must remember to delete or keep `.gitignore` intact; also exposed to `docker build` and LLM agents).
  2. `.gitignore` drift: if a plaintext file is removed from `.gitignore` or `git add -f`'d, plaintext is committed beside `*.secret`.
  3. `git secret hide` forgotten after editing plaintext -> committed `*.secret` silently stays stale while local plaintext changed.
  4. GPG keyring friction on headless self-hosted runners (gpg-agent, pinentry, trustdb, key expiry).

### R3.4 `dotenvx`

- **Official sources:** `DX /README.md`, `DX /src/lib/helpers/cryptography/decryptKeyValue.js`, `DX /src/lib/helpers/cryptography/isDotenvPublicKey.js`, `DX /src/lib/helpers/cryptography/isPlainKey.js`, `DX /src/lib/helpers/cryptography/mutateKeysSrc.js`, `DX /src/lib/helpers/dotenvPrivateKeyNames.js`, `DX /src/lib/transforms/encrypt.js`, `DX /src/cli/actions/encrypt.js`, `DX /src/cli/actions/run.js`, `DX /src/cli/actions/get.js`, `https://dotenvx.com/docs/advanced/encrypt`, `https://dotenvx.com/docs/env-keys-file` (v2.38.2, released 2026-10-20; commits through 2026-12-27; BSD-3-Clause; read 2026-12-27).
- **Status & licence:** Very active (`dotenvx/dotenvx` v2.38.2; BSD-3-Clause). Note: v2 adds optional commercial/keychain features (`armor`, `keychain`, `custodyTransfer`), while core local encrypt/decrypt/run/get stays BSD-3-Clause OSS.
- **How a file is recognised:**
  1. **Header variable** matching `/^DOTENV_PUBLIC_KEY/` (`isDotenvPublicKey.js`), e.g. `DOTENV_PUBLIC_KEY="03..."` or `DOTENV_PUBLIC_KEY_PRODUCTION="02..."`, holding a hex-encoded secp256k1 public key (`02`/`03` + 64 hex chars compressed, or `04` + 128 hex chars uncompressed — `DX /src/lib/transforms/encrypt.js:76`).
  2. **Encrypted values** prefixed with `encrypted:` (`const PREFIX = 'encrypted:'` in `DX /src/lib/helpers/cryptography/decryptKeyValue.js:5`, decrypted by `@dotenvx/primitives` using ECIES over secp256k1 + AES-256-GCM). *(Note: web summaries of newer dotenvx docs also mention a `DOTENV-CIPHERTEXT-3-SECP256K1-...` prefix; this was **NOT** seen in `decryptKeyValue.js` at v2.38.2 — marked **`UNVERIFIED`** until `@dotenvx/primitives` is inspected.)*
  3. **Private key file:** `.env.keys` (gitignored, written with `DOTENV_PRIVATE_KEY*=` entries and a `DO NOT commit to source control` banner — `mutateKeysSrc.js`).
- **How it opens files without writing plain text to disk:**
  - **`dotenvx run -- <cmd>`** (`DX /src/cli/actions/run.js`): reads the encrypted `.env*` file, decrypts values **in memory** using `DOTENV_PRIVATE_KEY*` from the process environment (or `.env.keys`), injects them into the child process environment, and never writes decrypted `.env` files to disk.
  - **`dotenvx get`** (`DX /src/cli/actions/get.js`): decrypts and prints individual keys or formatted key-value output to **`stdout`** without writing plaintext to disk.
  - Supports comma-separated private keys in `DOTENV_PRIVATE_KEY*` (`privateKey.split(',')` in `decryptKeyValue.js:23`) for key rotation fallback.
- **Key visibility without decrypting:** **YES!** Just like SOPS dotenv, all variable names (`DATABASE_URL`, `STRIPE_SECRET_KEY`) remain readable in plain text in `.env` / `.env.production`, so OpsCrew's `detect` and `design` can read variable names without holding `DOTENV_PRIVATE_KEY`.
- **What fails unseen today:**
  1. **Single keypair per `.env*` file** (`encrypt.js:100`: `publickeys(row.envSrc)[0]`): unlike SOPS+age, there is no multi-recipient public-key list in OSS `.env` encryption. Every machine and runner that decrypts `.env.production` must hold the same `DOTENV_PRIVATE_KEY_PRODUCTION`.
  2. **Forgetting `dotenvx encrypt`** after editing `.env` -> plaintext committed silently. Also `dotenvx encrypt` intentionally leaves keys ending in `_PLAIN` (`isPlainKey.js`) or exempted by schema in plaintext; a misnamed secret key stays plaintext silently.
  3. **`.env.keys` accidentally committed** -> leaks all `DOTENV_PRIVATE_KEY*` values directly to the Git host. (OpsCrew's `secops/rules/secrets.ts` does not yet have a dedicated `DOTENV_PRIVATE_KEY` token rule, though `envFinding` catches `.env.keys` if tracked; `publish/contents.ts` blocks `.env.keys` via `ENV_FILE`.)
  4. **OpsCrew's `scan` and `publish` break on it today:** `isEnvFile` flags `.env` / `.env.production` as `secrets/committed-env` (critical) and `secrets/generic-high-entropy` (high), and `publish` refuses to push `.env*` files.

### R3.5 Other Common Patterns (Out of Scope or Detection-Only in v1)

| Pattern | Recognition signature (official source) | Assessment for OpsCrew 116 |
|---|---|---|
| **Raw `age` encrypted files (`*.age`)** | ASCII header line `age-encryption.org/v1\n` (or armored `-----BEGIN AGE ENCRYPTED FILE-----`) (`AGE /age.md`, read 2026-12-27). | **Detection-only in v1** (or optional binary-file decrypt later): opaque blob — keys cannot be read without decrypting. OpsCrew's `scan` and `publish` should recognise the header so they don't report opaque ciphertext as an unknown binary or false-positive secret, and should refuse to deploy an unconfigured `*.age` file silently. |
| **Ansible Vault** | First line `$ANSIBLE_VAULT;1.1;AES256` (or `$ANSIBLE_VAULT;1.2;AES256;<vault-id>`) (`ANS /lib/ansible/parsing/vault/__init__.py`, read 2026-12-27: `b_HEADER = b'$ANSIBLE_VAULT'`). | **Detection-only / out of scope in v1:** primarily used in Ansible playbooks, not app repos OpsCrew deploys; detect header to avoid false positives in `scan` / `publish`. |
| **Kubernetes Sealed Secrets / External Secrets** | `kind: SealedSecret` (`bitnami.com/v1alpha1`) / `kind: ExternalSecret` (`external-secrets.io/...`). | **Out of scope:** Kubernetes-cluster-bound (`111` is a separate feature); controller decrypts inside the cluster, not on a VPS runner. |

---

## R4. Design Implications for OpsCrew `116` (Recommendations for `plan.md`)

### R4.1 Tool Comparison Matrix

| Criterion | **SOPS + `age`** | **`dotenvx`** | **`git-crypt`** | **`git-secret`** |
|---|---|---|---|---|
| **File formats** | YAML, JSON, dotenv, INI, binary | `.env*` only | Any file (opaque blob) | Any file (opaque `*.secret` blob) |
| **Detection reliability** | **Very high** (`sops` metadata + `ENC[AES256_GCM,...]` + `.sops.yaml`) | **Very high** (`DOTENV_PUBLIC_KEY*` + `encrypted:` values) | **High** (`.gitattributes` + `\0GITCRYPT\0` header; ambiguous when unlocked!) | **High** (`.gitsecret/paths/mapping.cfg` + `*.secret`) |
| **Key names visible without decrypting?** | **Yes** (YAML/JSON/INI/dotenv) | **Yes** (`.env*`) | **No** (opaque blob) | **No** (opaque blob) |
| **No-disk decryption (pipe / memory)?** | **Yes** (`sops decrypt` to stdout; `sops exec-env` in-memory; `exec-file` FIFO on Unix only) | **Yes** (`dotenvx run` in-memory; `dotenvx get` to stdout) | **Plumbing only** (`git show ... \| git-crypt smudge --key-file=...`; normal `unlock` writes plaintext to disk!) | **Yes** (`git secret cat` to stdout; normal `reveal` writes plaintext to disk!) |
| **Multi-device & per-runner key sharing** | **Native asymmetric multi-recipient** (`.sops.yaml` `age:` list; PQ `age1pq1…`) | **Single private key per env file** (shared secret across devices/runners) | GPG multi-user (shared symmetric key underneath, no revocation) or exported symmetric key | GPG multi-recipient (requires GPG keyring on runner) |
| **OpsCrew already ships/pins it?** | **Yes** (`sops` v3.13.3 + `age` PQ in `@opscrew/core`) | No (new external binary / npm tool) | No (GPL-3.0 external binary only) | No (bash + `gpg` external binary) |
| **Silent-plaintext failure modes** | Unencrypted leaf added to SOPS file; forgetting `sops -e`; `.env.production` encrypted as binary; mixed PQ+legacy recipients | Forgetting `dotenvx encrypt`; `*_PLAIN` key; committing `.env.keys` | **`smudge` exits 0 on plaintext**; `.gitattributes` miss; `isolatedGitEnv` bypassing clean filter; unlocked working tree read by Docker/LLM | Plaintext left on disk after `reveal`; `.gitignore` drift; stale `*.secret` |
| **Maintenance & licence** | Active; MPL-2.0 | Very active; BSD-3-Clause | Slow (0.8.0 in 2025-09); GPL-3.0 | Stagnant releases (v0.5.0 in 2022-06); MIT |

### R4.2 Recommended v1 Support Priority & Fail-Closed Rules

1. **Tier 1 (Full v1 support: `scan`, `detect`/`design`, `publish`, and runner-side deploys): SOPS + `age` (first) and `dotenvx` (second).**
   - **SOPS + `age`** is the natural primary format: OpsCrew already pins `sops` v3.13.3 and supports post-quantum `age1pq1…` keys (078), SOPS works on `.env`, `.yaml`, and `.json`, exposes variable names without decrypting, decrypts cleanly over pipes (`sops decrypt` -> stdout), and supports multi-recipient public-key lists per device/runner with zero shared private keys.
   - **`dotenvx`** is the most common `.env`-only encryption tool in modern JS/web repos ("vibe coder" / Next.js / Vite audience), exposes variable names without decrypting, and decrypts cleanly in-memory (`dotenvx get` / `dotenvx run`). Its main caveat (shared single `DOTENV_PRIVATE_KEY` across devices/runners) should be stated plainly in design/guide output.
2. **Tier 2 (v1 Detection + Fail-Closed Guardrails; optional later deploy support): `git-crypt` and `git-secret`.**
   - Both write plaintext directly to the working tree in normal usage, hide all variable names when locked, and (`git-crypt`) require GPG or a non-revocable shared symmetric key.
   - In v1, OpsCrew MUST **detect** `.gitattributes` `filter=git-crypt` / `\0GITCRYPT\0` and `.gitsecret/paths/mapping.cfg` so that:
     - `opscrew publish` **never** silently commits plaintext from an unlocked `git-crypt` working tree via `isolatedGitEnv` (refuse pre-first-commit `git-crypt` repos or verify blobs carry `\0GITCRYPT\0`!);
     - `policy.ts` (`isSecretPath`) dynamically blocks paths matched by `.gitattributes` `filter=git-crypt` and `.gitsecret/paths/mapping.cfg` (plus `age/keys.txt`, `*.agekey`) so LLM agents (`analyze`, `adapt`) can never read unlocked plaintext files;
     - `.dockerignore` protective rules warn/block unlocked `git-crypt` / `git-secret` plaintext paths from entering the build context;
     - `scan` reports clear, accurate findings instead of silent binary skips or confusing `committed-env` errors;
     - `provision`/`design` clearly tells the user whether `git-crypt`/`git-secret` deploy decryption is supported or must be converted/configured explicitly — never falling back silently!
3. **Mandatory Fail-Closed Rules (across ALL supported tools):**
   - **Never fall back to plaintext unseen:**
     - Before `publish` or deploy, verify **every** value in a SOPS file is `ENC[AES256_GCM,...]` (generalising `publish/contents.ts:readablePart()` to YAML/JSON/dotenv, honouring only explicitly allowlisted non-secret keys — never allowing unencrypted secret-named keys!) and verify **every** non-public/non-`_PLAIN` value in a `dotenvx` file starts with `encrypted:`. If any value is plaintext, **stop and fail closed**.
     - If `git-crypt smudge` is ever invoked, **pre-check the 10-byte `\0GITCRYPT\0` magic header** before piping to `smudge` (never rely on `smudge`'s exit code, since it exits `0` on plaintext!).
     - If `.env` / `.env.<env>` is encrypted, `provision`'s `buildAppEnvironment()` MUST **refuse** to parse ciphertext strings (`ENC[...]`, `encrypted:...`) as literal values!
   - **Refuse hosted runners & Git-host secret upload when repo-encrypted files are deployed:**
     - Any environment configured to deploy from encrypted repo files MUST require a self-hosted runner (`environment.runner: server` for deploy-only encrypted files; `runner: host` or `runner: local` if build-time secrets are also decrypted from the repo) AND a **private** repository (per 102 FR-10215).
     - Refuse GitHub-hosted / GitLab.com / Bitbucket / Azure-hosted runners before writing or applying any plan.
     - Never upload the repo decryption key (`SOPS_AGE_KEY`, `DOTENV_PRIVATE_KEY`, `git-crypt` key) or decrypted values from those files to the Git host's CI secret store.
   - **Keep OpsCrew's own files, logs, and AI prompts free of decrypted values (Constitution IV):**
     - `detect` and `design` read **key names only** from encrypted SOPS / `dotenvx` files (stripping SOPS `sops_*` metadata keys and `DOTENV_PUBLIC_KEY*` so they never pollute `facts.envVars` or `plan.yaml`).
     - In CI on the runner, decrypt via stdout pipes (`sops decrypt`, `dotenvx get`) with `set +x`, write directly to `umask 077` `app.env` (or `mktemp -d` `0700` BuildKit secret files with `EXIT` trap as `pipeline-shell.ts` already does), and feed runtime values into Grafana Alloy's `mask.re` (`env-files.ts`).
     - Add `AGE-SECRET-KEY-(?:PQ-)?1...` and `DOTENV_PRIVATE_KEY` checks to `packages/secops/src/rules/secrets.ts` (parity with `redact.ts` and `publish/contents.ts`).

### R4.3 Open Questions for `spec.md` / `plan.md`

1. **Coexistence of repo-encrypted secrets with OpsCrew-generated secrets (`db.env`, `DATABASE_URL`, `OPSCREW_SSH_PRIVATE_KEY`):** When an app uses feature 116 so the Git host never sees app secrets, what about OpsCrew's own generated `db.env` / `OPSCREW_APP_ENV` / deploy SSH key? With `runner: server`, deploy runs locally on the server (no SSH key needed on Git host!), and `app.env` can be merged on the server/runner from (a) decrypted repo file + (b) locally kept/generated service credentials. Decide in `spec.md` whether v1 replaces `OPSCREW_APP_ENV` completely when repo-encrypted env files are configured, or merges them (keeping OpsCrew-generated DB passwords off the Git host too!).
2. **How the runner receives its decryption key:** Option A: OpsCrew's hash-approved host plan generates a dedicated `age1pq1…` keypair **on the runner** (private key `0600` in runner-only path or systemd `LoadCredential`, never leaves the runner) and prints the public `age1pq1…` recipient for the user to add to `.sops.yaml` + `sops updatekeys`. Option B: user installs their own key at a declared path on the runner (`environment.repoEncryption.keyFile` or systemd credential). Option A is strictly better for SOPS+age (zero private key transmission, per-runner revocation); Option B is required for `dotenvx` (single shared private key).
3. **SOPS binary on the runner:** Pin `sops` v3.13.3 by SHA-256 (OpsCrew already has the pinned SOPS fetch infrastructure in `packages/core/src/tools/sops.ts` and `packages/agents/src/secrets/store.ts`) vs requiring `sops` / `dotenvx` pre-installed on the runner.
4. **Encrypted non-`.env` config files (e.g. `config/secrets.enc.yaml`):** Does v1 support only encrypted dotenv files (mapped into `app.env` / build secrets), or also mounting decrypted config files (e.g. YAML/JSON) into the container at runtime?
5. **Local `opscrew provision` / `values` UX:** When a repo uses encrypted files as its source of truth for app values, `opscrew values set` and `provision` prompts should either be bypassed for keys owned by the encrypted repo file or tell the user to edit the encrypted file with `sops` / `dotenvx` directly, avoiding dual sources of truth.

---

## R5. Unconfirmed / Needs Verification

| Item | Why it is `UNVERIFIED` | How to verify before / during implementation |
|---|---|---|
| `dotenvx` v2 `DOTENV-CIPHERTEXT-3-SECP256K1-...` ciphertext format | Web search summaries of `dotenvx.com` mentioned `DOTENV-CIPHERTEXT-3-SECP256K1-...`, whereas `dotenvx/dotenvx` v2.38.2 `src/lib/helpers/cryptography/decryptKeyValue.js` checks only `const PREFIX = 'encrypted:'` and delegates to `@dotenvx/primitives`. | Inspect `@dotenvx/primitives` source (not fetched here) or run `dotenvx encrypt` with the pinned v2.38.2 release to confirm whether `encrypted:` is still the sole prefix or whether a v3 ciphertext prefix exists in `@dotenvx/primitives`. |
| Forgejo Actions live log-masking & secret-API edge cases as of 2026-12-27 | `code.forgejo.org` served an Anubis proof-of-work challenge to direct HTTP fetches on 2026-12-27 (not bypassed per policy); Forgejo facts here rely on OpsCrew's own [102 research](../102-publish-to-git-hosts/research.md) (read 2026-12-23). | Verify Forgejo's current secret masking limits (multi-line, min length) from a local git clone of `forgejo/runner` or interactive docs check if needed. |
| `sops exec-file` FIFO compatibility with `docker compose --env-file` & `docker build --secret` across Linux kernels / BuildKit versions | Official `SOPS /cmd/sops/subcommand/exec/exec_unix.go` confirms `syscall.Mkfifo(tmpfn, 0600)`, but whether BuildKit / Docker Compose reads a FIFO in one pass without `seek`/`stat` size checks was not tested live. | Prefer `sops decrypt` to stdout piped directly into `umask 077` `app.env` on the server (or `mktemp -d` `0700` with `EXIT` trap on `runner: host`, matching `pipeline-shell.ts:292-349`), or run a live Docker/BuildKit test before relying on `sops exec-file` FIFOs. |
| `sops decrypt --input-type dotenv --output-type dotenv` round-trip with hybrid `age1pq1…` keys | Confirmed in Go source (`SOPS /stores/dotenv/store.go`, `SOPS /age/keysource.go`, [078 research](../078-post-quantum-age/research.md) R3), not executed against a live `sops` v3.13.3 binary here. | Run an end-to-end fixture test with `sops` v3.13.3 + `age1pq1…` encrypting/decrypting `.env`, `.yaml`, and `.json` files. |
| Exact `gitleaks` v8.30.1 false-positive rate on SOPS `ENC[AES256_GCM,...]` and `dotenvx` `encrypted:...` files | Confirmed from `GLK /config/gitleaks.toml` that neither format is in gitleaks's default `[allowlist]`, but gitleaks was not executed against fixture SOPS/`dotenvx` files here. | Run `gitleaks dir` against fixture SOPS (YAML/JSON/dotenv) and `dotenvx` files in a test during implementation to verify whether `generic-api-key` triggers and needs filtering in `packages/secops/src/external/gitleaks.ts`. |
| GitHub / GitLab / Bitbucket / Azure DevOps exact archive download & PR diff handling for encrypted blobs | Confirmed from standard Git object model (`git-crypt` clean/smudge filters are client-side only; SOPS and `dotenvx` store ciphertext in blobs), not live-tested against each host's web archive endpoint. | Low risk (server-side `git archive` never runs client `git-crypt` smudge filters); verify only if any host adds server-side filter hooks (none documented). |
