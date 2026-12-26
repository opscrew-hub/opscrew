# Bitbucket Cloud

OpsCrew can deploy repositories hosted on **Bitbucket Cloud** (`bitbucket.org`) using Bitbucket
Pipelines (`bitbucket-pipelines.yml`), OpsCrew-owned Bitbucket deployment environments
(`opscrew-<env>`), and secured deployment variables.

## Authentication (Repository Access Token)

Atlassian retired legacy Bitbucket App Passwords in June–July 2026. In v1, OpsCrew authenticates
with a **Bitbucket Repository Access Token** (scoped to a single repository, `Authorization: Bearer`):

1. Open your repository in Bitbucket Cloud and go to **Repository settings > Security > Access tokens**.
2. Create a token with the minimum permissions below and export it in your shell:

```bash
export BITBUCKET_TOKEN="ATCTT..."
```

### Minimum permissions

- **Repository:** Read and Write (push setup branch, read metadata, deploy keys)
- **Pull requests:** Write (open and update the deployment pull request)
- **Pipelines:** Edit variables and Write (create deployment environments, store secured variables,
  trigger and read pipelines)

## Container registries

When the repository's `origin` is on Bitbucket, `opscrew design` writes the plan's `cicd` block
(`provider: bitbucket-pipelines`, `workflowPath: bitbucket-pipelines.yml`) with Bitbucket Packages
as the registry. Choose another one with
`npx opscrew design --set cicd.registryHost=ghcr.io/<owner>`:

- **Bitbucket Packages (`cicd.registry: bitbucket-packages`, `crg.apkg.io`):** Available on
  org-linked Bitbucket Cloud **Standard** and **Premium** monthly plans (note that Atlassian
  documents Bitbucket Packages as not yet fully OCI-compatible). Before your first deploy, a
  repository admin must create and link the package in Bitbucket Cloud:
  1. In Bitbucket Cloud's top navigation bar, select **Create > Package**.
  2. Choose **Container**, name the package after your repository slug, and link it to your
     repository (permissions cascade from the repository).
  3. Bitbucket Pipelines injects short-lived `BITBUCKET_PACKAGES_USERNAME` and
     `BITBUCKET_PACKAGES_TOKEN` automatically per step, so no static registry password is stored.
- **External registries (`ghcr`, `docker-hub`, or `acr`):** Required on the Bitbucket **Free** plan
  (50 cloud build minutes/month) or whenever you push to an existing registry. Give design the
  address, `ghcr.io/<owner>`, `docker.io/<user>` or `<name>.azurecr.io`; it writes `cicd.registry`
  and `cicd.registryHost`. Then export `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` before
  `opscrew provision`.

A plan that exists keeps its platform. When it still names GitHub and `origin` is on Bitbucket now,
design and provision say so. `npx opscrew design --set cicd.provider=bitbucket-pipelines` changes it.

## Deployment environments, secret exposure, and security

OpsCrew creates its own deployment environment (`opscrew-production`) and refuses to adopt
user-created environments such as `production`. Every deploy secret is stored as a **secured**
deployment variable (`secured: true`), masked in logs and unreadable via the UI or API.

- **Pinned deploy target:** OpsCrew writes the non-secret server host and SSH `known_hosts` entry
  directly into `bitbucket-pipelines.yml` during `opscrew provision` and never reads them from
  pipeline variables. Because Bitbucket's variable precedence allows run-time variables to override
  deployment variables (`Pipeline > Deployment > Repository > Workspace`), pinning the host and host
  key in the committed pipeline file prevents a custom run from redirecting deploys or exfiltrating
  `app.env` and registry tokens. Moving to a new server, or changing a server's SSH host key,
  requires running `opscrew provision` again so OpsCrew re-pins `bitbucket-pipelines.yml`. Note that
  anyone allowed to trigger a custom pipeline run can still override other non-pinned values at run
  time (such as `OPSCREW_APP_ENV` or Docker build arguments), though not the target server or its
  host key.
- **No shared Docker cache:** `bitbucket-pipelines.yml` does not enable `caches: [docker]`, because
  Bitbucket's repository cache is shared across all branches.
