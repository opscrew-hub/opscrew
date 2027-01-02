# Deploy from GitLab

OpsCrew supports **GitLab.com** and **self-managed GitLab** instances alongside GitHub through its
git platform contract. Repositories on GitLab build images into **GitLab Container Registry**,
store deploy secrets as **GitLab CI/CD variables** scoped to the app's environment, deploy via
`.gitlab-ci.yml`, and support **merge-request previews**.

## What you need

- A GitLab project on `gitlab.com` or your own GitLab server, with `origin` pointing to it
  (nested subgroups such as `group/subgroup/project` work as-is). Without one,
  `npx opscrew publish --to gitlab` [creates a private project and pushes to it](publish.md).
- On your own GitLab server: **GitLab 17.11 or later**. OpsCrew's `.gitlab-ci.yml` declares
  pipeline inputs (`spec:inputs`), which an older GitLab refuses. Check yours under
  **Help > Help** or at `https://<your-host>/api/v4/version`.
- A **GitLab Personal Access Token** or **Project Access Token** in `GITLAB_TOKEN` (or `GL_TOKEN`,
  or a `glab auth login` session):
  - `api` scope (for repository files, merge requests, CI/CD variables, environments, pipelines, and
    the container registry);
  - `create_runner` scope as well when OpsCrew installs a runner on your server or runner machine,
    with a role that may manage the project's runners (Owner is always enough).
- For `opscrew provision --plan-only`, which changes nothing on GitLab, a smaller token is enough: the
  `read_api` scope with the **Reporter** role. GitLab shows CI/CD variables only to Maintainers, so
  the plan can't check whether the app's values are there. On the computer that set the app up it
  goes on. On another one it stops when the app was applied before, and says how to bring the values
  over. With a [self-hosted runner](runners.md) the plan also reads the project's runners, which
  GitLab shows only to Maintainers: use a Maintainer's token with the `read_api` scope there.
- For a self-managed GitLab, set `GITLAB_HOST=<your-host>`. OpsCrew uses `GITLAB_TOKEN` only for
  `gitlab.com` and that host. A `glab` login is used only for the host it was made for.

Run `npx opscrew init` in your repository to verify that OpsCrew detects your GitLab remote and
token.

## How GitLab maps to OpsCrew

