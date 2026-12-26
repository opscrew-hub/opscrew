# Running OpsCrew in GitHub Actions

OpsCrew can run inside your repository's own GitHub Actions — driven from the hosted OpsCrew
dashboard or your own `workflow_dispatch` workflow — without installing OpsCrew on your computer.
Every safety rule stays enforced inside OpsCrew: infrastructure changes still require an exact
SHA-256 plan hash, destructive changes still require the resource name, and plaintext secrets never
leave GitHub.

## Two-run plan and apply model

A single workflow run never pauses waiting for a human to click Approve (which would either require
GitHub Enterprise on private repositories or burn paid Actions minutes while idle). Instead, every
change runs as two short dispatches:

1. **Plan run (`--plan-only --report opscrew-report.json`):** computes every plan, runs policy
   checks, mutates nothing, and writes a versioned, redacted `report.json` (`schemaVersion: 1`)
   with `status: "needs-approval"`, each plan's SHA-256 `planHash`, cost delta, policy results, and
   whether a typed confirmation name is required (`needsConfirm`, `confirmPhrase`).
2. **Apply run (`--approve <hash>` [and `--confirm <name>`] `--report opscrew-report.json`):**
   re-plans against live state and refuses with `PLAN_HASH_MISMATCH` if anything drifted since the
   plan run.

