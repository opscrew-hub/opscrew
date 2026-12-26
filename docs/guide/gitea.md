# Gitea (`gitea.com` and self-hosted)

OpsCrew supports repositories hosted on [Gitea](https://about.gitea.com/) — both `gitea.com` and
self-hosted Gitea instances — through the same plan-and-approval safety model as GitHub.

> Want OpsCrew to **provision** a hardened self-hosted Gitea on your server and connect your app
> with an API token and webhooks? See
> [Self-hosted Gitea: provisioning and app integration](gitea-self-hosted.md).

## Prerequisites

- **Gitea version:** Gitea **1.21+** for Actions secrets and variables, and **1.23+** for
  triggering workflows through the API (`workflow_dispatch`, which OpsCrew cloud runs need).
  A run that makes the app's first [recovery key](actions-runs.md) stops on a Gitea before
  **1.22**, which can't say whether a key is already stored.
  Rolling back and promoting need **1.25+** ([below](#roll-back-or-promote)).
- **Gitea Actions enabled** on the instance and repository, with at least one `act_runner`
  attached.
- **Personal Access Token (`GITEA_TOKEN`):** create one at
  `https://<your-gitea-host>/user/settings/applications` with:
  - `write:repository` (files, pull requests, deploy keys, Actions secrets/variables/runs/runners)
  - `write:package` (container images in Gitea's OCI package registry)
- **No repository yet?** `npx opscrew publish --to gitea` creates a private one and pushes your project
  to it; the token needs one more scope. See [Publishing your project to a Git host](publish.md).

## Remote detection

`opscrew init` recognises Gitea automatically when `origin` points to:

- `gitea.com`;
- any hostname with a `gitea` DNS label (for example `gitea.company.internal`);
- any custom hostname configured in `GITEA_HOST` (or when `OPSCREW_GIT_PLATFORM=gitea`).

```bash
export GITEA_TOKEN="<your-token>"
# For your own Gitea, whatever its hostname:
export GITEA_HOST="git.example.com"
npx opscrew init
```

OpsCrew uses `GITEA_TOKEN` only for `gitea.com` and the host in `GITEA_HOST`.

## Plan fields

When the repository's `origin` is on Gitea, `opscrew design` writes these fields into a new
`opscrew/plan.yaml` (all but `registryHost`). For your own Gitea, set `GITEA_HOST` in your environment
first: OpsCrew recognises the host by it, and uses your token only there and on `gitea.com`, whatever
`cicd.host` says.

```yaml
cicd:
  provider: gitea-actions
  registry: gitea-registry
  workflowPath: .gitea/workflows/opscrew-deploy.yml
  branch: main
  # For your own Gitea (leave it out on gitea.com):
  host: git.example.com
  # Only when your Gitea's own registry is at another address (host[:port]):
  registryHost: registry.example.com
```

- **What Gitea can't have is left out or refused with the reason:** signed images, deploy tags,
  previews, encryption at rest, and every target but a cloud server, a server you already have and
  this computer.
- **A plan that exists keeps its platform.** When it still names GitHub and `origin` is on Gitea
  now, design and provision say so. `npx opscrew design --set cicd.provider=gitea-actions` changes it.
- **`host`:** the hostname your Gitea is served at over `https://`, with its port when it has one
  (`git.example.com:3000`). The workflow uses the registry and the API there. `opscrew design` fills
  it in from `origin`.
- **When `origin` is on another host** than `cicd.host`, or on your own Gitea with no `cicd.host`,
  `opscrew provision` stops before it changes anything and names the value to set. So does every
  other command that writes the workflow.
- **With an SSH `origin`,** or one over `http://`, OpsCrew takes the port from `GITEA_HOST`, so
  set that with the port too.

## Deploy workflow & secrets

- OpsCrew renders the deploy workflow to `.gitea/workflows/opscrew-deploy.yml` (and
  `.gitea/workflows/opscrew-deploy-<env>.yml` for additional environments), based on OpsCrew's
  GitHub Actions workflow template.
- **Registry:** images are pushed to your Gitea instance's built-in OCI container registry
  (`<host>/<owner>/<repo>`, or `cicd.registryHost` when overridden). Both build and server-side
  deploy logins authenticate with `${{ secrets.OPSCREW_REGISTRY_TOKEN || secrets.GITHUB_TOKEN }}`
  (prefixed per environment outside `prod`); export `OPSCREW_REGISTRY_TOKEN` when running
  `opscrew provision` if private registry access needs a package token.
- **Secrets:** Gitea does not have deployment environments, so OpsCrew stores deploy secrets at
  repository scope with per-environment prefixes (`OPSCREW_*` for prod, `OPSCREW_STAGING_*` for
  staging).
- **`runs-on` labels:** standard docker-mode jobs request `ubuntu-latest`; self-hosted OpsCrew
  server runners (`environment.runner: server` or `host`) request `opscrew-<app>-<env>` directly.
- **Action mirrors:** OpsCrew keeps commit-pinned shorthand action references, which respect your
  Gitea instance's `[actions] DEFAULT_ACTIONS_URL` setting (default `github`).

## Self-hosted runner

With `environment.runner: server` or `host`, OpsCrew installs a pinned Gitea Runner on your server or
[runner machine](runners.md#runner-machines), for this repository only, with the label
`opscrew-<app>-<env>`.

- **It needs Gitea 1.26.2 or later** and a private repository. OpsCrew refuses it before any change
  otherwise.
- **It runs the deploy job only.** The build and the other jobs ask for `ubuntu-latest`, so an app
  with an image still needs a runner of your own with that label and the server's CPU type (the
  build checks it first). A native game server has only the deploy job.
- **Your token's account must administer the repository,** on top of `write:repository`.

See [GitLab, Forgejo, and Gitea runners](runners.md#gitlab-forgejo-and-gitea-runners) for the rest,
including what the jobs still fetch from GitHub and how to
[remove old images](runners.md#old-images-stay-in-the-registry), which OpsCrew doesn't do here.

## The dashboard's agent

For [OpsCrew's agent on the server](server-agent.md), which shows the hosted dashboard the app's logs
and state live, open the repository's **Settings > Actions** and add:

- under **Variables**, `OPSCREW_AGENT_URL`, the dashboard's address (`wss://…`), for every app of the
  repository;
- under **Secrets**, `OPSCREW_AGENT_TOKEN`, the agent's token. For another app or environment its name
  has theirs, such as `OPSCREW_STAGING_AGENT_TOKEN`.

Then run `opscrew provision` again, and merge its request: the deploy after it starts the agent. To
remove the agent, delete the token and do the same.

An app with the key `game` would read the same secret as the game agent of the repository's first
app, `OPSCREW_GAME_AGENT_TOKEN`. OpsCrew never lets the two share it: it leaves the dashboard's agent
out and says so. Give that app another key.

## A game server's agent

For a game with [OpsCrew's agent](game-server-agent.md), open the repository's **Settings > Actions**
and add:

- under **Variables**, `OPSCREW_GAME_AGENT_URL`, the dashboard's address (`wss://…`);
- under **Secrets**, `OPSCREW_GAME_AGENT_TOKEN`, the agent's token. For another environment its name has
  the environment's, such as `OPSCREW_STAGING_GAME_AGENT_TOKEN`.

The next deploy brings them to the server. For a LinuxGSM game on bare metal whose agent has
[RCON](game-server-agent.md#the-rcon-password), `opscrew provision` stores the password as the secret
`OPSCREW_GAME_RCON_PASSWORD`; don't set it yourself.

## Roll back or promote

`opscrew rollback` and `opscrew promote` work only for a repository on GitHub so far. On Gitea,
start the deploy workflow yourself: in the repository's **Actions**, choose the environment's
workflow (`.gitea/workflows/opscrew-deploy.yml` for prod), then **Run workflow** on
its branch (for a promoted environment, the default branch), with:

- **`digest`:** the version's image, `sha256:` and 64 hexadecimal digits. The run that built it
  names it: open the log of its build job, step **Record the image digest**, which ends with
  `Pushed <image>:<tag> as <image>@sha256:…`.
- **`tag`:** that image's commit tag, `<commit>`, or `<commit>-<env>` outside prod.
- **`rollback`:** ticked for a rollback, so the release command doesn't run. Leave it off to promote.

Before it deploys, the workflow asks your Gitea about the run that built the image: a push or a
run started by hand must have built it, in this repository, on the branch that builds the
environment's images, from the commit in `tag`. (Gitea 1.25 and 1.26 record a run started on a
schedule as a push, so it counts as one there.) For this:

- **Gitea 1.25 or later** is needed. An older one can't answer, so the run stops and says so,
  with nothing deployed.
- **Gitea must be reachable from its runner at `https://<your-host>`,** the address of your
  repository, and the runner must be registered with that same `https://` address: the image
  records it.

## Commands that wait for a running deploy

Restart, start, stop, maintenance, reboot, snapshots and restores stop while a deploy is queued or
running. OpsCrew asks Gitea for that, with the token above. Without a token, or when Gitea doesn't
answer or lists no run of the pipeline, the command goes on and its plan or approval says that
OpsCrew can't see whether a deploy runs: let a running one end first.

Gitea before 1.25 lists only the jobs that a runner has taken, so a deploy that still waits for a
runner isn't seen there.

On the app's server, a deploy, a restart, maintenance, a data snapshot and a restore of one take the
same lock, so two never change the app at once. `opscrew reboot`, `opscrew snapshot --server --stop`
and the restore of a whole server take none. They look at that lock first, whatever Gitea says, and
again right before the change, and stop while a deploy holds it. If the server doesn't answer, the
approval says so. When Gitea couldn't say either, a script is refused: run the command in a
terminal.

With [extra servers](split-placement.md), a deploy also updates the services on each of them. That
step takes the app's lock on that server while it works there, and waits first when a snapshot or a
restore holds it, as on the app's server. No lock is held between a deploy's steps, so without an
answer from Gitea, let a running deploy end before you reboot or restore one of these servers.

## What works only on GitHub

- **Signed images:** `supplyChain.sign` is refused. The signature needs GitHub's own identity.
- **Previews:** `environment.previews` is refused. They work on GitHub and GitLab.
- **Deploy tags:** `cicd.deployTags` is refused.
- **`opscrew rollback` and `opscrew promote`:** they stop before anything happens and name the
  workflow to start by hand ([above](#roll-back-or-promote)).
- **`opscrew retarget`:** it stops before anything happens. OpsCrew moves an app to another server
  only for a repository on GitHub.
- **`opscrew rotate <name>`:** it stops before anything happens. It has to replace the deploy secrets and pause
  the deploys, which OpsCrew does only on GitHub. Give the app a new value of one of its own secrets
  with `npx opscrew values set <name>`. `opscrew rotate controller-token` and
  `opscrew rotate recovery-key` work here too.
  So does `npx opscrew rotate app:RCON_PASSWORD`, with your variable's name, for a bare-metal LinuxGSM
  game's [RCON password](game-server-agent.md#the-rcon-password): it stores the new one and starts the
  pipeline, without waiting for its end.
- **The [scheduled check](alerts.md) in Actions:** it isn't added to your repository, and design,
  provision and status say so. With the app's DNS on Cloudflare,
  [a Worker in your Cloudflare account](alerts.md#in-your-cloudflare-account-instead-of-github-actions)
  checks the app instead.
- **The check from outside a [server at home](home-hosting.md):** `opscrew verify` skips it and says
  how to check with your phone.

## Live verification checklist

Unit tests verify Gitea's REST v1 API (including `POST /actions/runners/registration-token` and
`workflow_dispatch`), workflow rendering, and approval-gated provisioning against fake endpoints.
Before relying on a new Gitea instance:

1. Run `npx opscrew init` with `GITEA_TOKEN` and confirm it signs in against `/api/v1/user`.
2. Verify Actions Secrets and Variables are enabled on the repository.
3. Confirm an `act_runner` matching `ubuntu-latest` is online and can push to
   `https://<host>/v2/<owner>/<repo>`.
