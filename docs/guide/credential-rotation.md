# Rotating your app's credentials

OpsCrew makes the passwords, keys and tokens your app runs on: each database's password, the app's
own secrets, the deploy key, the private network's keys and more. It also copies them where they
are needed: the env files on your servers, [GitHub](https://github.com/) secrets, your
[Portainer](https://www.portainer.io/) stack, the [recovery copy](secrets-recovery.md).

When one may have leaked (a laptop lost, a log shared, a teammate gone), or simply when it is old,
`npx opscrew rotate` replaces it everywhere OpsCrew put it, in the right order and without breaking
the running app. Neither the old nor the new value is ever shown.

## See what can be rotated

```bash
npx opscrew rotate                  # prod, or the only environment
npx opscrew rotate --env staging    # another environment
npx opscrew rotate --json           # the same, as JSON
```

The list names every credential OpsCrew made for the environment by the name the command takes.
For each it says how it rotates, when it was made or last rotated, and what else changes. A
credential made before OpsCrew kept dates counts from the environment's first deploy. Then come
your own tokens (each cloud provider's, Cloudflare's and GitHub's, and the others you gave
OpsCrew) with their expiry where the provider shows it, else the date this computer first
saw them. Listing reads only: it changes nothing and records nothing.

## Rotating one

```bash
npx opscrew rotate db               # the service db
npx opscrew rotate db cache         # two services, in one plan
```

Each rotation is a plan. OpsCrew shows every credential it changes, how long anything is
affected, and each step in order. You approve the plan by its hash. In a terminal OpsCrew asks;
in a script, run the command once to see the plan and its hash, then again with
`--approve <hash>`. Several services and the app's own secrets rotate together in one plan
(`npx opscrew rotate db app`); every other credential rotates on its own.

When it is done, OpsCrew records the date in `opscrew/credentials.yaml` (names and dates, never a
value) and refreshes the recovery copy. Both go into the deploy pull request. In a script, add
`--yes` to push them and open the pull request; `--yes` approves nothing else, never the rotation
itself. For an app on this computer that GitHub doesn't deploy, OpsCrew writes them and asks you
to commit them.

While a deploy, a move or a snapshot runs, a rotation is refused, and they refuse a rotation in
turn. On servers and in your Portainer, a rotation of services pauses the app's deploys in GitHub
until it ends, and on servers it holds the app there too, as a rotation of `access-token` or
`edge-origin-token` does; on this computer and on your own Docker
Swarm it only holds the app's deploys there. A
repository on another Git host: see
[below](#a-repository-on-gitlab-forgejo-gitea-azure-devops-or-bitbucket).

On servers and in your Portainer, a deploy can still change the app's settings or its stack while the
plan waits for your approval. OpsCrew reads them again once no deploy can run. If they changed, it
stops before it changes anything: run the command again, and it makes a new plan from them.

While something else pauses the deploys in GitHub (a rollback, a database's promotion, a move or
another rotation), these rotations are refused before anything is made or changed, and the message
names the command that ends the pause. That goes for the rotations that start a deploy, too: the
deploy key's, a site's or a native game's secrets and a storage server's keys. If a pause begins
while one of them runs, GitHub skips its deploy: the rotation then stops with the old value still
working and goes on when you run it again after the pause. A token without **Variables: read** can't
see the pause, so OpsCrew says it couldn't check and relies on that second look.

`npx opscrew rotate --all`, after a leak, rotates every service and the app's own secrets in one
plan, each as it rotates alone; you type the app's name once for those that log users out. Then
it lists the other credentials, to rotate one by one.

### A repository on GitLab, Forgejo, Gitea, Azure DevOps or Bitbucket

Every credential such an app can have rotates there as on GitHub, with these differences.

**Services, `app`, `app:<NAME>`, `--all` and `grant:<device>/<service>`** rotate for an app on
servers, wherever its deploy secrets are (at the Git host or
[on the app's server](server-secrets.md)). The old values work until the new ones are proven, and
`--undo` puts them back after a run that stopped. These hosts have no pause for deploys, so OpsCrew
keeps them away on the servers:

1. It waits for a deploy that runs to end. When one is running as you start, it stops before the
   approval instead.
2. It holds the app on each server the rotation changes, then looks for a running deploy once more.
   A deploy or rollback that starts from now on fails at that hold before it writes anything to the
   server, and says why. Run it again when the rotation is done.
3. It replaces the deploy secrets, waits for any deploy that may have read the old ones, then
   changes the servers. Each server's hold ends with its last step.

When a run stops halfway, the hold stays. `npx opscrew rotate <name>`, with the same names, goes on,
and the same with `--undo` goes back; either one ends the hold. Every other command that meets the
hold names them. When your token can't see the host's runs, the plan says so before you approve: then
make sure yourself that no deploy runs.

On GitLab, Azure DevOps and Bitbucket, a pipeline that OpsCrew 0.2.18 or older wrote meets the hold
only after it has written the app's settings. The rotation reads the pipeline on the deploy branch and
stops before any change when it is that old: run `npx opscrew provision`, merge its pull request, then
rotate. While a rotation runs, start a new deploy instead of retrying one from before that update: a
retry runs the old pipeline.

**`access-token` and `edge-origin-token`** change a secret the deploys read, so they hold the app on
its server the same way, from before the first change until the secrets have the new token alone. They
only go forward: a run that stopped keeps the hold, and the same command finishes it. For
`edge-origin-token` that has to be on the computer that began it, which alone has the new token; on
another one the command stops before it changes anything and says what to do if that computer is lost.
The hold is a file in the app's folder on the server, which the first deploy makes: before that, both
stop without changing anything and ask you to deploy first. So both also need the server to answer. If
the Access token leaked while it is down, see [Cloudflare's tokens](#cloudflares-tokens).
An app behind a
tunnel that GitLab deploys from the server itself keeps no access token at GitLab, so there nothing
waits. `edge-origin-token` exists only on Forgejo and Gitea, since the other three don't deploy an app
behind such an edge.

**`preview-key`** rotates on GitLab, which [runs previews](previews.md) too. The preview server's own
answer over SSH proves the new key, and the old one goes only once no preview's pipeline that may have
read it is waiting or running.

**`storage-links` and `storage-sftp`** (Forgejo and Gitea, the two that deploy an app with a storage
server) need a deploy to give the app its new key, so nothing holds the app. OpsCrew stores the new key
only while no deploy runs, starts one and follows it, and takes the old key away only once that one
passed and no other runs. Until then the old key works, and the same command goes on from where it
stopped.

**Names that need more of the Git host:**

| Name | Where it works |
|---|---|
| `deploy-key` | Every host, proven by a deploy OpsCrew starts and follows to its end. Forgejo has to be 16.0 or newer, Gitea 1.26 or newer. |
| `storage-links`, `storage-sftp` | Forgejo and Gitea, proven the same way (the same versions). |
| `registry-token` | The same way, on [Azure DevOps](azure-devops.md#a-new-deploy-key-or-registry-token), Bitbucket (with a registry of your own), and Forgejo and Gitea (the same versions). GitLab's own registry needs no such token. |
| `app:<NAME>` of a bare-metal LinuxGSM game's [RCON password](game-server-agent.md#the-rcon-password) | Every host. It starts the pipeline and doesn't wait for its end, so check that it passes. |
| `preview-key` | GitLab. Forgejo, Gitea, Azure DevOps and Bitbucket run no previews. |
| `ntfy` | Every host, when [the Cloudflare Worker checks the app](alerts.md#in-your-cloudflare-account-instead-of-github-actions). See [below](#your-own-tokens). |
| `network`, `device:<name>`, `tunnel-token`, `state-passphrase`, `portainer`, `monitoring`, `beszel`, `controller-token`, `recovery-key`, and your own tokens that OpsCrew keeps no copy of at the Git host | Every host. |

A deploy proves a new key or token only when its deploy job ran and passed. On GitLab, Forgejo, Gitea
and Bitbucket OpsCrew reads that job's own result, since a run that skipped it can still count as
passed. An older Forgejo or Gitea can't say it, so there these names stop before anything changes, with
the version you need.

**What exists only with GitHub** stops before anything changes, and the message says why:

| Name | Why a repository elsewhere has none |
|---|---|
| `check-key` | Only the scheduled check in GitHub Actions logs in with it. |
| `data-key`, `unlock-key` | OpsCrew [encrypts data at rest](encryption-at-rest.md) only with GitHub Actions, whose scheduled run unlocks it after a restart. A plan that asks for it elsewhere is refused. |
| `preview-token` | It belongs to previews on a Docker Swarm in your Portainer, which OpsCrew deploys to only from GitHub. |
| `cloudflare-deploy` | OpsCrew deploys to Cloudflare's hosting only from GitHub. |
| `github` | OpsCrew uses a GitHub token only for a repository there. |
| `ghcr` | A Portainer pulls a private image with it, and OpsCrew deploys there only from GitHub. A Bitbucket pipeline that pushes to GitHub's container registry logs in with [`registry-token`](#your-own-tokens). |

Services and app secrets in your Portainer, or of a site without a server, aren't in this list:
OpsCrew deploys such an app only from GitHub.

## What each name rotates

### Services

Each service by its name in the plan (`db`, `cache`, `search`) rotates all of its generated
secrets. How depends on the service:

| How it rotates | Services | What you notice |
|---|---|---|
| Seamless | MySQL, Valkey, Redis, Dragonfly, Garage's access key | Nothing. The old and the new value both work until the app runs on the new one, then the old one is dropped. Garage restarts for about 2 seconds. |
| A short swap | PostgreSQL, MariaDB, MongoDB, Neo4j, RabbitMQ, Kafka, Redpanda, OpenSearch, Elasticsearch, ClickHouse, NATS | The service takes the new value first. Until the app runs on it (its rolling switch, about 30 seconds), new connections the running app opens fail; connections already open stay. NATS's change also closes the open ones, and the app's clients reconnect. |
| A restart | Meilisearch's master key, Typesense's start key, Garage's RPC secret | The service starts again with the new value (about 5 seconds for Meilisearch, 10 for Typesense, 2 for Garage) and answers no one meanwhile. A new Meilisearch master key also changes every API key made from it. |

A PostgreSQL with [two logins](databases.md#two-logins) has three generated secrets, and
`npx opscrew rotate db` rotates all of them, each as a short swap:

| Secret | Login | Where the new value goes |
|---|---|---|
| `password` | `app`, the superuser | The database |
| `owner-password` | `app_owner` | The database and the release command (`release.db.env`) |
| `runtime-password` | `app_runtime` | The database and the app (`app.env`) |

On a server, neither `owner-password` nor `runtime-password` restarts the database: the login's
password changes while it runs. In your Portainer, a rotation updates the stack, and Portainer
recreates the stack's services, the database's included, as it does for every rotation there.

The order is always the same:

1. where the app deploys from GitHub, its deploys pause and GitHub's secrets take the new values
   first, so no deploy can bring the old ones back;
2. the service's own change while it runs;
3. the new env files (or the Portainer stack);
4. the app's switch to them, with the image that runs (nothing is built or pulled);
5. the old value dropped, where both were valid.

The app's own address variables, such as `DATABASE_URL`, follow. A service on another server gets
its change there, and the app's server the new address. A service that is off changes only in
OpsCrew's files and starts with the new value.

This works on a cloud server, on a server you own, in your Portainer (through its Docker API and
the stack plan), on this computer (through Docker) and on a
[Docker Swarm](docker-swarm.md#changing-a-password-or-secret), in your Portainer or your own. A Swarm
replaces the app's copies one by one, so there the order after the service's own change is another, and
the old value goes only once no copy uses it.

In your Portainer without a Swarm, the stack holds every service's values, so the stack plan's apply
creates each service of the stack again, seamless ones included: each restarts with its new value and
closes its open connections, and the app with them. The site can fail requests meanwhile, for about as
long as the plan says, usually half a minute.

Kafka and Redpanda without their login have nothing to rotate; the list says so.

### The app's own secrets

`app` rotates every secret OpsCrew generated for the app; `app:<NAME>` only that one, for example
`app:SECRET_KEY_BASE`. Secrets you set yourself are yours to change.

- **Laravel's `APP_KEY`** rotates without logging anyone out. The new key becomes current and the
  old one stays as the previous one, in `APP_PREVIOUS_KEYS`. Sessions and encrypted data stay
  readable.
- **Better Auth's secret** keeps what it encrypted readable, but logs every user out: Better Auth
  checks sessions with its current secret only. The new secret becomes current in
  `BETTER_AUTH_SECRETS`. The old one stays there, and `BETTER_AUTH_SECRET` keeps its value, both
  only to decrypt what was encrypted before, such as two-factor secrets and OAuth tokens. The plan
  says users are logged out, and you type the app's name, as below.
- **The previous value stays until you drop it**, because data encrypted with it may remain: the
  app encrypts again only what it writes again. When nothing encrypted with the old key is left,
  drop it with `npx opscrew rotate app --drop-previous`. For Better Auth, `BETTER_AUTH_SECRET`
  then takes the current secret too. What is still encrypted with the old key can't be read
  afterwards, so the plan says so and you type the app's name, as below.
- **Every other app secret logs your users out**, or makes the tokens the app issued stop
  working. Examples are Rails's `SECRET_KEY_BASE`, Django's and Flask's `SECRET_KEY`, Auth.js's
  `AUTH_SECRET`, NextAuth's `NEXTAUTH_SECRET`, `SESSION_SECRET`, `JWT_SECRET` and
  `COOKIE_SECRET`. The plan says so first, and you type the app's name to go ahead. In a script,
  give `--confirm <app>` with `--approve <hash>`. With `app`, you type it once for all of them.
- **A LinuxGSM game's RCON password** on bare metal, such as `app:RCON_PASSWORD`, logs nobody out.
  Its deploy secret is replaced and a deploy gives the game's agent the new one. Restart the game
  afterwards (see [The RCON password](game-server-agent.md#the-rcon-password)); a game that writes its
  own config takes it only while it is stopped, and the command says so. Satisfactory makes its console's
  token itself, so OpsCrew can't rotate that one (see
  [Consoles on the game's public port](game-server-agent.md#consoles-on-the-games-public-port)). When the app has
  other secrets too, rotate this one by its own name.
- **`CRON_SECRET`** changes for the app and its cron jobs in one switch, with no confirmation.
- **On a server, in your Portainer, on a Docker Swarm and on this computer**, the app switches to the
  new values as a services' rotation does. **A site on [Cloudflare's hosting](cloudflare-hosting.md) or
  [GitHub Pages](github-pages.md)** gets them through its GitHub secrets and a deploy, which
  OpsCrew starts and follows to its end.

### Shared-header edge origin token

When your app runs behind a shared-header edge proxy such as [Bunny.net](bunny.md) or [Gcore](gcore.md),
`npx opscrew rotate edge-origin-token` rotates `X-OpsCrew-Origin-Token` without downtime: it sets
the server's reverse proxy to accept both the new and previous tokens, switches the edge rule after
hash-bound approval, and then narrows the server to the new token only.

### Amazon SES email (`email`)

For an app on [AWS](aws.md#transactional-email-with-amazon-ses) using Amazon SES:

- **`ses-smtp`:** on ECS, Lambda, and Lightsail, `npx opscrew rotate email` performs a
  hash-approved, zero-downtime dual-key swap on the dedicated SES SMTP IAM user
  (`aws_iam_user.ses_smtp`) within AWS IAM's 2-access-key limit: it removes any stale inactive or
  orphaned key first, creates key #2, derives the regional SigV4 HMAC-SHA256 SMTP password, writes
  `SMTP_USER` and `SMTP_PASS` to your AWS secret store (never into Terraform state), triggers a
  deploy, verifies app health, and only then deactivates and deletes key #1. If interrupted at any
  step, key #1 stays active (or already-deactivated key deletion completes without starting a new
  rotation) when you run `npx opscrew rotate email` again. On `ec2-compose`, `OPSCREW_APP_ENV` is
  stored in GitHub Secrets rather than SSM/Secrets Manager, so `opscrew rotate email` refuses
  `ses-smtp` cleanly instead of deleting the live key (use `ses-api` for automatic IAM-role
  rotation, or delete the old key in AWS IAM and re-run `npx opscrew provision` + deploy).
- **`ses-api`:** uses the app's IAM role with zero static SMTP keys; `npx opscrew rotate email`
  reports that AWS rotates short-lived role credentials automatically.

### MongoDB on AWS (`database`)

For an app on [AWS](aws.md#mongodb-on-aws-ec2-ebs-mongodb-and-mongodb-atlas-aws) using MongoDB:

- **`ec2-ebs-mongodb`:** `npx opscrew rotate database` updates the database login in place via
  `db.updateUser` over AWS Systems Manager using the machine's local X.509 admin certificate (never
  restarting `mongod` and never writing passwords to disk, `user_data`, or `.tfstate`), then writes
  the updated `MONGODB_URI` to your AWS secret store.
- **`mongodb-atlas-aws` (SCRAM-SHA-256, default):** `npx opscrew rotate database` performs a
  hash-approved, zero-downtime **dual-user swap** (`opscrew_a` <-> `opscrew_b`) strictly out-of-band
  through the MongoDB Atlas Admin API v2 (OAuth 2.0 Service Account; `mongodbatlas_database_user` is
  never in HCL or `.tfstate`): it creates or updates the alternate user with a new password, writes
  the new `MONGODB_URI` to your AWS secret store, and **keeps the previous user active** so running
  containers experience zero dropped connections while your next deploy rolls out. If the store
  refuses the new address, your app keeps the user and the address it has. The new user then stays in
  Atlas, unused, and the next `npx opscrew rotate database` asks to remove it before you rotate again.
  Once the deploy has finished, run
  `npx opscrew rotate database` again: with two users in Atlas it doesn't make a new password but
  asks for its own approval to remove the old user. A container from before the deploy would lose
  its database at that moment, and the approval says so. `npx opscrew provision` never removes a
  user. OpsCrew reads which user the app has from your AWS secret store, not from this computer's
  record; when both users are in Atlas and the store doesn't tell which one the app uses, it stops
  without a change and says what to look at.
- **An app on a server (`ec2-compose`) with Atlas** swaps its users too, but its settings go with its
  deploy: `npx opscrew rotate database` makes the password, `npx opscrew provision` gives it to the
  other user and stores it for the deploy, and the running app keeps its own until that deploy. Then
  `npx opscrew rotate database` removes the old user. Here OpsCrew takes the user in use from this
  computer's record, since nothing at AWS has it. So it first checks with GitHub that
  this computer was the last one to store the app's settings, and again right before it removes a
  user. If another computer was, or GitHub can't be read, it stops without a change: run
  `npx opscrew secrets restore`, or go to the computer that ran `npx opscrew provision` last.
- **`mongodb-atlas-aws` with `MONGODB-AWS` IAM auth (`database.iamAuth: true`):** uses the app's
  IAM role with zero static database passwords; `npx opscrew rotate database` reports that AWS IAM
  rotates short-lived role credentials automatically. Turning it on for a deployed app gives the role
  its access in the next `npx opscrew provision` and leaves the password users, so the running app
  works until its deploy; delete them in Atlas under Database Access afterwards, as provision says.
  Turning it off leaves the role's access in the same way, for you to delete after the deploy.

### SSH keys

| Name | What it opens |
|---|---|
| `deploy-key` | Every server of the environment, for the deploys. |
| `check-key` | The servers the [scheduled check](alerts.md) reads over SSH. |
| `preview-key` | The [preview](previews.md) server. For previews in your Portainer, see [`preview-token`](#the-preview-gates-token). |

A new pair is made on this computer, and its public half is added on every server it opens,
beside the old one. The Git host's secret (on GitLab its CI/CD variable, on Azure DevOps the
pipeline's secure file, on Bitbucket the deployment variable) is replaced. Then the new key proves itself: a deploy, a
check run or the preview server's check. Only after that is the old half removed. Nothing is down
meanwhile.

An environment that takes only [promotions](environments.md#promotion) deploys the version it runs
now, for a new deploy key as for a site's app secrets and a storage server's keys. When OpsCrew can't
tell that version, the rotation stops before it changes anything in GitHub, with the old key or
secret still working, and says to promote one first. Then run it again.

On a server you own, the deploy key changes through the server's setup host plan: one with both
keys, then one with the new key alone, each shown and approved by its hash.

On a cloud server, `deploy-key` ends with an infrastructure plan that replaces the provider's copy
of the key, which only servers created from then on get. It replaces a resource, so you type the
app's name. In a script, the refused run saves that plan and prints its hash. Run the same command
again with that hash added to its `--approve` hashes and `--confirm <app>`, and it applies the
saved plan. The Access token and the state passphrase work the same way.

The preview key is in the recovery copy too.

### The preview gate's token

| Name | What it opens |
|---|---|
| `preview-token` | The [preview gate](docker-swarm.md#pull-request-previews-on-a-swarm-in-your-portainer) of previews on a Docker Swarm in your Portainer, and nothing else. |

Run it in a terminal; it doesn't work in a script. The gate gets the new token's hash, in a plan you
approve by typing `<app>-<env>`, for example `shop-preview`. Then GitHub gets the token, with its own
approval. From the first step on the gate refuses the old token, so a pull request's run between
the two fails: start it again afterwards. Running previews aren't touched.

The rotation also changes the gate's file in your repository, and OpsCrew proposes it in the deploy
pull request. Until that is merged, `npx opscrew drift --env preview` in another clone reports that the
gate differs from its file.

The token is in the recovery copy too. If the rotation stops after the gate has the new hash, the next
`npx opscrew provision --env preview` goes on with the new token.

With a private image the gate also keeps a package token of yours, [`ghcr`](#your-own-tokens), and
`tunnel-token` restarts the gate's connector. After you replace `ghcr`, Docker Swarm still keeps the old
one with every preview that runs, until that preview is updated or removed. So
[revoke the old token on GitHub](https://github.com/settings/tokens) right after.

### The private network, devices and their logins

| Name | What changes |
|---|---|
| `network` | Each server gets a new WireGuard key, and the others take it in one change (a new handshake, a few seconds). The plan names every device whose configuration must change. OpsCrew writes each one's new configuration, and the old ones work until then. |
| `device:<name>` | That device gets a new key pair and configuration; its old configuration stops working. |
| `grant:<device>/<service>` | That device's own login to a database or cache gets a new password, shown once. The old one stops working at once, or for Valkey, Redis and Dragonfly after the app's switch. |

Import each new configuration as after `npx opscrew vpn add`. With `--qr`, OpsCrew also draws
each one as a QR code for the WireGuard app on a phone. It holds the device's private key, so
clear the terminal once it is scanned. See [Your devices on the private network](private-network.md).

### Cloudflare's tokens

| Name | What changes |
|---|---|
| `access-token` | The [Cloudflare](https://www.cloudflare.com/) Access service token the deploy reaches your server (or Portainer's webhook) through. An infrastructure plan replaces it, approved by its hash with the app's name typed (in a script, `--confirm <app>` with `--approve <hash>`). Then the deploy's GitHub secrets follow, with deploys paused. |
| `tunnel-token` | The Cloudflare Tunnel's token. Cloudflare takes a new secret in place, and the running connectors stay connected. Then each connector restarts with the new token: with one connector, what the tunnel serves pauses for a few seconds; with two, not at all. |

`access-token` needs the app's server to answer. **If the token leaked while the server is down,** turn
it off at Cloudflare first: in the [Cloudflare dashboard](https://dash.cloudflare.com/), go to **Zero
Trust > Access controls > Service credentials > Service Tokens**, select the three dots of
`OpsCrew deploy (<app>)`, then **Disable token > Disable**
([Cloudflare's steps](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#turn-a-service-token-on-or-off)).
From then on it lets nobody in, and the app's deploys fail at Access too. Visitors aren't affected.
Once the server answers, run `npx opscrew rotate access-token`: it makes a new token and deletes that
one. Don't delete it yourself, because the rotation's plan replaces it.

### The state passphrase

`state-passphrase` is the passphrase that encrypts the infrastructure state. OpenTofu reads every
state it encrypts with the old passphrase as the fallback, then writes it with the new one, in one
approved apply per state. Nothing in the cloud changes. The new passphrase replaces the old one
once every state opens with it alone.

In a script, each state's plan is saved when its approval is refused, and the next run applies it
when you add its hash: `--approve <hash>`. Until then the new passphrase waits on this computer,
and the commands that read the states stop. Run the rotation again with the hash to go on, or
`npx opscrew rotate state-passphrase --undo` to step back. The undo works only while no state has
been written with the new passphrase yet.

### Add-ons

| Name | What changes |
|---|---|
| `monitoring` | Grafana's admin password, and the [monitoring](monitoring.md)'s login to PostgreSQL. Each goes through the monitoring's host plans, approved by their hashes. Shared monitoring is rotated from the environment that runs it. |
| `portainer` | The admin password of the Portainer OpsCrew installed, through Portainer's own API. |
| `beszel` | [Beszel](beszel.md)'s dashboard password, its agent's token and the hub's key, in hub mode. The hub and the agent restart with them, so Beszel shows no new figures for a few seconds. |

Sign in with the new passwords afterwards; OpsCrew keeps them where it kept the old ones.

### The recovery key

```bash
npx opscrew rotate recovery-key --key-out ~/opscrew-shop-age-key-2.txt
```

A new age key for the recovery copy, written only to that file. [A new key](secrets-recovery.md#a-new-key)
has the rest, including the backup key's options.

### Your own tokens

Each cloud provider's token, by the provider's id:

<!-- opscrew:generated rotation-table -->
| Name | Read from |
|---|---|
| `hetzner` | `HCLOUD_TOKEN` |
| `digitalocean` | `DIGITALOCEAN_TOKEN` or `DIGITALOCEAN_ACCESS_TOKEN` |
| `contabo` | `CNTB_OAUTH2_CLIENT_ID`, `CNTB_OAUTH2_CLIENT_SECRET`, `CNTB_OAUTH2_USER` and `CNTB_OAUTH2_PASS`, all four |
| `ovhcloud` | `OVH_ENDPOINT`, `OVH_CLIENT_ID`, `OVH_CLIENT_SECRET` and `OVH_CLOUD_PROJECT_SERVICE`, all four |
| `kamatera` | `KAMATERA_API_CLIENT_ID` and `KAMATERA_API_SECRET`, both |
| `linode` | `LINODE_TOKEN` |
| `vultr` | `VULTR_API_KEY` |
| `scaleway` | `SCW_ACCESS_KEY`, `SCW_SECRET_KEY` and `SCW_DEFAULT_PROJECT_ID`, all three |
| `upcloud` | `UPCLOUD_TOKEN` |
| `ionos` | `IONOS_TOKEN` |
<!-- /opscrew:generated -->

The other tokens:

| Name | Read from |
|---|---|
| `cloudflare` | `CLOUDFLARE_API_TOKEN` |
| `github` | `GITHUB_TOKEN` or `GH_TOKEN` |
| `cloudflare-deploy` | `OPSCREW_CLOUDFLARE_DEPLOY_TOKEN` |
| `ghcr` | `OPSCREW_GHCR_READ_TOKEN` |
| `ntfy` | `OPSCREW_CHECK_NTFY_TOKEN` |
| `dns-updater` | `OPSCREW_DNS_UPDATER_TOKEN` |
| `dnssrv-acme` | `OPSCREW_DNSSRV_ACME_TOKEN` |
| `registry-token` | `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN`; on Forgejo and Gitea `OPSCREW_REGISTRY_TOKEN` alone |
| `controller-token` | `OPSCREW_CONTROLLER_HCLOUD_TOKEN` at Hetzner; `OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN` at DigitalOcean; `OPSCREW_CONTROLLER_SCW_SECRET_KEY` and `OPSCREW_CONTROLLER_SCW_PROJECT_ID` at Scaleway; `OPSCREW_CONTROLLER_OVH_CLIENT_ID`, `OPSCREW_CONTROLLER_OVH_CLIENT_SECRET` and `OPSCREW_CONTROLLER_OVH_PROJECT_ID` at OVHcloud; `OPSCREW_CONTROLLER_LINODE_TOKEN` at Linode |

`dns-updater` is the address updater's token of a [server at home](home-hosting.md): its only copy
is on the server, which OpsCrew replaces through the server's host plan, approved by its hash (see
[Rotating the updater's token](home-hosting.md#rotating-the-updaters-token)).

`dnssrv-acme` is the token that renews the server's certificate behind Bunny.net with
[OpsCrew Managed DNS](managed-dns.md#the-servers-own-certificate). Its only copy is on the server and
is replaced the same way. OpsCrew checks only its format: whether it may write its record shows at the
next renewal. With Bunny DNS or Gcore DNS the server has
[another key](bunny.md#the-servers-certificate), which `opscrew rotate` doesn't list: set the new one in
`OPSCREW_BUNNY_ACME_KEY` or `OPSCREW_GCORE_ACME_TOKEN` and run `npx opscrew provision`.

`ntfy` is the token of your ntfy topic's webhook for the [scheduled check](alerts.md). In GitHub Actions
it is a repository secret. When the Cloudflare Worker checks the environment, on any Git host, the
Worker keeps it in one secret with the webhook's address, and Cloudflare never gives a secret back. So
set `OPSCREW_CHECK_WEBHOOK` to the address too (in a terminal OpsCrew asks for it); you approve the
Worker's plan by its hash. Each environment the Worker checks has its own copy, so after one is replaced
OpsCrew names the others that may still use the old token: rotate those too before you delete it.

`registry-token` is the login of your container registry on
[Azure DevOps](azure-devops.md#a-new-deploy-key-or-registry-token) and Bitbucket, which the pipeline
pushes the image with and the server pulls it with. OpsCrew asks the registry whether the new one may
do both, stores it in the pipeline's secrets and proves it with a deploy. You delete the old token at
the registry. On Forgejo and Gitea it is the token for the host's own registry. Without one the deploys
use the run's own token, and this command stores the first one too. Make it with the account whose
token OpsCrew uses there (`FORGEJO_TOKEN` or `GITEA_TOKEN`).

`controller-token` is the token that makes and deletes an app's
[servers on demand](scaling.md#on-demand-cloud-pool-autoscaling-version-2). OpsCrew's copy is on the
app's server, readable by root only, and is replaced the same way. The new token must be for the same
project (at DigitalOcean, the same team; at Linode, the same account) as the old one. OpsCrew checks that it reaches nothing but these servers; whether it can also
create one shows only when the load asks for the next. Each app and environment has its own token: see
[Two environments, two tokens](scaling.md#two-environments-two-tokens).

OpsCrew never makes these. Make the new token at the provider, set it in its variable, then run
`npx opscrew rotate <name>`. OpsCrew checks that the token has the permissions it needs. Then it
replaces every copy it made (GitHub secrets, Portainer's registry entry), records the date and
names the page where you delete the old token.

## When a rotation stops

If a step fails, OpsCrew stops, says which step and what it changed, and keeps the old values on
this computer:

- run the same command again, and it goes on from where it stopped;
- or, for services, app secrets and device logins, add `--undo` to put the old values back. That
  works until the old values begin to be dropped; from then on the rotation only goes forward. The
  state passphrase's `--undo` works until the first state is written with the new one.

If it stopped because a service is down, both need that service running again, since only the
service itself can say which value it has. The undo first puts every other service back, then stops
at that one:

1. Start it: on the server, in the app's folder (`/srv/apps/<app>`), run
   `docker compose up -d <service>`. On this computer, OpsCrew names the folder. In Portainer, start
   the app's stack. A Docker Swarm starts it again by itself.
2. If it doesn't stay up, `docker compose logs <service>` in the same folder says why, on a Swarm
   `docker service logs opscrew-<app>_<service>` on the manager.
3. Run the same command again, with `--undo` if you were undoing. It goes on from where it stopped.

The app's deploys stay paused (or held, on this computer and on your own Docker Swarm) until the
rotation or its undo is run to its end. While a rotation holds the app, a snapshot you take is refused
and a scheduled one is skipped, with a line in its log.

## Where the old values live until it's done

Until a rotation completes, the old values stay only here:

- **On this computer**, beside the generated values in OpsCrew's folder for the project
  (`~/.opscrew/projects/<project>/`): the unfinished rotation's old and new values
  (`pending_rotation.json`), the new state passphrase (`state_passphrase.next`), Portainer's new
  password (`portainer_password.next`), and an SSH key's new pair (`<key>.next`) and then its old
  public half (`<key>.previous.pub`). Each file is readable only by you.
- **On each server**, the app's folder keeps the old env files as `.previous` until the rotation
  is done.
- **On a Docker Swarm**, Docker itself keeps a service's earlier settings
  [for a while](docker-swarm.md#changing-a-password-or-secret), also after the rotation.

Nothing else holds an unfinished rotation's old values: not GitHub or the record. When the
rotation completes, the new values become the current ones and those files are removed.

Earlier values that a snapshot taken before a rotation still needs are kept in the generated
values on this computer (readable only by you) and, encrypted, in the recovery copy (`history`),
so a restore of that snapshot can log in with them.

## Values never on a command line

Values reach your servers only over SSH's standard input, in env files, in GitHub secrets and in
the Portainer stack, never on a command line on this computer or in a workflow.

On the server, a few tools take the value only as an argument: MongoDB's login, RabbitMQ's
`rabbitmqctl change_password`, Kafka's `kafka-configs --add-config`, Redpanda's
`rpk … --new-password` and Neo4j's `cypher-shell -p`. MySQL and MariaDB read theirs from
standard input. For the second those tools run, the value is on their
command line inside the service's container. Root on the server can read the env files anyway;
other local users of a server you own could see it in the process list for that second.

## Two computers

The record of each rotation is committed, with no values. When you provision from another
computer whose generated values are older than the record, OpsCrew stops before changing anything
and says to run `npx opscrew secrets restore` first.

## Restoring a snapshot taken before a rotation

Database dumps and cache copies hold no passwords, so they restore as they are.

Two kinds of snapshot do hold the old passwords:

- a copy of a service taken by stopping it (RabbitMQ, Neo4j, Kafka, Redpanda, OpenSearch,
  Elasticsearch, Garage);
- a [whole-server snapshot](snapshots.md).

When [`npx opscrew restore`](snapshots.md) puts one of these back, OpsCrew sets the current
passwords on each such service again, after waiting until it accepts logins. Then the app reaches
it.

A rollback doesn't offer such a copy. It says to roll back with `--database keep`, then restore.

## Old credentials

[`npx opscrew advise`](advise.md) lists every credential older than a year with the command that
rotates it. Set another age in the plan with `credentials.maxAgeDays` (30 to 3650). With
`check.credentials: true` in the plan, the [scheduled check](alerts.md) also opens an issue for
an old credential. The token-expiry warnings, 30 and 7 days before, stay as they are.

## From your AI app

The `opscrew_credentials` tool of the [OpsCrew plugin](index.md#using-opscrew) lists what
`npx opscrew rotate` lists and changes nothing. Rotating stays a command you run in your terminal.

## Known limits

- **Add-on rotations only go forward.** `monitoring` and `beszel` have no `--undo`: run the
  command again to finish one that stopped. `--undo` only forgets one you never approved.
- **After a retarget**, onto a server or this computer, a service rotated before the move counts
  as its first generation until its next rotation. A rollback that restores such a service's data
  by stopping it can then not set its password again: put that data back with
  `npx opscrew restore` instead.
- **The Cloudflare Tunnel token rotates only in a terminal.** Each of its approvals is of a plan
  made from the step before, so a script can't name the hashes ahead. It takes no `--approve`.
- **Previews** make their own values on the preview server; a new preview gets new ones. Only the
  preview key is OpsCrew's to rotate.
- **MongoDB's replica-set key file and OpenSearch's transport key are not rotated.** Each is made
  on the server by the service itself and used only inside it. OpenSearch makes a new one whenever
  its container is created again.
