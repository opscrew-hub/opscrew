# dev, staging and prod: environments

One app can have several environments, for example `dev` on your computer, `staging` on a small
server and `prod` on the live server. Each environment has its own target, size, hostnames, deploy
secrets, infrastructure state and approvals. The app itself (how it is built, which components it
uses, its port and its health route) moves from one environment to the next with its image, while
each environment runs its own copies: its own containers and databases, with their own data (see
[What every environment shares](#what-every-environment-shares-and-what-each-runs-on-its-own)).

A change can then be tried somewhere first, and the live site is never the first place it runs. When
it works in staging, you promote exactly that image to prod: nothing is rebuilt.

A preview environment goes one step earlier: every pull request gets its own copy of the app at
its own address, before anything is merged. See [Previews](previews.md). Previews get a server (or a
Docker Swarm) and a domain of their own, unless you choose to run them on your dev or staging server
or below your app's domain: see [Fewer servers or one domain](previews.md#fewer-servers-or-one-domain).

## Prod is the default environment (or start with another first)

By default an app starts with `prod` (`npx opscrew design`, or explicitly
`npx opscrew design --env prod`). Its files are `opscrew/plan.yaml`, `.opscrew/` and
`~/.opscrew/projects/<project>/`.

You can also start with a non-prod environment first, such as `staging` or `dev`, before `prod`
exists:

```bash
npx opscrew design --env staging
npx opscrew adapt
npx opscrew provision
```

That writes `opscrew/environments/staging/plan.yaml` (named `<app>-staging`), and while `staging`
is the app's only environment, bare commands without `--env` act on `staging`. Later, add `prod`
with `npx opscrew env add prod` (or `npx opscrew design --env prod`), or add more environments with
`npx opscrew env add <name>`. Once an environment exists, adding another non-prod environment goes
through `opscrew env add <name>`. With several environments, a command without `--env` asks which
one (or stops in a script), except `opscrew adapt`, which defaults to `prod` once `prod` exists.

## Adding an environment

```bash
npx opscrew env add staging
```

OpsCrew asks only what differs from prod, then designs the environment and shows its monthly cost
before anything is created:

- **Where it runs.** By default the same kind of target as prod: at
  [the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs), its own server, the smallest size by default; on [a server you already have](own-server.md), the
  same server, beside prod (no extra cost); in [your Portainer](portainer-target.md), another stack; in [your Kubernetes cluster](kubernetes.md),
  the same namespace under names of its own.
  `dev` defaults to [this computer](localhost.md), which costs nothing.
- **Its size**, from the number of people who will use it each month.
- **Its hostname.** Every environment needs its own. When prod's DNS goes through [Cloudflare](https://www.cloudflare.com/)'s
  proxy, OpsCrew suggests a name nobody can guess, such as `staging-k3x9q7m2ab.example.com`;
  otherwise `staging.<your domain>`. See [Hidden addresses](#hidden-addresses).
- **Where it gets new versions:** built and deployed on each push to a branch (your repository's
  default branch, or the one you name with `--branch`), or promoted from another environment. See
  [Two setups](#two-setups-promotion-first-or-a-branch-per-environment) and
  [Promotion](#promotion).
- **Where its deploy job runs:** on [GitHub](https://github.com/)'s machines (the default), on a runner on the server, on
  a runner on this computer, or on a [runner machine](runners.md#runner-machines) of yours. See
  [Self-hosted runners](runners.md).
- **Where its image is built:** on GitHub's machines (the default), or on its own runner: a runner
  machine with the server's CPU, or this computer's runner. Never on the server. See
  [Builds on your own hardware](runners.md#builds-on-your-own-hardware).

In scripts, pass the answers as flags:

```bash
npx opscrew env add staging --target hetzner --from main --runner github
npx opscrew env add dev --target localhost --runner local --branch develop
npx opscrew env add qa --target hetzner --runner host --runner-host home --build runner
```

| Flag | What it answers |
|---|---|
| `--target <provider>` | where it runs: `hetzner`, `digitalocean`, `own`, `portainer` or `localhost` |
| `--from <source>` | `main`, or the environment it is promoted from |
| `--hostname <name>` | its hostname, instead of the suggested one: any name, also in another domain your Cloudflare token covers; see [Hidden addresses](#hidden-addresses) |
| `--branch <name>` | with `--from main`: the branch whose pushes build and deploy it (by default your repository's default branch); see [`--branch`](#--branch) |
| `--runner <where>` | where its deploy job runs: `github`, `server`, `local` or `host` |
| `--runner-host <name>` | with `--runner host`: the runner machine (by default the project's only one) |
| `--build <where>` | where its image is built: `github` or `runner` |
| `--host-key <fingerprint>` | on a server you already have: its SSH host key fingerprint (`SHA256:…`), for the first connection when no one can confirm it in a terminal; or set `OPSCREW_HOST_KEY` (see [The host key in a script or job](own-server.md#the-host-key-in-a-script-or-job)) |
| `--option <id>` | the design option, without asking |

Then provision it like any deployment. Its own plans and approvals are asked for, and prod's plan,
state and site stay exactly as they are:

```bash
npx opscrew provision --env staging
```

An environment's name is 1 to 16 lower-case letters, digits or hyphens, starting with a letter. A
few names are reserved: `prod` (it is the plan without a name), `production`, `storage` and names
starting with `storage-`, names with `service` as one of their hyphen-separated parts (such as
`db-service`), and the names Windows reserves for devices (`con`, `nul`, `com1` and the like).

### Hidden addresses

A staging or dev site that anyone can find gets visited, indexed and probed. A name like
`staging.example.com` is easy to guess, and even a random name is found within minutes when it has
a certificate of its own: every certificate a public authority issues is published in Certificate
Transparency logs that anyone can search.

Behind Cloudflare's proxy, a name one level below your zone has no certificate of its own: visitors
get Cloudflare's certificate, which names only the zone and `*.<zone>`. So when prod's DNS goes
through the proxy (the default on Cloudflare), `env add` suggests `<environment>-<random>.<zone>`,
with 10 random letters and digits, for example `staging-k3x9q7m2ab.example.com`. Nobody finds it
without the link. Keep the suggestion, type another name, or give one with `--hostname`:

```bash
npx opscrew env add staging --hostname staging.example.com
npx opscrew env add staging --hostname staging-k3x9q7m2ab.example.net
```

Any name works, also in another domain your Cloudflare token covers. To stay hidden behind the
proxy, it must be one level below its zone (`<name>.example.net`, not `<name>.app.example.net`).
When prod's DNS is DNS only, or its name is two levels below the zone, every environment's name
gets a certificate of its own, so `env add` suggests the plain name and says that anyone can find
it. prod's hostname doesn't change.

**A separate domain for every environment but prod** keeps more apart than names. A site can set
cookies for its whole domain, which browsers then send to every name under it, prod's included. So
a staging site on `example.com` can set or read cookies that prod's site relies on, and on a domain
of its own it can't. [Previews](previews.md#addresses-nobody-can-guess) get a domain of their own
too.

A hidden address isn't a login: anyone with the link can open the site, and a link leaks through
chats, referrer headers and browser sync. Keep test data in environments other than prod.

## Working with several environments

Every command that acts on a deployment takes `--env <name>`: `provision`, `destroy`, `drift`,
`status`, `verify`, `secure`, [`retarget`](retarget.md), `secrets` and `promote`. A
[move to another Cloudflare account](cloudflare-move.md) takes no `--env`: it covers every
environment whose domain is in the zone. In [Claude Code](https://claude.com/product/claude-code),
the matching OpsCrew tools take an `environment` input. In a repository with
[several apps](several-apps.md), each app has its own environments, and `--app <key>` says whose.

- With one environment, `--env` may be left out.
- With several, a command without `--env` asks which one in a terminal. In a script it stops and
  lists the environments.

```bash
npx opscrew env list      # each environment: its target, where it gets new versions, where its deploy job runs (with its runner machine), whether it is deployed
npx opscrew status --env staging
npx opscrew destroy --env staging --confirm shop-staging
```

### Designing an environment again

`npx opscrew design` records the option you chose in that environment's plan, as `designOption`
(for example `hetzner-single-cx33-nbg1`), so a later design knows which one the app is on:

- **In a terminal,** the list marks that option as the current choice, beside the recommended one,
  and you choose again.
- **Without a terminal** (a script or CI) and without `--option`, design keeps the recorded option,
  even when it now recommends another, and prints `Kept the recorded option, <id>.` A plan that
  records none, from an older OpsCrew version, gets the recommended option, which is then recorded.
- **With `--option <id>`,** design uses the option you name and records it.

Without a terminal, design stops and leaves the plan as it was when it can't tell which option you
want:

- the recorded option is no longer on offer, for example because the provider dropped that server
  type or you changed your answers; or
- the plan's provider, location or server type changed after you chose it, for example by
  `opscrew retarget`, by a resize you applied, or on AWS, Azure or Google Cloud by a `--set` that
  picked another compute.

The message lists the options on offer. Run the command again with the one you want, and with the
same `--set` values if you use any:

```bash
npx opscrew design --env staging --option hetzner-single-cx33-nbg1
```

`opscrew env add` designs a new environment, so without a terminal it takes the recommended option
and records it.

### What each environment has of its own

| | prod | Another environment `<env>` |
|---|---|---|
| Plan, runbook, security report, runtime files, recovery copy | `opscrew/` | `opscrew/environments/<env>/` |
| Its own answers (only those that differ from prod's) | `opscrew/requirements.yaml` | `opscrew/environments/<env>/requirements.yaml` |
| State, approvals, saved plans, records | `.opscrew/` | `.opscrew/environments/<env>/` |
| Infrastructure code | `opscrew/infra/prod` | `opscrew/infra/<env>` |
| Generated passwords, deploy key, known hosts | `~/.opscrew/projects/<project>/` | `~/.opscrew/projects/<project>/environments/<env>/` |
| Deploy workflow | `.github/workflows/opscrew-deploy.yml` | `.github/workflows/opscrew-deploy-<env>.yml` |
| App name (servers, containers, stacks) | `<app>` | `<app>-<env>` |

Because each environment's app name is its own (`shop-staging`), two environments can share a
server, a Portainer and a Cloudflare zone the way two apps do.

### What every environment shares, and what each runs on its own

Every environment runs the same app: how it is built, its port, its health route, its release
command, its workers and cron jobs, which components it uses (databases, caches and the other
services, [SQLite](https://www.sqlite.org/)), which external services it uses, and image signing. This definition goes with
the image, because the image is what needs it:

- An environment that builds its own image (it follows a branch, prod too when it does) takes the
  definition from its own design, `npx opscrew design --env <env>`.
- A promoted environment runs the image of the environment it is promoted from, so its design
  copies the definition from that environment's plan. `npx opscrew provision --env <env>` refuses a
  promoted environment whose copy differs from its source's, and says to run `design` for it first.
- An environment on [this computer](localhost.md) that runs prod's image, rather than building
  its own, copies the definition from prod's plan in the same way. One that follows a branch on
  the [local runner](runners.md#the-local-runner) builds its own image, so it takes the definition
  from its own design.

So a new service starts where the new code first runs. Say you add [Redis](https://redis.io/) to the app, with
promotion first (dev → staging → prod):

1. On dev: `npx opscrew design --env dev` adds Redis to dev's plan, and
   `npx opscrew provision --env dev` starts it once you approve dev's plan. Pushes of the new code
   deploy to dev.
2. On staging: `npx opscrew promote --to staging` stops, because staging has no Redis yet and the
   image dev runs needs it. OpsCrew names what differs and the two commands that fix it: run
   `npx opscrew design --env staging`, then `npx opscrew provision --env staging`, which asks you to
   approve staging's own plan. Then promote again.
3. On prod: `npx opscrew promote --to prod` stops the same way until you run
   `npx opscrew design --env prod` and `npx opscrew provision --env prod`, with prod's own approved
   plan.

Before it asks for your approval, `promote` checks that the target has every service of its source,
with the same settings, and every other shared part the same. The target may have services its
source no longer has.

A service you remove in dev stays in staging and prod until their next promotion, because the image
they run may still use it. Until an environment runs its source's image, its design keeps the
service and says why. After the promotion, the next `npx opscrew design --env staging` drops the
service from staging's plan, and `npx opscrew provision --env staging` removes it, asking as usual
before any data is deleted. OpsCrew tells which image each environment runs from its label in [GitHub
Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) (`opscrew-<env>`), read with your GitHub token. Without a token, design keeps the
service.

Change one environment at a time. Finish the change in dev (its design, its provision, and the
push that deploys the new code) before you design or promote staging. Staging's design copies dev's
plan as it is at that moment, so a change still under way in dev would reach staging before dev
runs it. Removing a component always asks you to type its confirmation before its data is deleted.

When each environment follows its own branch, each one builds its own image and takes the
definition from its own design, so OpsCrew compares nothing between them.

Sharing the definition shares nothing that runs. Each environment runs its own copies:

- its own containers, on a server of its own by default (on a server you already have, beside
  prod's, as another app);
- its own databases and other services, with their own data and their own generated passwords;
- its own buckets;
- its own deploy secrets and deploy key.

Staging's database starts empty, and nothing in staging reads or changes prod's data.

The app's own values, such as API keys or the address of a hosted service, are each environment's
own too. In a terminal, `npx opscrew provision --env staging` offers the values in `.env.staging`
(each only after you confirm it), and prod's come from `.env`. Prod's `.env` is never offered to
another environment: without `.env.staging`, OpsCrew says so and asks for each value. In scripts,
the file `OPSCREW_APP_ENV_FILE` names holds the values of the environment the run is for.

Give an external service the app uses, such as a hosted database or a payment provider, its own
connection value per environment: a staging database, a test-mode key. Then staging never touches
prod's data or money.

On a server, provision keeps the values it stored in GitHub on this computer, beside the
passwords it generated, and in the [recovery copy](secrets-recovery.md); your bucket's storage key
is never among them. A later provision reuses them: in a terminal, OpsCrew defaults to keeping your
stored values and optional defaults (only prompting for brand-new required variables, or letting you
pick specific variables to edit or review all with back navigation and a key-name summary before
saving), and in scripts a value in the file `OPSCREW_APP_ENV_FILE` names still wins.

### Changing one value

To add or change a value later, you don't need a full provision (you can also use `opscrew vars` as
a shorthand alias for `opscrew values`):

```bash
npx opscrew values set --env staging STRIPE_SECRET_KEY            # asks for it, without showing it
npx opscrew values set --env staging TLS_KEY < key.pem            # piped in, line ends and all
npx opscrew values set --env staging --from-file staging.env      # every value of a dotenv file
npx opscrew values unset --env staging OLD_API_KEY
npx opscrew values list --env staging                             # names, secret/plain, source, set status, and plain values
```

- **Where a value comes from:** standard input or a file, never the command line. OpsCrew refuses
  `values set NAME=value`, so a value never lands in your shell's history. A piped single line
  loses its trailing line end; a value with line ends, such as a PEM key, is kept exactly. In a
  `--from-file` file, write such a value in double quotes with `\n`, as in provision's values file.
- **From your AI agent (MCP):** `opscrew_values_list` shows each declared variable's `secret` flag,
  source, whether a value is recorded on this computer, and the plain value for `secret: false`
  entries (never secret values). `opscrew_values_set` updates already-declared `secret: false`
  variables after your approval, and refuses secrets, undeclared names, or secret-shaped values so
  secrets stay in `npx opscrew values set` in your terminal.
- **Refreshing an older plan's secret flags:** plans generated before OpsCrew recognised plural
  application key rings such as `APP_KEYS` and `APP_PREVIOUS_KEYS` as secrets may still list them
  with `secret: false` in `opscrew/plan.yaml`. Run `npx opscrew analyze` followed by
  `npx opscrew design` (which updates those entries to `secret: true`), or set `secret: true` on
  them in `opscrew/plan.yaml` yourself, then confirm with `npx opscrew values list` that they show
  as secrets (`Secret: yes`). If a key was previously stored as a plain value (or exposed in logs
  or chat), remove the plain copy, rotate the key, and store the new value in your terminal with
  `npx opscrew values set <NAME>` (or `npx opscrew provision`).
- **What changes:** only the GitHub secret that carries the environment's values
  (`OPSCREW_<ENV>_APP_ENV`, or the build values for a `NEXT_PUBLIC_`, `VITE_`, `buildArg` or `buildSecret` value),
  the values OpsCrew keeps on this computer and the recovery copy. No infrastructure, Cloudflare,
  DNS or server plan runs. OpsCrew lists the secrets and the names before it stores them, as
  provision does; `--yes` approves that in scripts.
- **An app with a bucket at a provider:** its storage key reaches the app from where provision
  reads it each run (`OPSCREW_STORAGE_ACCESS_KEY_ID` and `OPSCREW_STORAGE_SECRET_ACCESS_KEY`, or the
  key OpsCrew keeps for that bucket; a bucket in Contabo's storage, from Contabo). Without it,
  `values` stops before it asks for a value.
- **A new name** joins the plan's `app.env` as a secret value of yours (`--plain` for one that
  isn't secret), and `unset` takes a name out. That change, and the updated recovery copy, come as
  a pull request.
- **When the app gets them:**
  - **When `--redeploy` deploys right away:** when you only change values of names already listed in
    `opscrew/plan.yaml` and no open OpsCrew pull or merge request targeting the environment's deploy
    branch has other waiting changes, `--redeploy` starts the deploy workflow right away. An updated
    encrypted recovery copy alone (`opscrew/secrets.sops.json`, `opscrew/.sops.yaml`, and
    `.gitattributes`) — whether written by this run or already in an open OpsCrew pull or merge
    request — does not hold back an immediate redeploy; if this run also opens or updates a
    recovery-copy pull or merge request, put `[skip ci]` in the merge commit message to skip a
    second deploy.
    - **On a server, with GitHub Actions:** when the code hasn't changed since the image the server
      runs was built, the run reuses that image. It builds nothing and rolls out the new values with
      the same health check and rollback as any deploy. When the code changed since, or a value you
      set or removed is a build value, it builds a new image first. A workflow written by an older
      OpsCrew always builds; `opscrew provision` updates it.
      After an [automatic rollback](rollback.md#automatic-rollback-on-a-crash-loop) the run would
      reuse the release that crashed, so an immediate `--redeploy` stops before any change until
      the next healthy deploy, and also when OpsCrew can't ask the server which release it runs.
      A run you start on GitHub with `values_only` compares the two itself and stops the same way.
    - **Elsewhere** (Cloudflare, GitHub Pages, Forgejo, Gitea, GitLab, Azure Pipelines and
      Bitbucket), an immediate `--redeploy` always builds and deploys.
  - **When `--redeploy` waits for a pull or merge request:** when `opscrew/plan.yaml` changes (a
    new variable name is added, or a declared name is removed with `values unset`), or when one or
    more OpsCrew pull or merge requests targeting the environment's deploy branch already have
    non-recovery-copy changes (or cannot be inspected locally because their commits have not been
    fetched yet), `--redeploy` stores the values and opens or updates the pull or merge request
    without deploying the old branch behind its back. Because the CI secrets are updated
    immediately, the app gets the values **at the merge or the next deploy of that branch,
    whichever comes first**. Merging the pull or merge request deploys once; if an older workflow
    on the deploy branch still skips `plan.yaml`, OpsCrew says so plainly and prints the exact
    post-merge command (such as `gh workflow run <workflow> --ref <branch>`), the **Run workflow**
    button hint, and `opscrew workflows update` so future pull or merge requests deploy on merge.
    For `values unset`, OpsCrew also warns before approval that removing variables now means any
    deploy of that branch before the pull or merge request merges will run without them, which can
    break the running app if the branch still reads them.
  - **Deploying right away anyway (`--redeploy-now`):** pass `--redeploy-now` when you explicitly
    want to deploy the environment's current branch right away without waiting for the pull or
    merge request (`--redeploy-now` implies redeploying on its own; `--yes` in scripts still waits
    under `--redeploy` unless `--redeploy-now` is given). Before approval, OpsCrew states plainly
    that the deploy runs without the pull or merge request — and for `values unset --redeploy-now`,
    warns that removing those variables before the merge can break the running app if the branch
    still reads them. Like `--redeploy`, `--redeploy-now` is refused in a promoted environment and
    for a native game's Steam login.
  - **Without `--redeploy`,** when a pull or merge request is opened or updated OpsCrew names that
    link and says whether merging it deploys the values (or what to run after merging, or
    `opscrew promote` in a promoted environment); otherwise the next deploy applies them: a push
    that changes the app, or a later `--redeploy`.
  - **Before a rotation:** deploy before you [rotate](credential-rotation.md) any of the app's
    passwords. A rotation reads the app's values from its server, which holds them only after a
    deploy.
- **Not every value is yours to set.** OpsCrew refuses one it generates (rotate it instead with
  `opscrew rotate app:<NAME>`) or fills from the deployment, such as `DATABASE_URL`.
- **When provision is still needed:**
  - a new build-time value, because the Dockerfile names each one;
  - a new value of a site on [Cloudflare](cloudflare-hosting.md) or
    [GitHub Pages](github-pages.md), because its workflow names each one;
  - any value on [Portainer](portainer-target.md), [Kubernetes](kubernetes.md), a [hosting account](hosting-accounts.md),
    [this computer](localhost.md) or a [preview](previews.md), where the values don't live in
    GitHub's secrets;
  - an environment provisioned on another computer, or before OpsCrew kept its values. Run
    provision once, or bring them over with `opscrew secrets restore`.

  Changing a build-time value or a site's value that the plan already lists works with `values set`.
  A promoted environment gets its build values from the environment it is promoted from.

Keep `.env.staging` and every other `.env.*` file out of [git](https://git-scm.com/), as you do `.env`. Many `.gitignore`
files list only `.env`, so add `.env.*` too (with `!.env.example` if you commit an example file).
`npx opscrew scan` flags an env file that git does not ignore.

The [scan report](security.md), `opscrew/ARCHITECTURE.md` and your own
[proxy rules](reverse-proxy.md#your-own-rules) in `opscrew/proxy/` are shared too.

## Where each environment's secrets live

An environment whose deploy job runs on its own server can
[keep its deploy secrets there](server-secrets.md) instead of at the Git host. The rest of this section is
about the others.

While prod is the app's only environment, its deploy secrets are repository secrets.
Once the app has more than one environment, each environment's provision first checks what your
repository supports, instead of assuming it. It creates a throwaway GitHub environment named
`opscrew-probe-` and eight random hex characters. On it, OpsCrew tries a branch rule, then a required
reviewer and a wait timer, and reads back which of them GitHub kept. Then it deletes the throwaway
environment. If the delete fails, the error names the environment so you can remove it in
Settings → Environments. The check never touches your other environments, and OpsCrew never changes
a rule you set. That check is a change in your repository's
settings, so OpsCrew asks first (`--yes` approves it in scripts).

- **Where GitHub environments work**, the environment's deploy secrets go into a GitHub environment
  of that name. A named environment's secrets are called `OPSCREW_<ENV>_…` there too (for example
  `OPSCREW_STAGING_HOST`), so a missing staging secret can never fall back to prod's repository
  secret of the same name. Prod keeps its usual names.
- **Elsewhere** they are repository secrets named `OPSCREW_<ENV>_…`, and prod keeps its usual names.
- **The build values** (`OPSCREW_BUILD_ENV`, `OPSCREW_BUILD_SECRETS`, and `OPSCREW_<ENV>_BUILD_…`
  for another environment) are always repository secrets, because the build job runs in no GitHub
  environment.

OpsCrew says which applies after the check. When your GitHub plan changes (Free to Pro, or the
reverse), the next provision shows the move of the secrets as a planned change. When prod's secrets
move into `production`, prod's old repository secrets of the same names are deleted, so the
workflow can never read a stale one.

Where GitHub enforces branch rules, OpsCrew gives each GitHub environment it created, after your
approval, the rule that only one branch may deploy to it: the branch the environment follows, or
for a promoted environment your default branch, where `opscrew promote` starts its workflow. Where
GitHub enforces required reviewers, it offers one for an environment that is promoted to. You can
add more rules yourself in **Settings → Environments**; OpsCrew keeps them. A GitHub environment
OpsCrew didn't create but that has no rule at all, such as the `production` environment GitHub
creates by itself at prod's first deploy, gets the same branch rule after your approval; one you gave
any rule stays exactly as it is.

### On a Free private repository

On GitHub Free, a private repository's GitHub environments hold secrets, but they have **no branch
rules, no wait timers and no required reviewers**. So any workflow in the repository that names the
environment can read its secrets. The separation protects against mistakes, such as a staging
deploy using prod's database password, not against someone who can push to the repository. There,
OpsCrew's own approval before every change is the only gate.

Public repositories, and private ones on GitHub Pro, Team or Enterprise, get branch rules as well.
Required reviewers on a private repository need GitHub Enterprise.

## Two setups: promotion first, or a branch per environment

An environment that is not promoted follows one branch: each push to it that changes the app
builds the image and deploys it to that environment ([When a push deploys your
app](when-deploys-run.md)). dev, staging and prod can be set up in two ways.

- **Promotion first (recommended).** Only the first environment follows a branch, usually your
  default branch. Each push builds one image and deploys it to dev. When it works there, you promote
  exactly that image to staging, and from staging to prod. This is trunk-based development: changes
  are merged into one branch, and prod runs the image dev and staging ran.

  ```bash
  npx opscrew env add dev
  npx opscrew env add staging --from dev
  npx opscrew env set prod --from staging
  ```

  Until the last command, dev and prod both follow your default branch, so a push deploys to both.

- **Each environment follows its own branch**, for example dev `develop`, staging `staging` and
  prod `main`. Merging into a branch deploys that environment.

  ```bash
  npx opscrew env add dev --branch develop
  npx opscrew env add staging --branch staging
  ```

The trade-off: with a branch per environment, each branch builds its own image, so prod runs an
image built again from `main`, not the one staging ran. With promotion, one image is built and moves
forward unchanged, so prod runs exactly what was tested before it.

### When your branches are named like environments

When your repository on GitHub has branches named like environments (`main`, `master` or `trunk`;
`develop`, `development` or `dev`; `staging`, `stage` or `release`):

- `npx opscrew interview` shows both setups with their commands, while prod is the app's only
  environment.
- `npx opscrew env add dev` or `npx opscrew env add staging` in a terminal first asks which setup to
  use, with promotion first preselected. With promotion first, a new staging is promoted from your
  dev environment when you have one.
- In a script, OpsCrew guesses nothing: the flags decide, and a note names the matching branches
  and the `--branch` flag that would use one.

### `--branch`

`--branch <name>` on `env add` and `env set` names the branch an environment follows:

```bash
npx opscrew env add staging --branch staging
npx opscrew env set dev --branch develop
```

OpsCrew refuses:

- a branch your repository on GitHub does not have. Push it first (`git push -u origin <name>`);
- a branch another environment already follows, and names that environment. One push would
  otherwise build and deploy both. `env set <name> --from main` is refused the same way when the
  branch the environment kept is one another environment follows now.

Your default branch is the exception: without `--branch`, a new environment follows it, so
`--branch main` (or whatever your default branch is) does the same as leaving `--branch` out.
Promotion first passes through a time when two environments follow it. The environment's
deploy-setup pull request goes into the branch it follows, since its workflow runs from there on
each push.

A promoted environment follows no branch, and its pull request goes into your default branch, where
`opscrew promote` starts its workflow. A branch you set on it with `env set` waits in its plan for
when it is built from main again (`npx opscrew env set <name> --from main`).

`npx opscrew design` keeps the branch each environment follows. After you rename your default
branch, run `npx opscrew analyze` (so OpsCrew knows the new name), then
`npx opscrew env set <name> --branch <new name>` for each environment that followed it, prod
included.

#### An environment set up on the wrong branch

An environment set up to follow the wrong branch, prod included, needs no second environment and no
destroy. Name the right branch, then provision it again:

```bash
npx opscrew env set prod --branch main
npx opscrew provision --env prod
```

Switch to the right branch and pull it before the provision, since its deploy-setup pull request
goes into that branch. Merge the pull request: from then on, each push to the right branch deploys
the environment. Its server, data and domain stay as they are.

- **The branch rule moves.** Where GitHub enforces branch rules, the provision shows, in the
  `github-settings` approval, the rule's change from the old branch to the right one, and makes it
  once you approve. It does so only for the rule OpsCrew set itself: the old branch is the only one
  allowed, and OpsCrew recorded it on this computer as the branch it let deploy. An older OpsCrew
  kept no such record, so there the old branch counts as OpsCrew's when the environment's deploy
  workflow is on it, the one OpsCrew's deploy-setup pull request put there. Any other rule stays as
  it is, and OpsCrew names the setting to change in **Settings → Environments**.
- **The old branch keeps its workflow.** OpsCrew doesn't change the old branch. Its copy of the
  environment's deploy workflow (`.github/workflows/opscrew-deploy.yml` for prod,
  `opscrew-deploy-<name>.yml` for another environment) still starts on each push to it. Where
  GitHub enforces the branch rule, that run can no longer deploy. On GitHub Free, in a private
  repository, it still deploys. The provision that moves the environment says so when the file is
  still there. On GitHub Free, in a private repository, an older OpsCrew recorded no branch and
  there is no rule to read it from, so that provision can't tell: check the old branch yourself.
  Delete the file on the old branch, or delete the old branch if you no longer need it:

  ```bash
  git switch wrong-branch && git pull
  git rm .github/workflows/opscrew-deploy.yml
  git commit -m "Stop deploying prod from wrong-branch" && git push
  ```

## Promotion

`opscrew promote` works only for a repository on GitHub so far. On
[Forgejo](forgejo.md#roll-back-or-promote) and [Gitea](gitea.md#roll-back-or-promote) it stops
before anything happens and names the workflow to start by hand, with its inputs. The pipelines of
GitLab, Azure DevOps and Bitbucket promote no image, so an environment there follows a branch of its
own. So does one in a [Kubernetes cluster](kubernetes.md#what-works-differently-here): OpsCrew refuses
to promote into a cluster or out of one.

An environment gets new versions in one of two ways:

- **From its branch:** each push builds the image once and deploys it to this environment.
- **By promotion from another environment:** it is deployed only by `npx opscrew promote`, with
  exactly the image the other environment runs.

A new environment follows a branch unless you name its source with `--from`, and adding one never
changes another. To make prod take only what staging ran:

```bash
npx opscrew env set prod --from staging
npx opscrew provision --env prod      # prod's workflow becomes the promoted one, in its pull request
```

From then on a push deploys to staging only. After a healthy deploy, staging's workflow labels the
image it runs `opscrew-staging` in GitHub Container Registry, and the one before it
`opscrew-staging-previous`. When staging works:

```bash
npx opscrew promote --to prod
```

1. OpsCrew finds the image staging runs, by its digest.
2. It checks the image's [build provenance](supply-chain.md#what-is-in-an-image-and-where-it-came-from):
   the image must come from a push to the branch the environment that built it follows, or from a
   run started by hand there, built by this repository's own workflow run, at the commit the image
   is tagged with (`<commit>`, or `<commit>-<env>` for the environment that built it). In a chain
   dev → staging → prod, dev built the image, so it must come from dev's branch. A pull request
   from a fork never passes.
   It also refuses an image built for another CPU than prod's, for example one a dev on Apple
   silicon built, promoted to an x86 server.
3. It checks that prod is ready for staging's image: every service of staging's plan, with the same
   settings, and everything else
   [every environment shares](#what-every-environment-shares-and-what-each-runs-on-its-own) the
   same. Otherwise it stops, names what differs, and says to run `npx opscrew design --env prod`,
   then `npx opscrew provision --env prod`. It also checks that prod has no change waiting for
   `npx opscrew provision --env prod` (infrastructure, generated files, the server, Cloudflare rules
   or the Portainer stack), and that prod's workflow on the default branch is the one its plan
   generates. Otherwise it stops and says to provision prod first.
4. It shows the image, its provenance and prod's plan, with the promotion's hash, and asks for your
   approval. The approval is bound to the target, the source, the image's digest and prod's plan
   hash: if any of them changes, it no longer applies.
5. It starts prod's deploy workflow on the default branch with the digest and waits for the run.
   The workflow's verify job checks the provenance again on GitHub's machines before the deploy job
   runs, against the branch `opscrew provision --env prod` wrote into it: the one the environment
   that builds prod's images follows.

Prod then runs the identical image staging ran. Nothing is rebuilt.

**`--yes` never approves a promotion.** In a script, the first run stops and prints the command
with the hash; run it after you have reviewed the promotion:

```bash
npx opscrew promote --to prod                                        # shows the promotion and its hash
npx opscrew promote --to prod --digest sha256:… --approve <hash>     # deploys exactly that
```

In Claude Code, the `opscrew_promote` tool asks you in its approval dialog; Claude never approves it
for you.

Deploys of one environment never run at the same time, while different environments may deploy at
once. A promotion, like any deploy, waits for prod's running deploy; if several wait, GitHub keeps
only the newest.

### When staging went back by itself

With the [crash-loop rollback](rollback.md#automatic-rollback-on-a-crash-loop) on, staging's server
can go back from a release that keeps crashing. The label `opscrew-staging` still names the release
that crashed, also after `opscrew rollback --resume`, until staging's next healthy deploy. So for a
source with that rollback, `promote` first asks its server over SSH, read-only, which release runs:

- **Staging went back:** `promote --to prod` stops before any change. It says which release staging
  went back from, when and why. Deploy a fixed release to staging and promote that one, or promote
  the release staging runs now with the command it prints
  (`npx opscrew promote --to prod --digest sha256:…`). That release passes the same checks as any
  other, and the approval says that staging went back to it.
- **The automatic rollback failed or hasn't finished:** nobody can tell which release staging runs,
  so `promote` takes neither until staging runs one that works.
- **Staging's server was given a newer release, but its deploy didn't finish:** it still runs, or it
  failed a check. `promote` never offers that release, and stops until a deploy of staging succeeds.
- **The release staging runs crashed there too:** you deployed again the one the automatic rollback
  had left, or one keeps restarting that the rollback couldn't go back from. A plain `promote` stops
  and says so. To deploy it anyway, name it with `--digest`; the approval says that it crashed.
- **The server has no record of a finished deploy,** as after deploys by an OpsCrew older than
  0.2.14: when it also names another image than the label, `promote` takes the labelled one, and the
  approval says that nobody checked whether staging still runs it.
- **The server can't be asked** (it is off, or this computer has no login to it, as in many
  scripts): `promote --to prod` stops, since the label alone doesn't say what staging runs. To deploy
  the labelled image anyway, name it with `--digest`. The approval then says that nobody checked
  whether staging still runs it, and an approval you gave while the server answered doesn't count.

Rolling prod back to its previous image never asks staging's server, unless staging's label names
that same image: then the approval says when staging went back from it. A source without the
crash-loop rollback, in your Portainer or on your computer has no such controller, so nothing is
asked there either.

After you turn the rollback off in staging's plan, the computer that approved it still asks, until
`npx opscrew provision --env staging` has removed the controller. From then on, and on any other
computer, `promote` goes by the label again. If staging had gone back by itself, deploy a fixed
release there before you turn the rollback off.

After `opscrew rollback --env staging`, the label names the release staging went back to, and
a plain `promote` takes that one.

### Without image signing, provenance is a consistency check

The provenance record sits next to the image in GitHub Container Registry. Without signing, anyone
who can push to the image's package could also write a matching record, so the check confirms that
the image is consistent with a build of the branch it names, not that it really came from one.
[Signing](supply-chain.md#signing-images) (`supplyChain.sign: true`) is the real gate: with it,
prod's verify job checks the image's [cosign](https://github.com/sigstore/cosign) signature before its deploy job runs, and fails closed
when the signature is missing or does not match. The promotion's approval says which applies.

Signing is shared by every environment, since the environment that builds signs and the promoted
one verifies.

### Rolling back

Every environment, promoted or following a branch, rolls back with the same command:

```bash
npx opscrew rollback --env prod
```

It deploys the image the environment ran before, by its digest, with no build and no release
command, after your approval, then pauses the environment's deploys until
`npx opscrew rollback --env prod --resume`. See [Rolling back a release](rollback.md).

Every environment but previews, prod included, takes a snapshot of its databases before each
release. The rollback's default for the database differs by environment: prod's keeps the database
as it is unless you choose otherwise, and every other environment's restores the snapshot of the
version it goes back to, when the server has one. Preview environments never take snapshots. See
[The database](rollback.md#the-database).

For a promoted environment, the rollback starts its deploy workflow on the default branch, as a
promotion does. Instead of comparing prod with staging's plan, it checks that prod's plan still has
every service the earlier image ran with, which OpsCrew records on this computer at each promotion
and rollback. When one is gone, it stops before asking: promote a fixed image forward instead.
Without that record, for example on another computer, the approval says OpsCrew could not check
the earlier image, and a component removed since that image ran is not brought back. While prod's
deploys are paused, `promote --to prod` refuses: run `opscrew rollback --env prod --resume` first.

Image cleanup never deletes an image that an environment runs or ran just before (see
[Old images are cleaned up](supply-chain.md#old-images-are-cleaned-up)).

### The registry token for promote

`promote` reads the image's digest and provenance from GitHub Container Registry. The registry may
not accept GitHub's fine-grained tokens, so set `OPSCREW_GHCR_READ_TOKEN` to a classic token with
only the `read:packages` scope (<https://github.com/settings/tokens/new?scopes=read:packages>).
OpsCrew reads it from the environment variable and never saves it. Without it, OpsCrew tries your
GitHub token.

## Changing an environment

`env set` changes how an environment gets new versions, the branch it follows, where its deploy
job runs and where its image is built:

```bash
npx opscrew env set staging --from main                        # built and deployed on each push
npx opscrew env set staging --branch staging                   # on each push to staging (see --branch)
npx opscrew env set staging --runner host --runner-host home   # its deploy job on your runner machine
npx opscrew env set staging --runner host --build runner       # and its image built there too
npx opscrew env set staging --runner github                    # back to GitHub's machines
npx opscrew env set staging --runner none --secrets server     # no pipeline: you release it yourself
```

Each change is written to the environment's plan and checked like the answers of `env add` (a
runner machine's CPU against the server's, for example). Nothing else changes until
`npx opscrew provision --env staging`, which shows the workflow change, and the runner machine's
host plan, before it asks. `--runner-host` and `--build` go with `--runner`; without `--build`, an
environment that builds on its runner keeps doing so when the new runner can build. With `--runner none`
no push deploys: [you release each version](releases-from-your-computer.md).

## Removing an environment

```bash
npx opscrew destroy --env staging --confirm shop-staging
npx opscrew env remove staging
```

`destroy --env staging` removes only staging's server or stack, records, hostnames, Cloudflare
rule entries and deploy secrets, its runner on a [runner machine](runners.md#runner-machines), and
its GitHub environment when OpsCrew created it. Prod and the
other environments keep working. `env remove` then deletes staging's files, and refuses while
staging is still deployed or while another environment is promoted from it (set that one's source
first, for example `npx opscrew env set prod --from main`). While previews run on staging's server
([by your choice](previews.md#on-another-environments-server)), `destroy --env staging` and
`env remove staging` are refused until the previews are removed (`destroy --env preview`, then
`env remove preview`).

## The GitHub token

Environments need two more permissions on your GitHub token, besides the usual ones: Administration
(Read and write) and Environments (Read and write). See [The GitHub token](security.md#the-github-token).