Supported `--plan-only` commands include `provision`, `destroy`, `promote`, `rollback`, `restore`,
`rotate`, `retarget`, `secure --close-public-ssh|--open-public-ssh`, `addon enable|disable`,
`portainer enable|disable`, `start`, `stop`, `restart`, `values set|unset`,
`shares join`, and [`benchmark`](benchmark.md#in-scripts-and-for-the-dashboard).

To put a second app on the server OpsCrew created for a first app, from Actions runs in both
repositories, see
[From GitHub Actions or without the first app's folder](shared-server.md#from-github-actions-or-without-the-first-apps-folder).

`opscrew design` in a workflow keeps the design option the plan records, and stops without changing
the plan when it can't: see
[Designing an environment again](environments.md#designing-an-environment-again).

## Global flags for Actions runs

Pass these flags before the subcommand (or set the matching environment variables):

| Flag | Environment variable | Purpose |
|---|---|---|
| `--report <path>` | `OPSCREW_REPORT_PATH` | Atomically write a redacted `report.json` (`schemaVersion: 1`) on every outcome (`ok`, `needs-approval`, `failed`), including per-run AI costs from `.opscrew/costs.jsonl`. |
| `--secrets-key-id <id>` | `OPSCREW_SECRETS_KEY_ID` | Non-secret GitHub Actions repository public key ID. |
| `--secrets-key <base64>` | `OPSCREW_SECRETS_KEY` | Non-secret base64 Curve25519 repository public key. |
| `--env-secrets-key-id <id>` | `OPSCREW_ENV_SECRETS_KEY_ID` | Non-secret GitHub Actions environment public key ID. |
| `--env-secrets-key <base64>` | `OPSCREW_ENV_SECRETS_KEY` | Non-secret base64 Curve25519 environment public key. |
| `--env-secrets-name <name>` | `OPSCREW_ENV_SECRETS_NAME` | Required whenever `--env-secrets-key*` is set: exact GitHub environment name the key belongs to. |

Set `OPSCREW_ACTIONS_RUN=1` in the workflow environment so commands and plans that require your own
computer (`localhost`, home hosting `target.home`, `mcp`, `vpn`, `secrets folder`) fail fast with a
clear next step instead of trying to touch a local machine. Sealed secret key flags require
`--report <path>` (or `OPSCREW_REPORT_PATH`) so sealed secrets are never silently discarded.

## Sealed-box secret handoff

A workflow's `GITHUB_TOKEN` cannot write or delete repository or environment secrets. When
`--secrets-key-id` and `--secrets-key` (plus environment keys and `--env-secrets-name` when using
GitHub Environments) are supplied:

- OpsCrew seals each generated or updated secret locally with libsodium `crypto_box_seal` to
  GitHub's public key and emits **only ciphertext** in `report.json`'s `secrets[]` array:
  `{ name, keyId, encryptedValue, place }`.
- Secret removals (such as `values unset` or `destroy`) are recorded in `deletedSecrets[]`
  (`{ name, place }`) instead of calling GitHub's forbidden `DELETE` endpoint.
- The dashboard's GitHub App applies `secrets[]` and `deletedSecrets[]` only when `status` is
  `"ok"`, without ever seeing a plaintext value.
- On a public repository, uploading `opscrew-report.json` as an Actions artifact remains safe
  because every non-ciphertext field is redacted and only GitHub's private key can open
  `encryptedValue`.

### GitLab, Forgejo, and Gitea runs

GitLab, Forgejo, and Gitea do not use GitHub's sealed-box Actions public key. When running an
Actions-style job (`OPSCREW_ACTIONS_RUN=1`) on those hosts, OpsCrew writes generated secrets
(deploy secrets, updated app values, and first-run `OPSCREW_RECOVERY_KEY`) directly through the
host's API and leaves `report.json`'s `secrets[]` empty:

- **GitLab:** turns off project pipeline variables (`no_one_allowed`) first, then stores
  single-line maskable secrets (including `OPSCREW_RECOVERY_KEY`) as masked, hidden
  (`masked_and_hidden: true`), and raw CI/CD variables, and multi-line secrets (such as
  SSH keys and `.env` files) as raw `file` variables. Variables are marked `protected` only when
  the deploy branch (or the repository's default branch for `OPSCREW_RECOVERY_KEY`) is protected;
  otherwise they are stored unprotected and OpsCrew notes that in the output. If a single-line
  value cannot be masked under GitLab's rules, OpsCrew prints a warning naming the variable.
- **Forgejo and Gitea:** stores secrets directly via the repository Actions secrets API
  (`PUT /api/v1/repos/{owner}/{repo}/actions/secrets/{name}`).

Every secret write remains gated behind a `github-secrets` approval listing only secret names,
and zero plaintext secret values appear in `report.json`, logs, or audit entries.

### Bitbucket runs

Bitbucket has no private place for a report: logs and artifacts can be read by everyone who can read
the repository. A step therefore sends its command's output to a file and prints the result encrypted,
in its `after-script`:

```bash
opscrew result print --report opscrew-report.json --output opscrew-output.txt
```

`OPSCREW_REPORT_PATH` works in place of `--report`. The run is started with two variables:

- `OPSCREW_RESULT_ID`: a new id for each run, 16 to 64 letters, digits, `-` or `_`.
- `OPSCREW_RESULT_KEY`: the public key of a new [age](https://age-encryption.org) X25519 key for each
  run (`age1…`; not a post-quantum `age1pq1…` one).

The log then holds one plain line (`OpsCrew: ok`, `OpsCrew: needs approval` or
`OpsCrew: failed (<code>). …`) and:

```text
-----BEGIN OPSCREW RESULT v1-----
<the age file in base64, 76 characters per line>
-----END OPSCREW RESULT v1 sha256=<SHA-256 of the age file> lines=<number of lines>-----
```

Decrypted, it is one JSON object, at most 1 MiB: `schemaVersion` (1), `kind`
(`opscrew-run-result`), `requestId`, `repository`, `pipelineUuid`, `buildNumber`, `stepUuid`,
`stepRunNumber`, `commit`, `exitCode`, `output` (the last 64 KiB, with known secrets masked) and
`report`, the same `report.json` as above.

- **Accept a result only for the run you started:** compare `requestId`, `repository`, `pipelineUuid`
  and `commit`, and use each id once. The encryption doesn't prove who wrote it.
- **No report file, or a damaged one:** the report says `failed` with the code `REPORT_MISSING`. No
  block at all means the step was stopped first. Either way, what the run changed is unknown.
- **Too large:** the output is left out first. A plan that still doesn't fit is never shortened: the
  report says `failed` with the code `RESULT_TOO_LARGE`, and the plan is made on your computer
  instead. A run that already changed something keeps its status and loses only its plans' details.
- **Sealed secrets** (`secrets[]`) are refused. Don't pass `--secrets-key` on Bitbucket.

## State across ephemeral runners (`OPSCREW_RECOVERY_KEY`)

GitHub-hosted runners start with an empty `~/.opscrew`. OpsCrew keeps its persistent state
encrypted in the repository's SOPS/age recovery copy (`opscrew/secrets.sops.json`, or per
environment under `opscrew/environments/<env>/secrets.sops.json`):

- **First run:** when `--secrets-key-id` and `--secrets-key` are passed and no recovery copy exists
  yet, OpsCrew generates an age keypair, encrypts `secrets.sops.json` to its public recipient, and
  seals the private key as `OPSCREW_RECOVERY_KEY` in `report.json`'s `secrets[]` without writing a
  plaintext key file to disk.
- **Later runs:** pass the stored `OPSCREW_RECOVERY_KEY` secret in the job environment and hydrate
  before running the requested operation:

```bash
npx opscrew secrets restore --from-env --use-copy --report hydrate-report.json
```

## Provisioning a server that already exists

Before it changes a server OpsCrew created that is already deployed, `opscrew provision` logs in to
it over SSH with the app's deploy key and reads, without changing anything, which other apps run
there and their public ports. The server's firewall opens only the ports the plan lists, so a plan
that misses another app's port would close it. When the plan's own app has no website, provision also
checks that the plan fits the other apps' websites: `target.sharedWeb` lets only Cloudflare's
addresses reach ports 80 and 443, for a website behind Cloudflare's proxy. The plan run and the
`--approve <hash>` run both read the server, whether or not other apps share it.

Sometimes provision can't read the server: the runner has no deploy key or server address, or can't
reach the server over SSH. What it does then depends on the plan:

- **It refuses, before any change,** when the plan lists other apps' ports (`target.sharedPorts`)
  or has `target.sharedWeb`, and `opscrew verify` has already passed for this app.
- **Otherwise it warns and goes on.** The ports the plan lists stay open. The firewall closes a
  port that isn't listed. When the plan closes a public port in the cloud provider's firewall, a
  second warning names that port, and the approval shows it too. If another app uses that port,
  don't approve the plan: run `opscrew design` where the server can be read.

To let provision read the server from Actions, or to go on when it refuses:

- **Recommended:** keep `OPSCREW_RECOVERY_KEY` in the CI secret store. The hydrate step above then
  restores the deploy key and the server's address from the recovery copy. The runner must also
  reach the server over SSH. With public SSH closed or limited to your own addresses, use a
  [self-hosted runner](runners.md) that can.
- **Opt-out:** pass `--skip-other-apps-check` to `provision` in both runs. It goes on with a warning
  that names the flag and what it didn't check. The flag is never part of a plan or its hash, so
  the `--approve <hash>` run accepts the plan run's hash either way. Use it only when no other app
  shares the server: otherwise run `opscrew design` where the server can be read, so that the plan
  lists the other apps' ports and fits their websites.

## Preparing a Dockerfile in Actions (`opscrew adapt --no-ai --yes`)

`report.json` (`--report <path>` / `OPSCREW_REPORT_PATH`) is the sole machine-readable error channel
for CLI runs (`stderr` prints human-readable lines only, not `::error::` workflow annotations). When
`opscrew provision --plan-only` runs before the app's `Dockerfile` is committed, `report.json`
records `failure.code: "DOCKERFILE_NOT_COMMITTED"` with `failure.hint` and `nextSteps` pointing to
`opscrew adapt`.

Running `opscrew adapt --no-ai --yes` inside a GitHub Actions job is a supported non-interactive
path to commit the deterministic build files (`Dockerfile`, `.dockerignore`, `.env.example`,
runtime version file, and supported framework edits) and open a pull request, with zero model calls
and no AI key required. `--yes` covers only the three non-infrastructure prompts `adapt` asks for
(`repo-write`, `git-push`, `pull-request`); it never approves infrastructure plans.

To run `opscrew adapt --no-ai --yes` in GitHub Actions, the job still needs:

- **A checked-out branch with a clean working tree** (uncommitted files outside `opscrew/` and
  `.opscrew/` cause `adapt` to stop before touching anything).
- **A git author identity** (`git config user.name` and `git config user.email`), because
  GitHub-hosted runners do not configure one by default and `adapt` shells out to `git commit`.
- **A token that can push branches and open pull requests:**
  - Grant `permissions: { contents: write, pull-requests: write }` to the job (or supply a PAT /
    GitHub App token to `actions/checkout` and as `GITHUB_TOKEN` / `GH_TOKEN`). `adapt` pushes with
    `git push` and opens the PR via the GitHub API using `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.
  - When using the job's `GITHUB_TOKEN`, enable **Settings → Actions → General → Workflow
    permissions → Allow GitHub Actions to create and approve pull requests** in the repository
    settings (a PAT or GitHub App token bypasses that setting).
  - **CI checks caveat:** a pull request opened with the default `GITHUB_TOKEN` does not trigger
    `pull_request` or `push` workflows. Use a PAT or GitHub App token if your branch protection
    rules require CI checks to run on the adapt pull request.
- **When `--no-ai` cannot generate a file deterministically:** if the app's framework has no
  deterministic Dockerfile template (or needs custom edits such as an unrecognized health route),
  `adapt --no-ai` leaves those items `pending` in `opscrew/plan.yaml` and prints manual instructions
  (and includes them in the PR body, or stops with nothing to commit if no deterministic files could
  be written). In that case, commit a `Dockerfile` yourself or run `opscrew adapt` with an AI model
  before running `opscrew provision --plan-only` again.
- **Merge the pull request before re-running `provision`:** `adapt` opens the pull request and
  never merges it; once merged, run `opscrew provision --plan-only` from the updated branch.

```yaml
permissions:
  contents: write
  pull-requests: write

jobs:
  adapt:
    runs-on: ubuntu-latest
    env:
      OPSCREW_ACTIONS_RUN: "1"
      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }} # or a PAT / GitHub App token so CI checks run on the PR
    steps:
      - uses: actions/checkout@v4
        with:
          token: ${{ env.GITHUB_TOKEN }}
      - run: |
          git config user.name "opscrew-bot"
          git config user.email "opscrew-bot@users.noreply.github.com"
      - run: npx opscrew --report opscrew-report.json adapt --no-ai --yes
```

## AI keys and runner costs

- **Anthropic / OpenAI without static keys:** both Anthropic Console and OpenAI support Workload
  Identity Federation (OIDC) with `permissions: { id-token: write }`, scoping short-lived tokens to
  a specific repository and environment or branch. If you use Anthropic WIF, ensure no static
  `ANTHROPIC_API_KEY` is set in the job environment (a static key overrides WIF).
- **AI cost tracking:** every `report.json` includes `costs: { totalUsd, byModel, entries }`
  covering only the model calls made during that run.
- **Zero Actions minutes after initial setup:** once your app server has OpsCrew's self-hosted
  runner (`docs/guide/runners.md`), routine operations run there at $0/min in Actions minutes,
  while initial provisioning and server-destroying operations stay on GitHub-hosted runners.
