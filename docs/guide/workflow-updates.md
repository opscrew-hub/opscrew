# Keeping generated workflows up to date

Every pipeline file OpsCrew writes into your repository (deploy workflows, preview workflows, the
scheduled check workflow, the outside-check workflow, moved deploy-step scripts, and
`opscrew/check/check.mjs`) carries a one-line marker at the top. That marker lets OpsCrew tell its
own untouched copies apart from files you edited by hand, verify that what runs on GitHub still
matches what you approved, and check your checkout offline against known security advisories.

Nothing is registered with OpsCrew: all of this lives in your own repository.

## The marker line

OpsCrew writes the marker on line 1 (or line 2 right after a `#!` shebang), using `#` for YAML and
shell files and `//` for `.mjs`/`.js` scripts:

```yaml
# opscrew: generator=0.2.14 template=gha-deploy@1 digest=sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
```

- **`generator`** is the OpsCrew CLI version that rendered the file.
- **`template`** is `<id>@<revision>`: the template's stable identifier and integer revision from
  OpsCrew's revision table.
- **`digest`** is `sha256:<hex>` of the file without its marker line, with CRLF normalized to LF,
  and with every pinned action (`owner/name@<40-hex> # vX.Y.Z`) and pinned container image
  (`image@sha256:<64-hex>`) normalized.

Because pins are normalized before hashing, a Dependabot pull request that bumps an action's commit
SHA and version comment never turns a file into an edit. On the next `npx opscrew provision`,
OpsCrew keeps the newer pin automatically. Upgrading OpsCrew itself also does not make a copy
`edited` or changed on its own: when the marker is valid, the template and revision match, and the
content digest matches, only `generator=` differs and the copy counts as unchanged.

`.github/dependabot.yml` is the one exception: once created, it belongs to you and carries no
marker.

## File states

When OpsCrew inspects a generated workflow or script (during `npx opscrew provision`, in
`npx opscrew drift`, or offline in `npx opscrew workflows check`), it classifies each file into one
of four states:

| State | What it means | What `npx opscrew provision` does |
|---|---|---|
| `recognized` | The marker's digest matches the file's content (ignoring pin bumps), or an unmarked legacy copy matches what OpsCrew renders now after pin carry. | Updates it through the usual `repo-write` approval, keeping newer pins. |
| `edited` | The marker is present, but the content no longer matches its digest (you edited it by hand). | Shows a separate `repo-write` approval with the unified diff and the file's path as a typed confirmation. `--yes` refuses it and keeps the file; overwriting requires `--confirm <path>` or an interactive terminal. Declining leaves your file byte for byte, with [the files it works with](#files-that-work-together), and continues with the rest. |
| `unknown` | No valid marker is present (for example a file from before markers existed that also differs from the current render, or a hand-edited marker line). | Shows a separate `repo-write` approval with the unified diff and the file's path as a typed confirmation (`--yes` refuses it). Declining works as for `edited`. |
| `newer` | The marker's digest matches, and its `generator` is a higher OpsCrew release than the CLI you are running. | Shows a separate `repo-write` approval with the unified diff and the file's path as a typed confirmation (`--yes` refuses it), so an older CLI never silently downgrades a newer file. |

`--yes` never overwrites an `edited`, `unknown`, or `newer` file. Overwriting one in a script takes
its path: `npx opscrew provision --yes --confirm .github/workflows/opscrew-deploy.yml`, with one
`--confirm` for each such file. The run prints the change before it makes it. In a terminal you
type the path when OpsCrew asks.

`npx opscrew drift` labels hand-edited templated files as **`edited by hand`** instead of a generic
`changed`, and ignores Dependabot pin bumps.

Every `repo-write` approval record lists the exact files approved (`path`, `digest`, `template`, and
`revision`), and the `git` commit audit entry links back to that approval record with the same list.

## Files that work together

A workflow that runs scripts from your repository works only with the scripts of its own OpsCrew
version: the deploy workflow with the files in its `deploy-steps` folder, and the scheduled check
with `opscrew/check/check.mjs` and its settings. OpsCrew finds a workflow's scripts by reading which
ones it runs, and treats them as one set:

- **OpsCrew asks first and writes afterwards.** It asks about every edited file before it writes
  any file.
- **Keep one file, and its whole set stays.** If you keep your workflow, OpsCrew also leaves its
  scripts as they were and adds no new ones. If you keep an edited script, the workflow stays too.
  Files outside the set are written as usual.
