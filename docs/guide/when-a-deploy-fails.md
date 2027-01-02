# When a deploy fails, and how to recover

This page follows one app through the ways a deploy can go wrong. For each one it says what you
see, what your visitors get, how to find the cause and how to get back. In most cases OpsCrew has
already put things back by the time the run turns red.

The rules behind every case:

- **A deploy changes your data only through your release command** (your migrations). The database
  keeps running through a deploy and its switch back; it restarts only when its own image or
  settings changed. OpsCrew never undoes a migration.
- **A version that fails a check doesn't stay.** Before it takes traffic, it is removed. After it
  takes traffic, OpsCrew switches the server back to the version that ran before, when there is
  one: a first deploy, or a deploy of the image already running, has nothing to go back to.
- **Infrastructure changes nothing without your approval.** A provision that stops half-way leaves
  what it already created, and the next run plans only what is missing.

## The app in this walkthrough

`shop` is a [Next.js](https://nextjs.org/) app with [PostgreSQL](https://www.postgresql.org/), like
[`examples/nextjs-postgres`](https://github.com/opscrew-hub/opscrew/tree/main/examples/nextjs-postgres),
with [Prisma](https://www.prisma.io/) migrations. It runs on a [Hetzner Cloud](hetzner.md) server, and visitors reach it at
`shop.example.com` through [Cloudflare](https://www.cloudflare.com/)'s proxy. Its plan in `opscrew/plan.yaml` has:

- `app.healthPath: /api/health` and `app.port: 3000`;
- `app.releaseCommand: npx prisma migrate deploy`, which OpsCrew picks when the app has
  `prisma/migrations/` and the `prisma` package;
- `deploy.strategy: rolling`, because the server has at least 1 GB of memory.

Each push to `main` that changes the app runs the **OpsCrew deploy** workflow (see
[When a push deploys your app](when-deploys-run.md)). It has two main jobs: **Build the image**,
then **Deploy to the server**.

## Where to look

- **The workflow run** ([GitHub](https://github.com/) → **Actions** → **OpsCrew deploy**): which step failed, with
  OpsCrew's message.
- **`npx opscrew verify`**: whether the site is up and healthy, and whether the latest deploy run
  succeeded.
- **`npx opscrew status`** and **`npx opscrew logs`**: what runs and how it is doing, and its log
  lines (see [Your app's logs and resource figures](logs-and-status.md)).
- **`opscrew/RUNBOOK.md`**: the SSH command for the server, when you need to read a file there.

`verify` reports a failed run like this:

```text
The latest deploy ended with "failure": https://github.com/…/actions/runs/…
```

## The build fails

You push a commit that doesn't compile.

The **Build the image** job fails with your build's own error, for example from `next build`, and
the **Deploy to the server** job is skipped. Nothing changed on the server: the version that ran
before keeps serving. Read the failed step's log, fix the code and push again. A few build errors
say to re-run the workflow instead: open the run and choose **Re-run failed jobs**.

The image scan only reports. A scan that can't run doesn't stop the deploy.

## The server's disk is full

The image builds, but the server has no room left for the new version's files.

**What you see.** The step that uploads the runtime files (or the one of an extra server or a copy of
the app) fails with:

```text
The disk of the app's server is full, so OpsCrew could not put the new version's files there. The
version that runs there keeps its files as they were. Free some space on it (docker system df shows
what Docker uses; opscrew snapshot delete removes snapshots you no longer need) or give it a larger
disk, then run the deploy again.
```

**The state of the app.** That server still has the running version's files, whole: its Compose file, its
settings and its `.env` files. A deploy first sends everything to `.upload` in the app's folder, and
puts it in place only once all of it is there. So a restart of the server starts the version that
ran. A connection lost in the middle of the upload changes nothing either. With several servers, each
gets its files in turn, so one before it may already have the new ones; the next deploy brings the
others to them.

The shared edge's files (its Compose file, each app's site and the certificates) are written the same
way: the **Start the new version** step first checks that there is room for them, and says that the
disk is full when there isn't. The sites of every app on the server stay as they were.

**What to do.** Free some space, then re-run the failed jobs. You don't have to remove `.upload`: the
next deploy does.

## The new version fails its health check

The image builds, but the new version crashes on start, or `/api/health` answers with an error.

**What you see.** The **Start the new version** step fails with:

```text
The new version did not pass its health check (GET /api/health on port 3000) within 60 seconds,
so OpsCrew removed it. It received no traffic: the previous version keeps serving. Its last lines
are kept on the server: `opscrew logs --failed`. Check that the app listens on port 3000 (app.port
in opscrew/plan.yaml, passed to the app as PORT) and answers /api/health. It was built with …
```

The message ends with the builder that made the image (see
[How OpsCrew builds your app's image](builders.md)). Then the **Roll back to the previous version**
step reports "The deploy failed before the new version took traffic; the server still runs the
version it had."

**The state of the app.** Visitors noticed nothing. The new copy started next to the running one
and never received a request, and the running one never stopped. The release command had already
run, so its migrations stay applied, and the previous version runs against the new schema.

**Finding out why.** Before it removes the failed copy, OpsCrew keeps its last 500 log lines on the
server. Read them with:

```bash
npx opscrew logs --failed
```

The first line names the copy's image, what it failed and when (see
[A failed deploy's lines](logs-and-status.md#a-failed-deploys-lines)); `npx opscrew logs` shows the
version that still runs. Check the two things the message names: that the app listens on the port
in its `PORT` variable, and that it answers `/api/health`. To watch the new version start, run it
where you can see it, for example in
[your app's production stack on your own computer](localhost.md).
Fix the cause and push again.

When the lines show that the app was only slow, for example still migrating its database, give new
versions more time with `deploy.healthTimeoutSeconds` (see
[An app that starts slowly](zero-downtime.md#an-app-that-starts-slowly)).

### On a small server, or with SQLite

There the old version stops before the new one starts (`deploy.strategy: recreate`), so when the
new version fails its health check, visitors get errors until OpsCrew has switched back. A
migration the release command already ran stays applied; see
[Small servers restart the app instead](zero-downtime.md#small-servers-restart-the-app-instead).

This automatic rollback runs on GitHub, Forgejo, Gitea, GitLab, Bitbucket and Azure Pipelines. If a
CI host cuts the rollback step off while the script is already running on the server, the server
script finishes on its own; connect with `opscrew/RUNBOOK.md` and run `docker compose ps` in
`/srv/apps/<app>` (or run `npx opscrew status`) to see what is running. If a CI host ends the job
before its rollback step can run (for example, a Force Cancel or job timeout on GitLab, a manual
Stop on Bitbucket Pipelines, or a lost runner), the next deploy puts the app right. To restore the
previous version by hand right away, start the host's rollback pipeline with the digest of
`opscrew-<env>` (the last version that deployed cleanly), or connect to the server using
`opscrew/RUNBOOK.md` and restore `/srv/apps/<app>/.env.previous`:

```bash
cd /srv/apps/<app>
cp .env.previous .env
if [ -f app.env.previous ]; then cp -p app.env.previous app.env; fi
docker compose up -d --no-deps --remove-orphans app
```

### An app without a web process

For an [app without a web process](apps-without-web.md) (`app.healthCheck` instead of `app.port`),
deploys always use `deploy.strategy: recreate`. With `kind: process`, the deploy fails if the
container exits or restarts within 30 seconds of starting; with `kind: command`, it fails if
Docker does not report `healthy` within `startPeriodSeconds` (or `deploy.healthTimeoutSeconds`, when
that is longer) + 90 seconds (150 by default; see
[Choosing a health check](apps-without-web.md#choosing-a-health-check)) or if the container restarts during the
30-second stability window. With `kind: linuxgsm`, it fails when LinuxGSM's game doesn't run: the
message says whether it was still installing, never started or went down again, and how often its
container restarted (see [A game on LinuxGSM's image](apps-without-web.md#a-game-on-linuxgsms-image)).
In each case OpsCrew saves the failed container's last 500 lines for
`npx opscrew logs --failed` and automatically rolls back to the previous image.

## The migration fails

A new migration fails against the production database, for example because a new unique index
meets duplicate rows.

**What you see.** The **Start the new version** step fails with:

```text
The release command (app.releaseCommand in opscrew/plan.yaml) failed, so the new version was not
started and the previous version keeps serving. Its output stays on the server in
/srv/apps/shop/release.log (it can quote data from the database, so it is not printed here;
opscrew/RUNBOOK.md has the SSH command). A migration that stopped partway may have applied some of
its changes, and the previous version now runs with them: read release.log to see how far it got,
then fix the migration and push again to deploy forward, or restore a backup taken before this
deploy.
```

**The state of the app.** Visitors are served by the previous version all along: the release
command runs in a one-off container of the new image, before the switch. OpsCrew doesn't undo
anything the release command did: if the migration stopped halfway, what it already changed stays
changed, unless your migration tool or database rolled it back. The previous version runs against
the database as the migration left it.

**Finding out why.** The output isn't in the run's log, which is public in a public repository.
Log in with the SSH command in `opscrew/RUNBOOK.md` and read it:

```bash
cat /srv/apps/shop/release.log
```

**Recovering.** `release.log` shows how far the migration got. Then either:

- **Deploy forward:** fix the migration, or the data it tripped over, and push again. Each deploy
  runs the release command again, so a migration that stopped halfway must cope with the changes it
  already made, or you undo them by hand first.
- **Restore a backup** taken before this deploy, when the half-applied changes can't stay (see
  [Backups and snapshots](#backups-and-snapshots)).

`opscrew rollback` doesn't help here: the previous version already runs, and a rollback goes to an
earlier version than the one running.

**A migration that takes long** isn't a failure: the deploy waits for the release command, up to a
time limit. You can [give it more](#a-release-command-that-needs-longer), or run a longer migration in
steps.

| Where the app runs | The release command's limit, unless your plan sets one |
|---|---|
| A server, also a preview's and this computer | 60 minutes. A Mac without the `timeout` command (part of GNU coreutils) has no limit of its own: OpsCrew ends the deploy after 90 minutes, the command may still run, and the next deploy stops it first |
| A move to a server (`opscrew retarget`), on the copied data | 60 minutes, more for a database over about 5 GB, up to 6 hours |
| A move to your Portainer, on the copied data | 20 minutes, whatever the size of the database |
| A hosting account with a panel | 60 minutes. The run on GitHub waits 10 minutes for the release, and the account goes on after that |
| Your Portainer | 20 minutes (see [How new versions reach Portainer](portainer-target.md#how-new-versions-reach-portainer)) |
| Your Kubernetes cluster | 60 minutes, or 45 on Amazon EKS, Google GKE and Azure AKS |
| AWS, Azure or Google Cloud | 30 minutes |

At the limit OpsCrew stops the command, doesn't start the new version, and says that the command
**didn't finish within** that time. The usual cause is a command that does its work and never exits,
because a timer or an open connection keeps it running: check that it exits when its work is done.
A migration that really needs longer was stopped halfway, as [above](#the-migration-fails).

### A release command that needs longer

Set its limit in `opscrew/plan.yaml`, in minutes, and run `npx opscrew provision`:

```yaml
deploy:
  releaseTimeoutMinutes: 180
```

A repository that declares its app in [`opscrew/declared.yaml`](declared-app.md) sets the same as
`app.releaseTimeoutMinutes`. Every wait around the command follows it: the deploy's job, a move's run on
the copied data and OpsCrew's own commands. It takes 5 minutes at least, and at most:

| Where | At most |
|---|---|
| A server, this computer, a hosting account or a Kubernetes cluster, deployed from GitHub, Azure DevOps or Bitbucket | 300 minutes |
| The same, deployed from GitLab, Forgejo or Gitea, whose jobs end after 3 hours by default | 120 minutes |
| Your Portainer, which deploys none of its stacks while the command runs. Your visitors get errors for as long | 120 minutes |
| A cluster on Amazon EKS, Google GKE or Azure AKS, where the deploy's login lasts an hour | 45 minutes |

AWS, Azure and Google Cloud keep their 30 minutes, and the plan refuses the setting there.

### The time limit of the deploy's job

The time limit of your Git host's job counts too. With a release command or an install by
[LinuxGSM](apps-without-web.md#a-game-on-linuxgsms-image), OpsCrew gives the deploy job two hours on
GitLab, Azure DevOps and Bitbucket, and more when your plan's own limits need it. What it can't raise:

- **GitLab:** the hosted runners of GitLab.com end every job after 3 hours, so OpsCrew never asks for
  more. A runner of your own can have a lower limit too.
- **Azure DevOps:** jobs of a private project end after 60 minutes until your organisation pays for a
  parallel job, and on Microsoft's machines after 6 hours at most.
- **Forgejo and Gitea:** jobs end after 3 hours unless the administrator set another limit.

A release command and LinuxGSM's install share the job, so OpsCrew refuses a plan whose two limits
don't fit in it together, and says by how much.

When such a limit ends the run first, the server still stops the command at its own limit.

OpsCrew's own commands that wait for a deploy, such as `opscrew promote`, wait 30 minutes, or 90 with
a release command. They wait longer when your plan gives that command more time, and with a game that
LinuxGSM installs. When they stop waiting, the run goes on: follow it at the address they print.
Google Antigravity and Codex end a tool call after 30 minutes, so `opscrew_promote` can end there
before the deploy does: the run goes on too, and you follow it on GitHub, under **Actions**.

## The snapshot before the release fails

On environments that take [snapshots before each release](rollback.md#snapshots-before-each-release)
(every one but previews, by default), the deploy copies the app's data before the release
command. When a copy fails, the deploy stops there and the previous version keeps serving. The
message names the log on the server (`.snapshots/snapshot.log` in the app's folder), which can
quote data and so is not printed. Fix what it shows, or set `deploy.snapshots: false` in the
environment's plan and run `npx opscrew provision` to deploy without snapshots. Too little disk
space doesn't stop a deploy: it goes ahead without a snapshot and its log has a warning.

## Migrations and the previous version

Every migration runs while the previous version still serves, and stays applied when a later step
fails and OpsCrew switches back. So the previous version must work with the new schema: add
columns and tables in one release, and remove the old ones in a later release, after nothing uses
them (see [Deploys without downtime](zero-downtime.md#limits)). The same rule keeps
[a rollback that keeps the database](rollback.md#keep-it-as-it-is) working: the earlier version
runs against today's schema, since a rollback runs no release command. A rollback can also
restore the snapshot taken before the release, or migrate the database down (see
[The database](rollback.md#the-database)).

## A worker or cron job doesn't stay up

When the app has workers or cron jobs, they start on the new image after the switch, and each must
keep running for 30 seconds. When one doesn't, the step fails with:

```text
The worker container did not keep running for 30 seconds after it started with the new version,
so the deploy failed and OpsCrew puts the web and the workers back on the previous version, if
there is one. Read its last lines, from before OpsCrew put the previous version back, with
`opscrew logs --failed --service worker`, then fix its command (processes in opscrew/plan.yaml) or
the app, and push again.
```

The rollback step then reports "The deploy failed; OpsCrew restored the previous version." For
those 30 seconds and the switch back, visitors were served by the new version. Its migrations stay
applied, and the previous version runs against the new schema.

The switch back replaces the worker's container, so `npx opscrew logs --service worker` shows the
previous version's lines. The command in the message shows the failed one's, which OpsCrew kept
before it removed it.

## The last check, through your domain, fails

After the switch, the **Check that the app is healthy** step asks for
`https://shop.example.com/api/health`, from outside, through Cloudflare. It tries 30 times, 6
seconds apart. When no try succeeds, it fails with "The new version did not answer at
https://shop.example.com/api/health.", and the rollback step switches back: "The deploy failed;
OpsCrew restored the previous version."

**The state of the app.** This check runs after the new version took traffic, so for those few
minutes visitors reached the new version, as the check did. The switch back is a rolling switch
too: the previous version starts, passes its health check and only then takes traffic. The new
version's migrations stay applied, and the previous version runs against the new schema.

**Finding out why.** The new version had passed its health check on the server, so the cause is
often between your visitors and the app: DNS, Cloudflare's settings, the certificate, or an app
that crashed right after it started. `npx opscrew verify` checks DNS, HTTPS, the certificate and
the health route one by one. `npx opscrew status` shows whether a container restarted, and
`npx opscrew logs --failed` the new version's last lines, which OpsCrew kept before it switched
back. Fix the
cause and push again, or re-run the workflow when the cause was outside the app.

## Other stops before the switch

These fail the run before the new version starts. Visitors keep the version that ran, and the run
says so:

- **[Caddy](https://caddyserver.com/) refused the app's site,** checked before anything reaches the server.
- **The shared proxy on the server did not start** or did not accept the app's site.
- **A service's one-time setup failed.**
- **A service on another of the app's servers did not update** (see
  [split placement](split-placement.md)).

When there is no previous version to go back to after the switch, the rollback step says: "The
deploy failed and there is no earlier version to restore (first deploy, or the same image was
already running). Fix the problem and push again."

In the rare case that the previous version fails its health check too, the step says "The deploy
failed and OpsCrew could not restore the previous version. Connect to the server and run
`docker compose ps` in /srv/apps/shop." Do that with the runbook's SSH command, and run
`npx opscrew logs`.

## The release is healthy, but wrong

The new version passes every check, but it has a bug, and you want the previous version back.

Roll back to the version that ran before:

```bash
npx opscrew rollback
```

OpsCrew shows the version running and the one before it, asks how to treat the database (on
staging, restoring the snapshot taken when that version stopped running is the default; on prod,
keeping it as it is), and asks for your approval. Then it deploys the earlier image by its digest, with the
same switch and checks as a deploy: nothing is rebuilt, and the release command does not run.
Afterwards a push to `main` builds but does not deploy, so the bad commit can't come back by
accident. When the fix is pushed, `npx opscrew rollback --resume --deploy` deploys `main` again.

`--list` shows the earlier versions, and `--to <commit>` goes further back. The same command works
for an environment promoted from another, and on every target. See
[Rolling back a release](rollback.md).

To fix forward instead, `git revert` the bad commit and push to `main`: the workflow deploys the
reverted code.

**What a rollback undoes in the database.** Keeping it as it is changes only which image runs: rows
written by the new version stay, and so do its migrations (see
[Migrations and the previous version](#migrations-and-the-previous-version)). Restoring the
snapshot puts back the database of the moment the new version was deployed, and loses everything
written since; down migrations drop the tables and columns the new version added. See
[The database](rollback.md#the-database). For data older than the snapshots, restore a backup
([below](#backups-and-snapshots)).

## `opscrew provision` stops half-way

`npx opscrew provision` shows the infrastructure plan, and applies it only after you approve its
hash. An apply can still fail part of the way through, for example when Hetzner has no server of
that type left in the location, or when a token lacks a permission.

**What you see.** In your terminal:

```text
Applying the plan failed:
…the last lines of OpenTofu's or Terraform's output…
```

followed by what to do next. OpsCrew names the common causes (your account's server limit, a token
missing a permission, a server type unavailable in the location) and says "Nothing that was already
created is removed." Otherwise it says "Fix the cause shown above, then run `opscrew provision`
again; it plans the remaining changes."

**The state of the app.** What was created before the failure exists in your Hetzner and
Cloudflare accounts and is billed as usual. It is recorded in the infrastructure state on the
computer that ran `provision`, so OpsCrew knows about it. The changes the apply didn't reach
haven't happened. When the app already ran, check it with `npx opscrew verify`.

**Recovering.** Either finish it or remove it:

- **Finish:** fix the cause and run `npx opscrew provision` again. It plans only the remaining
  changes. That is a new plan with a new hash, so it asks for your approval again. In a script, an
  old `--approve <hash>` doesn't apply to it.
- **Remove it:** `npx opscrew destroy` plans the deletion of everything in the state, asks you to
  type the server's name, and deletes it.

The apply can also succeed and a later step stop, while OpsCrew waits for the new server:

```text
The server at … did not open SSH within 5 minutes.
The server at … did not finish its first-boot setup: the package install and OpsCrew's setup script failed.
The server finished its first-boot setup, which ends with one restart for its updates, but it has not restarted within 5 minutes.
```

The second message names the steps that failed, as the server recorded its first boot. Before
the app was ever deployed there, OpsCrew offers to repair a new server through your provider, at
most once each per run. A server that never opens SSH is restarted and waited for again, after
you type the app's name. A server whose setup failed, which the deploy user can log in to and which
shows no app (no app folder, no running container), is installed again from the same image with
the same first-boot setup: its disk is wiped and its addresses stay. That install is approved by
its own hash and the app's name, and OpsCrew then trusts the server's new SSH host key and waits for
the setup again. In a script the run stops with the command that approves it, for example
`npx opscrew provision --approve <hash> --confirm <app name>` (`npx opscrew retarget` for a move's
new server). Otherwise check the server in [Hetzner Console](https://console.hetzner.cloud) (the
message gives a command that shows what the server is doing), then run `npx opscrew provision`
again: it continues where it stopped.

The third message means the setup succeeded, but the one restart it ends with, for the updates
the server installed, never came. Restart the server from your provider's console, then run the same
command again: OpsCrew waits for the server to answer and goes on.

### The provider already has the app's server

OpsCrew knows the app's servers from the infrastructure state on your computer. When a first
`provision` finds no state there, it asks your provider for servers of this app before it plans
anything, also with `--plan-only`. If there is one, it stops, names it and buys nothing. It never
takes that server over without the state and the deploy key. What to do depends on where the server
came from:

- **The app was deployed from another computer or a CI job:** run `npx opscrew secrets restore`
  first (with the same `--env`), which brings the state and the keys from the
  [recovery copy](secrets-recovery.md#restoring-on-a-new-computer).
- **A first setup never finished,** and the computer or job that ran it is gone: its key is gone too,
  so delete the server in your provider's console (at a provider that bills by the term, cancel it).
- **It belongs to another app with the same name in that account:** give this app another name
  (`app.name` in `opscrew/plan.yaml`, then `npx opscrew design`).

Then run `npx opscrew provision` again. Some providers have no tags for servers, or OpsCrew can't
read them. There, a server with the same name is enough to stop, since nothing could tell the two
apart later; if it isn't this app's, rename it. A server that is already cancelled doesn't stop you:
the plan buys a new one and says so.

### On AWS, Azure or Google Cloud

When the apply on [AWS](aws.md), [Azure](azure.md) or [Google Cloud](gcp.md) fails part-way,
`provision` stops there: it writes no secrets and no DNS records, and doesn't report success.
Resources the apply already created can remain in your account, and are billed as usual. Look in
your provider's console to see what exists, fix the cause, then run `npx opscrew provision` again:
it plans the remaining changes, and asks for your approval of that new plan.

## When the server itself is in trouble

- **A reboot or a crash:** every running container restarts by itself when [Docker](https://www.docker.com/) starts, and
  Docker starts with the server; `npx opscrew status` flags containers that restarted (see
  [Your app's logs and resource figures](logs-and-status.md)). The server installs security updates
  on its own but OpsCrew never reboots it: `npx opscrew secure` says when a reboot is pending.
- **An alert:** the [scheduled check](alerts.md) opens an issue when the app stops answering, its
  certificate is about to expire or the disk fills up, and says what to run next.
- **A change made outside OpsCrew:** `npx opscrew drift` reports it, and `npx opscrew provision`
  undoes it after showing the plan; to keep it, update `opscrew/plan.yaml` first.
- **No way in, with public SSH closed and the tunnel lost:** see
  [Getting back in](public-ssh.md#getting-back-in-when-this-computers-configuration-is-lost).
  Deploys from the server's own runner keep working meanwhile; deploys from this computer's runner
  need its tunnel back.
- **The computer that ran `provision` is gone:** restore its files with your key, see
  [The recovery copy of your app's secrets](secrets-recovery.md).

### Backups and snapshots

- **Server backups:** when you tell `npx opscrew interview` that losing the data would be anything
  but "Not a problem", design turns on Hetzner's automated backups in prod (dev and staging rely on
  OpsCrew's own snapshot before each release; set `target.backups: true` in their plan to turn
  them on there too). Hetzner backs up the whole server every day and keeps the last seven
  (Hetzner Console → your server → **Backups**). They are copies of a running server: the database
  recovers from one as after a power cut.
- **Database dumps:** for a copy you can restore anywhere, dump the database on the server. See
  [Backups](databases.md#backups).
- **Snapshots:** `npx opscrew destroy` takes a Hetzner snapshot before it deletes the server when
  data lives on the server (here PostgreSQL) or backups are on, because Hetzner deletes a server's
  backups with it. Add `--no-snapshot` to skip it.
- **Snapshots of the data:** `npx opscrew snapshot` copies the app's data, and
  `npx opscrew restore <id>` puts it back without changing the version that runs; they can also be
  taken on a schedule, with an encrypted copy off the server. On
  [a server you already have](own-server.md) and in your Portainer, they are the backup. See
  [Snapshots and restores](snapshots.md).

Restore a Hetzner backup in Hetzner Console, or a dump with the commands in the runbook.

## Other targets

- **[A Portainer](portainer-target.md):** a failed deploy writes the previous version back.
  OpsCrew has no shell there, so it keeps no failed copy's lines for `logs --failed`.
- **[Cloudflare's hosting](cloudflare-hosting.md) and [GitHub Pages](github-pages.md):** a deploy
  starts no copy that could fail a health check, so `logs --failed` has nothing to show.
- **Everywhere,** `npx opscrew rollback` goes back to an earlier version after your approval, by
  the target's own means (see [Each target](rollback.md#each-target)).

## At a glance

| What failed | Visitors get | What runs afterwards | What you do |
|---|---|---|---|
| The build | The version that ran | The version that ran | Fix and push |
| The health check (rolling) | The version that ran, without a break | The version that ran, with the new migrations applied | `logs --failed`, fix and push |
| The health check (recreate) | Errors until the switch back | The version that ran, with the new migrations applied | `logs --failed`, fix and push |
| The migration | The version that ran | The version that ran; the database as the migration left it | Read `release.log`, then fix and push, or restore a backup |
| A worker or cron job | The new version for a short while | The version that ran, with the new migrations applied | `logs --failed --service <name>`, fix and push |
| The check through your domain | The new version for a few minutes | The version that ran, with the new migrations applied | Check DNS, Cloudflare and `verify` |
| Nothing, but the release is wrong | The new version, until you roll back | The earlier version, with today's database, its snapshot, or the database migrated down | `opscrew rollback`, then `--resume` once the fix is pushed |
| `opscrew provision` | What the plan changed, as far as the apply got | What was created stays | Run `provision` again, or `destroy` |