| OpsCrew concept | GitLab |
|---|---|
| Deploy pipeline | `.gitlab-ci.yml` for the first app's prod, which includes `.gitlab/opscrew-deploy-<env>.yml`, `-<app>.yml` or `-<app>-<env>.yml` for every other environment and app (see below) |
| Deploy history | One GitLab environment per app and environment: `production`, `<env>`, `<app>-production`, `<app>-<env>` |
| Container registry | `registry.gitlab.com/<namespace>/<project>` (or `registry.<host>` / `cicd.registryHost` on self-managed GitLab), authenticated in CI with `$CI_JOB_TOKEN` |
| Secrets & environment scoping | Project CI/CD variables (`raw: true`, and `masked: true` when GitLab can mask the value, which it can't with several lines), scoped to the app's environment's own GitLab environment — **works on GitLab Free** |
| Image labels | After each deploy or rollback, the running image is tagged `opscrew-<env>` and the one before it `opscrew-<env>-previous` in the project's registry (prod's are `opscrew-prod`); each build pushes its commit tag (`<commit>`, or `<commit>-<env>` outside prod) |
| Multiline secrets (SSH deploy key, `.env` files) | Stored as `variable_type: file` (`raw: true`) per GitLab's SSH key guidelines, never echoed in logs |
| Protected environments | Probed automatically; used when available (GitLab Premium/Ultimate) and skipped cleanly on Free |
| Merge-request previews | Review Apps (`$CI_MERGE_REQUEST_IID` + `environment.on_stop`), excluding forks, invoking the same server-side `opscrew-preview` standing approval |
| Self-hosted runner | GitLab Runner with its shell executor, for this project only, tagged `opscrew-<app>-<env>` ([below](#self-hosted-gitlab-runner)) |

OpsCrew stores your app's values together in one CI/CD variable, and GitLab can't mask a variable with
several lines. So don't let the app's build or start print one of them. If one shows up in a job's log,
give the app a new value with `npx opscrew values set <name>`, revoke the old one where it came from, and
erase that job's log.

## Plan fields

When the repository's `origin` is on GitLab, `opscrew design` writes these fields into a new
`opscrew/plan.yaml` (all but `registryHost`):

```yaml
cicd:
  provider: gitlab-ci
  registry: gitlab-registry
  workflowPath: .gitlab-ci.yml
  branch: main
  # Optional, for self-managed GitLab:
  host: gitlab.company.internal
  registryHost: registry.gitlab.company.internal
```

- **Your own GitLab:** set `GITLAB_HOST` to its host in your environment before you design. OpsCrew
  uses your token only for `gitlab.com` and that host, whatever `cicd.host` says, and design says so
  when it isn't set.
- **`registryHost`** is for your GitLab's own registry when it isn't at `registry.<host>`: a host,
  with its port when it has one. Give it with
  `npx opscrew design --set cicd.registryHost=registry.example.com:5050`, or write it in the plan.
  Another registry (GitHub's, Docker Hub) doesn't work: the pipeline signs in with GitLab's token.
- **The first app's prod** gets `workflowPath: .gitlab-ci.yml`. An environment you add with
  `opscrew env add` gets its own file, `.gitlab/opscrew-deploy-<env>.yml`, and a further app
  `.gitlab/opscrew-deploy-<app>.yml` (`-<app>-<env>.yml` outside prod).
- **That prod comes first.** GitLab runs the other files only through its `.gitlab-ci.yml`, so design
  and provision stop for any other environment or app until the first app's prod has a GitLab plan on
  a server. While that prod is on your computer, they can't be deployed from GitLab yet. Merge prod's
  merge request before theirs: their pipelines start only once it is merged.
- **What GitLab can't have is left out or refused with the reason:** signed images, deploy tags,
  encryption at rest, and every target but a cloud server, a server you already have and this
  computer. Behind a Cloudflare Tunnel the deploys run on your server
  (`environment.runner: server`).
- **A plan that exists keeps its platform.** When it still names GitHub and `origin` is on GitLab
  now, design and provision say so. `npx opscrew design --set cicd.provider=gitlab-ci` changes it.

## One pipeline file per project

GitLab runs one pipeline file per project, so OpsCrew writes:

- `.gitlab-ci.yml`, the first app's prod: the pipeline's inputs, the stages (`build`, `deploy`,
  `verify`, `cleanup`), prod's jobs (`build`, `deploy`, `verify`, `rollback`, `label`), and an
  `include` of every `.gitlab/opscrew-deploy-*.yml` and of `.gitlab/opscrew-cloud.yml` when they
  exist;
- `.gitlab/opscrew-deploy-<env>.yml` (`-<app>.yml`, `-<app>-<env>.yml`) for every other
  environment and app, whose jobs carry its name (`build-staging`, `deploy-docs-staging`, …), so no
  two collide.

Each environment deploys on a push to its own branch (or a pipeline you start on that branch),
and only into its own GitLab environment, so its deploy history and protection rules are its own.
Its CI/CD variables are scoped to that environment too. An earlier OpsCrew kept every
environment's variables in `production`: the next `opscrew provision` of each environment stores
them in its own and removes those copies, once you approve the list it shows. Merge the merge
request with the new pipeline files before you push anything else: until then the old pipeline
still runs, and its deploy no longer finds the removed copies, so it stops at the SSH login and
changes nothing.

A preview environment's variables are scoped to its merge requests' environments instead,
`review/<env>/mr-*` (`review/<app>/<env>/mr-*` for a further app), and aren't protected, because a
merge request's pipeline runs on an unprotected branch. If you set up previews with OpsCrew 0.2.18
or older, see [Previews set up with an older OpsCrew](#previews-set-up-with-an-older-opscrew).

`opscrew provision` also sets the project's **Settings > CI/CD > Variables > Minimum role to use
pipeline variables** to **No one allowed** (listed in the same approval). A pipeline variable
would override every other variable, GitLab's own too, and OpsCrew's pipelines take inputs
instead. Changing that setting needs the Maintainer role (Owner when it is already Owner or No one
allowed); when GitLab refuses, provision stops before it stores any secret and says so.

A build value named like one of BuildKit's own settings
(`BUILDKIT_*`, such as `BUILDKIT_SYNTAX`, which picks the program that builds the image) stops the
build with a message that names it.

`.gitlab/opscrew-cloud.yml` holds the jobs of OpsCrew's dashboard: in a pipeline it starts with
the `cloud_job` input, every OpsCrew deploy job skips.

### Merge request previews

Each merge request from a branch of the project gets a [preview](previews.md): GitLab has no path
filter here, so also one that changes only documents, and a draft too. Merge requests from forks get
none. The previews' two jobs are in a file of their own, `.gitlab/opscrew-deploy-<env>.yml`, which the
root `.gitlab-ci.yml` includes:

- **`preview_up`** builds the image on each push, pushes it to the project's container registry with
  the tag `mr-<number>`, and asks the preview server to start it. It prints the address, which is also
  in the merge request's `opscrew-preview.json` artifact.
- **`preview_down`** removes the preview with its data. GitLab starts it when the merge request is
  closed or merged, and when nobody has pushed for the previews' lifetime. You can also start it by
  hand.

The preview server takes images of this one project only, by digest. It pulls with the job's own
token, which GitLab revokes when the job ends, and keeps no login.

**A self-managed GitLab whose container registry has another address** than `registry.<your GitLab>`
(a port such as `gitlab.example.com:5050`, or a name of its own) needs that address in the preview
environment's plan. `opscrew provision` stops before any change and names it when GitLab says so:

```yaml
# opscrew/environments/preview/plan.yaml
cicd:
  registryHost: gitlab.example.com:5050
```

**The images stay.** OpsCrew deletes none of the `mr-*` images from the registry. To have GitLab do
it, add a [cleanup policy](https://docs.gitlab.com/user/packages/container_registry/reduce_container_registry_storage/)
for tags matching `mr-.*`.

#### Previews set up with an older OpsCrew

With OpsCrew 0.2.18 or older no preview starts on GitLab. Its provision wrote GitHub's workflow file
instead of the previews' jobs, the preview server accepted images of GitHub's registry only, and the
variables were scoped where no preview's job could read them. To repair it:

1. If prod's `.gitlab-ci.yml` comes from 0.2.18 or older, run `npx opscrew provision --env prod` and
   merge the merge request it opens.
2. Run `npx opscrew provision --env <env>` for the preview environment. You approve its recipe again,
   because the image it allows changes, and the list of variables it moves.
3. Merge the merge request it opens: it adds `.gitlab/opscrew-deploy-<env>.yml` and removes
   `.github/workflows/opscrew-preview.yml`.

Merge requests already open get their preview at their next push, once they contain that merge.

### The dashboard's agent

For [OpsCrew's agent on the server](server-agent.md), which shows the hosted dashboard the app's logs
and state live, add two variables under **Settings > CI/CD > Variables**:

- `OPSCREW_AGENT_URL`, the dashboard's address (`wss://…`), with visibility **Visible**, since
  `opscrew provision` checks it and can't read a hidden one;
- `OPSCREW_AGENT_TOKEN`, the agent's token, with visibility **Masked** or **Masked and hidden**. For
  another app or environment its name has theirs, such as `OPSCREW_STAGING_AGENT_TOKEN`.

Set each one's **Environments** to the app's own GitLab environment (`production` for prod): OpsCrew
looks for them only there. With one left at **All (default)**, provision installs no agent and says
which environment to set. Turn on **Protect variable** only when the deploy branch is protected.
Then run `opscrew provision` again, and merge its request: the deploy after it starts the agent. To
remove the agent, delete the token and do the same.

### A game server's agent

For a game with [OpsCrew's agent](game-server-agent.md), add two variables under
**Settings > CI/CD > Variables**:

- `OPSCREW_GAME_AGENT_URL`, the dashboard's address (`wss://…`);
- `OPSCREW_GAME_AGENT_TOKEN`, the agent's token, with visibility **Masked**. For another environment
  its name has the environment's, such as `OPSCREW_STAGING_GAME_AGENT_TOKEN`.

Set each one's **Environments** to the app's own GitLab environment (`production` for prod). Type
**Variable** or **File** both work. Turn on **Protect variable** only when the deploy branch is
protected, since a deploy from another branch wouldn't get the value and the agent would stand by.

A LinuxGSM game on bare metal takes the same two. When its agent has
[RCON](game-server-agent.md#the-rcon-password), `opscrew provision` stores the password as the masked
variable `OPSCREW_GAME_RCON_PASSWORD`; don't set it yourself.

## Pipeline inputs

`.gitlab-ci.yml` declares these [pipeline inputs](https://docs.gitlab.com/ci/inputs/). A
pipeline started from **Build > Pipelines > Run pipeline**, or through the API, passes them as
inputs, not as pipeline variables, so it also runs on new GitLab.com projects, which
[allow no pipeline variables](https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables)
since GitLab 17.7.

| Input | Default | What it does |
|---|---|---|
| `mode` | `deploy` | `rollback` deploys an earlier image again |
| `target` | empty | The GitLab environment to act on (`production`, `staging`, `docs-production`, …); empty deploys every environment that follows the branch; a rollback needs one |
| `rollback_to` | empty | In a rollback, the digest (`sha256:…`) of the app's image to deploy again |
| `cloud_job` | empty | Set by OpsCrew's dashboard for its own jobs |
| `cloud_args` | empty | Set by OpsCrew's dashboard beside `cloud_job`: that job's parameters |
| `cloud_runner` | empty | Set by OpsCrew's dashboard beside `cloud_job`: the tag of your own runner for that job |

## Roll back

### Automatic rollback on a failed or cancelled deploy

The `deploy` (and `rollback`) job's `after_script` runs OpsCrew's rollback script whenever the job
fails, is cancelled (GitLab 17.0+, `$CI_JOB_STATUS != success`), or loses its SSH connection and
reconnects. OpsCrew sets `RUNNER_SCRIPT_TIMEOUT` and `RUNNER_AFTER_SCRIPT_TIMEOUT` on both jobs from
the plan's waits so `after_script` still runs if the deploy script times out and has time to wait
for the start lock and health check. If GitLab still cuts `after_script` off before it prints its
result, the rollback script already running on the server keeps going to its end; connect with
`opscrew/RUNBOOK.md` and run `docker compose ps` in `/srv/apps/<app>` (or run `npx opscrew status`)
to see what is running. After a failed switch, a failing worker, or a cancellation after the switch,
it puts the previous version back — web process, workers, and scheduled jobs — and restores
`app.env` if values changed. On a first deploy there is no previous version to restore, and the log
says so.

If GitLab ends the job before `after_script` can run (for example, a **Force Cancel**, a job timeout
shorter than the job's own limit, or a lost runner), the next deploy puts the app right. To restore
the previous version by hand right away:

- **With the rollback pipeline (below):** run it with the digest of the image tagged `opscrew-<env>`
  (the last version that deployed cleanly; `label` does not update that tag on a failed deploy).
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

Start a pipeline on the environment's branch with `mode: rollback`, `target` set to its GitLab
environment and `rollback_to` set to the digest of the version to go back to (the registry's
`opscrew-<env>-previous` tag names the one that ran before). Through the API:

```bash
curl --request POST --header "PRIVATE-TOKEN: $GITLAB_TOKEN" --header "Content-Type: application/json" \
  --data '{"ref": "main", "inputs": {"mode": "rollback", "target": "production", "rollback_to": "sha256:…"}}' \
  "https://gitlab.com/api/v4/projects/<project id>/pipeline"
```

The rollback job deploys that image with the deploy's own switch, without the release command,
and keeps the database as it is. It stops before anything changes, and the job fails, when
`rollback_to` is no image digest, when the server already runs that image, or when the registry
no longer keeps it. Once it succeeds, GitLab records the deployment in the environment's history
and the label job tags the image `opscrew-<env>`.

`opscrew rollback` doesn't start this pipeline yet: it stops before anything happens and names the
pipeline and its inputs.

## Commands that wait for a running deploy

Restart, start, stop, maintenance, reboot, snapshots and restores stop while a deploy is queued or
running. OpsCrew asks GitLab for that, with the token above. Without a token, or when GitLab doesn't
answer or lists no run of the pipeline, the command goes on and its plan or approval says that
OpsCrew can't see whether a deploy runs: let a running one end first.

Any pipeline of the deploy branch counts, also one that waits for somebody's click.

On the app's server, a deploy, a restart, maintenance, a data snapshot and a restore of one take the
same lock, so two never change the app at once. `opscrew reboot`, `opscrew snapshot --server --stop`
and the restore of a whole server take none. They look at that lock first, whatever GitLab says, and
again right before the change, and stop while a deploy holds it. If the server doesn't answer, the
approval says so. When GitLab couldn't say either, a script is refused: run the command in a
terminal.

## What works only on GitHub

- **Signed images and deploy tags:** `supplyChain.sign` and `cicd.deployTags` do nothing. The
  interview doesn't offer them, and design, provision and status warn when a plan has one on.
- **The [scheduled check](alerts.md) in Actions:** it isn't added to your repository, and design,
  provision and status say so. With the app's DNS on Cloudflare,
  [a Worker in your Cloudflare account](alerts.md#in-your-cloudflare-account-instead-of-github-actions)
  checks the app instead.
- **`opscrew rollback` and `opscrew promote`:** they stop before anything happens. A rollback is the
  pipeline above.
- **Promoted environments:** OpsCrew's GitLab pipeline promotes no image, so an environment can't be
  promoted from another (`--from staging`); give it a branch of its own, which deploys it on each push.
- **`opscrew retarget`:** it stops before anything happens. OpsCrew moves an app to another server
  only for a repository on GitHub.
- **`opscrew rotate <name>`** works for the app's services, its own secrets and most other names, and
  keeps deploys away with a hold on the servers. `deploy-key` is proven by a pipeline that
  OpsCrew starts and follows. What exists only with GitHub stops before anything happens. See
  [what differs from GitHub](credential-rotation.md#a-repository-on-gitlab-forgejo-gitea-azure-devops-or-bitbucket).
- **The check from outside a [server at home](home-hosting.md):** `opscrew verify` skips it and says
  how to check with your phone.

## Self-hosted GitLab Runner

With `environment.runner: server` or `host`, OpsCrew installs a pinned GitLab Runner on your server
or [runner machine](runners.md#runner-machines) and tags the jobs it runs `opscrew-<app>-<env>`:

- **`runner: server`:** the jobs that act on the server, deploy and rollback. The build, the health
  check and the image labels stay on GitLab's own runners, because the production server never
  builds. (A [server at home](home-hosting.md) without Cloudflare's proxy also checks itself.)
- **`runner: host`:** all of them, the build included.

Merge request previews stay on GitLab's own runners.

**On a self-managed GitLab with no other runner,** the build job of `runner: server` waits for one.
Use `runner: host` there, or give the instance a runner that takes untagged jobs and can run Docker
in Docker.

- **The project must be private** and the deploy branch protected. OpsCrew refuses the runner
  before any change otherwise.
- **The jobs run in the machine's shell,** not in containers: they use the Docker and the tools the
  host plan installs there.
- **The image needs the server's CPU type.** A runner machine builds for its own CPU, so it must
  match the server's. On any other GitLab runner the build checks the CPU first and stops with a
  message when it isn't the server's.
- **GitLab advises a runner of the same version as the server.** OpsCrew pins one version; a much
  older self-managed GitLab is untested.

See [GitLab, Forgejo, and Gitea runners](runners.md#gitlab-forgejo-and-gitea-runners) for the rest.