- **Kept files are yours to commit.** OpsCrew commits only what it wrote, and tells you when a kept
  file has changes you haven't committed.
- **Scripts no workflow runs any more are removed.** The approval lists them. One you edited stays,
  and OpsCrew names it.

### When your copy can't stay

Sometimes a run needs something your edited workflow doesn't do. Examples are a new server to deploy
to, a new worker or the first scheduled job, encrypted data to unlock before the app starts, or a
new deploy secret. It can also be the other way round: your copy still starts a worker or a service,
or still deploys to a server, that you removed from the plan. `npx opscrew provision` then stops
before it changes anything and says what doesn't fit. It looks for this in the files themselves, so
if you make the change in your copy by hand, the run goes on. A run that needs nothing new goes on
with your copy as it is.

To take OpsCrew's version, commit your copy first, so Git has it. Then type the paths when it asks,
or pass `--yes --confirm <path>` in a script, with one `--confirm` for each file. In a terminal it
asks once, before it changes anything, and shows each change when it writes the file. Then make your
own change again.

OpsCrew checks this for an app it runs with Docker Compose on a server you own or one it created at
a cloud server provider. On every other target it doesn't look for what your copy is missing. That
includes the AWS design that runs Docker Compose on one EC2 server (`ec2-compose`).

### When a repository already has a mix

OpsCrew before 0.2.18 could keep an edited workflow and still write its new scripts, and a deploy
with such a mix can stop half way. OpsCrew now refuses to commit one. `npx opscrew provision`,
`npx opscrew drift` and `npx opscrew workflows check` name the files and their versions when they
find one. There are two ways out:

- take OpsCrew's version of the files you edited, as above, and make your change again; or
- put back the scripts your workflow was written with, from the commit before they changed, with
  `git restore --source <commit> -- opscrew/deploy-steps`, then commit them. If OpsCrew's pull
  request is still open, commit them on its branch: OpsCrew doesn't commit files you keep, and stops
  while that branch still has the mix.

## Checking your checkout offline (`opscrew workflows check`)

When OpsCrew publishes a security advisory for a generated workflow template, the advisory names the
affected template revisions (for example `gha-deploy@1–2`) and the OpsCrew release that fixes them.
The CLI ships an offline table of those advisories.

Run:

```bash
npx opscrew workflows check
```

This command needs no network access, reads no tokens, renders nothing, and sends nothing to
OpsCrew. It discovers every generated pipeline file for the apps and environments in your checkout,
plus any workflow or pipeline file carrying an OpsCrew marker. A step script or `check.mjs` under
`opscrew/` counts only when a workflow named by a readable `opscrew/plan.yaml` runs it: with the
plan missing or broken, the table leaves them out, but the workflow that runs them is still checked,
so an affected checkout still fails. It prints a table of `Path`, `State`, `Template`, and
`Generator`:

```text
Path                                  State       Template      Generator
.github/workflows/opscrew-deploy.yml  recognized  gha-deploy@1  0.2.14
.github/workflows/opscrew-check.yml   edited      gha-check@1   0.2.14
```

- It can be run from any subfolder inside your repository (it walks up to the enclosing project
  root), and prints a note if a plan file (`opscrew/plan.yaml`) cannot be read.
- If any file is at an affected template revision (including a file that was edited by hand past
  an affected revision), the command flags it with the advisory id, summary, and exact repair step
  (`run \`npx opscrew provision\` with OpsCrew <fixedIn> or later`) and exits with code **1**.
