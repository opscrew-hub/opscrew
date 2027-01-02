# Previews: a link for every pull request

A change is easiest to judge running. With previews, every pull request that changes your app gets
its own copy of the app, at its own address nobody can guess, with its own data:

```text
https://pr-42-k3x9q7m2ab.example.net
```

[GitHub Actions](https://github.com/features/actions) builds it when the pull request opens, updates it on each push and removes it, with
its data, when the pull request is closed or merged. Nobody runs anything: a comment on the pull
request gives the address and says what happened.

Previews run on one small server of their own, beside nothing else: no prod, no staging, no other
app. That server is their whole cost. OpsCrew shows its monthly price, against your budget, when it
designs the previews, before anything is created. If you'd rather run them on your dev or staging
server, or below your app's own domain, see [Fewer servers or one domain](#fewer-servers-or-one-domain).
They can also run on a Docker Swarm of yours: [over SSH](docker-swarm.md#pull-request-previews-on-your-own-swarm)
or [in your Portainer](docker-swarm.md#pull-request-previews-on-a-swarm-in-your-portainer).

Previews work for a repository on GitHub or [GitLab](gitlab.md). This page says "pull request" and
"GitHub Actions" for both; on GitLab they are merge requests and GitLab CI, and
[Merge request previews](gitlab.md#merge-request-previews) says what differs: no comment holds the
address, a draft gets a preview too, and the images stay in GitLab's registry. Previews on a Docker
Swarm of yours work only from GitHub.

Previews are an [environment](environments.md), named `preview` by default, so they have their own
files, secrets, plans and approvals, and prod's plan, state, site and secrets stay exactly as they
are.

## Setting up previews

Previews use either a domain of their own on [Cloudflare](cloudflare.md) (behind Cloudflare's proxy,
with a Cloudflare Origin CA wildcard certificate) or a zone / subdomain on
[OpsCrew Managed DNS](managed-dns.md#preview-environments-on-opscrew-managed-dns), once it is available (DNS-only wildcard
`*.<domain>`, with a wildcard Let's Encrypt certificate renewed as root via ACME DNS-01 using a
host-scoped `OPSCREW_DNSSRV_ACME_TOKEN`). If your app runs at `shop.example.com` on Cloudflare,
previews could use `example.net` (a domain costs about $10 a year, and
[`opscrew domain buy`](domains.md) buys one and sets it up in your Cloudflare account). See
[Addresses nobody can guess](#addresses-nobody-can-guess) for why.
Then:

```bash
npx opscrew env add preview --previews --domain example.net
```

OpsCrew asks only what previews need:

- **Where they run.** A new small server at one of
  [the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) (prod's provider by
  default), [a server you already have](own-server.md) with a public address and nothing else
  on it, or a [Docker Swarm in your Portainer](docker-swarm.md#pull-request-previews-on-a-swarm-in-your-portainer)
  that runs no production. OpsCrew refuses a server another environment or app runs on: a pull request's code would
  run beside it. Another environment's server is offered too, after a warning: see
  [On another environment's server](#on-another-environments-server).
- **How many run at once:** the cap, 3 by default (1 to 20). The server's size follows from the
  memory each preview needs, the app and its own services. Or you pick the size and the cap
  follows.
- **Their domain**, if `--domain` didn't give it: there's no default. OpsCrew refuses your app's own
  domain, a name inside another zone, and a zone that already has web records (A, AAAA or CNAME),
  because the previews' wildcard record and certificate cover every name in it. A name below your
  app's domain works only by choice: see [Below your app's own domain](#below-your-apps-own-domain).
- **Their data:** the seed command OpsCrew found in your app (for example
  `php artisan db:seed --force`), to confirm, another command, or none. See
  [Data and seeds](#data-and-seeds).
- **How long an idle preview lives:** 7 days without a push by default (1 to 30).

The previews' own values come from `.env.preview`, never from prod's `.env`. See
[The preview values](#the-preview-values-test-keys-only).

In scripts, pass the answers as flags:

```bash
npx opscrew env add preview --previews --domain example.net --cap 2 --lifetime 3 --no-seed
npx opscrew env add preview --previews --domain example.net --target own --seed "npm run seed"
```

| Flag | What it answers |
|---|---|
| `--domain <name>` | the previews' own domain, a Cloudflare zone used only for previews; a script must give it |
| `--cap <n>` | how many previews run at once (the server's size follows) |
| `--size <type>` | the new server's type instead (the cap follows); not on a server you already have |
| `--lifetime <days>` | how many days without a push before a preview is removed |
| `--seed <command>` | the command that fills a new preview's database, once |
| `--no-seed` | no seed: each preview starts with empty databases |
| `--target <provider>` | where they run: a cloud provider such as `hetzner` or `digitalocean`, `own`, or `portainer` for a Docker Swarm in your Portainer |
| `--share-server <env>` | run them on that environment's server instead (see [On another environment's server](#on-another-environments-server)) |
| `--app-zone` | let `--domain` be a name below your app's domain (see [Below your app's own domain](#below-your-apps-own-domain)) |

Previews are always built and deployed on GitHub's machines: a pull request's code runs in the job,
so a [self-hosted runner](runners.md) of yours is not offered for them.

Then provision the environment:

```bash
npx opscrew provision --env preview
```

It shows the plans: the server, one wildcard DNS record and the previews' certificate (see
[Addresses nobody can guess](#addresses-nobody-can-guess)), then the preview recipe on the server.
You approve each by its hash, as any plan. The Cloudflare token needs **Zone → SSL and
Certificates → Edit** to make the certificate. The preview workflow arrives in the deploy-setup pull
request, as every workflow does. There is no first deploy: previews come from pull requests.

## The one approval you give

A preview is created by GitHub Actions, with nobody at a terminal, so OpsCrew can't ask you before
each one. Instead you approve, once, a **recipe**: the bounds every preview stays within. The
approval says, in plain words, that GitHub Actions will create, update and delete previews of
same-repository pull requests within these bounds without asking again, and that each preview's
data is deleted when it ends. Then it lists every bound:

- the cap and the idle lifetime;
- the address pattern, `pr-<number>-<random>.<domain>`;
- the only image a preview may run: your app's own image, pinned by its digest;
- what each preview runs: its services, their memory limits and networks, its site on the server's
  reverse proxy, and the scripts that start it and put the previous version back;
- the seed command;
- the names of the preview values (never the values themselves).

Because previews' data is deleted without asking, the approval also asks you to type
`<app>-preview` (for example `shop-preview`) to confirm it.

**The server itself enforces the recipe.** The only key GitHub gets for the preview server is
restricted: it can start or update a preview, remove one, or list them, and nothing else. It opens
no terminal and forwards nothing. The server checks every request: a pull request number that isn't
a number, an image other than your app's own, a preview beyond the cap. Everything a preview runs
(its services, limits, address and values) comes from the approved recipe on the server, never from
the request. So a pull request that edits the preview workflow can still do only what the recipe
allows, and it can't reach prod. The preview server's unrestricted key never leaves your computer.

**Changing a bound is a new approval.** See [Changing the recipe](#changing-the-recipe).

The recipe, without its values, is committed in your repository in
`opscrew/environments/preview/previews/`, so you can read it like every other file OpsCrew writes.

## The secrets check

A pull request's job runs the pull request's own workflow file, so it can read every secret that
job can reach. Before any change, `opscrew provision --env preview` checks that every environment
of every app in the repository keeps its deploy secrets where a pull request can't read them: in a
GitHub environment that only its own branch may use (see
[Where each environment's secrets live](environments.md#where-each-environments-secrets-live)).

When one doesn't (its secrets are repository secrets, or its GitHub environment has no branch
rule), provision refuses and names it. Provision that environment first, which moves its secrets
into a GitHub environment only its branch can use, then provision previews again:

```bash
npx opscrew provision --env prod
npx opscrew provision --env preview
```

Add `--app <key>` in a repository with [several apps](several-apps.md). Once a repository has
previews, every app's environments, prod-only apps included, keep their deploy secrets this way.
If that GitHub environment has rules of yours (a required reviewer or a wait timer), OpsCrew leaves
its rules alone, so let only its branch deploy to it in **Settings → Environments** instead.

**On a GitHub Free private repository**, GitHub enforces no branch rules on environments (see
[On a Free private repository](environments.md#on-a-free-private-repository)). There, any workflow,
a pull request's included, can already read every secret of the repository. OpsCrew can't change
that, so the approval says so plainly before you give it.

## Which pull requests get a preview

A pull request gets a preview when:

- it comes from a branch of the same repository. Pull requests from forks never get one, and their
  job never sees a secret;
- it isn't a draft. A draft gets its preview when it is marked ready for review;
- it isn't from [Dependabot](https://docs.github.com/en/code-security/dependabot);
- it changes your app's files, by the same rules as [push deploys](when-deploys-run.md).

It is created when the pull request opens (or is reopened, or marked ready), and updated on each
push. When you push twice in quick succession, the newest push wins: the run in progress is
cancelled. A skipped fork or Dependabot pull request gets no comment (its job can't write one); its
job's summary says why.

### What the comment says

One comment on the pull request, kept up to date, holds the address, the commit the preview runs and
its state:

| State | What it means |
|---|---|
| Runs | the preview is up at its address, on that commit |
| Runs, but the seed failed | the preview is up, but its data may be missing (see [Data and seeds](#data-and-seeds)) |
| The cap is reached | the server already runs as many previews as its cap; nothing running was stopped (see [The cap and cleanup](#the-cap-and-cleanup)) |
| Failed at a step | pulling the image, the release command, starting the app, its health check, or routing the address; a preview that ran before keeps its earlier version, a new one isn't served |
| The image did not build | the comment links the workflow run that says why |
| Refused | the server refused the request and nothing changed; if the workflow file was changed, `opscrew provision --env preview` writes it again |
| Busy, or unreachable | nothing changed; re-run the workflow or push again |
| Removed | the pull request was closed or merged, and the preview was removed with its data |
| Will be removed (on a Docker Swarm) | the pull request closed while its preview was still starting; it goes as soon as that ends |
| Not all removed yet (on a Docker Swarm) | something still held the preview's data; the Swarm tries again every hour |

The comment never holds a secret or a log line. For the logs, run `opscrew preview logs <number>`.
The pull request's **View deployment** button opens the preview too.

## Running E2E tests and gating promotion

Each preview deploy also publishes its address in a machine-readable form so your own end-to-end
test workflow can target the preview without scraping pull request comments.

In GitHub Actions (`opscrew-preview.yml`, or `opscrew-preview-<app>.yml` for a further app), the
`deploy` job exports `url` as a job output (`needs.deploy.outputs.url`). Whenever a preview starts
(`running` or `seed-failed`), `deploy` uploads an artifact named `opscrew-preview-url` (or
`opscrew-preview-url-<app>`), kept for the preview's idle lifetime, holding `opscrew-preview.json`:

```json
{
  "url": "https://pr-42-k3x9q7m2ab.example.net",
  "state": "running",
  "pr": 42,
  "commit": "0123456789abcdef...",
  "app": "shop"
}
```

A downstream `workflow_run` workflow triggered on `workflows: ["OpsCrew preview"]` (or
`"OpsCrew preview <key>"` for a further app) with `types: [completed]` can download
`opscrew-preview-url` using `actions: read` with `run-id: ${{ github.event.workflow_run.id }}` and
`github-token: ${{ secrets.GITHUB_TOKEN }}`, read `url` from `opscrew-preview.json`, and run
Playwright, Cypress, or API smoke tests against the live preview.

GitHub records a `workflow_run` workflow's check runs on the default branch's latest commit, and
pull request preview runs attach to the pull request's head commit rather than a squashed or merged
commit. Use a preview `workflow_run` workflow for pull request feedback, and run any check you want
to gate `opscrew promote` on directly against the source environment's build commit (for example, a
job in the source environment's deploy workflow, or a workflow triggered on `push` to its branch).

In GitLab CI, `preview_up` prints the server's output (including for `seed-failed`), checks that
the preview hostname matches `pr-<mr>-<10-char>.<domain>`, and exports `PREVIEW_URL` and
`PREVIEW_STATE` through a `preview.env` dotenv report artifact alongside `opscrew-preview.json` for
later jobs in the same merge-request pipeline.

### Gating `opscrew promote` on passing checks

For any promoted environment (`environment.deploySource.from: promote`), you can require named
GitHub Actions check runs to have succeeded on the source environment's build commit before
`opscrew promote` deploys it:

```yaml
# opscrew/plan.yaml (for prod, promoted from staging)
environment:
  deploySource:
    from: promote
    source: staging
    requiredChecks:
      - e2e
```

You can also pass one or more check names on the command line (merged with `requiredChecks` in
`plan.yaml`):

```bash
npx opscrew promote --to prod --require-check e2e
```

OpsCrew queries GitHub's Checks API (`Checks: Read` token permission, following all pages for each
required check name) on the promoted build commit:

- Only check runs created by `github-actions` count, so other GitHub Apps with `checks: write`
  cannot satisfy the gate. Any workflow in the same repository whose `GITHUB_TOKEN` has
  `checks: write` can still create runs that count as `github-actions`: OpsCrew doesn't pin the
  workflow's path.
- When several check suites report the same check name on the commit, the latest run in each suite
  must have `status: completed` and `conclusion: success`.
- If any required check is missing, still running (`queued` or `in_progress`), or did not succeed
  (`failure`, `cancelled`, `timed_out`, `neutral`, `skipped`, `stale`, and so on), `opscrew promote`
  refuses before asking for approval and deploys nothing.
- Emergency rollbacks (`--digest <previous>` or `--version <id>`) are never blocked by the check
  gate.
- To bypass a missing, pending, or failed check on purpose, pass `--override-check` (or
  `overrideCheck: true` in `opscrew_promote`). Overriding never skips the promotion approval: the
  overridden checks appear in the approval prompt, are bound into the promotion's SHA-256 hash, and
  are recorded in OpsCrew's audit log.

## Addresses nobody can guess

Each preview's address is `pr-<number>-<random>.<domain>`, for example
`pr-42-k3x9q7m2ab.example.net`: the pull request's number first, so you can tell previews apart,
then 10 random letters and digits. The preview server draws them when it creates the preview and
keeps them for its updates, so the address stays the same while the pull request is open. A pull
request reopened after its preview was removed gets a new address.

**A domain of their own, behind Cloudflare's proxy.** Provision creates one DNS record for every
preview, the wildcard `*.<domain>`, proxied by Cloudflare, and one Cloudflare Origin CA certificate
for `*.<domain>`, which the preview server serves every preview with. So:

- **No public certificate names a preview.** Every certificate a public authority issues, [Let's
  Encrypt](https://letsencrypt.org/)'s included, is published in Certificate Transparency logs that anyone can search within
  minutes, so a random name with a certificate of its own would be found anyway. Visitors get
  Cloudflare's certificate, which names only the domain and `*.<domain>`, and the Origin CA
  certificate on the server comes from Cloudflare's private authority, which publishes nothing.
- **No weekly certificate limit.** No preview needs a certificate of its own, so a team can open
  as many previews a week as it likes.
- **The server stays out of sight.** DNS gives Cloudflare's addresses, not the preview server's,
  and the server's firewall lets only Cloudflare reach its web ports.

That is why previews need a domain used for nothing else: behind its proxy, Cloudflare's
certificate would name your app's domain on every preview, and the wildcard would answer for every
name of the zone that has no record of its own.

**What hidden addresses protect against:** someone guessing a preview's address from its pull
request's number, and someone finding it in certificate logs or by scanning the server.

**What they don't protect against:** anyone who has the link. By default previews have no login in
front, so an address shared in a chat, sent to a third-party script in a `Referer` header, or
synced by a browser opens the preview. On a **public repository**, the pull request's comment and
its **View deployment** button show the address to everyone who can read the pull request. Treat a
preview as "anyone with the link" unless you turn on [password or Cloudflare Access
protection](#password-or-cloudflare-access-protection): keep test data and
[test keys](#the-preview-values-test-keys-only) in it, never real users' data. Previews also tell
search engines not to index them (`X-Robots-Tag: noindex`).

## Password or Cloudflare Access protection

If you want a login in front of previews (or any non-production or private environment), you can
opt in to either **HTTP Basic Auth** or **Cloudflare Access** per environment:

```bash
# HTTP Basic Auth (prompts twice for the password; hashes locally with bcrypt and keeps the hash
# only in OpsCrew's private secrets for OPSCREW_BASIC_AUTH, never in git):
npx opscrew env set preview --basic-auth reviewer

# Or Cloudflare Access (one-time PIN sent by email):
npx opscrew env set preview --access-email alice@example.com --access-email bob@example.com

# Apply the change to the preview recipe or Cloudflare Access:
npx opscrew provision --env preview
```

- **No password or hash in git:** OpsCrew hashes the password locally on your computer with bcrypt
  (`$2b$`, cost 10) and writes only the username and optional realm to `security.basicAuth` in
  `plan.yaml`. The `<username>:<bcrypt-hash>` entry stays in OpsCrew's private local secrets and
  is sent to the server as the deploy secret `OPSCREW_BASIC_AUTH` (or the Portainer stack variable
  `OPSCREW_BASIC_AUTH`, or the preview server's host plan). For scripts, pipe the password on stdin
  (`--basic-auth-stdin`), never as a command-line flag.
- **Health probes keep working:** HTTP Basic Auth leaves only the app's exact health check route
  (`app.healthPath`) unauthenticated so deploy and uptime probes pass. Cloudflare Access adds a
  bypass application at `app.healthPath` whenever it is not `/`, which covers `app.healthPath` and
  every path under that prefix (for example `/health` also bypasses `/health/...`), so keep
  sensitive routes outside that prefix.
- **Cloudflare-hosted sites (Workers):** HTTP Basic Auth runs on server proxies, not on Cloudflare
  Workers; use `--access-email` (`security.cloudflareAccess`) to put a Cloudflare Access one-time
  PIN policy in front of a Cloudflare-hosted site through the hash-approved Cloudflare plan.
  `workers.dev` and version preview URLs must stay off so nobody can bypass Access around your
  custom domain.
- **Apps in a Kubernetes cluster:** OpsCrew sets up neither there, and refuses both. See
  [a login in front of the app](kubernetes.md#ingress-tls-tunnels-and-networkpolicy).
- **Cloudflare Access on servers and token permissions:** on a Cloudflare-proxied server,
  Cloudflare Access requires `security.httpAllowedFrom: edge` or a Cloudflare Tunnel so visitors
  cannot bypass Access by connecting to the server's IP directly. Note that `httpAllowedFrom: edge`
  restricts the firewall to Cloudflare's published IP ranges, which still lets another Cloudflare
  account's zone reach the origin around Access; use a Cloudflare Tunnel to close that gap. Your
  `CLOUDFLARE_API_TOKEN` also needs **Account → Access: Apps and Policies → Edit** and **Account →
  Access: Organizations, Identity Providers, and Groups → Edit**. Allowed email addresses are
  written to the environment's `plan.yaml` and `terraform.tfvars.json` in the repository, so use
  addresses you are comfortable keeping in git (for example team or role addresses in a public
  repository).
- **Webhooks and OAuth callbacks:** both HTTP Basic Auth and Cloudflare Access block
  unauthenticated automated callers — payment webhooks, GitHub webhooks, OAuth callbacks, and API
  or mobile clients. Turn protection off (`--no-basic-auth` or `--no-access`) on environments that
  must receive external callbacks.

### What OpsCrew checks behind Cloudflare Access

With Access on, a visitor without a login gets Access's login page instead of your app, whether or
not the app runs. OpsCrew never takes that page for your app's answer:

- **`npx opscrew verify`** passes when each of the app's hostnames sends a visitor to the login page,
  and fails when one answers by itself: then whoever knows the address reaches the app, and
  `npx opscrew provision` puts Access back. What only the app can answer (its security headers, or
  that `/.env` isn't served) is skipped, saying so.
- **A move to another server** goes on only once the login page answers at `/`. Otherwise it stops
  there, and leaves the app on the old server running.
- **A deploy** asks the app's health path only (a Cloudflare-hosted site's front page). With `/` it
  fails when the app answers there by itself; with a health path of its own it doesn't notice that
  the rest of the app isn't behind Access. `verify` and the scheduled check do.
- **The health path tells whether the app runs.** Give the app one of its own, such as `/up`
  (`app.healthPath` in `plan.yaml`): OpsCrew leaves it open in Access, so its checks can ask the app
  there. With `/`, on a preview, and for a Cloudflare-hosted site (OpsCrew asks for its front page),
  the login page is all it gets: it then says that it couldn't ask the app from outside, and
  `npx opscrew status` shows whether the app runs. `npx opscrew reboot`, `start`, `restart` and
  `restore --server` say so too, and never that the app answers.
- **[The scheduled check](alerts.md)** also asks for `/`, beside a health path of the app's own. A
  hostname that answers there by itself is an alert of its own, for example "shop (prod) is not
  behind Cloudflare Access on shop.example.com". An app that is down meanwhile is another alert. With
  the health path `/`, that one also closes once the login page answers, though OpsCrew can't tell then
  whether the app runs: `npx opscrew status` can.

**Access in the plan means the whole hostname.** If you publish the front page on purpose, with a
bypass you made yourself in Cloudflare's dashboard, `/` answers everybody: the scheduled check then
keeps that alert open, `verify` fails, and a move stops. Serve what is public from a hostname of its
own, without Access, instead.

An Access application you made yourself, which isn't in `plan.yaml`, is recognised by its login page
too. OpsCrew then says that it couldn't ask the app, and doesn't check that the login stays on. That
goes for an app on AWS, Azure or Google Cloud and on a hosting account as well: `verify` skips what
the page hides. A restore there still ends when the app can't be asked, and tells you to log in and
look.

## Fewer servers or one domain

A server and a domain of their own keep previews fully apart from everything else, which is why
they are the default. Two choices trade some of that away: previews on a server you already pay
for, or below your app's own domain. Each is off until you choose it, OpsCrew tells you what it
risks before you do, and you can choose either, both or neither.

### On another environment's server

If you already have a dev or staging server, previews can run on it, beside that environment,
instead of on a server of their own:

```bash
npx opscrew env add preview --previews --domain example.net --share-server dev
```

In a terminal, "Where should previews run?" also lists each environment's server that previews
can share. Choosing one shows the warning and asks you to confirm; the answer is no unless you
change it. In a script, `--share-server <env>` is your choice, and OpsCrew prints the warning:

> Anyone who can push a branch to this repository then runs code on dev's server, beside its data
> and secrets. If that code escaped its container, it could reach them. Without escaping, it
> reaches whatever dev's server serves to the internet (its web ports), as any visitor can. Use it
> only when dev holds test data and test keys.

**Choose it** when dev holds only test data and test keys, and everyone who can push a branch may
see them. **Keep a server of their own** when dev holds anything real, or when people you trust
less than dev's own users can push branches.

What changes:

- **No server is created**, so the previews add no server to your monthly cost. Instead, dev's
  design and [`advise`](advise.md) count the previews' memory (the cap times a preview's memory
  limits) in what dev's server needs.
- **One login.** Provision points the wildcard record at dev's server and installs the recipe
  there through dev's own login, and the approval names dev and repeats the warning. `preview
  list`, `logs` and `destroy`, and `status`, `verify` and `drift` with `--env preview`, reach the
  server the way dev's own commands do. Nothing of dev's server address or logins is copied into
  the preview environment's files.

OpsCrew refuses, before anything changes:

- **prod**, or any server prod runs on: previews never run beside prod's data;
- **a server with other apps** than dev's (OpsCrew reads the server first);
- **a server without public SSH**: one whose public SSH was closed with
  `opscrew secure --close-public-ssh`, or one served through a [Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/), because GitHub's
  machines reach previews over SSH;
- **a server whose proxy is [nginx](https://nginx.org/) or OpenLiteSpeed**: previews are served by
  [Caddy](https://caddyserver.com/), which every app on a server shares;
- **a server on a private network** (other servers, your devices, services or dashboards you
  granted): a preview's containers could reach them without escaping anything;
- **a preview environment, this computer, a site, or a single Docker host in your
  [Portainer](portainer-target.md)**; a Docker Swarm there [can share](docker-swarm.md#pull-request-previews-on-a-swarm-in-your-portainer);
- **an environment not provisioned yet**: it has no server yet;
- **a cap that doesn't fit** the memory dev's server has left after dev's own needs. OpsCrew says
  the cap that fits;
- **`--target` or `--size`** beside `--share-server`: the server is dev's, with its own size.

While previews run on dev's server, dev refuses what would break them: `destroy --env dev`,
`retarget --env dev`, a switch of its server to another proxy or to a Cloudflare Tunnel, closing
its public SSH, and putting its server on a private network. `env remove dev` is refused while the
preview environment names dev's server. Each refusal says to remove the previews first.

**To undo it**, remove the previews; dev and its server stay as they are:

```bash
npx opscrew destroy --env preview --confirm shop-preview
npx opscrew env remove preview
```

`destroy --env preview` removes the previews, the recipe and the wildcard record, never dev's
server. To have previews on a server of their own again, add them again without
`--share-server`.

### Below your app's own domain

Previews can use a name below your app's domain instead of a domain of their own. If your app runs
at `shop.example.com`, previews could use `previews.example.com`, so that each preview is
`pr-42-k3x9q7m2ab.previews.example.com`:

```bash
npx opscrew env add preview --previews --domain previews.example.com --app-zone
```

In a terminal, a name below your app's domain shows the warning and asks you to confirm; the answer
is no unless you change it. In a script, `--app-zone` is your choice, and OpsCrew prints the
warning. Without it, OpsCrew refuses the name and says to add `--app-zone`.

**What it costs: [Advanced Certificate Manager](https://developers.cloudflare.com/ssl/edge-certificates/advanced-certificate-manager/).** Cloudflare's free certificate covers names one
level below your domain, not `pr-42-k3x9q7m2ab.previews.example.com`. To keep previews hidden
behind the proxy, OpsCrew orders an advanced certificate for `*.previews.example.com` (and
`example.com`), which needs Cloudflare's Advanced Certificate Manager (ACM) on your domain. ACM is
a paid add-on you turn on in Cloudflare's dashboard, which shows its price; OpsCrew adds nothing for
it to your budget. Public certificate logs then show `*.previews.example.com`, never a preview's
name.

**What it shares: your app's cookies.** In the warning's words, a cookie your app sets for the
whole domain (`Domain=example.com`) reaches every preview, where a pull request's code can read it,
and a preview can set such cookies for your app too. A login cookie set that way could be read by
anyone who can push a branch. **Choose it** when your app sets its cookies for its own hostname
only (no `Domain` attribute), and **keep a domain of their own** otherwise.

**Wildcard TLS private key on the preview server:** Because Caddy serves every preview with the
same wildcard certificate (`/srv/edge/tls/<app>/origin.key`, mode `0600`, owned by `deploy:deploy`),
the private key is readable by the `deploy` user that runs preview Compose stacks. A compromised
preview that breaks out of its container to `deploy` could read that key and impersonate another
preview on `*.<domain>`.

OpsCrew refuses, before anything changes, and says where to fix it:

- **ACM off** on your domain: turn it on in the Cloudflare dashboard (your domain → **SSL/TLS →
  Edge Certificates**).
- **Total TLS on**: it gives each proxied name a certificate of its own, and every public
  certificate is published, so each preview's name would be too. Turn it off on the same page.
- **Records at or below the domain** (`previews.example.com` or any name under it): delete them in
  the dashboard if nothing uses them, or choose another name.
- **A domain that is your app's or an environment's hostname, or a parent of one**: previews take
  every name below their domain.
- **Your app's domain itself** (`example.com`): previews need a name below it.

Provision's plan then holds the proxied wildcard record and the advanced certificate, which you
approve with the rest. Cloudflare issues the certificate after the plan is applied; provision waits
up to 10 minutes for it. If it isn't ready by then, previews answer once it is, and
`opscrew verify --env preview` shows when. `verify` and `drift` also check that the certificate is
active and that Total TLS is still off.

**To undo it**, remove the previews:

```bash
npx opscrew destroy --env preview --confirm shop-preview
npx opscrew env remove preview
```

`destroy --env preview` removes the previews, the wildcard record and the advanced certificate.
ACM stays on, and Cloudflare bills it, until you turn it off in Cloudflare's dashboard once nothing
else of yours uses it; OpsCrew reminds you. To have previews on a domain of their own again, add them again with that domain and without
`--app-zone`.

## Data and seeds

Each preview runs its own copies of your app's databases and other services, on its own network,
with their own volumes. They start empty. Then:

1. the release command (your migrations) runs before the app starts, on every update;
2. the seed command runs once, when the preview is created. If it fails, the preview still starts
   and the comment says so; the next push tries the seed again.

A preview's generated passwords are made on the preview server and never leave it. Nothing in a
preview reads or changes prod's data, or any other environment's. A pull request reopened after
its preview was removed gets a new one, empty and seeded again.

### The preview values: test keys only

Your app's own values for previews (API keys, mail settings, and the like) come from `.env.preview`,
which `opscrew provision --env preview` reads. Prod's `.env` never goes to previews. [Git](https://git-scm.com/) must ignore
`.env.preview`: add `.env.*` to your `.gitignore` (with `!.env.example` if you commit an example
file). Provision stops before reading the file when git would commit it.

**Put test keys only in `.env.preview`.** Anyone who can push a branch to the repository can run
their code on the preview server, and so read these values. Use a payment provider's test mode, a
sandbox mail service, a separate API key you can revoke.

Services that live elsewhere, such as a bucket for uploads or a hosted database, are whatever
`.env.preview` names: a preview environment creates no bucket of its own. Point them at test
resources too.

## The cap and cleanup

The server never runs more previews than its cap. A pull request that opens while the cap is
reached gets a comment saying so and how to free a place: close or merge another pull request that
has a preview, or wait until one is removed for being idle, then push again. Nothing running is
stopped.

Nothing lingers:

- **Closed or merged:** the preview's containers, volumes, site and address are removed, and its
  images are deleted from [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
- **Idle:** a timer on the server removes a preview that has had no push for its lifetime (7 days
  by default). Its next push brings it back, empty and seeded.
- **Images:** every preview run also deletes the images of pull requests no longer open, and your
  deploy workflows' image cleanup deletes preview images older than 31 days.

## The commands

```bash
npx opscrew preview list            # each preview: its pull request, address, commit, age and state
npx opscrew preview logs 42         # the last lines of preview 42's containers
npx opscrew preview destroy 42      # removes preview 42, as if its pull request closed
```

`list` and `logs` change nothing. `destroy` asks you to type `pr-42` first (`--confirm pr-42` in
scripts). They use your own key for the preview server, so you never need SSH.

The usual commands work on the preview server with `--env preview`: `status` shows the server and
its previews, `verify` checks the server and each preview's address, `drift` compares the server's
recipe with the one committed in your repository, and `secure` and [`advise`](advise.md) work as on any
server. `promote`, `rollback` and `retarget` don't apply to previews and say so.

## Changing the recipe

Designing the environment again keeps its previews' settings, so change them in its plan first.
Edit `environment.previews` in `opscrew/environments/preview/plan.yaml`: `cap`, `lifetimeDays`,
`domain` or `seed` (`null` for none). Then design the environment again, which sizes a new server
for the cap (or checks that it fits on a server you already have), and provision it:

```bash
npx opscrew design --env preview
npx opscrew provision --env preview
```

To change the preview values, edit `.env.preview` and run `opscrew provision --env preview`.

A changed recipe, or changed values, makes provision ask for your approval again. The previews' start
script is part of the recipe, so a new OpsCrew version that changes it asks once too. For example,
the release command's 60-minute limit reaches the previews of an app with a release command only
after that approval. Running previews
take the new recipe at their next push. A service the recipe no longer has is removed from them with its
data, as the standing approval allows.

A pull request that adds a service (a new cache, a queue) previews without it: previews run only
the recipe's services. Once the recipe is changed and provisioned again, each preview gets the
service at its next push.

## Removing previews

```bash
npx opscrew destroy --env preview --confirm shop-preview
npx opscrew env remove preview
```

`destroy --env preview` removes every preview, the server (or, on a server you already have, the
recipe and everything OpsCrew installed for it; on another environment's server, only the recipe),
the wildcard record (and the advanced certificate below your app's domain), the environment's
GitHub secrets and its GitHub environment. Prod and the other environments keep working. Images of
previews that were still running are deleted by your deploy workflows' image cleanup within 31
days. `env remove` then deletes the environment's files, the preview workflow and the committed
recipe.

## What previews don't do

- **Not for sites** on [Cloudflare's hosting](cloudflare-hosting.md) or
  [GitHub Pages](github-pages.md), and not on a single Docker host in
  [your Portainer](portainer-target.md) or on [this computer](localhost.md): previews need a server or
  a Docker Swarm.
- **Not several apps wired to each other:** in a repository with [several apps](several-apps.md),
  each app has its own preview environment and server, and a pull request touching two apps gets
  two separate previews.
- **No monitoring or alerts** for previews.
- **No move to another Cloudflare account** with previews on: turn them off first, and on again
  after the [move](cloudflare-move.md).
