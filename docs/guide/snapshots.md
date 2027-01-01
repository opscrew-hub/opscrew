# Snapshots and restores

A snapshot is a copy of an environment's data at one moment: every database, cache, queue and
search engine next to your app, the app's own [SQLite](databases.md#sqlite) files, and its
[kept folder](components.md#the-apps-kept-folder). Take one before a risky change, restore it
without changing the version that runs, take them on a schedule, and keep an encrypted copy of
each off the server, so that losing the server doesn't lose your data.

```bash
npx opscrew snapshot                          # a snapshot of the environment's data, now
npx opscrew snapshot list                     # every snapshot, newest first
npx opscrew restore <id>                      # put a snapshot's data back
npx opscrew restore --drill                   # prove the latest snapshot restores, in a throwaway copy
npx opscrew snapshot schedule on --every daily   # snapshots on a schedule, from the next provision
npx opscrew snapshot offsite on --to r2       # an encrypted copy of each in a bucket of its own
npx opscrew snapshot offsite on --to sftp --host backup.example.com --user shop-backups --path /backups
                                              # or on your own machine (or --to s3: your own bucket)
npx opscrew snapshot --server                 # the provider's snapshot of the whole server
```

On [AWS](aws.md), [Azure](azure.md) and [Google Cloud](gcp.md), a snapshot is the cloud's own backup
of the app's managed database, and the commands work [a little differently](#on-aws-azure-and-google-cloud).

Like every command, they take `--app <key>` and `--env <name>` for
[another app](several-apps.md) or [environment](environments.md).

## What a snapshot holds, and where it is

A snapshot holds one file for each service that keeps data, one for the app's SQLite volume, and
one for its kept folder:

| Kind | How it is copied |
|---|---|
| [PostgreSQL](https://www.postgresql.org/), [MySQL](https://www.mysql.com/), [MariaDB](https://mariadb.org/), [MongoDB](https://www.mongodb.com/) | A dump with the database's own tool, while it runs |
| [Valkey](https://valkey.io/), [Redis](https://redis.io/), [Dragonfly](https://www.dragonflydb.io/) | A copy of its data file, while it runs |
| The app's SQLite volume | Every SQLite database in it through SQLite's backup API, and its other files as they are, while the app runs |
| The app's kept folder (`storage.files.dir`: a plain PHP app's `storage/`, [Laravel](https://laravel.com/)'s `storage/app`) | Its files as they are, in one archive (`files.tar`), while the app runs, or with the app stopped, or not at all, as its `snapshot` says: see [Folders a database writes to](#folders-a-database-writes-to) |
| Named persistent volumes (`storage.volumes`: up to 16 extra app folders) | Each volume as its own gzip archive (`volumes/<name>.tar.gz`), copied live while the app runs, or with the app stopped, or not at all, as its `snapshot` says: see [Folders a database writes to](#folders-a-database-writes-to) |
| The game's shared data folder (`game-data/<dataDir>`, whenever the [game-server agent](game-server-agent.md) runs) | The folder as it is, in one archive (`game-data.tar`), while the game runs; copied and put back by a container as root, so files the game wrote as its own user keep their owners |
| The [game-server agent's](game-server-agent.md) world backups (`game-backups/<backupLimits.dir>`, when the agent keeps them) | The folder as it is, in one archive (`game-backups.tar`), while the game runs |
| Every other service with data: RabbitMQ, NATS, Kafka, Redpanda, OpenSearch, Elasticsearch, Meilisearch, Typesense, ClickHouse, Neo4j, Garage | That service alone stops, its files are copied, and it starts again |
| A [storage server](object-storage.md) (`sftp-links` or `s3`) | For `sftp-links`, `<root>/<app>/files` is copied into `storage-files.tar` by a container as root (keeping owners and modes, never copying `links.keys`), while the server runs; for `s3`, Garage's object count and size are recorded, then Garage stops alone for its copy and starts again |
| A [mail server](mail-server.md#snapshots) | mailcow's own backup of everything, while it runs, with its settings and the files you added; restored only as a whole, and never drilled |
| Encrypted data LUKS2 header (`crypt-header`, when [encryption at rest](encryption-at-rest.md) is on) | Read-only header backup (`opscrew-crypt-header`), gzipped and carried off-site with the snapshot; never applied automatically by `opscrew restore` |

A snapshot's id is the UTC time it was taken, for example `20261106T190000Z`. It records the
version that ran (the image digest), and each service's size and file. It stays on the machine
that holds the data:

| Where the app runs | Where its snapshots are |
|---|---|
| A server OpsCrew created, or [your own](own-server.md) | `.snapshots` in the app's folder, for example `/srv/apps/shop-staging/.snapshots` |
| A database on [another server](split-placement.md) | On that server, in its own `.snapshots`; the snapshot names where each part is |
| A [storage server](object-storage.md) | On its storage volume, in `<root>/.snapshots` (for example `/srv/storage/.snapshots`) |
| [Your computer](localhost.md) | `.snapshots` in the app's folder, `~/.opscrew/local/srv/apps/<app>/.snapshots` |
| [Your Portainer](portainer-target.md) | The stack's `snapshots` volume, `opscrew-<app>_snapshots` |

Only the deploy user can read the files. No password is ever on a command line, and nothing a
snapshot copied is ever printed. Two apps on one server each have their own snapshots.

A snapshot on the server is not a backup: it goes with the server. Keep
[an encrypted copy off the server](#an-encrypted-copy-off-the-server) for that.

## Taking one

```bash
npx opscrew snapshot --env staging
npx opscrew snapshot --skip kafka        # everything but kafka
```

First, OpsCrew checks the disk that holds the snapshots: with less than 1 GiB or 10% free, it
takes nothing and says how much space is needed. Then it shows what it copies:

```text
The snapshot of staging copies:
- db (PostgreSQL) on the app's server, while it runs
- queue (Valkey) on the app's server, while it runs
- sqlite (the app's SQLite files) on the app's server, while it runs
- files (the app's kept folder) on the app's server, while it runs
- kafka (Kafka) on the app's server: it stops alone for its copy (up to 120 seconds to stop cleanly, then as long as copying its files takes) and starts again
```

When a service must stop for its copy, OpsCrew asks you to approve that first, as a maintenance
window. Only that service stops, one at a time; the app and every other service keep running. In
your Portainer, the summary also shows the size of its data. In a script, `--allow-downtime`
approves the stop; without it, a script stops before anything stops. `--skip <service>` (repeat it
for several) leaves a service out.

OpsCrew refuses a snapshot while a deploy of the environment is queued or running, while the app
[moves](retarget.md), or while [encrypted data](encryption-at-rest.md) is locked (run
`npx opscrew unlock` first). Scheduled snapshots and scheduled restore drills also skip cleanly
without writing while the encrypted container is locked. Let the run end or unlock the data, then
try again.

### Folders a database writes to

For the app's kept folder (`storage.files`) and each folder in `storage.volumes`, `snapshot` in
`opscrew/plan.yaml` (or [`opscrew/declared.yaml`](declared-app.md#storage)) says how it is copied:

| `snapshot` | What a snapshot does | What it means for you |
|---|---|---|
| `live` (the default) | Copies the files while the app runs | Right for uploads and other files written once. A database's files copied this way may not open again |
| `stopped` | Stops every container that uses the folder, copies it, and starts them again | **The app isn't reachable meanwhile:** up to 120 seconds for each container to stop, then as long as copying the files takes |
| `none` | Leaves the folder out, and out of the copies off the server too | You back it up yourself, or it can be made again. A restore leaves the folder as it is, a [drill](#restore-drills) starts with an empty one, and a [move](retarget.md) still copies it |

```yaml
storage:
  files:
    dir: data
    snapshot: stopped   # live, stopped or none
```

Changing it moves nothing: the folder keeps its volume and its files. SQLite's own folder
(`storage.sqlite`) has no such choice, as SQLite copies its databases safely while the app runs.

`stopped` is for an app that [brings its own database](companions.md#an-app-that-brings-its-own-database).
The app, its workers and its cron stop first, then the companions that use the folder, each after
those that depend on it. They start in the opposite order. All of this holds for every snapshot:
by hand, before a release and on the schedule.

If `opscrew/declared.yaml` sets `snapshot`, change it there: `opscrew design` takes that value over the
one in `opscrew/plan.yaml`.

- **You approve it.** A snapshot by hand asks as a maintenance window. `opscrew snapshot schedule
  on` and `opscrew design` say it, and the pull request that puts the snapshots on the server says
  when the app will stop.
- **They always start again,** also when the copy fails or the snapshot is cut off. When the server
  itself restarts during the copy, Docker starts them. When the snapshot is killed, the next one
  starts them first: only the companions while the app is closed for
  [maintenance](maintenance.md), and nothing in an app you stopped. The app of locked
  [encrypted data](encryption-at-rest.md) starts with `npx opscrew unlock`.
- **Only when it fits.** OpsCrew first compares the folder's size with the free space. When less than
  1 GiB or 10% of the disk would stay free beside a copy of that size, it stops nothing and takes no
  snapshot.
- **What doesn't stop cleanly** within 120 seconds is not copied: when Docker has to kill the app,
  one of its workers or a companion that can write to the folder, the snapshot fails and names it,
  and everything starts again. One that only reads the folder doesn't matter here.
  **On your own Docker Swarm OpsCrew can't tell:** Swarm kills such a container when its stop time is
  over ([how long each gets](docker-swarm.md#backups)) and keeps no reliable record of it, so the copy
  counts as good. It is then like one taken after a power cut, which most databases recover from at
  their next start. A [drill](#restore-drills) shows whether one of OpsCrew's own databases restores;
  try a copy of the app's own database yourself.
- `--skip vol_<name>` (hyphens as underscores), or `--skip files` for the kept folder, leaves the
  folder out of one snapshot, and stops nothing for it.
- **On [your own Docker Swarm](docker-swarm.md#backups)** the same services stop, scaled to 0 and
  back. A deploy takes no snapshot there. SQLite's folder, and the kept folder without a `snapshot`,
  stop the app too; `snapshot: live` copies the kept folder while the app runs. Everything stops
  once, together, for all the copies that need it. When the server restarts or the connection is
  lost during the copy, the next snapshot starts them, not Docker.
- **Not in your [Portainer](portainer-target.md):** OpsCrew can't stop containers for a scheduled
  copy there, with or without a Swarm, so the plan refuses `stopped`. Use one of OpsCrew's own
  databases, or:
  - without a Swarm, `live` for a copy that may not open again, or `none` and a backup of your own;
  - on a Docker Swarm in Portainer, `none` and a backup of your own. No snapshot there holds a folder,
    whatever `snapshot` says, and `storage.files` without a `snapshot` also keeps scheduled snapshots
    of your databases off.
- **Each environment has its own choice,** also one that runs another's image. `opscrew design` takes
  the first of these that names one:
  1. `opscrew/declared.yaml`, which counts for every environment;
  2. the environment's own `plan.yaml`;
  3. the plan it follows: prod's when both build from the same branch, or the plan of the environment
     it is promoted from. `stopped` is left out in a Portainer, and design warns.

  A choice taken from the plan it follows is written into the environment's own `plan.yaml` and
  stays there: a later change in the other plan doesn't follow. Remove it there to take the new one.

  So for different choices, leave `snapshot` out of `declared.yaml` and set it in each environment's
  `plan.yaml`.
- **On a [hosting account](hosting-accounts.md#snapshots)** the kept folder is always copied while
  the app runs, so the plan refuses the other two.

## Listing and deleting

```bash
npx opscrew snapshot list
npx opscrew snapshot list --json
```

```text
20261106T190000Z: by hand, 2026-11-06 19:00 UTC, version sha256:ab12cd34ef56, 1.2 GB, db, queue and sqlite, on the app's server, copied off the server
```

Each snapshot is listed once, newest first, with its kind (`by hand`, `before a release`,
`scheduled`, `whole server`), its time, the version that ran, its size, the services it holds, the
ones left out, and where it is. `--json` gives the same. The list changes nothing.

The list also reads the [off-server copies](#an-encrypted-copy-off-the-server), in their bucket or
folder, and names the copies that only it still holds, for example after the server was replaced. Their records
are encrypted: add `--key-file <path>` with your age key to list what they hold.

```bash
npx opscrew snapshot delete 20261106T190000Z
```

`delete` removes the snapshot for good: where it is, its copy off the server, and a
whole-server snapshot at its provider. You type its id to approve it (in a script, see
[In a script](#in-a-script)).

On [your own Docker Swarm](docker-swarm.md#backups) neither works yet: OpsCrew refuses both and names
the folder on the data node that holds the snapshots.

## On AWS, Azure and Google Cloud

The cloud runs the app's database there and keeps its backups, so these commands work on those. Each
approval names the account, subscription or project.

| Command | What it does there |
|---|---|
| `snapshot`, `snapshot list` | Takes a backup, or lists them: yours and the cloud's own daily ones |
| `restore <id>` | [Puts one back](#a-restore-on-aws-azure-or-google-cloud) in the app's own database |
| `restore --drill` | [Proves that one restores](#a-drill-on-aws-azure-or-google-cloud) in a throwaway database server |
| `snapshot delete <id>` | Deletes one you took, after you type its id. The daily ones stay: OpsCrew says until when the cloud keeps them, or that it couldn't read that. Azure can't delete a single backup of a MySQL database, so there yours stay as long, too |
| `snapshot schedule on --keep <days>` | Sets how many days the cloud keeps its daily backups, in the plan; `npx opscrew provision` then sets it. Without `--keep` it says how many days the plan has |

The days `--keep` takes: 1 to 35 for RDS, Aurora Serverless v2, and Azure's MySQL, 7 to 35 for
Azure's PostgreSQL, 1 to 365 for Cloud SQL and MongoDB Atlas on AWS (`mongodb-atlas-aws`), and 1 to
1000 for AWS EC2 + EBS container databases (`ec2-ebs-postgres`, `ec2-ebs-mysql`,
`ec2-ebs-mariadb`, `ec2-ebs-mongodb`, scheduled by Amazon DLM). On managed
RDS/Aurora/Atlas/Azure/Cloud SQL, the daily backups can't be turned off or taken more or less often.

### Aurora Serverless v2 clusters on AWS (`aurora-*-serverless-v2`)

For an AWS app using `aurora-postgres-serverless-v2` or `aurora-mysql-serverless-v2`:

- **Cluster snapshots & PITR:** `opscrew snapshot`, `snapshot list`, and `snapshot delete` use
  Aurora **cluster** snapshot APIs (`CreateDBClusterSnapshot`, `DescribeDBClusterSnapshots`,
  `DeleteDBClusterSnapshot`). Automated backups stay on (`1–35` days), enabling both snapshot
  restore (`opscrew restore <snapshot-id>`) and point-in-time restore
  (`opscrew restore 2026-12-25T10:00:00Z` via `RestoreDBClusterToPointInTime`).
- **Two-step restore and drill:** Aurora cluster restore only recreates the storage volume
  — it is not connectable until a compute instance exists. For both `opscrew restore` and
  `opscrew restore --drill`, OpsCrew executes the full two-step sequence:
  1. `RestoreDBClusterFromSnapshot` (or `RestoreDBClusterToPointInTime`) into a private throwaway
     cluster with the isolated data-copy security group, `0.5–2 ACU` scaling, and
     `DeletionProtection=false`, waiting until `available`.
  2. `CreateDBInstance` (`db.serverless`, `PubliclyAccessible=false`), waiting until `available`.
  3. Run the in-VPC data task (`check` for drills, or `copy` into the live cluster without replacing
     the live writer endpoint or Terraform state).
  4. **Ordered teardown:** `DeleteDBInstance` on every cluster member **first** (waiting until gone)
     before `DeleteDBCluster(SkipFinalSnapshot=true)` **second** — on both success and failure,
     leaving zero leaked throwaway instances or clusters. `opscrew destroy` refuses while any
     throwaway Aurora cluster remains.

### EC2 + EBS container databases on AWS (`ec2-ebs-*`)

For an AWS app using `ec2-ebs-postgres`, `ec2-ebs-mysql`, `ec2-ebs-mariadb`, or `ec2-ebs-mongodb`:

- **Snapshots:** Amazon Data Lifecycle Manager schedules daily EBS snapshots of the dedicated
  encrypted data disk (holding both data files and write-ahead/redo logs on one disk so snapshots
  recover cleanly after a sudden stop; `$0.05/GB-mo` incremental). `opscrew snapshot`, `snapshot list`,
  and `snapshot delete` manage on-demand EC2 EBS snapshots scoped to this app and environment. Amazon
  DLM deletes only the snapshots it took itself, so yours have no end date: they stay, and are charged
  for, until you delete them. For the daily ones OpsCrew reads the schedule in AWS
  ([permissions](aws.md#2-authenticate-to-aws)).
- **Restore (`opscrew restore <id>`) and drill (`opscrew restore --drill`):** run directly on the
  database machine (never launching a public throwaway instance). OpsCrew checks free memory on the
  machine first and refuses before any change if free memory is unreadable or too low. It takes a
  safety snapshot (for restore), creates and attaches a temporary encrypted `gp3` volume from `<id>`
  mounted strictly by its EBS volume ID (never by UUID), starts a second container of the exact same
  pinned image with no network access and a memory limit, counts every table's rows or restores into
  the live container without changing the live machine, private IP, or Terraform state, and removes
  the container and volume on every outcome.
- **How the restore reaches the app:** with PostgreSQL the data is loaded beside the app's own while
  the disk has room for both, and the app is away for seconds; its tables stay owned by `app_owner`.
  Without that room, and always with MySQL, MariaDB and MongoDB, OpsCrew first locks the app out of
  its database, then empties it, loads the copy, compares every table's rows, and only then lets the
  app in again. MySQL's and MariaDB's routines, triggers and events come back too.
- **A load that fails** in the database's place leaves the app out rather than on half of its data,
  and OpsCrew says so: run the same command again and it goes on. The way back is the safety
  snapshot it names. `opscrew destroy` refuses while any copy volume or container remains.

### MongoDB Atlas clusters on AWS (`mongodb-atlas-aws`)

For an AWS app using `mongodb-atlas-aws` (Dedicated `M10+`):

- **Cloud Backup snapshots & Continuous PITR:** `opscrew snapshot`, `snapshot list`, and
  `snapshot delete` manage Atlas Cloud Backup snapshots out-of-band through the Atlas Admin API v2
  (`backup_enabled = true`, `pit_enabled = true`). Both snapshot restore (`opscrew restore <id>`)
  and point-in-time restore (`opscrew restore 2026-12-25T10:00:00Z`) are supported.
- **How long they stay:** Atlas deletes every snapshot by itself at some time. The daily ones stay for
  the days `--keep` sets, and one you take with `opscrew snapshot` for a year: the command, its
  approval and `snapshot list` say the day. You can go back to any time of the last 7 days, or of the
  last `--keep` days when that is fewer. Setting `--keep` replaces the schedule that Atlas starts a
  cluster with, and with it Atlas's own weekly, monthly and yearly backups.
- **Restore and drill via an isolated throwaway cluster:** OpsCrew launches a cluster of the
  smallest tier that holds your cluster's disk (`M10`, `~$0.08/hr`, up to 128 GB; a larger disk needs a
  larger tier, and the approval names the tier and its price before anything is created) inside the
  same Atlas project with **zero public IP access list entries** (reachable only over the project's
  private VPC Peering or PrivateLink), restores the selected snapshot or PITR timestamp into it,
  runs the in-VPC MongoDB 8.0 data task (`check` for drills, or `copy` into the live cluster via
  `mongodump`/`mongorestore` without replacing the live cluster or Terraform state), and deletes the
  throwaway cluster on every outcome (success or failure). What a killed run leaves is found and
  deleted by the next one, by `opscrew restore --drill --remove` or by `opscrew restore --undo`, and
  `opscrew destroy` refuses while any of it remains.
- **A temporary login does the work:** users of Atlas belong to the project and not to one cluster, so
  OpsCrew never sets a password on your app's login for a copy. It makes a login of its own, which the
  approval names. For a drill it opens the throwaway cluster alone; for a restore that one and your
  app's cluster. OpsCrew deletes it when the run ends, and Atlas does so by itself after 24 hours if
  OpsCrew couldn't; the next drill also deletes one that a drill left, and the next restore one that a
  restore left. Your app's own login, or its IAM role, stays as it is.
- **With `database.iamAuth` a restore asks twice:** your app has no password that OpsCrew could look at
  the database with, so the temporary login is approved first, and then the restore. A script needs three
  runs, since what the restore's approval says depends on that look: the first stops and names the
  login's hash, the second, with `--approve` and that hash, stops and names the restore's hash, and
  the third gets both hashes and restores.
- **Stop the app before a restore:** OpsCrew can't close an Atlas database to the app while it is
  emptied and filled again, and the approval says so. Run `npx opscrew stop` before you approve, and
  `npx opscrew start` once the restore has ended.
- **Time series collections:** the app's own Atlas user can't read one whole, so OpsCrew refuses a
  drill or restore of a database that has one, before any change. Restore its snapshot in the Atlas
  console instead.

**On Azure, `--keep` counts for the snapshots you took by hand too:** Azure keeps both kinds equally
long. A lower number deletes the older ones of both once `npx opscrew provision` has set it. MongoDB
Atlas deletes yours after [a year](#mongodb-atlas-clusters-on-aws-mongodb-atlas-aws). Elsewhere on AWS
and on Google Cloud yours stay until you delete them.

Not there: an [encrypted copy elsewhere](#an-encrypted-copy-off-the-server), a drill on a schedule,
and a snapshot of a whole server's disk (`--server`). OpsCrew refuses each and says so.

### A restore on AWS, Azure or Google Cloud

```bash
npx opscrew restore <id>
```

The cloud restores the snapshot into a throwaway database server, OpsCrew's data task copies the data
from it into the app's own database, and OpsCrew deletes that server. **The app's database server
stays, with its address, its login and its settings,** so your infrastructure files still match.

- **What is lost:** everything written to the database after the snapshot, up to the moment the app has
  the old data. The approval says it with the snapshot's time, and you type the app's name.
- **The way back:** before anything changes, the cloud takes a snapshot of the database as it is, and
  OpsCrew waits for it and names it. `npx opscrew restore <that id>` brings that data back. The
  approval says how long it is kept and what it costs. Azure's smallest servers (burstable, `B_…`)
  take none by hand: there the way back is a point in time, such as
  `npx opscrew restore 2026-12-25T10:00:00Z`. What the app writes between that snapshot and the moment it
  gets the old data isn't in it.
- **Those snapshots stay.** On AWS and Google Cloud each costs money until you delete it with
  `npx opscrew snapshot delete <id>`; Azure deletes them as its daily ones, and MongoDB Atlas after a
  year. The next restore names the ones that are still there.
- **How long the app is away:** with PostgreSQL seconds, as long as the disk has room for both
  databases: the data is loaded beside the app's own, then both change their names. **With MySQL, or
  without that room, the app is away for as long as the load takes,** since its own database is
  emptied first. The approval says which it is, and how long the last load took once there was one.
- **The disk's size comes from the cloud.** When the cloud doesn't say it, or the disk is too small even
  for the snapshot alone, OpsCrew stops before any change.
- **Workers and scheduled jobs aren't stopped,** unlike in a restore on a server. The database closes to
  them as it does to the app, so none of them writes while the data changes. What they wrote since the
  snapshot is lost too, but not what they did elsewhere, such as a mail they sent. A worker that ends
  without its database is started again, and a scheduled job that runs at that moment can fail
  and runs again at its next time. A drill starts none of them.
- **When the app no longer answers** within two minutes after a load beside its own data, and did
  before, OpsCrew puts its own data back by itself, and **what was written to the database in those minutes
  is lost.** After a load in its place it says so and names the way back. On a computer that can't tell
  whether the app answered before, it keeps both and names the two commands that end it. Ctrl-C while it waits for the
  answer deletes nothing of what the app had. The snapshot's tables may be older than the version that runs: a deploy runs that
  version's migrations again.
- **What runs by itself in the database runs in the throwaway server for real,** for as long as that exists: MySQL's
  events, jobs of `pg_cron`, triggers and subscriptions. A job there that sends mail, calls an address or
  writes to another server does so a second time. If that would do harm, turn the job off in the app's
  database, take a new snapshot, turn it on again, and use that snapshot.
- **PostgreSQL with a subscription or a logical replication slot:** the restore stops before it makes
  anything. Drop the subscription in the app's database first (`DROP SUBSCRIPTION`), which also deletes
  its slot on the server it reads from. That matters: the snapshot has the subscription too, and its
  copy could take the changes meant for the app's database from that slot, which are then lost to it.
  Look there that the slot is gone (`SELECT slot_name FROM pg_replication_slots`), restore, then set the
  replication up again.
- **The copy serves one restore** and is never used for another, nor for a drill. The same restore, run
  again after a stop, makes a new one, unless the app has no database until it is done: then it goes on
  with the one there, and the approval says so.
- **One restore at a time.** While another restore, undo or dump of the same database is at work, also
  from another computer, this one stops and asks you to wait.
- **When something never stops writing to a MySQL copy,** such as an event that runs without an end,
  OpsCrew can't count its rows and stops, and the app keeps its data. Stop that event in the app's
  database and take a new snapshot, or choose another.
- **The throwaway server costs money** until the restore has ended, as [in a drill](#a-drill-on-aws-azure-or-google-cloud).
  Your sign-in has to last as long, too.

**It can be cut off anywhere:** Ctrl-C, a closed terminal, a computer that stops, a sign-in that ends.
OpsCrew says whether the app reaches its database, as far as it can still tell. Then, from any computer
with the app's state and the database's password (`npx opscrew secrets restore` brings that):

| Command | What it does |
|---|---|
| `npx opscrew restore <id>` with the same id | Asks the database how far the restore came, and goes on from there. If the restore had ended, it only deletes what is left of it |
| `npx opscrew restore --undo` | Puts back what the app had, where the database still has it, and deletes the throwaway server |

Without the data the app had, as after MySQL's database was emptied, `--undo` changes nothing and says
how to go on. Ctrl-C before the load ends the restore cleanly: the server goes, and the app keeps its
data. A load that has begun goes on at the cloud by itself.

**When the data was loaded and the app went on with its own,** the same command doesn't load it again. It
takes a new snapshot first, puts the loaded data in the place of the app's, and its approval says how old
that data is. Where the first run had already closed the app's database, it lets the app in again before
that snapshot.

**Until the restore has ended,** `rotate database`, `provision`, `retarget`, `snapshot`, `snapshot delete`
and `destroy` stop before any change, and another snapshot isn't put back over one the app already has.
They ask the database itself, so a restore that another computer ended doesn't hold them up, and they say
what each of the two commands above would do then. A restore doesn't start while a deploy runs, and OpsCrew looks again
right before the load, but it can't keep one from starting: don't deploy until it has ended.

**When the database refuses this computer's password,** bring the right one with
`npx opscrew secrets restore`. If it is nowhere any more:

- **PostgreSQL:** `npx opscrew rotate database` gives the database a new password, also while a restore
  hasn't ended. The restore then goes on with that one.
- **MySQL:** a restore that was cut may have locked the app's user out, and only the password it had then
  lets the app in again, so `rotate database` refuses. OpsCrew names the throwaway server to delete in the
  cloud's console, which ends its costs, and this computer's record of the restore, if there is one. After
  that, `rotate database` gives the database a new password. If the app still can't use its database,
  restore the snapshot the restore took first into a new server in the console, and give the app its
  address.

**The app's files.** A snapshot there holds the database alone. The app's
[object storage](object-storage.md) keeps old versions of its files, so they go back to a moment:

| Command | What goes back |
|---|---|
| `npx opscrew restore <id>` | The database. The files stay as they are, and the old data may name files that are gone |
| `npx opscrew restore <id> --files` | The database, then the files to the snapshot's time |
| `npx opscrew restore <id> --only files` | The files alone. Instead of an id it takes a moment, such as `2026-12-25T10:00:00Z` |

- **Two approvals:** with `--files` the database and the files are approved one after the other, and
  nothing changes before both are. The files' approval counts those that change, come back and are
  removed. In a script, each has its hash: run the command once for each, and add the `--approve <hash>`
  it shows.
- **The database goes first.** When its restore fails, the files stay as they are. When files fail or the
  run is cut after it, the database's restore has ended: OpsCrew says so, and
  `npx opscrew restore <id> --only files` does what is left. On the same computer the command with
  `--files` does that too, without loading the database again.
- **What the app writes meanwhile stays:** a file written after OpsCrew counted, while the database was
  loaded, isn't changed.
- **To undo the files,** put them back to the moment the run names:
  `npx opscrew restore <that moment> --only files`. `--undo` is for a database's restore that was cut.
- **How far back:** as long as the cloud keeps old versions, and only since `npx opscrew provision` turned
  that on. See the guide of [AWS](aws.md#old-versions-of-the-apps-files),
  [Azure](azure.md#old-versions-of-the-apps-files) or [Google Cloud](gcp.md#old-versions-of-the-apps-files).

`--from`, `--allow-other-version` and `--server` don't apply there. It needs the data task, as
[a drill](#a-drill-on-aws-azure-or-google-cloud) does.

## Restoring

For a replacement server whose plan names a migrated PostgreSQL generation, stage the
reviewed Compose file and service environment with the app offline. Start with
`npx opscrew restore <id> --only db --plan-only`.
The plan identifies the replacement machine, the Compose file and the selected archive by
checksum. When restoring an off-server copy, approve its transfer first so OpsCrew can verify
the archive on the replacement machine.

For a private generation, OpsCrew places a marker at the original database path to keep
an older deployment from initializing an empty database. If the deploy login owns the
original parent, the restore approval covers installing the marker. A missing parent is
created privately only under a data directory owned by the deploy login. If an administrator
owns the parent, review the separate host plan for the marker and its private working
directory, then inspect and approve the backup restore. Keep the app offline until the
restore has verified the database and installed its generation. The normal deploy starts it.

```bash
npx opscrew restore 20261106T190000Z
npx opscrew restore 20261106T190000Z --only db
```

A restore puts the snapshot's data back exactly as it was and keeps the version that runs. While
it runs, the app's requests wait and the app stops until its data is back:

1. OpsCrew reads the snapshot and checks it, before any change (see below). While a credential
   rotation, a move or a database promotion holds the app, it refuses and names the command that
   ends that first.
2. It asks you to approve the restore, like a [destroy](environments.md#removing-an-environment):
   it says what is lost, everything written since the snapshot, and you type the app's name
   (`shop-staging` for staging, `shop` for prod).
3. It holds the app's requests and stops the app.
4. It copies the data as it is now, as a new snapshot, then puts back each service in the
   snapshot.
5. It starts the app and lets the held requests through.

When it is done, it names the snapshot it took just before, so `opscrew restore` can put that back
too. `--only <service>` puts back only that service, and `--only files` only the kept folder. In a script, see [In a script](#in-a-script).

### The version rule

Data is restored under the version it was taken with:

- **A snapshot of another version** is refused before any change, because its data may not fit
  the version that runs now. The message names
  `opscrew rollback --to <that version> --database snapshot`, which goes back to that version with
  its data (see [Rolling back a release](rollback.md#the-database)).
- **`--allow-other-version`** puts back the data alone and keeps the version that runs. It also
  restores a snapshot that records no version (one taken before the first deploy).
- **On your own Docker Swarm** there is no `opscrew rollback`. To go back to that version with its
  data, put its code live first: undo the later commits on the deploy branch, push, and run
  `npx opscrew provision` once the image is built. Then restore with `--allow-other-version`, because
  the new build has an image of its own.
- **A service that stops for its copy** (Meilisearch, for example) must run the same image as when
  it was copied: its files may not open in another version. Otherwise it is refused; restore the
  others one at a time with `--only`.
- **On your computer,** each local build gets a new image, even from the same code, so a restore
  there often needs `--allow-other-version`. The message says so.

### When a restore fails

- **The put-back works:** OpsCrew puts back the copy it took just before the restore, starts the
  app on it, and says nothing changed.
- **On several servers:** when one fails, OpsCrew also puts back what it had restored on the
  others, under the same approval.
- **The put-back fails too,** or a server stops answering: the data may be partly changed, so the
  app stays stopped and no version runs on data that doesn't match. The message names each
  server's copy from just before (`opscrew restore <id>`). Once the cause is fixed, restore it:
  that starts the app again.
  - **OpsCrew keeps the list of services left like that** on the app's server. The app starts once
    each of them is back, from the named copy or from a snapshot older than the failed restore. A
    copy taken since then may hold partly changed data, so it doesn't count.
  - **Another restore in between** (one that fails, or `--only <another service>`) leaves the app
    stopped. It says which services still have to go back, and with which command.
  - **After a restore by an older OpsCrew version** the list is missing. Restore a snapshot of
    everything from before that restore, or, if you know the data is whole, run
    `sh snapshot.sh resume` as the deploy user in the app's folder on its server.
- **In your Portainer** the same rules hold: OpsCrew keeps the list in the app's snapshots volume,
  with the containers it stopped itself. A later restore that succeeds starts those, and a later
  snapshot starts a service it copies that an earlier one left stopped. What you stopped yourself
  stays stopped, and OpsCrew says so: `opscrew restart` starts everything in the app's stack again.
  (`opscrew start` doesn't: the stack itself still counts as running.)
  - **While a service is on the list, no version starts.** A file in the snapshots volume tells the
    stack's `snapshot` step, which runs before every release, to stop: a deploy, `opscrew provision`
    or a deploy started by `opscrew values set --redeploy` then fails before the app, its workers
    and cron start, and
    that step's log in Portainer says why and names `opscrew status`, which changes nothing and
    names the restore. The file goes in the same step that clears the list.
  - **`opscrew restart`, `opscrew rollback`, `opscrew rotate`** and deleting the copy a service goes
    back from are refused meanwhile, each naming the restore.
  - **`opscrew start` of a stopped stack** starts its databases without the app, since a restore
    needs them. Portainer reports that start as failed; run the restore it names next, which also
    starts the app when it is the version that ran last. Portainer shows the error until the next
    deploy or `opscrew restart`.
  - **Without that step** (`deploy.snapshots` off, or a stack OpsCrew deployed before it had the
    step) nothing stops a deploy, or a start in Portainer, from running the app on that data, and
    the messages say so. `opscrew start` is then refused, so put the data back before you run
    `opscrew stop`: Portainer removes the databases' containers with the app's.
  - **A service that can't read its partly changed files** is left out of the copy a restore takes
    first, so the restore still works. Its good copy is the one the list names.
  - **Snapshots taken meanwhile** hold partly changed data. One by hand says so; the scheduled ones
    run inside the stack and can't.
  - **Starting the app's container in Portainer ends the list:** OpsCrew then takes the data as you
    left it. Run `opscrew restart` next, which writes that down and removes the file; `opscrew stop`
    and `opscrew provision` do too. A deploy before that still stops, and it replaces the container
    that showed OpsCrew that the app ran, so the services count as partly changed again.
  - **To keep what the app wrote since** when they do, don't run the restore, which replaces it (its
    approval says so). Start the app's container in Portainer, then run `opscrew restart`. When a
    service on the list is still stopped by OpsCrew, start its container too: the messages name it.
  - **A copy whose file is missing or empty** is never put back: OpsCrew stops before it empties or
    drops anything, here and on a server.
  - **An empty SQLite volume** is noted as empty in a snapshot by hand and in the copy a restore
    takes first, so putting it back empties the volume again. While that service is on the list, it
    is left out of the copy instead, with a warning, since the failed restore may have emptied it.

## What a release snapshot gives you

When a deploy runs on a server with `deploy.snapshots: true`, OpsCrew takes a snapshot before the
new release starts. If a `pgvector` PostgreSQL service on the app server is changing images (for
example `0.8.7-pg17-trixie` to `1.0.0-pg17-trixie`), OpsCrew takes that snapshot **before**
recreating the database container (failing closed if the snapshot fails), then runs
`ALTER EXTENSION "vector" UPDATE;` after the new container is healthy. Rolling back across a
`pgvector` major upgrade requires restoring that pre-upgrade snapshot
(`opscrew rollback --to <the previous version> --database snapshot`, see
[Rolling back a release](rollback.md#the-database)), because PostgreSQL cannot load a `1.0.0`
extension catalog on `0.8.7` binaries. On Portainer or split-server database hosts, take a manual snapshot with
`opscrew snapshot` before changing the `pgvector` image pin.

## Restore drills

```bash
npx opscrew restore --drill                          # the latest snapshot
npx opscrew restore --drill 20261106T190000Z --only db
npx opscrew restore --drill --keep                   # keep the copy to look at
npx opscrew restore --drill --remove                 # then remove it
npx opscrew snapshot drill schedule on               # a drill every week, from the next provision
```

A drill proves that a snapshot restores, without touching the app's data: it restores the
snapshot into a throwaway copy where the snapshot is, checks the copy, and removes it. The
snapshot is read in place, read-only. A drill never runs on the [preview server](previews.md),
where anyone who can push a branch runs code.

### What a drill proves

| Where the app runs | The copy | What is checked |
|---|---|---|
| A server OpsCrew created, [your own](own-server.md) (at [home](home-hosting.md) too), or [your computer](localhost.md) | A Compose project `<app>-drill` in `.drill/<id>/` of the app's folder | The app starts on the restored data and passes its own health check within 5 minutes (with no health check, it still runs after 60 seconds); then each PostgreSQL, MySQL, MariaDB and MongoDB service answers and holds at least one table or collection |
| A [storage server](object-storage.md) | A Compose project `<app>-storage-drill` in `<root>/.drill/<id>/` on the storage volume | For `sftp-links`, checks the archive's SHA-256, extracts it, verifies file count and size, and serves the first restored file through a throwaway signed link over an internal network; for `s3`, starts a throwaway Garage on an internal network and checks `garage bucket info` against the recorded object count and size |
| [Your Portainer](portainer-target.md#restore-drills) | A second stack, `opscrew-<app>-drill` | The same, the app's health read through Portainer's Docker proxy |
| A [hosting account](hosting-accounts.md#restore-drills) with a panel | The account's drill database | The dump loads and holds as many tables as it makes; the app isn't started |
| [AWS](aws.md), [Azure](azure.md), [Google Cloud](gcp.md) | A throwaway database server | Every table of every database can be read; the app isn't started ([more](#a-drill-on-aws-azure-or-google-cloud)) |
| An [SFTP host](sftp.md), [Cloudflare's hosting](cloudflare-hosting.md), [GitHub Pages](github-pages.md) | None: they keep no snapshots, so there is nothing to drill | |

A cache (Valkey, Redis, Dragonfly) may be empty, so its tables aren't counted. Because the proofs
differ, the drill's report and `opscrew status` say which one ran: "healthy" where the app
started on the copy, "the dump loaded with 42 tables" on a hosting account.

`--only <service>` drills one service. On a [split plan](split-placement.md), a plain drill runs
on the app's server with the parts there; other data servers aren't drilled, while a
[storage server](#a-storage-server)'s part is drilled on the storage server itself with
`npx opscrew restore --drill --only <part>`.

### A drill on AWS, Azure or Google Cloud

The cloud restores the backup into a new database server, OpsCrew's data task reads every table in
it, and OpsCrew deletes the server. **This proves that the snapshot restores and that every table can
be read. The app isn't started.** The app's own database isn't touched.

- **It costs money while it runs.** The server is as large as the app's own, without a standby. The
  approval shows its price an hour, where OpsCrew knows it. AWS counts by the second and at least ten
  minutes, Google Cloud by the second, and Azure each started hour as a whole one. A drill often takes
  15 to 60 minutes, and longer with much data.
- **You approve it** by typing `<app>-drill`. The approval names the snapshot, the account, the
  server and its price.
- **The copy isn't on the internet.** It has no public address, and a new password that is kept
  nowhere. On AWS only OpsCrew's data task can reach it. On Azure and Google Cloud it sits in the app's
  own private network, so what runs there can reach it, and the snapshot's own database logins open it.
- **What runs by itself in the database runs in the copy for real,** for as long as that exists: MySQL's
  events, jobs of `pg_cron`, triggers and subscriptions. A job there that sends mail, calls an address or
  writes to another server does so a second time. If that would do harm, turn the job off in the app's
  database, take a new snapshot, turn it on again, and use that snapshot.
- **PostgreSQL with a subscription:** the snapshot has it too. While it is enabled, the copy can take the
  changes meant for the app's database from their slot on the other server, and the app's database never
  gets them. Before you drill, run `ALTER SUBSCRIPTION <name> DISABLE` in the app's database, take a
  snapshot, run `ALTER SUBSCRIPTION <name> ENABLE`, and drill that snapshot. Don't drill one from while
  the subscription was enabled.
- **It is always deleted,** also after an error and after Ctrl-C, and OpsCrew checks that it is gone.
  When it can't, it names the server and the command: `npx opscrew restore --drill --remove`. The next
  drill deletes it first, too. OpsCrew deletes only a server that has its own marks for this app. When
  the cloud made one without them, OpsCrew names it, and you delete it in the cloud's console.
- **The drill runs from your computer.** If the computer stops, or you close the terminal or the AI app
  the drill runs in, it ends halfway: the server stays and costs money until you run that command.
- **Your sign-in has to last until the server is deleted.** Google Cloud's access token lasts an hour:
  OpsCrew shows when yours ends, and starts no drill with less than 45 minutes left. On AWS that
  counts for a temporary sign-in (SSO or a role, with `AWS_SESSION_TOKEN`), and on Azure for an
  `AZURE_ACCESS_TOKEN`. If it ends earlier, sign in again and run `npx opscrew restore --drill --remove`.
- **Azure can bring a deleted server back for five days,** the copy too, with production's data in it.
  Only someone with rights in your subscription can do that.
- **When something can't be read,** the drill says what, and doesn't call the snapshot bad: a view in the
  app's own database that no longer works does it too, and an app that has no tables yet has nothing to
  read. A snapshot taken while a restore of the database was running has only part of the data, and the
  drill tells you to choose another one.
- **`npx opscrew destroy` stops first** while a drill's server is still there, and names the command that
  removes it.

It needs the data task, which `npx opscrew provision` adds. On Azure App Service and VM + Compose you
turn that on yourself, for about $22 a month: `npx opscrew design --set
network.dataSubnetCidr=10.42.14.0/27`, then `npx opscrew provision`. `--only`, `--keep` and
`--allow-other-version` don't apply there.

The next sections are about drills on servers, your computer and Portainer.

### Cut off from the outside

The copy holds production's data, so it can reach nothing and nothing can reach it:

- **No internet.** Its network is internal. The machine checks that before any data goes in, and
  removes the copy at once when it isn't so. Mail, payments, webhooks and other APIs can't be
  called, whatever the app's settings say.
- **No route in:** no published port, no hostname, no DNS record, no site in the reverse proxy.
- **Not your production `.env`.** The copy gets new passwords for its own services, the app's
  plain settings, and the values of `.env.preview` when it exists (the
  [preview values](previews.md#the-preview-values-test-keys-only)). If the app needs some value to
  start, add it to `.env.preview` with a test value. Only the names of those values are shown.
- **Only the app, its [companions](companions.md) and the snapshot's services start:** no workers, no cron, no scheduler, so a
  restored queue's jobs aren't run.

A service that stops for its copy (Kafka, RabbitMQ and the like) is restored from a copy of its
files, which keeps production's logins: the copy's app can't sign in to it, and the drill says so.

**Companions** start once the data is back and before the app, each after those it depends on and
healthy before the next, on the restored folders alone. A folder with `snapshot: none` starts empty.
They get no published port and only the copy's settings. A companion that is a database opens the
restored files, which keep production's logins, so put what the app needs to sign in to it in
`.env.preview`. When a companion doesn't get healthy, the app isn't started, and the drill fails
and names the companion.

### The version

The copy runs the version the snapshot recorded: that image, pulled with the machine's own login
when it isn't there. When it's gone, the drill says so; `--allow-other-version` starts the image
the app runs today on the restored data instead. On your computer each local build gets a new
image, so a drill there often needs it.

### Getting a few rows back

When someone deleted a customer or a few rows, don't restore the snapshot: that takes the whole
database back and loses everything written since. Keep a drill's copy and read the rows from it, while
the app runs on:

```bash
npx opscrew restore --drill 20261106T190000Z --only db --keep
```

The copy is the Compose project `<app>-drill` (`<app>-<env>-drill` outside prod). On the server (the
`ssh` line is in `opscrew/RUNBOOK.md`), or on your computer for an app that runs there, open its
database from the app's folder:

| Service | Command |
|---|---|
| PostgreSQL | `docker compose -p shop-drill exec db psql -U app -d app` |
| MySQL | `docker compose -p shop-drill exec db sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" app'` |
| MariaDB | `docker compose -p shop-drill exec db sh -c 'mariadb -u root -p"$MARIADB_ROOT_PASSWORD" app'` |
| MongoDB | `docker compose -p shop-drill exec db sh -c 'mongosh -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin app'` |

Here `shop` is the app and `db` the service's name in the plan. Put the missing rows back through your
app, or with a script or a migration you reviewed. Then remove the copy, which holds production's data:

```bash
npx opscrew restore --drill --remove
```

This works where the app runs on a server or on your computer. In a Portainer, on a hosting account
and at AWS, Azure or Google Cloud a drill always removes its copy.

### Approving a drill

A drill removes the copy it made, so you approve it as a removal of its own: the approval names
the snapshot, the project, what it creates and removes, the memory the copy takes, its network and
its health check, and you type `<app>-drill` (`shop-staging-drill` for staging, `shop-drill` for
prod). It never starts, stops or changes production's containers, volumes or database. In a
script, see [In a script](#in-a-script).

### What a drill tells you

It ends one of three ways, and says which:

- **The snapshot did not restore:** the backup is bad. Take a new snapshot now.
- **It restored, but the app did not become healthy** with no internet and none of your production
  values: the backup itself is fine. Add the app's test values to `.env.preview`, or accept the
  result.
- **It restored and the app became healthy.**

A drill is **skipped**, changing nothing, while a deploy, a snapshot or a restore runs, when the
disk has less free space than the snapshot's size plus 10% of the disk (at least 1 GiB), and when
free memory is below the copy's memory limits added up (where the machine has no
`/proc/meminfo`, the memory check is left out). A skip is never a failure. A drill stops after 30 minutes and removes
its copy. When a copy can't be removed, that is its own line, with the command to run.
`--json` prints the report.

### On a schedule

```bash
npx opscrew snapshot drill schedule on                 # weekly
npx opscrew snapshot drill schedule on --every daily
npx opscrew snapshot drill schedule off
```

`drill schedule on` and `off` change only the plan (`snapshots.drills.schedule`); `npx opscrew
provision` then puts the schedule on the target, or takes it away. A drill runs weekly (the
default, on Thursdays) or daily, never more often, from 03:00 UTC: three hours after the
[scheduled snapshot](#the-schedule)'s slot. It proves the latest scheduled snapshot, so it needs
the snapshot schedule on; on a hosting account, which takes no snapshot on a schedule, the agent
drills the newest one you took.

| Where the app runs | What runs the drills |
|---|---|
| A server | One more line in the deploy user's crontab, `snapshot.sh drill scheduled`, beside the snapshot's, installed with the copy's files by the provision's host plan |
| A [storage server](object-storage.md) | One line in the storage server's deploy user's crontab, `snapshot.sh drill scheduled`, installed by provision's drills host plan; each run is logged to `<root>/.snapshots/drills.log` |
| Your Portainer | One small service per database in the app's stack, which proves each dump, not the app: see [Scheduled dump drills](portainer-target.md#scheduled-dump-drills) |
| A hosting account | OpsCrew's agent on the account: see [Restore drills](hosting-accounts.md#restore-drills) on the hosting page |
| Your computer | None: it isn't always on to run them |

Each scheduled drill removes what it made, so you approve the plan that installs or changes the
schedule by its hash with `<app>-drill` typed (in a script, `--confirm <app>-drill` beside its
`--approve`). On a server, the copy's values are the ones
`.env.preview` held at that provision: run `npx opscrew provision` again after you change it.

**Its bounds on a server,** which `snapshot.sh` keeps itself (a Portainer's and a hosting
account's are on their pages):

- only its own names: the project `<app>-drill`, the folder `.drill/`, its volumes and network,
  each built from the app's name and the word `drill`; never production's containers, volumes or
  database;
- only the latest snapshot: never an older one, never the copy off the server;
- no internet, no published port, and `.env` is never read;
- it removes what it made, and first what a stopped run left, saying so;
- it skips as a drill by hand does, also while a copy kept with `--keep` is still there and while
  no complete scheduled snapshot exists yet;
- 30 minutes at most, then it stops and removes the copy.

**What root can do.** The schedule is a standing approval: the plan you approved installs a program
that repeats one bounded change without asking again. Its bounds are kept on the machine, so
anything with root there can go past them, including the server's own
[runner](runners.md#the-servers-runner), which runs your repository's code in the docker group.

Each run leaves one line, with no value in it, in `.snapshots/drills.log` in the app's folder.
`drill schedule off` keeps drills by hand; `npx opscrew provision` then removes the crontab line,
the copy's files and any copy left.

### A storage server

A [storage server](object-storage.md) keeps its snapshots on its own volume under
`<root>/.snapshots` (for example `/srv/storage/.snapshots`), never on the root disk:

- **What it holds:** for `sftp-links`, the `storage-files` part (`storage-files.tar`, copied as root
  so owners and modes stay intact, with file count, total bytes and SHA-256 recorded and `links.keys`
  left out); for `s3`, the Garage part with `garage bucket info`'s object count and size recorded
  just before stop.
- **Before each release:** a storage server of kind `sftp-links` takes its part of the
  [release's snapshot](rollback.md#snapshots-before-each-release) too, and a rollback that restores
  the snapshot puts the files back. For `s3`, name the Garage service in `deploy.snapshotStop` for
  that.
- **Space:** taking a snapshot or running a drill needs free space on the storage volume of at least
  the folder's or archive's size plus 1 GiB, and 10% of the volume must stay free after a snapshot;
  with less free space, OpsCrew skips it and says how much is needed.
- **Off-site copy:** when [off-site snapshots](#an-encrypted-copy-off-the-server) are on, the
  storage part is encrypted and uploaded alongside the rest of the snapshot (counting toward your
  off-site bucket's size for the copies kept).
- **Drilling by hand:** run `npx opscrew restore --drill --only <part>` (naming the storage server
  for `sftp-links`, or the Garage service for `s3`). You approve the drill's hash with the typed
  name `<app>-storage-drill`. For `sftp-links`, OpsCrew verifies the archive's SHA-256, extracts it
  into `<root>/.drill/<id>/`, checks the count and size, and serves the first restored file over an
  internal network through a signed link using a throwaway secret that never leaves the server (an
  empty folder passes on the archive and says nothing was served). For `s3`, OpsCrew starts a
  throwaway Garage on an internal network and verifies `garage bucket info` matches the recorded
  object count and size.
- **On a schedule:** with `snapshots.drills.schedule` on, `npx opscrew provision` adds the drills
  host plan to the storage server, installing the deploy user's crontab line and recording each run
  in `<root>/.snapshots/drills.log`, which `opscrew status` and the scheduled check read. The same
  bounds apply (only `<app>-storage-drill` and `<root>/.drill/`, latest snapshot only, no internet,
  leftovers removed, skipped under the lock or short space/memory, 30-minute limit); root and the
  deploy user on the storage server can exceed those bounds.

## Whole-server snapshots

On a server OpsCrew created at one of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs), the provider can also
snapshot the whole disk:

```bash
npx opscrew snapshot --server                      # while the server runs
npx opscrew snapshot --server --stop               # shut it down for the snapshot, then start it
npx opscrew snapshot --server --server-name data   # one of the app's other servers
npx opscrew restore --server <id>                  # rebuild the server from it
```

- **Taken live by default.** OpsCrew first writes what the server holds in memory to its disk, so
  the data your app saved is in the snapshot; data being written at that very moment can still be
  incomplete. `--stop` shuts the server down first and starts it after; you approve that downtime
  first (`--allow-downtime` in a script).
- **Its price:** billed per GB a month at <!-- opscrew:generated per-gb-snapshot-clouds -->[Hetzner Cloud](hetzner.md), [DigitalOcean](digitalocean.md), [OVHcloud](ovhcloud.md), [Kamatera](kamatera.md), [Akamai Cloud (Linode)](linode.md), [Vultr](vultr.md), [Scaleway](scaleway.md), [UpCloud](upcloud.md) and [IONOS Cloud](ionos.md)<!-- /opscrew:generated -->,
  where the summary shows the provider's rate and the most the snapshot can cost a month, and after
  it is taken, its billed size and monthly price. Included in the server's price, up to the number
  of snapshots its plan allows, at <!-- opscrew:generated included-snapshot-clouds -->[Contabo](contabo.md), [netcup](netcup.md), [Proxmox VE](proxmox.md) and [OVHcloud VPS](ovhcloudvps.md)<!-- /opscrew:generated -->.
  It stays at the provider until you delete it (Kamatera hasn't confirmed this yet, see below); at
  <!-- opscrew:generated server-bound-snapshot-clouds -->[Contabo](contabo.md), [netcup](netcup.md), [Proxmox VE](proxmox.md) and [OVHcloud VPS](ovhcloudvps.md)<!-- /opscrew:generated --> it goes when
  the server does.
- **Volumes** attached to the server are not in it.
- **Restoring rebuilds the server in place** from the snapshot: its disk is replaced, so everything
  written since, the app's data, version and settings included, is lost for good. Its addresses
  and firewall stay. You type the server's name to approve it (in a script, see
  [In a script](#in-a-script)). It is refused while a move or a database promotion pauses the app's
  deploys, and while a rotation, a move or a promotion holds the app on that server or the app's
  own; a server that no longer answers is restored all the same, with a warning that OpsCrew
  couldn't look there.
  At Hetzner, OpsCrew lifts the server's delete and rebuild protection for the rebuild and sets it
  again right after, whether the rebuild succeeds or fails. Then it checks that the app answers,
  as `opscrew verify` does. The next `opscrew provision` doesn't replace the rebuilt server.
- **At Contabo,** snapshots are included in the server's price, up to the number its plan allows
  (1 on Cloud VPS 4, 2 or 3 on larger plans), snapshots taken by hand included. At the limit,
  OpsCrew refuses and says which one to delete. Restoring one that isn't the newest deletes the
  newer ones, and OpsCrew says so first. They go with the server when its term ends (see
  [Deploy to Contabo](contabo.md#snapshots)).
- **At OVHcloud,** snapshots are billed per GB a month and stay in your Public Cloud project after
  the server is gone, billed until you delete them in the control panel (see
  [Deploy to OVHcloud](ovhcloud.md#snapshots)).
- **At Kamatera,** snapshots are billed per GB a month, and OpsCrew reaches one only through its
  server: delete the ones you don't want before `opscrew destroy` terminates the server, since
  Kamatera doesn't say whether it keeps them after (see
  [Deploy to Kamatera](kamatera.md#snapshots)).
- **DigitalOcean's token** needs two more scopes, `snapshot:delete` and `droplet:admin`, only to
  delete or restore whole-server snapshots. Without them, OpsCrew says so.

Your own server, your Portainer and your computer refuse `--server`, and name the data snapshot
instead. While another app runs on the server, restoring the whole server is refused, and an app
on another app's server can't take or restore whole-server snapshots at all (see
[A second app on another app's server](shared-server.md)).

## The schedule

```bash
npx opscrew snapshot schedule on                    # weekly, the last 4 kept
npx opscrew snapshot schedule on --every daily --keep 7
npx opscrew snapshot schedule on --every 6h --stop kafka
npx opscrew snapshot schedule off
```

`schedule on` and `off` change only the plan (`snapshots.schedule`); `npx opscrew provision` then
puts the schedule on the server or in your Portainer, or takes it away.

- **`--every`:** `daily` at 00:00 UTC, `weekly` (the default) on Thursdays at 00:00 UTC, or
  `<n>h`, every n hours (1 to 168) on the hour, UTC. The slots count from the 1970 epoch, so they
  are the same on every server.
- **`--keep`:** how many scheduled snapshots stay, from 1 to 30 (default 4). Older ones are
  deleted after each new one.
- **`--stop <service>`:** the schedule leaves out the services that must stop for their copy,
  unless you name them; each named one stops alone for its copy.
- **On a server,** the schedule is one line in the deploy user's crontab. Your own server needs
  cron (on Debian and Ubuntu: `apt install cron`); without it, the deploy stops and says so.
- **In your Portainer,** small services in the app's stack take them. They copy only the services
  copied while they run, because stopping one needs Docker on the host, which the stack has no
  access to: `--stop` is refused there, and a move to your Portainer leaves your list out, which
  `opscrew retarget --abort` brings back. Take a snapshot with those by hand.
- **Not on your computer,** which isn't always on to take them, and not in a preview environment.

`schedule off` leaves the snapshots already taken until you delete them. On your own server and in
your Portainer, `opscrew destroy` removes the schedule and keeps the snapshots, as it keeps the
data, unless you add `--delete-data`.

## An encrypted copy off the server

```bash
npx opscrew snapshot offsite on --to r2
npx opscrew snapshot offsite on --to hetzner --region fsn1 --days 30
npx opscrew snapshot offsite on --to digitalocean --region fra1
npx opscrew snapshot offsite on --to s3 --endpoint https://s3.eu-central-1.wasabisys.com --bucket shop-backups --region eu-central-1
npx opscrew snapshot offsite on --to sftp --host backup.example.com --user shop-backups --path /backups
npx opscrew snapshot offsite off
```

Each snapshot taken by hand or on the schedule is encrypted on the machine that holds the data,
then uploaded: to a bucket of its own that OpsCrew creates, to
[your own S3-compatible bucket](#your-own-s3-compatible-bucket), or to
[a folder on your own machine](#your-own-machine-over-sftp) over SFTP. The server holds only your
age key's public half, never the key itself, so only that key opens the copies.

A [Docker Swarm](docker-swarm.md#backups) has no such copy yet: OpsCrew refuses these commands there,
and you copy the snapshots off its data node yourself.

### Where the copies go

| `--to` | Where | Retention |
|---|---|---|
| `r2` | [Cloudflare R2](https://developers.cloudflare.com/r2/); needs the app's domain on Cloudflare | Cloudflare's lifecycle rule deletes each copy after `--days` |
| `hetzner` | [Hetzner Object Storage](https://www.hetzner.com/storage/object-storage/), in `--region` (default: the server's location, where it has object storage) | A lifecycle rule deletes each copy after `--days`, with versioning on |
| `digitalocean` | [DigitalOcean Spaces](https://www.digitalocean.com/products/spaces), in `--region` | The server deletes the copies older than `--days` after each upload |
| `s3` | [Your own S3-compatible bucket](#your-own-s3-compatible-bucket), at `--endpoint`, named `--bucket`, in `--region` (default `us-east-1`) | The server deletes the copies older than `--days` after each upload |
| `sftp` | [A folder on your own machine](#your-own-machine-over-sftp), `--path` on `--host` as `--user` (`--port`, default 22) | The server deletes the copies older than `--days` after each upload, and the folders that leaves empty |

`--days` is 90 by default (1 to 3650).

### A bucket of its own

With `--to r2`, `hetzner` or `digitalocean`, OpsCrew creates the bucket. It is named
`<app>-<env>-backups`, for example `shop-staging-backups` for staging and `shop-prod-backups` for
prod. `offsite on` shows the expected monthly cost from the same price data provision uses; the
providers' price pages have the details. OpsCrew never moves the bucket to another provider or
region.

`offsite on` changes only the plan (`snapshots.offsite`). `npx opscrew provision` then plans the
bucket, which you approve by its hash, and asks for the bucket's access key, which you create: it
shows the console steps for a key named `opscrew-<app>-backups`. In a script, set
`OPSCREW_OFFSITE_ACCESS_KEY_ID` and `OPSCREW_OFFSITE_SECRET_ACCESS_KEY`. The key goes to the server
in a file only the deploy user can read (in your Portainer, into the stack's environment), and is
kept on this computer for restores.

**The bucket's key can delete.** No provider offers a key that can only upload, so whoever holds
the server's key can delete or overwrite the copies. At Hetzner, versioning keeps what was deleted
or overwritten for `--days` more. R2 offers no versioning, and Spaces gets none either. An R2 token
can be limited to the bucket; a Hetzner key covers its whole project, and a Spaces key needs full
access to create the bucket.

### Your own S3-compatible bucket

`--to s3` keeps the copies in a bucket you already have, at any provider that speaks the S3 API.
OpsCrew never creates, empties or deletes that bucket, and prices nothing for it: your provider
bills what the copies store. Each environment's copies go in a folder of their own in it,
`<app>-<env>/backups/`, for example `shop-prod/backups/20261106T190000Z/`, so several apps and
environments can share one bucket.

| Provider | `--endpoint` | `--region` |
|---|---|---|
| [Wasabi](https://wasabi.com) | `https://s3.<region>.wasabisys.com`, for example `https://s3.eu-central-1.wasabisys.com` | the bucket's region, `eu-central-1` |
| [Backblaze B2](https://www.backblaze.com/cloud-storage) | the bucket's S3 endpoint, for example `https://s3.us-west-004.backblazeb2.com` | the part after `s3.`, `us-west-004` |
| [MinIO](https://min.io) | your server's address, for example `https://minio.example.com:9000` | `us-east-1`, unless you set another |
| [AWS S3](https://aws.amazon.com/s3/) | `https://s3.<region>.amazonaws.com`, for example `https://s3.eu-west-1.amazonaws.com` | the bucket's region, `eu-west-1` |
| [Contabo Object Storage](contabo.md) | the storage's S3 URL, from the Customer Control Panel | the storage's region |

The endpoint must be `https://`: the server sends the bucket's key there. `npx opscrew provision`
asks for the key, which you create in your provider's console: one of its own, named
`opscrew-<app>-backups`, that can list, read, write and delete objects in that bucket and, where
your provider allows it, nowhere else. In a script, set `OPSCREW_OFFSITE_ACCESS_KEY_ID` and
`OPSCREW_OFFSITE_SECRET_ACCESS_KEY`. The key goes to the server as a bucket's does, and is kept on
this computer for restores.

### Your own machine over SFTP

`--to sftp` keeps the copies in a folder on a machine you already have and reach over SSH: a NAS,
a server of yours, or a storage box at a hosting provider. OpsCrew never logs in there to change
anything, and prices nothing for it. Set it up once:

1. On the machine, make an account of its own for the copies, with a folder it can write, for
   example `/backups`. Where you can, limit it to SFTP and that folder (OpenSSH's `ChrootDirectory`
   and `ForceCommand internal-sftp`).
2. On this computer, make a key of its own, without a passphrase (the server uses it unattended):
   `ssh-keygen -t ed25519 -N "" -f ~/.ssh/opscrew-backups`.
3. Add its public half, `~/.ssh/opscrew-backups.pub`, to that account's `~/.ssh/authorized_keys`
   on the machine.
4. Set `OPSCREW_OFFSITE_SFTP_KEY` to the private key's path, for example
   `export OPSCREW_OFFSITE_SFTP_KEY=~/.ssh/opscrew-backups`. Provision and restores read it there.
   A PuTTY key file (`.ppk`) without a passphrase works too: OpsCrew converts it, and the server gets
   it in OpenSSH's format. PuTTYgen shows its public half for step 3.
5. Run `npx opscrew snapshot offsite on --to sftp --host <host> --user <user> --path /backups`
   (with `--port` when SSH isn't on 22).

`offsite on` reads the machine's host key with `ssh-keyscan` and shows its SHA-256 fingerprint for
you to confirm in the terminal: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
on the machine. In a script, give it with `--host-key SHA256:…`. The plan keeps the key
(`snapshots.offsite.hostKey`), and the server and this computer connect only to a machine that
presents it. When the machine's key changes, the uploads fail and `offsite on` stops until you
confirm the new one.

Each environment's copies go in a folder of their own, `<path>/<app>-<env>/backups/`, for example
`/backups/shop-prod/backups/20261106T190000Z/`, so several apps and environments can share one
machine and one account. `npx opscrew provision` puts the private key in the server's
`offsite.env`, which only the deploy user can read (in your Portainer, the stack's environment).
The rclone that uploads runs no command on the machine: only SFTP.

### Before provision ends

On your own bucket or machine, provision checks that the copies can get there before it stores
the deploy secrets: each server with data (or your Portainer) writes and deletes a test file,
`.opscrew-write-check`, with the same rclone and login the copies use. When that fails, nothing
is stored, and the message names what to fix: the key, the folder's permissions, the bucket's name
or region, or the address.

**The login can delete.** Whoever holds the server's login can delete or overwrite the copies:
no S3 provider offers a key that can only upload, and an SFTP account that can write a file can
delete it. Where your storage offers it, keep older versions of what is deleted or overwritten
(a bucket's versioning, a NAS's snapshots of the folder).

### When copies are uploaded

- After each snapshot by hand or on the schedule, outside the app's start lock, so an upload never
  holds a deploy or a rollback.
- A copy that failed is tried again after the next snapshot, while it is within the retention.
  `opscrew snapshot` warns when the copy of the snapshot it took failed, with the upload's last
  error; the upload's whole output stays in `.snapshots/offsite.log` in the app's folder on the
  server.
- For about 15 minutes after a bucket is created, some of Hetzner's nodes answer that it doesn't
  exist. The upload then sends that part again a minute later, so the first snapshot after
  `opscrew provision` can take a few minutes longer.
- Snapshots before a release stay on the server, for the rollback.
- `opscrew snapshot list` says `copied off the server` once a snapshot's copy is complete.

### The key

The copies are encrypted with [age](https://age-encryption.org) to the age key of your
[recovery copy](secrets-recovery.md): the first key in `opscrew/.sops.yaml`. With the copy off the
server on, provision makes that key before it sets the deploy secrets, if there is none yet. The
backup key, if you added one, doesn't open the copies.

**Keep your old keys.** After `opscrew rotate recovery-key`, new copies are encrypted to the new
key from the next `npx opscrew provision` on. The copies made before stay sealed to the old key,
and OpsCrew doesn't encrypt them again: keep the old key until `snapshots.offsite.days` (the
`--days` above) has removed the last of them.

A copy made for a [post-quantum key](secrets-recovery.md#two-kinds-of-key) (`age1pq1…`) opens
only on Node.js 24.15 or later. On an older Node.js, OpsCrew stops and says to update it.

### Restoring from the copy

```bash
npx opscrew restore 20261106T190000Z --from offsite --key-file ~/opscrew-shop-age-key.txt
```

This computer downloads the copy, decrypts it with your key file, and sends it to the server (or
your Portainer), then restores it as above. The key never leaves this computer. It needs
[Docker](https://www.docker.com/) (which runs OpsCrew's pinned rclone image) or
[rclone](https://rclone.org/install/) on this computer, and the bucket's key. From an SFTP machine
it needs Docker, since only OpsCrew's pinned rclone image checks the machine's host key, and the
key `OPSCREW_OFFSITE_SFTP_KEY` names. When the server still holds the complete snapshot, OpsCrew
restores it from there instead.

After the app's own server is lost, one command brings the app and its data back on a new server:

```bash
npx opscrew retarget --to <target> --server-lost app --key-file ~/opscrew-shop-age-key.txt
```

It takes the newest complete copy, or the one `--restore <id>` names, and starts the app only once its
data is back (see [When the old server is lost](retarget.md#when-the-old-server-is-lost)). That needs
copies made before the loss, so turn them on now with `npx opscrew snapshot offsite on`. For another
server of the app, see
[When an extra server is lost](split-placement.md#when-an-extra-server-is-lost).

### Deleting the bucket

OpsCrew never deletes the bucket or its copies: not `offsite off`, not `destroy`, not
`destroy --delete-data`. Only a [move to another Cloudflare account](cloudflare-move.md#r2-buckets)
deletes an R2 bucket of the copies, after you type its name: at its finish, the old account's,
once its copies are in the new one; at an abort, the one the move made in the new account.
Deleting it is otherwise yours to do. `destroy` lists it under "What remains":

1. Run `npx opscrew snapshot offsite off` and `npx opscrew provision`, so no more copies are
   uploaded. The copies left expire after `--days`, except on Spaces, where they stay until you
   delete them.
2. Empty and delete the bucket in Cloudflare's dashboard (R2 Object Storage), the Hetzner Console
   (Object Storage) or the DigitalOcean control panel (Spaces Object Storage).
3. To start again with another bucket, also delete OpsCrew's record of it: `backups.tfstate` in
   `.opscrew/tfstate/`, and `backups-create.json` in `~/.opscrew/projects/<project>/` if it exists.
   `offsite on` with another provider or region refuses until then and names both files.

Then revoke the bucket's key in the same console.

On your own bucket or machine, OpsCrew never deletes the copies either. After `offsite off` and
`npx opscrew provision`, nothing deletes them any more: delete the `<app>-<env>` folder in your
bucket, or the `<path>/<app>-<env>` folder on your machine, when you no longer need them, then
revoke the key (or remove its line from `authorized_keys`).

## The snapshot before each release

With `deploy.snapshots` on (every environment but previews, prod included, by default), each
deploy takes a snapshot before its release command, so that
[a rollback can restore it](rollback.md#the-database).
`opscrew snapshot list` lists them as `before a release`. Besides what is copied while it runs,
they hold the ClickHouse and Neo4j services by default, each stopped for a moment while it is
copied. What they hold, how many stay and how `deploy.snapshotStop` chooses the services that stop
for their copy are in
[Snapshots before each release](rollback.md#snapshots-before-each-release); how a rollback
restores one in your Portainer is in [In your Portainer](rollback.md#in-your-portainer).

## Status and alerts

`npx opscrew status` shows the last snapshot and its result:

```text
Last snapshot: 20261107T000000Z, scheduled, 2026-11-07 00:00 UTC, every part copied, on the app's server, copied off the server.
Copies off the server: the folder /backups/shop-prod/backups on backup.example.com, each copy kept 90 days.
```

With the copy off the server on, the second line says where the copies go, without any key.

With the schedule on, it also names each server whose last scheduled snapshot, or its copy off the
server, failed, and where its output is (`.snapshots/scheduled.log` in the app's folder).

On a Docker Swarm in your Portainer each service is copied on its own, so there is a line for the
newest copy of each, with its age. A warning follows for one whose copy is older than two slots of
the schedule, or that still has none after the first, and names the service whose log says why:

```text
Last copy of db: 20261107T030000Z, 2026-11-07 03:00 UTC, 5 hours old, in your Portainer.
Last copy of cache: none yet.
```

Then the last [restore drill](#restore-drills), read where it ran: its snapshot, time, how long it
took, and how it ended, or that it was skipped and why:

```text
Last restore drill: 20261107T000000Z, scheduled, 2026-11-07 03:04 UTC, took 4 min 10 s, healthy, db 42 tables.
```

In your Portainer, each scheduled dump drill gets a line of its own beside the last drill by
hand. On your own Docker Swarm a drill restores databases only: one without a database says that it
restored nothing. With drills on a schedule, a warning follows when none ran within twice the schedule and an
hour (two weeks for weekly drills, two days for daily ones); on a hosting account, when the newest
snapshot has waited that long for its drill.

The [scheduled check](alerts.md), when it is on, opens an issue when the last scheduled snapshot
of an app on a server failed, or its copy off the server did, and for scheduled restore drills
there (see [What it checks](alerts.md#what-it-checks)). It doesn't reach your Portainer, a hosting
account or your computer: there, `opscrew status` shows the snapshots and the drills.

In [Claude Code](claude-code-plugin.md), the status answer names the last snapshot, and the
read-only tool `opscrew_snapshots` lists them. Taking a snapshot stays a terminal command. In
AI apps that show OpsCrew's forms, `opscrew_restore` restores one, or runs a restore drill, after
you type the app's name (`<app>-drill` for a drill) in its form; elsewhere restores stay terminal
commands ([the two MCP tools](cli-events.md#rolling-back-and-restoring-through-mcp)).

## Design and advice

On [your own server](own-server.md) or [your Portainer](portainer-target.md), no provider backs up
the data. So when the interview says the data matters, `npx opscrew design` proposes weekly
snapshots with the last 4 kept, and a copy off the server on Cloudflare R2 when the domain is
there. Otherwise it says how to add one at Hetzner or DigitalOcean, or on your own bucket or
machine (`--to s3`, `--to sftp`), which OpsCrew prices nothing for. `npx opscrew advise` proposes
them when they are off.

## What isn't in a snapshot

- **The app's own object storage:** the files in its bucket on R2, Hetzner or Spaces (see
  [Object storage](object-storage.md)). A [Garage](https://garagehq.deuxfleurs.fr/) service on the
  server is in it, as a service that stops for its copy.
- **Volumes attached at the provider,** in a whole-server snapshot.
- **A moment between snapshots:** a restore goes back to the snapshot's time, not to any moment
  you choose.

Sites on [Cloudflare's hosting](cloudflare-hosting.md) and [GitHub Pages](github-pages.md) keep no
data on a server, so there is nothing to snapshot.

## On a hosting account

On a [hosting account](hosting-accounts.md) with a panel, the agent on the account takes and
restores snapshots, between deploys, so a snapshot never meets a deploy halfway:

```bash
npx opscrew snapshot          # the database and the shared files, together
npx opscrew restore <id>      # put them back, after you type the hostname
```

- **What it holds:** a dump of the app's database (`<id>.sql.gz`), and a copy of the app's shared
  files (`<id>.shared.tar.gz`) when they hold more than its settings, such as Laravel's `storage`.
  The settings themselves stay as they are in a restore. `--skip` doesn't apply.
- **Where it is:** on the account, in `~/opscrew/<app>-<env>/dumps/`, readable by the account's
  user only. **Download it with the panel's File Manager** to keep a copy elsewhere: a snapshot on
  the account goes with the account. The File Manager also lists and deletes them;
  `opscrew snapshot list` and `delete` don't reach them, and there is no schedule and no copy off
  the account yet.
- **A restore** first copies what is there now, and puts that copy back when the restore fails.

The dumps the agent takes before each release are in
[Snapshots](hosting-accounts.md#snapshots) on the hosting page, and its restore drills in
[Restore drills](hosting-accounts.md#restore-drills).

An [SFTP host](sftp.md) runs no agent, so it has no snapshots.

## In a script

| Command | Approved with |
|---|---|
| `opscrew snapshot` that stops a service, `snapshot --server --stop` | `--allow-downtime` |
| `opscrew snapshot delete <id>` | `--confirm <id>` |
| `opscrew restore <id>` | `--confirm <app name> --approve <hash>`, the hash from a run without them |
| `opscrew restore --server <id>` | `--confirm <server name> --approve <hash>`, the hash from a run without them |
| `opscrew restore --drill`, `restore --drill --remove` | `--confirm <app>-drill --approve <hash>`, the hash from a run without them |

`--yes` approves none of them. Flags that don't go together, such as `--skip` with `--server`, are
refused before any work. The exit code is 0 when done, 1 when refused or not approved, and 2 on an
error.
