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

1. **Plan run (`opscrew --report opscrew-report.json <command> --plan-only`):** computes every plan, runs policy
   checks, changes nothing outside the checkout, and writes a versioned, redacted `report.json` (`schemaVersion: 1`)
   with `status: "needs-approval"`, each plan's SHA-256 `planHash`, cost delta, policy results, and
   whether a typed confirmation name is required (`needsConfirm`, `confirmPhrase`). When a further
   plan can only be made once these are applied, `provision --plan-only` ends with
   `More plans follow after this one: <which>.`, or `More plans may follow after this one: <which>.`
   when it needs an approval only in the case named, and the report lists them in `morePlans`.
   A plan it couldn't check, say because the server didn't answer, counts as one that may follow.
   `provision`, `retarget`, `secure --close-public-ssh|--open-public-ssh`, and `portainer` and
   `addon` with a subdomain write the generated files their plans are made from to the checkout first
   (`git status` shows them), because the plan's hash covers them. The run that approves the hash
   needs the same files. Two of them also touch `opscrew/plan.yaml`:
   - A `retarget --plan-only` run that starts a move records the move there. `opscrew retarget --abort`
     takes it back.
   - `secure --close-public-ssh|--open-public-ssh --plan-only` puts the file back as it was, also when
     it stops with an error or with Ctrl-C. In a script, add `--yes` so it may write the generated files.
2. **Apply run (`opscrew --report opscrew-report.json <command> --approve <hash>` [and `--confirm <name>`]):**
   applies only what was approved, and refuses with `PLAN_HASH_MISMATCH` otherwise.
   - **Infrastructure (OpenTofu or Terraform):** it applies the plan file that the plan run saved in
     a `plans/` folder under `.opscrew/`, so the apply run needs that file. A workflow has to hand it over itself. It
     can hold secrets: encrypt it.
   - **Every other plan:** it reads the live state again, and the plan it makes must have the
     approved hash.
   - **On a Docker Swarm,** scheduled snapshots, add-ons and the autoscaler each have a plan of their own.
     When only the app's plan is approved, the run still ends with `status: "ok"` and warns. Its report
     lists each of the others in `plans` with its `planHash` and `approved: false`.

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

These are options of `opscrew` itself, so they go before the command; after it they are refused as
unknown. The environment variables work with every command.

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

### GitLab, Forgejo, Gitea, Azure DevOps and Bitbucket runs

These hosts do not use GitHub's sealed-box Actions public key. When running an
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
- **Azure DevOps:** stores deploy secrets and app values in the environment's variable group, and
  `OPSCREW_RECOVERY_KEY` in the repository's, which only this run's pipeline may use
  ([details](azure-devops.md#the-recovery-copy-and-its-key)).
- **Bitbucket:** stores deploy secrets and app values as secured variables of the app's deployment
  environment. `OPSCREW_RECOVERY_KEY` goes in the environment `opscrew-cloud`, only when you pass
  `--confirm <workspace>/<repository>`, since everyone who can push can read it
  ([details](bitbucket.md#the-recovery-copy-of-the-apps-secrets)). Every command in such a job first
  checks that the repository is private and that the run brought no value of its own for a provider's
  token or any `OPSCREW_*` name. Your job's own inputs may come with the run when their names start
  with `OPSCREW_RUN_`; OpsCrew doesn't read those, and refuses only `OPSCREW_RUN_ID`, which its deploy
  uses. Set `OPSCREW_ACTIONS_RUN` and `OPSCREW_REPORT_PATH` in the pipeline file. OpsCrew asks
  Bitbucket with the step's own token (`BITBUCKET_OAUTH_TOKEN`), so give every step that runs OpsCrew
  the scope `read:pipeline:bitbucket`:

  ```yaml
  auth:
    system:
      scopes:
        - read:pipeline:bitbucket
  ```

  Without it, OpsCrew can only warn that it couldn't check. A step with no `auth` block still has the
  scope until 2027-04-30, when Atlassian
  [takes it away](https://www.atlassian.com/blog/bitbucket/more-control-over-permissions-in-bitbucket-pipelines-new-features-and-upcoming-changes).
  On a runner of your own, `auth` needs runner version 6.1.0 or later. A step that also pushes needs
  the scopes for that listed too.

On all five, a run that has to make the first `OPSCREW_RECOVERY_KEY` settles that before its first
change, and stops there otherwise: when the approval is declined, the repository isn't private, an
earlier run's pull or merge request is still open, a key is already stored (OpsCrew never replaces
one) or the host can't say whether one is (Forgejo before 8.0, Gitea before 1.22). A `--plan-only`
run says what the real one will need. With `--recipient <age1…>`, the copy is encrypted to your own
key and none is stored.

Two choices lose something with a runner that isn't kept, as a hosted one isn't. OpsCrew warns about
both before the first change and in a `--plan-only` run:

- **A public repository with `--recipient` or `--key-out`:** the run commits no copy, so you lose the
  infrastructure state and its passphrase, the generated passwords, the server's deploy key and
  OpsCrew's records. The server keeps running and costing money, but OpsCrew can't change or remove
  it any more. Make the repository private, or do the first provision on your own computer.
- **`--key-out <path>`:** the new key is written to a file on the runner. Your workflow has to save
  that file itself, or nothing opens the copy.

Every secret write remains gated behind a `github-secrets` approval listing only secret names,
and zero plaintext secret values appear in `report.json`, logs, or audit entries.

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
npx opscrew --report hydrate-report.json secrets restore --from-env --use-copy
```

The copy brings the pinned SSH host keys of your own servers too. For a server added since, or a job
without the copy, set `OPSCREW_HOST_KEY` to the fingerprint you checked: see
[The host key in a script or job](own-server.md#the-host-key-in-a-script-or-job).

### A saved .opscrew folder

A job that unpacks a `.opscrew/` folder an earlier job saved, before any OpsCrew command ran in the
checkout, sets `OPSCREW_STATE_RESTORED=1` in its environment. Without it, OpsCrew can stop because
nothing on the runner shows where those records came from. Set it only in a job that puts the folder
there itself, from a place only your own jobs write to. It never covers records that Git tracks, and
OpsCrew's MCP server ignores it. A job that starts with `opscrew secrets restore` doesn't need it.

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