- If a workflow runs a script that is missing, or one of
  [another OpsCrew version](#when-a-repository-already-has-a-mix), the command names both and exits
  with code **1**.
- Pass `--json` for machine-readable output in scripts or CI (`problems` lists those workflows, each
  with its `fix`).

## Writing the workflow again

After you change `cicd.skipPaths` or `app.sharedPaths` in `opscrew/plan.yaml` (see
[When deploys run](when-deploys-run.md)), write the deploy workflow again without a full provision:

```bash
npx opscrew workflows update            # prod
npx opscrew workflows update --env staging
```

- **What it writes:** the pipeline files `npx opscrew provision` wrote for that environment (the
  deploy workflow, or the preview workflow of a preview environment, and the deploy-step files
  it runs), rendered from the current plan by provision's own code, so both write the same bytes.
- **What it touches:** nothing else. It plans and applies no infrastructure, calls no cloud
  provider, Cloudflare or registrar, connects to no server, and changes no GitHub secret, variable
  or environment. It reads the repository on GitHub (or Forgejo or Gitea) only to push and open the
  pull request.
- **The approval:** the same `repo-write` approval and file states as provision. An `edited`,
  `unknown` or `newer` file gets its own approval with its diff and its path to type, and `--yes`
  never overwrites one: add `--confirm <path>` in a script. `--yes` approves the rest, the push and
  the pull request. If you keep a file, [its set](#files-that-work-together) stays too.
- **The pull request:** it commits the files with `opscrew/plan.yaml` on OpsCrew's deploy branch
  and opens a pull request, or adds to the one already open. The workflow file is in its own push
  filter, so merging it deploys the same code once. Put `[skip ci]` in the merge commit's message
  to skip that run. A preview environment's workflow deploys nothing when merged: the next pull
  requests get their previews with it.
- **Nothing to do:** when every file is already current, it says so and opens no pull request.

It refuses, changes nothing, and tells you to run `npx opscrew provision` instead, when:

- the environment was never provisioned, or was last provisioned by an OpsCrew that didn't record
  it: provision records what it applied as `deployment.provisionedPlanSha256`, with its version
  as `deployment.provisionedBy`, in the plan;
- the plan changed since that provision in anything but `cicd.skipPaths` and `app.sharedPaths`
  (a move or a replica change that provision recorded counts as a change too);
- you run another OpsCrew version than the one that provisioned the environment. A newer
  version's files can expect changes on the server that only its provision makes, so provision
  records its version with the plan (`deployment.provisionedBy`). Run `npx opscrew provision`
  with the new version, or keep the provision and run the version that made it:
  `npx opscrew@<that version> workflows update`. The refusal names that version;
- the app isn't on a server with a GitHub, Forgejo or Gitea Actions workflow: Portainer, a hosting
  account, Cloudflare's hosting, GitHub Pages, this computer and a managed cloud are refused, and
  so are GitLab CI, Azure Pipelines and Bitbucket Pipelines, which have no path filter.

## Repairing an affected or outdated copy

There is no separate `--fix` flag: `npx opscrew provision` is the single repair path.

1. Upgrade to the fixed OpsCrew release named by the advisory (or `npx opscrew@latest`).
2. Run `npx opscrew provision` (with `--app` / `--env` when targeting another app or environment).
   - Untouched (`recognized`) copies update through the normal `repo-write` approval while keeping
     any newer action pins Dependabot already merged.
   - Hand-edited (`edited`), `unknown`, or `newer` copies prompt individually with a unified diff
     and require the file's path as typed confirmation. `--yes` refuses these approvals and keeps
     the file and [the files it works with](#files-that-work-together) untouched; overwriting
     requires `--confirm <path>` or an interactive terminal (or decline to keep your files and port
     the fix by hand).
3. Review and merge the deploy-setup pull request that OpsCrew opens.
4. Run `npx opscrew workflows check` again to confirm every file is current and exits `0`. A second
   `npx opscrew provision` right after writes nothing.

Managed-cloud deploy workflows on AWS, Azure, and Google Cloud use the same marker, pin carry,
diff-backed write approvals, and deploy-setup pull request flow.

## Checking what actually runs on GitHub

Both `npx opscrew verify` and `npx opscrew drift` read each marked workflow (and its marked helper
scripts) at the tip of the deploy branch on GitHub (for cloud servers, hosting accounts, and
managed-cloud targets) and compare its pin-normalized digest with the marker:

- **Match (including Dependabot pin bumps):** passes cleanly.
- **Pending (open deploy-setup pull request or behind checkout):** if a marked file is not on the
  deploy branch yet, or the branch carries a different valid OpsCrew marker than your local
  checkout, `opscrew verify` shows a warning (*"Merge OpsCrew's pull request into `<branch>`, or
  pull"*) without failing verification, and `opscrew drift` shows a note without reporting drift.
- **Mismatch (marker stripped, or file edited or forged on GitHub):** if the copy on GitHub has no
  OpsCrew marker or its content differs from its own marker digest, it is reported as a finding
  (*"The running workflow differs from the approved one"*) naming the file.
- **Fetch failure or missing GitHub token:** reported as *"not checked"* with the reason.
- **Other Git platforms (GitLab, Forgejo, Gitea, Azure DevOps, Bitbucket):** the marker, local
  classification, diff approvals, and offline `opscrew workflows check` still check every file
  identically; `opscrew verify` and `opscrew drift` always print *"not checked"* for the remote
  check on non-GitHub platforms (even when no workflow file is marked yet).