- **Important Free & Standard workspace limit:** On Bitbucket Cloud **Free** and **Standard**
  workspaces, deployment branch restrictions are not available — **anyone who can push a branch to
  the repository can add `deployment: opscrew-production` in `bitbucket-pipelines.yml` and read the
  deployment secrets.**
- **Bitbucket Cloud Premium manual hardening:** Bitbucket's API does not expose deployment branch or
  admin restrictions, so on **Premium** workspaces restrict the environment manually after
  `opscrew provision`:
  1. Open **Repository settings > Deployments > `opscrew-production` > Deployment permissions**.
  2. Under **Branches allowed to deploy**, allow only your deploy branch (for example `main`).
  3. Restrict deployment permissions to **Admins only**.

### A game server's agent

For a game with [OpsCrew's agent](game-server-agent.md), add one variable to the
deployment environment `opscrew-production` under **Repository settings > Deployments**:

- **Name:** `OPSCREW_GAME_AGENT_CONNECTION`
- **Value:** the dashboard's address, a space and the agent's token, on one line:
  `wss://<address> <token>`
- **Secured:** on

The next deploy brings both to the server. A value of another form stops the deploy before anything
changes on the server.

The two are one variable because someone allowed to start a pipeline can replace a variable for
that run. With one, changing only the address isn't possible. A run can still replace the whole
value, and so connect the agent to another dashboard with that one's token, which can then use
[the actions you allowed](game-server-agent.md#what-the-agent-can-do-target-enforced-bounds) until
your next deploy. Let only people you trust with the game start pipelines. On Bitbucket Premium that
can include people who can't push to the deploy branch, so
[restrict the environment](#deployment-environments-secret-exposure-and-security) too.

A LinuxGSM game on bare metal takes the same variable. When its agent has
[RCON](game-server-agent.md#the-rcon-password), `opscrew provision` stores the password beside it as
the secured `OPSCREW_GAME_RCON_PASSWORD`; don't set it yourself. On bare metal a value of another
form, or none, also removes the agent's old credentials from the server, so a run started with a
wrong value takes the agent offline until the next deploy. A run can replace RCON's password too:

- **RCON that only the server can reach** then has a password that isn't your game's, and the agent's
  RCON stops working. The next deploy puts yours back. Restart the game if it started meanwhile.
- **RCON that works from the internet**, or whose password makes a player an admin in the game, would
  have a password that person knows. OpsCrew refuses `console: rcon` for those games here:
  [which ones](game-server-agent.md#where-the-agents-address-and-token-go).

## Roll back

`opscrew rollback` works only for a repository on GitHub so far. On Bitbucket it stops before
anything happens and names what to start: in the repository's **Pipelines**, choose **Run
pipeline** on your deploy branch, the custom pipeline **rollback**, with the variable
`OPSCREW_ROLLBACK_TO` set to the digest (`sha256:…`) of the image to deploy again. Your registry's tag
`opscrew-prod-previous` is the version before the one running now, and the log of each build ends
with its image: `OpsCrew image: <registry>/<image>@sha256:…`.

## The recovery copy of the app's secrets

`opscrew provision` also commits the [encrypted recovery copy](secrets-recovery.md) of the app's secrets
(`opscrew/secrets.sops.json`). In a terminal it writes the copy's age key once, to a file outside the
project, and stores it nowhere else. If you set the app up before OpsCrew did this on Bitbucket, your
next `opscrew provision` adds the copy. It asks where to write the key, and the pull request you
approve also has the copy, `opscrew/.sops.yaml` and `.gitattributes` in it. For a public repository
it asks first whether to commit the copy.

In a pipeline (`OPSCREW_ACTIONS_RUN=1`) nobody can keep a key file, so OpsCrew can store the first
key in Bitbucket as `OPSCREW_RECOVERY_KEY`: a secured variable of a deployment environment of its own,
`opscrew-cloud`. Only a step with `deployment: opscrew-cloud` gets it.

**Everyone who can push to the repository can read that key**, because they can add such a step.
With it they can open the recovery copy, in older commits too. It holds the app's passwords, its
deploy key and the state passphrase, so they reach your servers and data. The same goes for anyone
you give write access later. Bitbucket can only limit this on Premium: in **Repository settings >
Deployments > `opscrew-cloud` > Deployment permissions**, name the people who may deploy there.
Allowing a branch isn't enough, since anyone who may push to it still gets the key.

So OpsCrew asks before it stores the key:

- **In a terminal,** you type the repository's name, `<workspace>/<repository>`.
- **In a pipeline,** you add it to the command: `opscrew provision … --confirm
  <workspace>/<repository>`. `--yes` alone never agrees to it. A `--plan-only` run names it.

A pipeline asks before its first change and stops there without your answer, because the server's
state and the app's passwords would otherwise be lost with the runner. It also stops there for a
public repository, while an earlier run's pull request is open, and when Bitbucket already holds an
`OPSCREW_RECOVERY_KEY`: a new key would lock the copy made with that one. To store no key in
Bitbucket, give your own age key with `--recipient <age1…>`, or run
`npx opscrew provision --key-out <path>` on your computer and keep the key yourself.

## Commands that wait for a running deploy

Restart, start, stop, maintenance, reboot, snapshots and restores stop while a deploy is queued or
running. OpsCrew asks Bitbucket for that, with the token above. Without a token, or when Bitbucket
doesn't answer or lists no run of the pipeline, the command goes on and its plan or approval says
that OpsCrew can't see whether a deploy runs: let a running one end first.

Any pipeline of the deploy branch counts, also one that waits for somebody's click.

On the app's server, a deploy, a restart, maintenance, a data snapshot and a restore of one take the
same lock, so two never change the app at once. `opscrew reboot`, `opscrew snapshot --server --stop`
and the restore of a whole server take none. They look at that lock first, whatever Bitbucket says,
and again right before the change, and stop while a deploy holds it. If the server doesn't answer,
the approval says so. When Bitbucket couldn't say either, a script is refused: run the command in a
terminal.

## What works only on GitHub

- **Signed images and deploy tags:** `supplyChain.sign` and `cicd.deployTags` do nothing. The
  interview doesn't offer them, and design, provision and status warn when a plan has one on.
- **The [scheduled check](alerts.md) in Actions:** it isn't added to your repository, and design,
  provision and status say so. With the app's DNS on Cloudflare,
  [a Worker in your Cloudflare account](alerts.md#in-your-cloudflare-account-instead-of-github-actions)
  checks the app instead.
- **`opscrew retarget`:** it stops before anything happens. OpsCrew moves an app to another server
  only for a repository on GitHub.
- **`opscrew rotate <name>`:** it stops before anything happens. It has to replace the deploy secrets and pause
  the deploys, which OpsCrew does only on GitHub. Give the app a new value of one of its own secrets
  with `npx opscrew values set <name>`. `npx opscrew rotate recovery-key` works here too.
  So does `npx opscrew rotate app:RCON_PASSWORD`, with your variable's name, for a bare-metal LinuxGSM
  game's [RCON password](game-server-agent.md#the-rcon-password): it stores the new one and starts the
  pipeline, without waiting for its end.
- **The check from outside a [server at home](home-hosting.md):** `opscrew verify` skips it and says
  how to check with your phone.

## v1 scope limits

- **One production app per repository:** Bitbucket Pipelines reads a single `bitbucket-pipelines.yml`
  at the repository root, so v1 supports one production environment and one app per repository (no
  `app.key` or additional non-production environments yet). Its pipeline promotes no image either:
  prod is deployed on each push to its branch, never promoted from another environment.
- **Hosted runners only:** v1 runs on Bitbucket-hosted Pipelines runners (`runner: github`);
  self-hosted runners (`runner: server` / `runner: host`) and pull-request previews are refused
  until built.
- **x86-64 servers for an app OpsCrew builds:** the image is built on Bitbucket's runners, so it has
  their CPU type. The build checks it first and stops when the server's is another.
- **Bitbucket Data Center:** Bitbucket Data Center does not include native Bitbucket Pipelines.
  OpsCrew's v1 Bitbucket adapter targets **Bitbucket Cloud (`bitbucket.org`)** only.
