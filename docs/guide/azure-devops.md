# Deploy from Azure DevOps

OpsCrew deploys a repository on **Azure Repos** to a server OpsCrew created or a server of yours,
through an **Azure Pipelines** YAML pipeline. It works with **Azure DevOps Services**
(`dev.azure.com`) and with an **Azure DevOps Server** you run. Azure DevOps has no container
registry of its own, so the pipeline pushes the app's image to a registry you already have: Azure
Container Registry, GitHub Container Registry or Docker Hub. Deploy secrets live in a variable group
that only OpsCrew's pipeline may use, and only from the deploy branch.

## What you need

- A repository in Azure Repos, with `origin` pointing to it. OpsCrew reads these forms:

  | <span style="white-space: nowrap">Where</span> | `origin` |
  |---|---|
  | <span style="white-space: nowrap">Services</span> | `https://dev.azure.com/<organisation>/<project>/_git/<repository>` (also with `<organisation>@` before the host) |
  | <span style="white-space: nowrap">Services, older address</span> | `https://<organisation>.visualstudio.com/<project>/_git/<repository>`, with or without `DefaultCollection/` |
  | <span style="white-space: nowrap">Services, SSH</span> | `git@ssh.dev.azure.com:v3/<organisation>/<project>/<repository>` (or `vs-ssh.visualstudio.com`) |
  | <span style="white-space: nowrap">Server</span> | `https://<host>/<collection>/<project>/_git/<repository>`, or `https://<host>/tfs/<collection>/...` |
  | <span style="white-space: nowrap">Server, SSH</span> | `ssh://<host>:22/<collection>/<project>/_git/<repository>` |

  Project and repository names with spaces or letters such as `é` work as they are. On your own
  server, and for an app that joins another app's server, the names may hold only letters, digits,
  spaces, dots, dashes and underscores. A Server remote over `http://` is refused: the token
  would cross the network in clear text. Point `origin` at the server's `https://` address.
