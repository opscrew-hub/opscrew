# Forgejo (Codeberg and self-hosted)

OpsCrew supports repositories hosted on [Forgejo](https://forgejo.org/) — including
[Codeberg](https://codeberg.org/) and self-hosted Forgejo instances — through the same safety model
as GitHub: every infrastructure change goes through a plan approved by its SHA-256 hash, and no
secret is written to your repository, logs, or audit trail.

## Prerequisites

- **Forgejo version:** Forgejo **1.21+** for Actions secrets and variables, and **7.0+** for
  triggering workflows through the API (`workflow_dispatch`, which OpsCrew cloud runs need).
  Rolling back and promoting need **12.0+** ([below](#roll-back-or-promote)).
- **Forgejo Actions enabled** on the instance and repository, with at least one `forgejo-runner`
  attached (instance, organization, or repository level).
- **Personal Access Token (`FORGEJO_TOKEN`):** create one at
  `https://<your-forgejo-host>/user/settings/applications` with:
  - `write:repository` (files, pull requests, deploy keys, Actions secrets/variables/runs/runners)
  - `write:package` (container images in Forgejo's OCI package registry)
- **No repository yet?** `npx opscrew publish --to forgejo` creates a private one and pushes your project
  to it; the token needs one more scope. See [Publishing your project to a Git host](publish.md).

## Remote detection

`opscrew init` recognises Forgejo automatically when `origin` points to:

- `codeberg.org` or `code.forgejo.org`;
- any hostname with a `forgejo` DNS label (for example `forgejo.company.internal`);
- any custom hostname configured in `FORGEJO_HOST` (or when `OPSCREW_GIT_PLATFORM=forgejo`).

```bash
export FORGEJO_TOKEN="<your-token>"
# For your own Forgejo, whatever its hostname:
export FORGEJO_HOST="git.example.com"
npx opscrew init
```

OpsCrew uses `FORGEJO_TOKEN` only for `codeberg.org` and the host in `FORGEJO_HOST`.

## Deploy workflow & secrets

- OpsCrew renders the deploy workflow to `.forgejo/workflows/opscrew-deploy.yml` (and
  `.forgejo/workflows/opscrew-deploy-<env>.yml` for additional environments), based on OpsCrew's
  GitHub Actions workflow template.
- **Registry:** images are pushed to your Forgejo instance's built-in OCI container registry
  (`<host>/<owner>/<repo>`, or `cicd.registryHost` when overridden). Both build and server-side
  deploy logins authenticate with `${{ secrets.OPSCREW_REGISTRY_TOKEN || secrets.GITHUB_TOKEN }}`
  (prefixed per environment outside `prod`); if your instance's job token cannot access private
  packages, export `OPSCREW_REGISTRY_TOKEN` when running `opscrew provision` so it is stored
  alongside the other deploy secrets after approval.
- **Secrets:** Forgejo does not have deployment environments, so OpsCrew stores deploy secrets at
  repository scope with per-environment prefixes (`OPSCREW_*` for prod, `OPSCREW_STAGING_*` for
  staging).
- **`runs-on` labels:** standard docker-mode jobs request `ubuntu-latest`; self-hosted OpsCrew
  server runners (`environment.runner: server` or `host`) request `opscrew-<app>-<env>` directly.
- **Action mirrors:** OpsCrew keeps commit-pinned shorthand action references (such as
  `actions/checkout@<sha>`), which respect your Forgejo instance's `DEFAULT_ACTIONS_URL` (default
  `https://data.forgejo.org/`).

## Self-hosted runner

With `environment.runner: server` or `host`, OpsCrew installs a pinned Forgejo Runner on your server or
[runner machine](runners.md#runner-machines), for this repository only, with the label
`opscrew-<app>-<env>`.

- **It needs Forgejo 15 or later** and a private repository. OpsCrew refuses it before any change
  otherwise.
- **It runs the deploy job only.** The build and the other jobs ask for `ubuntu-latest`, so an app
  with an image still needs a runner of your own with that label and the server's CPU type (the
  build checks it first). A native game server has only the deploy job.
- **Your token's account must administer the repository,** on top of `write:repository`.

See [GitLab, Forgejo, and Gitea runners](runners.md#gitlab-forgejo-and-gitea-runners) for the rest,
including what the jobs still fetch from GitHub and how to
[remove old images](runners.md#old-images-stay-in-the-registry), which OpsCrew doesn't do here.

## Roll back or promote

`opscrew rollback` and `opscrew promote` work only for a repository on GitHub so far. On Forgejo,
start the deploy workflow yourself: in the repository's **Actions**, choose the environment's
workflow (`.forgejo/workflows/opscrew-deploy.yml` for prod), then **Run workflow** on
its branch, with:

- **`digest`:** the version's image, `sha256:` and 64 hexadecimal digits. The run that built it
  names it in its summary.
- **`tag`:** that image's commit tag, `<commit>`, or `<commit>-<env>` outside prod.
- **`rollback`:** ticked for a rollback, so the release command doesn't run. Leave it off to promote.

Before it deploys, the workflow asks your Forgejo about the run that built the image: a push or a
run started by hand must have built it, in this repository, on the branch that builds the
environment's images, from the commit in `tag`. For this:

- **Forgejo 12.0 or later** is needed. An older one can't answer, so the run stops and says so,
  with nothing deployed.
- **Forgejo must be reachable from its runner at `https://<your-host>`,** the address of your
  repository, and the runner must be registered with that same `https://` address: the image
  records it.

## What works only on GitHub

- **Signed images:** `supplyChain.sign` is refused. The signature needs GitHub's own identity.
- **Previews:** `environment.previews` is refused. They work on GitHub and GitLab.
- **Deploys by version tag:** `cicd.deployTags` is refused.

## Live verification checklist

Unit tests verify Forgejo's REST v1 API, workflow rendering, and approval-gated provisioning
against fake endpoints. Before relying on a new Forgejo instance:

1. Run `npx opscrew init` with `FORGEJO_TOKEN` and confirm it signs in against `/api/v1/user`.
2. Verify `Settings -> Actions -> Secrets` and `Variables` are enabled on the repository.
3. Confirm a `forgejo-runner` matching `ubuntu-latest` is online
   and can push to `https://<host>/v2/<owner>/<repo>`.
