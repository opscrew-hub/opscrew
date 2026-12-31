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
- **Pipelines:** Read, Write and Edit variables (create deployment environments, store secured variables,
  start and read pipelines). Since 2026-10-28 Bitbucket starts a pipeline only for a token with both
  Read and Write ([Atlassian's page](https://www.atlassian.com/blog/bitbucket/more-control-over-permissions-in-bitbucket-pipelines-new-features-and-upcoming-changes)).
  If Bitbucket refuses to start your deploy, create a new token with both.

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
  host key. A build argument named like one of BuildKit's own settings (`BUILDKIT_*`, such as
  `BUILDKIT_SYNTAX`, which picks the program that builds the image) is refused, and nothing is built.
  Every value is taken as the text itself, never as the name of a file to read.
- **Your app's values in logs:** OpsCrew stores them together in one variable, and Bitbucket masks a
  variable only as a whole. So don't let the app's build or start print one of them. If one shows up in
  a step's log, give the app a new value with `npx opscrew values set <name>`, revoke the old one where it
  came from, and don't share that log: everyone who can see the repository's pipelines can read it.
- **Tool settings are cleared:** whoever starts a run can give it variables. So each step first clears
  Docker's and Git's own settings (`DOCKER_*`, `BUILDX_*`, `BUILDKIT_*`, `GIT_*`), `SSL_CERT_FILE`,
  `SSL_CERT_DIR`, `GODEBUG`, `XDG_CONFIG_HOME` and `TMPDIR`, also when you stored them yourself, and its
  log names each one it cleared. `PATH` and `HOME` are always the step's own. It stops when `DOCKER_HOST` names a
  Docker other than the step's own. Proxy settings stay ([behind a company proxy](#behind-a-company-proxy)).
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
  3. Restrict deployment permissions to **Admins only**. A branch alone isn't enough: anyone who may run
     a pipeline on it can still start one with values of their own.

### The dashboard's agent

For [OpsCrew's agent on the server](server-agent.md), which shows the hosted dashboard the app's logs
and state live, add one variable to the deployment environment `opscrew-production` under
**Repository settings > Deployments**:

- **Name:** `OPSCREW_AGENT_CONNECTION`
- **Value:** the dashboard's address, a space and the agent's token, on one line:
  `wss://<address> <token>`
- **Secured:** on

Then run `opscrew provision` again, and merge its request: the deploy after it starts the agent. To
remove the agent, delete the variable `OPSCREW_AGENT_CONNECTION` and do the same.

Bitbucket never gives a secured value back, so `opscrew provision` sees only that the variable is
there. The deploy checks its form. With one of another form it warns, without showing the value, and
goes on without the agent until you correct the variable and deploy again. The two are one variable
because someone allowed to start a pipeline can replace a variable for that run: with one, they
can't send your token to an address of their own. They can still replace the whole value, and so show
the app's masked logs to another dashboard until your next deploy, so
[restrict the environment](#deployment-environments-secret-exposure-and-security).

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

## Deploy from your own runner

By default the pipeline runs on Bitbucket's machines. To run it on a machine of yours, for example to
reach a [server at home](home-hosting.md) or to build for an ARM server, register a runner and name
its labels in the plan. OpsCrew doesn't install Bitbucket runners: Bitbucket's token for one is shown
only on its own page.

1. **Pick the machine.** It needs Linux, Docker 19.03 or later, 8 GB of memory and the app server's
   CPU type, and it must reach the app's server over SSH. Don't use the app's server itself: a
   build would take its memory, and whoever can push to the repository can run code there.
2. **Register the runner.** In Bitbucket, open **Repository settings > Runners > Add runner**, choose
   **Linux Docker** (x86_64 or arm64), and give it a label of your own, such as `home`. Run the
   command Bitbucket shows on the machine. Linux Shell, Windows and macOS runners aren't supported.
3. **Name your labels in the plan**, only your own ones. OpsCrew adds `self.hosted` and `linux` (or
   `linux.arm64`):

   ```bash
   npx opscrew design --set cicd.runnerLabels=home
   npx opscrew provision
   ```

   For several labels, put commas between them. A step runs on a runner that has all of them. Labels
   are lower-case letters and digits, with single dots between them.

What to know:

- **Private repositories only.** Provision stops before any change when the repository isn't private,
  and each step stops when it stops being private later. In a public one, anyone could propose code
  that runs on your machine.
- **A runner must be online.** Bitbucket fails a step at once when no runner with the labels is.
  Provision warns when it can't see one online.
- **The server is reached before the build.** The build first checks that the runner reaches the
  server over SSH and that its host key is the known one, and stops there if not.
- **120 minutes per step** is Bitbucket's default limit, on your runner too.
- **Clean up its disk.** Docker keeps the images of old builds. Remove them on a schedule, for
  example each week with `docker image prune --all --force --filter "until=168h"`.
- **Everyone who can push to the repository can run code on the runner.** Keep other things off that
  machine.
- `environment.runner` stays `github` or absent on Bitbucket.

To go back to Bitbucket's machines, remove `cicd.runnerLabels` from `opscrew/plan.yaml` and run
`npx opscrew provision`. A server at home can't: Bitbucket's machines don't reach it.

### Behind a company proxy

- **The runner:** start it with `HTTP_PROXY` and `HTTPS_PROXY`, as
  [Atlassian describes](https://support.atlassian.com/bitbucket-cloud/docs/configure-a-runner-to-use-a-proxy/).
  It doesn't pass them on to the steps.
- **The steps:** store `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` as repository or workspace variables,
  in capitals. OpsCrew's steps leave them as they are, and the registry's login goes through the proxy
  only inside HTTPS. The Docker service takes the runner's proxy, unless these variables name another.
- **A proxy that asks for a password:** Bitbucket's runners don't support one.
- **What doesn't use the proxy:** SSH to your server. The machine must reach that directly.
- **A proxy that opens HTTPS with your company's own certificate:** OpsCrew's steps trust only the public
  certificate authorities, and clear `SSL_CERT_FILE` and `SSL_CERT_DIR`. Ask for your registry and your
  app's address to be left out of that inspection.
- **`TMPDIR`:** the steps use `/tmp` in their own container, so it needs room there.

## The dashboard's part of the pipeline file

The OpsCrew dashboard's jobs are custom pipelines at the very end of `bitbucket-pipelines.yml`,
between the lines `# opscrew-dashboard: begin v1 sha256=…` and `# opscrew-dashboard: end`. Their
names start with `opscrew-cloud-`.

- **OpsCrew keeps them as they are** when it writes the file again, and the approval names them. They
  don't count as a change of yours to the file.
- **Don't edit between the two lines.** When that part doesn't match its first line, OpsCrew stops
  before any change. Let the dashboard write its part again, or remove both lines and everything
  between them.
- **One dashboard part per repository.** OpsCrew supports one app and one environment per repository
  on Bitbucket, so its jobs belong to that app.
- **Private repositories only.** In a public one, a job stops before it does anything.
- **The jobs' secrets** are secured variables of the deployment environment `opscrew-cloud`, never of
  the repository, so your other pipelines don't get them. That name is reserved: an environment of
  your app can't be called `cloud`. On Free and Standard, everyone who can push to the repository can
  read them ([more](#the-recovery-copy-of-the-apps-secrets)). On Premium, limit `opscrew-cloud` to
  named people.
- **A run can't bring its own secrets.** Whoever starts a pipeline can give it variables, and those
  win over stored ones. So a job first asks Bitbucket which variables its run was started with, and
  stops when one is a provider's token or has a name of OpsCrew's (`OPSCREW_*`). Only the job's own
  inputs, whose names start with `OPSCREW_RUN_`, may come with the run. When Bitbucket doesn't say, the
  job goes on, and its output and report say so
  ([the scope each step needs](actions-runs.md#gitlab-forgejo-gitea-azure-devops-and-bitbucket-runs)).
  This catches mistakes and simple misuse. It doesn't protect you from people who can push, since
  they can change the job.
- **A plan for a server at home** can't be changed from these jobs. Run OpsCrew on your computer.

## Roll back

### Automatic rollback on a failed deploy

The `Deploy` (and `Rollback`) step's `after-script` runs OpsCrew's rollback script whenever the step
fails (`BITBUCKET_EXIT_CODE != 0`), including when the switch fails, a worker fails its 30-second
check, the post-deploy health check fails, or the SSH connection drops and reconnects. It puts the
previous version back — web process, workers, and scheduled jobs — and restores `app.env` if values
changed. On a first deploy there is no previous version to restore, and the log says so. If
Bitbucket cuts `after-script` off before it prints its result while the rollback script is already
running on the server, the rollback keeps going to its end on the server; connect with
`opscrew/RUNBOOK.md` and run `docker compose ps` in `/srv/apps/<app>` (or run `npx opscrew status`)
to see what is running.

Bitbucket Cloud terminates a step container immediately (`SIGKILL`) on a manual **Stop**, before
`after-script` can run. If a deploy is stopped by hand mid-switch, the next deploy puts the app
right. To restore the previous version by hand right away:

- **With the custom rollback pipeline (below):** run `rollback` with `OPSCREW_ROLLBACK_TO` set to
  the digest of the image tagged `opscrew-<env>` (the last version that deployed cleanly).
- **Directly on the server:** connect with the SSH command in `opscrew/RUNBOOK.md` and run:

```bash
cd /srv/apps/<app>
cp .env.previous .env
if [ -f app.env.previous ]; then cp -p app.env.previous app.env; fi
docker compose up -d --no-deps --remove-orphans app
# If the app has workers or scheduled jobs, start them too:
docker compose up -d --no-deps <worker-or-cron-services>
```

### Rolling back by hand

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
- **No runner set up by OpsCrew:** `environment.runner: server` and `host` are refused. Register
  [a runner of your own](#deploy-from-your-own-runner) instead.
- **No pull-request previews:** they are refused until built.
- **The image has the CPU type of the machine that builds it:** x86-64 on Bitbucket's runners. For an
  ARM server, use [your own runner](#deploy-from-your-own-runner) on an ARM machine. The build checks
  it first and stops when the server's is another.
- **Bitbucket Data Center:** Bitbucket Data Center does not include native Bitbucket Pipelines.
  OpsCrew's v1 Bitbucket adapter targets **Bitbucket Cloud (`bitbucket.org`)** only.