- `AZURE_DEVOPS_TOKEN`, a personal access token ([below](#the-token)).
- A container registry and a token for it ([below](#the-registry)).
- For pipelines on Services, a hosted parallel job ([below](#the-free-hosted-job)).

Run `npx opscrew init` in your repository. It says whether `origin` is on Services or Server, names
the organisation (or collection), project and repository, and checks the token.

## The token

Create a personal access token in Azure DevOps under **User settings > Personal access tokens >
New Token** (`https://dev.azure.com/<organisation>/_usersSettings/tokens`), and set it as
`AZURE_DEVOPS_TOKEN`. OpsCrew uses it only for Azure DevOps Services and the server in
`AZURE_DEVOPS_HOST`: for your own Azure DevOps Server, set that too, with the port if its `https://`
address has one (`AZURE_DEVOPS_HOST=tfs.example.com:8443`).

- **Organisation:** choose your repository's organisation, not **All accessible organizations**.
  Microsoft is retiring tokens valid in every organisation (global PATs): its token page gives
  2027-01-27 as the date they stop working, and an earlier date in another place, so don't rely on
  one.
- **Expiration:** keep it short, and write down the date. A token can't read its own expiry, so
  OpsCrew can't warn you before it runs out. Once it has, OpsCrew says the token was refused, that
  it may have expired, and which scopes to give a new one.
- **Scopes:** choose **Custom defined**, then **Show all scopes**, and give it exactly these:
  - Code (Read & write)
  - Build (Read & execute)
  - Variable Groups (Read, create & manage)
  - Secure Files (Read, create & manage)
  - Environment (Read & manage)
  - Pipeline Resources (Use & manage)
  - Project and Team (Read & write)

  With an [agent pool of yours](#your-own-agent-pool) in `cicd.pool`, add **Agent Pools (Read)** if
  OpsCrew should open the pool to its pipeline.

  Several of these are marked high privilege. The token can never do more than your own account
  can, but within that it can change your project's repositories, pipelines and their secrets, so
  keep it out of files and shared shells. OpsCrew masks it in everything it prints.

## The plan's `cicd` block

When the repository's `origin` is on Azure DevOps, `opscrew design` writes this block into a new
`opscrew/plan.yaml`. Only you know which registry the image goes to, so design stops before it
writes anything until you give it (on Azure DevOps Server, the agent pool too):

```bash
npx opscrew design --set cicd.registryHost=acmeshop.azurecr.io
npx opscrew design --set cicd.registryHost=acmeshop.azurecr.io --set cicd.pool=Linux-Docker   # Server
```

It takes `registry` from the address. The block:

```yaml
cicd:
  provider: azure-pipelines
  registry: acr                       # acr (the default), ghcr or docker-hub
  registryHost: acmeshop.azurecr.io   # required: where the image goes
  branch: main                        # a push to this branch deploys
  # pool: Linux-Docker                # Azure DevOps Server only: see below
```

A plan that exists keeps its platform. When it still names GitHub and `origin` is on Azure DevOps
now, design and provision say so; add `--set cicd.provider=azure-pipelines` to the command above to
change it.

What Azure Pipelines can't have is left out or refused with the reason: signed images, deploy tags,
previews, encryption at rest, a server behind a Cloudflare Tunnel, and every target but a cloud
server, a server you already have and this computer.

`workflowPath` is the pipeline file's path:
`.azure-pipelines/opscrew-deploy.yml` for the first app's prod,
`.azure-pipelines/opscrew-deploy-<app>.yml` for a further app and `-<env>.yml` (or
`-<app>-<env>.yml`) for every other environment. An environment you add later with
`opscrew env add` takes these fields from prod's plan, and a later `opscrew design` keeps them. When
prod isn't on Azure DevOps, or is on your computer, give them there:
`npx opscrew env add staging --set cicd.registryHost=acmeshop.azurecr.io`.

### The registry

The image is `<registryHost>/<repo>` (`-<app>` for a further app). `<repo>` is the repository's
name in lower case, with each run of other characters than letters and digits made one `-`: a
repository `My Web` gives `my-web`, and OpsCrew names its resources with it too.
`registryHost` has the shape of its registry:

| <span style="white-space: nowrap">`registry`</span> | `registryHost` | `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` |
|---|---|---|
| <span style="white-space: nowrap">`acr`</span> | `<name>.azurecr.io`, or `<name>.azurecr.io/<namespace>` | A repository-scoped token's name and one of its passwords, allowed to read and write the app's repository only |
| <span style="white-space: nowrap">`ghcr`</span> | `ghcr.io/<owner>` | Your GitHub user name, and a classic token with `write:packages` |
| <span style="white-space: nowrap">`docker-hub`</span> | `docker.io/<namespace>` | Your Docker Hub user name, and an access token with read and write access |

Set `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` before `opscrew provision`. It reads them
before it changes anything and stores both as secret variables in the deploy's variable group. The
same token does two jobs: the pipeline's agent logs in with it to push the image, and your server
logs in with it during a deploy or rollback only, to pull the image, and logs out when the step
ends. Where your registry allows it, give the token access to the app's image alone.

## The free hosted job

On Services the pipeline runs on Microsoft-hosted agents (`ubuntu-latest`). A new organisation has
no hosted job until you link it to an Azure subscription (**Organization settings > Billing**).
Once it is linked, private projects get one free hosted parallel job: 1,800 minutes a month, at
most 60 minutes a run. Without one, your runs wait as queued and nothing deploys. Buying a hosted
parallel job also works: it has no monthly limit, and a run may take up to 360 minutes.

Those agents are x86-64. The image is built for the server's CPU type, so for an ARM server name a
pool of ARM agents in `cicd.pool`. The build checks its agent first and stops when the types
differ, saying what to change.

## What provision changes in Azure DevOps

`opscrew provision` shows one approval listing the deploy secrets' names (never their values), the
registry, and each change below. Nothing changes in Azure DevOps before you approve it. Then, in
this order:

### The project's queue-time setting

Provision turns on **Limit variables that can be set at queue time** (**Project settings >
Pipelines > Settings**) before it stores any secret. Without it, anyone who may start a pipeline
could set any variable for that run, and change what the deploy does. **This applies to every
pipeline in the project, your own included:** a run of any pipeline can then set only the variables
marked "Let users override this value when running this pipeline". OpsCrew's pipeline takes typed
parameters instead, so it needs no such variable.

The change needs a Project Administrator's token. When Azure DevOps refuses it, provision reads the
setting back: if your organisation already turns it on for every project, provision goes on;
otherwise it stops before storing anything and says where to turn it on yourself.

### The environment, the pipeline and what only it may use

- **The environment** `opscrew-<repo>-<environment>` under **Pipelines > Environments**, where
  `<environment>` is `production` for the first app's prod, and `<env>`, `<app>-production` or
  `<app>-<env>` for the others. Its deploy history is the app's.
- **The pipeline**, registered in the folder `\OpsCrew\<repository name>` and named after its file
  (`opscrew-deploy`, `opscrew-deploy-<env>`, ...). Pushing a YAML file to Azure Repos runs nothing
  until a pipeline points at it, so OpsCrew registers it before the file is merged.
- **The variable group** `opscrew-<repo>-<environment>` under **Pipelines > Library**, holding the deploy
  secrets and the registry's user and token as secret variables.
- **The secure file** `opscrew-<repo>-<environment>-ssh-key` under **Pipelines > Library > Secure files**,
  holding the deploy key, which the deploy downloads for the step that uses it.

The group, the secure file and the environment are open to OpsCrew's pipeline alone: open access
is turned off, and each gets a **Branch control** check that allows only the deploy branch. A run of
another pipeline, or of OpsCrew's pipeline on another branch, reaches none of them, even if someone
edits the pipeline file on that branch to print a secret. The environment also gets an **Exclusive
lock** check, so one deploy or rollback runs at a time.

Everything OpsCrew creates says `Managed by OpsCrew (<its name>, repository <repository id>); do
not edit.` in its description. If a group, secure file or environment of the same name exists
without that line, or with another repository's id, provision leaves it unchanged and stops before
any change, naming it. Two repositories in one project get their own resources; if their names
differ only in other characters than letters and digits (`My Web` and `My-Web`), rename one.

Then provision opens a pull request that adds the pipeline file. Once you merge it, each push to
the deploy branch builds the image on the agent, pushes it to your registry, deploys it over SSH to
your server, and checks the site. Deploys and rollbacks tag the running image `opscrew-<env>` in
your registry (prod's is `opscrew-prod`), and the one before it `opscrew-<env>-previous`.

### Your own agent pool

A pool lets a pipeline in only once somebody permits it. With `cicd.pool` set, provision permits
OpsCrew's pipeline on that pool, and nothing more: it never opens the pool to every pipeline, and
changes no other pipeline's access. That needs the **Agent Pools (Read)** scope and the
Administrator role on the pool. Without them provision warns and goes on, and the first run waits
until you permit it: open **Project settings > Agent pools >** your pool **> Security** and add the
pipeline under **Pipeline permissions**, or choose **View > Permit** on the waiting run.

Everyone who can push to the repository can run code on the pool's agents, since a pipeline file on
any branch can use a pool its pipeline is permitted on. Keep other things off those machines.

### The recovery copy and its key

Provision also commits the [encrypted recovery copy](secrets-recovery.md) of the app's secrets
(`opscrew/secrets.sops.json`). In a terminal it writes the copy's age key once, to a file outside the
project, and stores it nowhere else. If you set the app up before OpsCrew did this on Azure DevOps,
your next `opscrew provision` adds the copy. It asks where to write the key, and the pull request you
approve also has the copy, `opscrew/.sops.yaml` and `.gitattributes` in it.

In a pipeline (`OPSCREW_ACTIONS_RUN=1`) OpsCrew asks for one more approval and stores the first key as
`OPSCREW_RECOVERY_KEY` in a variable group of the repository's own, `opscrew-<repo>_repository`, which
belongs to no environment. Only the pipeline of that run may use the group, and only on the
repository's default branch. OpsCrew's deploy pipeline can't. The run's pipeline must have its YAML
file in this repository. Nobody can read the key back.

The run asks before its first change, and stops there when you decline, when the repository is
public, while an earlier run's pull request is open, and when the group already holds a key: a new
one would lock the copy made with the stored one. With your own age key (`--recipient <age1…>`) no
key is stored.

### What the pipeline's log hides

Azure DevOps masks the whole value of a secret variable, and several of OpsCrew's hold more than one
value. So before a step does anything else, it has the agent mask each value it takes out: every one
of the app's and its services' env files and of the build's secrets, each line of the origin
certificate's private key, and the basic auth password's hash. Some stay readable: values under 8
characters, a value that is part of the image's address or the environment's name, and the app's own
addresses (`APP_URL`, `DEFAULT_URI`, `ALLOWED_HOSTS` and `CSRF_TRUSTED_ORIGINS`). The values of
`OPSCREW_BUILD_ENV` are public, since the build writes them into the site.

A build value named like one of BuildKit's own settings
(`BUILDKIT_*`, such as `BUILDKIT_SYNTAX`, which picks the program that builds the image) stops the
build with a message that names it.

### The dashboard's agent

For [OpsCrew's agent on the server](server-agent.md), which shows the hosted dashboard the app's logs
and state live, add two variables to the group `opscrew-<repo>-<environment>` under **Pipelines >
Library**, which the first `opscrew provision` creates:

- `OPSCREW_AGENT_URL`, the dashboard's address (`wss://…`), with the lock icon off, since
  `opscrew provision` checks it and can't read a secret one;
- `OPSCREW_AGENT_TOKEN`, the agent's token, with the lock icon on so that it's secret. For another app
  or environment its name has theirs, such as `OPSCREW_STAGING_AGENT_TOKEN`.

Then run `opscrew provision` again, and merge its request: the deploy after it starts the agent. To
remove the agent, delete the token and do the same.

### A game server's agent

For a game with [OpsCrew's agent](game-server-agent.md), add two variables to the
group `opscrew-<repo>-<environment>` under **Pipelines > Library**:

- `OPSCREW_GAME_AGENT_URL`, the dashboard's address (`wss://…`);
- `OPSCREW_GAME_AGENT_TOKEN`, the agent's token, with the lock icon on so that it's secret. For
  another environment its name has the environment's, such as `OPSCREW_STAGING_GAME_AGENT_TOKEN`.

The next deploy brings them to the server. A later `opscrew provision` keeps both.

A LinuxGSM game on bare metal takes the same two. When its agent has
[RCON](game-server-agent.md#the-rcon-password), `opscrew provision` stores the password in the group
as the secret `OPSCREW_GAME_RCON_PASSWORD`; don't set it yourself.

### Who may edit OpsCrew's pipeline

The checks above limit which pipeline and branch reach the app's secrets, not what the pipeline is
given. Whoever may edit OpsCrew's pipeline in Azure DevOps can save variables on it, and some variables
run a command inside its steps, where the secrets are. By default that is everyone in the project's
**Contributors**, **Build Administrators** and **Project Administrators** groups.

What OpsCrew does about it:

- Provision, and each deploy or rollback that OpsCrew starts, first reads the pipeline. It stops
  when the pipeline runs another file, or has variables or variable groups of its own (except
  `system.debug`), and names them.
- The pipeline's jobs don't start while one of these variables is set: `BASH_ENV`, `SHELLOPTS`,
  `NODE_OPTIONS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `DOCKER_HOST` or `GODEBUG` (which can make
  Docker's tools print the registry login into the log). The run then shows them as skipped, and nothing
  is deployed. A variable your agent's own machine sets doesn't count.

That list can't hold every variable that could do harm, and a push deploys without OpsCrew reading the
pipeline first. So let only people you trust with the app's secrets edit it. After the first provision:

1. Open **Pipelines > All**, and on the folder **OpsCrew** choose **More actions > Security**.
2. Select **Contributors** and set **Edit build pipeline** and **Delete build pipeline** to **Deny**. Do the
   same for any other group that doesn't need them.

A **Deny** wins over what another group allows. If the account of your `AZURE_DEVOPS_TOKEN` is in that
group too, OpsCrew may no longer register a pipeline for another environment or app; set both to
**Allow** again while you add one. People who may push to the deploy branch can change the pipeline's
file, so protect that branch as well.

### A new deploy key or registry token

Replace either one when someone may have read it, or when it is old. Both end with a deploy, which
OpsCrew starts and follows to its end, so let a running deploy finish first: OpsCrew refuses to
begin while one is queued or running.

**The deploy key:** `npx opscrew rotate deploy-key` (add `--env` or `--app` as elsewhere). You
approve one plan by its hash, then OpsCrew:

1. makes a new key on this computer and adds its public half to each server, beside the old one;
2. puts the private half in the pipeline's secure file. Azure DevOps can't change a secure file's
   content, so OpsCrew uploads a second file, gives it the same permission and branch check, and
   then swaps their names. Until the swap the pipeline finds the old file;
3. starts a deploy and waits until it passed with the new key. A run that skipped a job doesn't
   count;
4. only then removes the old key from the servers.

If a step fails before the last one, both keys work and your deploys go on. The message says what
to fix; run the same command again and it goes on with the same new key. In one case a deploy finds
no key until you do: the swap stops between its two renames. That happens when you press Ctrl-C right
there, or when the connection drops and OpsCrew can't give the old file its name back. Run the command
again at once, or in **Pipelines > Library > Secure files** rename the file ending in `-previous` to the
name without that ending.

**The registry token:** make a new one at the registry that may push and pull the app's image. Set
`OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` to it, then run
`npx opscrew rotate registry-token`. After you approve, OpsCrew asks the registry whether that login
may push and pull the image (it starts an upload and cancels it), since nobody can read the old
token back from Azure DevOps to restore it. Then it stores both variables and proves them with a
deploy, which pushes the image and has the server pull it.

Deleting the old token stays with you: OpsCrew has no access to your registry's accounts. Do it
once the command says the new one is in place, and once every other environment that used the old
one has the new one too:

- Azure Container Registry: the registry in the Azure portal, under **Repository permissions > Tokens**;
- GitHub Container Registry: <https://github.com/settings/tokens>;
- Docker Hub: **Account settings > Personal access tokens**.

If this computer can't reach the registry (one on a private network), the command stops before it
changes anything. Then set the two variables and run `npx opscrew provision`, which stores them
without asking the registry, and check that the next deploy passes.

After `opscrew provision` stored a new login, `opscrew rotate registry-token` refuses it as one it already
knows. What is left then is a deploy that passes and deleting the old token.

After either rotation OpsCrew proposes its record in a pull request.

### Other settings worth turning on

OpsCrew changes no other project setting. Under **Project settings > Pipelines > Settings**,
Microsoft also recommends these, which close similar gaps; check that your own pipelines still run
after each:

- **Limit job authorization scope to current project for non-release pipelines**: a run's own
  token reaches only its project.
- **Protect access to repositories in YAML pipelines**: a run reaches only the repositories its
  pipeline names.
- **Enable shell tasks arguments validation**.
- The fork settings: forks don't build, and builds of forks get no secrets.

## Azure DevOps Server

- **An agent pool of yours.** Server has no Microsoft-hosted agents, so name a pool you already run
  in `cicd.pool`. Its agents need Linux, Docker, an SSH client and the server's CPU type, which
  the build checks first. Provision stops before any change when a plan on Server has no
  `cicd.pool`. OpsCrew registers no agent. On Services, `cicd.pool` is optional and replaces the
  hosted agents.
- **A [server at home](home-hosting.md)** needs `cicd.pool` on Services too: Microsoft's machines
  can't reach it. Put only agents on your home network in that pool, since Azure DevOps may give the
  job to any of its agents. The pipeline first checks that its agent reaches the server over SSH,
  before it builds anything.
- **HTTPS only.** OpsCrew talks to Server over `https://` alone. An SSH `origin` works: OpsCrew uses
  the same host over HTTPS for the API.
- **A current release.** OpsCrew needs Azure DevOps Server's pipeline environments API: the release
  in support since December 2025, or a later one. On an older one, Azure DevOps Server 2022
  included, provision stops before any change.

## Roll back

### Automatic rollback on a failed or canceled deploy

The `deploy` (and `rollback`) job includes a **Roll back to the previous version** step with
`condition: or(failed(), canceled())` and sets `cancelTimeoutInMinutes` from the plan's waits so the
step has time to wait for the start lock and health check after a cancel. Whenever the deploy fails,
is canceled, or loses its SSH connection and reconnects, it runs OpsCrew's rollback script on the
server to bring the previous version back — web process, workers, and scheduled jobs — and restores
`app.env` if values changed. On a first deploy there is no previous version to restore, and the log
says so. If Azure Pipelines still cuts the restore step off before it prints its result, the
rollback script already running on the server keeps going to its end; connect with
`opscrew/RUNBOOK.md` and run `docker compose ps` in `/srv/apps/<app>` (or run `npx opscrew status`)
to see what is running.

If Azure Pipelines ends the job before that step can run (for example, the agent is lost or exceeds
its cancel timeout), the next deploy puts the app right. To restore the previous version by hand
right away:

- **With the rollback mode (below):** run the pipeline with `mode: rollback` and `rollback_to` set
  to the digest of the image tagged `opscrew-<env>` (the last version that deployed cleanly).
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

Start the pipeline on the deploy branch with the parameters `mode: rollback` and `rollback_to` set
to the digest (`sha256:` and 64 hexadecimal digits) of the version to go back to. In Azure DevOps:
**Pipelines**, the folder **OpsCrew**, then your repository's folder, your pipeline, **Run pipeline**. The run pane shows both
parameters; `rollback_to` shows `none` until you set it. OpsCrew's dashboard starts the same run.

Through the API, with the pipeline's id from its address (`definitionId=`):

```bash
curl --user ":$AZURE_DEVOPS_TOKEN" --header "Content-Type: application/json" \
  --data '{"templateParameters": {"mode": "rollback", "rollback_to": "sha256:…"}, "resources": {"repositories": {"self": {"refName": "refs/heads/main"}}}}' \
  "https://dev.azure.com/<organisation>/<project>/_apis/pipelines/<pipeline id>/runs?api-version=7.1"
```

**Where to find a digest:** open the deploy's run, the **Build** stage, and the step **Record the
image's digest** (`image`). Its log has one line `OpsCrew image: <registryHost>/<repo>@sha256:…`;
the part from `sha256:` is the digest. Your registry also shows the digest of the image tagged
`opscrew-<env>-previous`, the one that ran before.

The rollback deploys that image with the deploy's own switch, without the release command, and
keeps the database as it is. It stops before anything changes when `rollback_to` is no image digest,
when the server already runs that image, or when the registry no longer keeps it. `opscrew rollback`
doesn't start this pipeline in this release, as on GitLab: it stops before anything happens and
names the pipeline and its parameters. Roll back from Azure DevOps or the dashboard.

## Commands that wait for a running deploy

Restart, start, stop, maintenance, reboot, snapshots and restores stop while a deploy is queued or
running. OpsCrew asks Azure DevOps for that, with the token above. Without a token, or when Azure
DevOps doesn't answer or lists no run of the pipeline, the command goes on and its plan or approval
says that OpsCrew can't see whether a deploy runs: let a running one end first.

On the app's server, a deploy, a restart, maintenance, a data snapshot and a restore of one take the
same lock, so two never change the app at once. `opscrew reboot`, `opscrew snapshot --server --stop`
and the restore of a whole server take none. They look at that lock first, whatever Azure DevOps
says, and again right before the change, and stop while a deploy holds it. If the server doesn't
answer, the approval says so. When Azure DevOps couldn't say either, a script is refused: run the
command in a terminal.

## What this release doesn't do

- **What works only on GitHub:**
  - `supplyChain.sign` and `cicd.deployTags` do nothing. The interview doesn't offer them, and
    design, provision and status warn when a plan has one on.
  - The [scheduled check](alerts.md) isn't added to your repository, and design, provision and
    status say so. With the app's DNS on Cloudflare,
    [a Worker in your Cloudflare account](alerts.md#in-your-cloudflare-account-instead-of-github-actions)
    checks the app instead.
  - This pipeline promotes no image, so an environment can't be promoted from another
    (`--from staging`), and `opscrew promote` stops before anything happens; give the environment a
    branch of its own, which deploys it on each push.
  - `opscrew retarget` stops before anything happens: OpsCrew moves an app to another server only for
    a repository on GitHub.
  - `opscrew rotate <name>` replaces the [deploy key and the registry token](#a-new-deploy-key-or-registry-token).
    Most other names stop before anything happens: OpsCrew has to replace the deploy secrets and pause the
    deploys for them, which it does only on GitHub. Give the app a new value of one of its own secrets with
    `npx opscrew values set <name>`. `npx opscrew rotate recovery-key` works here too.
    So does `npx opscrew rotate app:RCON_PASSWORD`, with your variable's name, for a bare-metal LinuxGSM
    game's [RCON password](game-server-agent.md#the-rcon-password): it stores the new one and starts the
    pipeline, without waiting for its end.
  - `opscrew verify` skips the check from outside a [server at home](home-hosting.md) and says how to
    check with your phone.
- **No previews.** Azure Repos pipelines can't start on a pull request from the pipeline file (that
  needs a branch policy), so `environment.previews` is refused.
- **No agents on your server.** Azure DevOps has no short-lived agent registration token, so OpsCrew
  would have to put your personal access token on the server. `environment.runner` must be
  `github` (the platform's hosted machines) or absent; on Server and for a
  [server at home](home-hosting.md), use `cicd.pool`.
- **No Microsoft Entra sign-in**, service principals or managed identities: a personal access token
  only.
- **Targets:** a server OpsCrew created or a server of yours only. The schema also refuses three
  setups the pipeline can't deploy yet, since it reaches only the app's server, over SSH:
  - your own server behind a tunnel (`target.access: tunnel`);
  - extra servers (`servers`);
  - an edge that reaches the server with OpsCrew's origin header ([Bunny.net](bunny.md) or
    [Gcore](gcore.md) with `security.httpAllowedFrom: edge`).
- **`opscrew destroy` removes nothing in Azure DevOps.** Delete these by hand afterwards, for each
  environment:
  - the pipeline in the folder `\OpsCrew\<repository name>` (**Pipelines**, the pipeline's menu, **Delete**);
  - the variable group `opscrew-<repo>-<environment>` (**Pipelines > Library**);
  - once, the repository's variable group `opscrew-<repo>_repository`, if there is one;
  - the secure file `opscrew-<repo>-<environment>-ssh-key` (**Pipelines > Library > Secure files**);
  - the environment `opscrew-<repo>-<environment>` (**Pipelines > Environments**);
  - if no other pipeline needs it, **Limit variables that can be set at queue time** (**Project
    settings > Pipelines > Settings**). Leaving it on is the safer choice.

  The pipeline file stays in your repository, and the images stay in your registry.
