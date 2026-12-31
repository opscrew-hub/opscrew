# Google Cloud (GCP)

OpsCrew can deploy your application onto **Google Cloud managed services**.

## 1. Choose Google Cloud

Google Cloud is part of OpsCrew: there is nothing to install. Choose **Google Cloud** when `npx opscrew interview` asks where the app should run. It is offered to every app with a web process, not to a mail server or an app that only runs in the background. It usually costs more than a server from the providers above it in the list.

If you use Claude Code, you can also install the guidance plugin `opscrew-gcp@opscrew` beside the `opscrew` plugin.

## 2. Authenticate locally

Set your Google Cloud project and a short-lived OAuth access token (or ADC token) in your environment:

- `GOOGLE_CLOUD_PROJECT` (or `GCP_PROJECT_ID`)
- `GOOGLE_OAUTH_ACCESS_TOKEN` (from `gcloud auth print-access-token`)

The project needs these APIs switched on (Google Cloud console, APIs & Services): Cloud Run, Artifact
Registry, Compute Engine, IAM, IAM Service Account Credentials, Security Token Service, Cloud Resource
Manager and Secret Manager; for a database also Cloud SQL Admin and Service Networking; for a cache
also Memorystore for Valkey and Network Connectivity; for a domain on Cloud Run also Certificate
Manager; for a Compute Engine server also Cloud Identity-Aware Proxy; for cron jobs on Cloud Run also
Cloud Scheduler.

Deployments from GitHub Actions never use static service account JSON keys: OpsCrew configures
**keyless Workload Identity Federation** (`google-github-actions/auth@v2`). Google lets a deploy sign
in only when its GitHub token has your repository's name, the repository's own numeric ID on GitHub
and the environment (`assertion.repository`, `assertion.repository_id` and `assertion.environment` in
the `attribute_condition`). Provision asks GitHub for the ID, for which it needs a GitHub token that
can push to the repository (or `gh auth login`); without one, it says that Google checks the name and
the environment only until you run it again with such a token. If you rename or transfer the
repository later, point origin at its new address, then run `npx opscrew analyze` and
`npx opscrew provision`, or Google refuses its deploys.

The deploy workflow reads `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT` and `GCP_PROJECT_ID`, GitHub Actions
variables that you add before the first merge: the deploy setup pull request says where each value
comes from. Every other environment and [app](several-apps.md) in the repository has variables of
its own, named as its deploy secrets are: `OPSCREW_STAGING_GCP_WIF_PROVIDER` for staging, for example.

OpsCrew 0.2.17 and older used the same names for all of them. The next `opscrew provision` of such an
environment changes its workflow and opens a pull request. Before you merge it, add the variables it
names, and check that the usual ones still have the values of the first app's prod.

## 3. Architecture presets

| Preset | Compute | Database | Cache | With your domain |
| --- | --- | --- | --- | --- |
| `gcp-lean` | Cloud Run, down to no instance without visitors (1 vCPU, 512 MiB); for an app with workers or cron jobs, a server or Cloud Run, whichever costs less | Cloud SQL `db-f1-micro` | Memorystore for Valkey, one `SHARED_CORE_NANO` node | Not served: only the `run.app` address |
| `gcp-balanced` | Cloud Run, at least 1 instance (1 vCPU, 512 MiB) | Cloud SQL `db-custom-1-3840` | Memorystore for Valkey, one `SHARED_CORE_NANO` node | Global load balancer |
| `gcp-production-ha` | Cloud Run, at least 2 instances (1 vCPU, 1 GiB) | Cloud SQL `db-custom-1-3840` with a standby in another zone | Memorystore for Valkey, one `STANDARD_SMALL` node and a replica | Global load balancer |

An app gets a database only when it uses PostgreSQL or MySQL, and a cache only when it uses Redis or
a job queue on it. None of the presets needs Cloud NAT or a VPC connector.

You can override any component before provisioning and see the exact monthly cost delta:

```bash
opscrew design --option gcp-lean --set compute=compute-engine
opscrew design --option gcp-balanced --set compute.minInstances=2 --set database.regionalHa=true
```

A later `design` keeps the choices you made with `--set`, and says which. Give another value to change
one, or remove it from `target.pins` or `target.choices` in `opscrew/plan.yaml`. Another `--option`
brings its own compute. An app that is deployed also stays on its compute, with its sizes, until you
give `--set compute=<compute>` or another `--option`: design says which compute it would pick now.
Moving deletes the service that runs, with its address, once you approve that plan.

**What a change deletes is said twice.** `design` compares its choice with what is deployed, and warns
in each run when Google Cloud would delete the app's database, cache, bucket or server for it. It also
says when Google Cloud would refuse the change, such as MySQL instead of PostgreSQL. The approval of
`provision`, and `provision --plan-only`, name each of them from the plan itself, whatever caused it.
A database made anew starts empty, and OpsCrew sets its password again. That needs the computer that
set the app up, or its values from `npx opscrew secrets restore`: without them, that `provision`
stops before the approval.

**A deployed app stays in its region and its Google Cloud project,** where its network and data are.
OpsCrew can't move it to another one yet: `design` refuses `--set region=<region>` and
`--set pins.projectId=<project id>`, and `provision` (also with `--plan-only`), `rotate`, `snapshot`
and `destroy` stop before anything else when the plan names another place than the state on this
computer does. OpsCrew gives OpenTofu the plan's region and project itself, so `TF_VAR_region` or a
tfvars file doesn't change them; `TF_VAR_project_id` counts only while neither the plan nor the state
names a project. To start anew elsewhere, copy the data out yourself and run `npx opscrew destroy`
first.

Supported compute kinds: `cloud-run` (default) and `compute-engine` (one server with Docker Compose:
`e2-small`, or `e2-micro`, `e2-medium` or `e2-standard-2` with `--set compute.machineType=<type>`; its
price has its disk and public address in it).

An app with [`app.single: true`](zero-downtime.md#an-app-whose-web-process-must-never-run-twice-appsingle)
(whose web process must never run twice) is refused on Cloud Run (`cloud-run`), because Cloud Run
can start a new copy beside the old one. Choose a server with
`opscrew design --set compute=compute-engine` (which stops the old container first; Compute Engine
has no proxy holding requests during the switch, so visitors get an error for that moment), or
remove `app.single`.

**On Cloud Run**, Google bills an instance's processor while it starts and answers requests, and a
warm one waiting for visitors at the lower idle price. Work the app goes on with after its answer runs
slowly or stops. OpsCrew 0.2.17 and older had the processor on, and billed, all the time; the next
`provision` changes that.

**A deploy whose new version never starts fails**, and the version before it keeps serving. On Cloud
Run Google sees to that, but it checks only that the app opened its port, not its health route: a
version that starts and then answers with errors takes over. On Compute Engine the deploy asks the
app's health route (`app.healthPath`) for up to 4 minutes. Three answers in a row without an error
(a status below 500) and without a restart make the new version stay. Otherwise the deploy puts the
earlier one back, and what the new one logged is on the server, in `/opt/opscrew/failed.log`. What the
new version changed in the database stays changed. After OpsCrew 0.2.17 or older, the version that is
put back doesn't have a variable you added by hand to the server's `compose.yml`.

**On Compute Engine**, the deploy workflow reaches the server through Google's own tunnel
(Identity-Aware Proxy), so its SSH port isn't open to the internet. The server reads the app's values
from Secret Manager itself. Caddy gets your domain's certificate; without a domain, the app is on
plain HTTP. The server's public address is reserved for it, at the same price, so it stays when the
server stops and starts. A server from OpsCrew 0.2.17 or older has an address Google Cloud can
change: your next `npx opscrew provision` reserves the one it has, and the server keeps running. If you
reserved that address yourself, OpsCrew uses your reservation as it is: it never changes or deletes it,
and `opscrew destroy` leaves it, says so, and Google Cloud charges for it until you delete it.

### The app's database and cache

OpsCrew connects the app to the Cloud SQL database and the Memorystore cache of its plan: it sets
`DATABASE_URL`, `REDIS_URL` or your framework's own variables. Both are on the app's private network.

- **The password is OpsCrew's.** After the apply you approved, OpsCrew makes the database user
  `opscrew` with a password of its own through the Cloud SQL API, as the approval says, and writes it
  to the app's settings. It is never in the infrastructure files or the state. This computer keeps
  it, and so does the [recovery copy](secrets-recovery.md).
- **Connections to the database are encrypted when the app's driver does it** from what OpsCrew gives
  it. Then the database refuses any other. Where OpsCrew can't make the driver use TLS (an app with
  `DB_HOST` and Node's `pg`, or most MySQL drivers, for example), the database also takes connections
  without it, only from the app's private network. `design` and the approval say which one
  it is. `npx opscrew design --set database.requireTls=true` (or `false`) changes it for new
  connections, without a restart. A database that OpsCrew 0.2.17 or older made takes only connections
  with TLS until you set it to `false`.
- **Its disk has 10 GB**, or what `npx opscrew design --set database.diskGb=<GB>` asks for before
  OpsCrew makes the database. Google Cloud enlarges it by itself when it fills up. You can also do it
  in the Google Cloud console (Edit, then Storage): OpsCrew leaves the new size alone, and `design`
  refuses another.
- **A new database runs PostgreSQL 17 or MySQL 8.4**, as on a server. One that is there keeps its
  version (OpsCrew 0.2.17 made PostgreSQL 16 and MySQL 8.0): OpsCrew never upgrades it, and
  `provision` stops when it can't read which one it is. To upgrade it, use the Google Cloud console
  ([PostgreSQL](https://docs.cloud.google.com/sql/docs/postgres/upgrade-major-db-version-inplace),
  [MySQL](https://docs.cloud.google.com/sql/docs/mysql/upgrade-major-db-version-inplace)), and later
  plans leave the new version alone. From January 1, 2027,
  [Google charges extra for MySQL 8.0](https://docs.cloud.google.com/sql/docs/db-versions), and
  `design` says so when your app has it.
- **On MySQL 8.4**, new users
  [sign in with `caching_sha2_password`](https://docs.cloud.google.com/sql/docs/mysql/features), which
  needs TLS or the server's RSA key. Older drivers, such as Node's `mysql`, can't: `design` names the
  one your app has, and which to use instead. On 8.0 they sign in with `mysql_native_password`, which
  every driver does.
- **Whose certificate it is, the app doesn't check:** Cloud SQL's certificate authority isn't one that
  drivers know. So for `node-postgres` the address says `sslmode=no-verify`.
- **The cache has no password and no TLS**, because Google's sign-in and certificates there need a
  client of its own: only what runs on the app's private network can reach it.
- **New password:** `npx opscrew rotate database`, then start a deploy at once.
- **Your own database or cache instead:** remove `components.database` or `components.cache` from
  `opscrew/plan.yaml` and give the app its address in its variable.
- **An app that already has a database or a Redis keeps it.** When the app's `DATABASE_URL` or
  `REDIS_URL` (or `DB_HOST`, `REDIS_HOST`) is set to one that OpsCrew didn't connect it to, it stays,
  and the approval names it. `npx opscrew design --set database.connect=true` (or `cache.connect=true`)
  moves the app to the plan's, which starts empty: data, jobs and sessions aren't copied.
  `database.connect=false` takes that choice back. On a Compute Engine server that OpsCrew 0.2.17 or
  older made, OpsCrew can't see where the variable points, so `provision` stops before it plans
  anything and asks you to name it.
- **Migrations:** each deploy runs them with [the release command](#the-release-command).

Design doesn't offer what OpsCrew can't set up and connect: Pub/Sub and other sizes of the database,
the cache and the server. A plan that names one is refused before the apply, and the message says what
to do. For a message broker, use a service of your own and give the app its settings.

### The app's files

An app that stores files gets a private Cloud Storage bucket. `design` shows the price with the rest:
what the bucket holds, the requests and the traffic out, for your users per month.
`npx opscrew design --set storage.storageGb=<GB> --set storage.egressGbPerMonth=<GB>` changes the
figures it counts with; the bucket itself has no limit.

How the app signs in depends on the storage client in its code:

| The app's client | How it signs in | What it gets |
| --- | --- | --- |
| Google's own (`@google-cloud/storage`, `google-cloud-storage`, `django-storages[google]`) | As the service account it runs as: **there is no key** | The bucket's name, in the variable its code reads (`GCS_BUCKET` when OpsCrew finds none) |
| One for S3 (the AWS SDK, `boto3`, Laravel's `s3` disk) | With a key of an account that reaches this bucket alone | The bucket's name (`S3_BUCKET`), the key (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`), `AWS_ENDPOINT_URL_S3`, the region `auto` and the two checksum settings that Google's address needs |

An app with both gets the first way, which has no key. If it keeps its files with the S3 client, run
`npx opscrew design --set storage.s3Key=true`; later designs keep that, until you set it to `false`. In
both cases the app can list, read, write and delete
the files of this one bucket, and can't change the bucket's settings. On a Compute Engine server,
every container on the server can do the same: with Google's client through the server's own sign-in, and
with an S3 client by reading the key from Secret Manager, which the server may do.

- **The key of an S3 client** is made after the apply you approved, and the approval says so. Its secret
  goes from Google's answer straight into Secret Manager: it is in no file, state, record or log, on this
  computer or elsewhere. Only a [move to a server](retarget.md#moving-from-aws-azure-or-google-cloud-to-a-server) reads it from there. If `provision` stops before it stored the key, run it again: it makes another and
  deletes the key it can't use.
- **New key:** `npx opscrew rotate storage`. Once you approve it, OpsCrew makes a key, waits a minute
  until Google knows it, writes it to Secret Manager, starts your deploy workflow, checks that the app is
  healthy, and only then deletes the old key. The deploy takes your branch as it is at that moment. The
  old key works until the end, and if the command stops, run it again: it goes on from there.
- **If it stops while it writes the key,** Secret Manager can have halves of two keys. Copies of the app that
  run go on, but new ones can't reach their files. OpsCrew tries that write again by itself. When that fails
  too, or your computer goes off right then, run `rotate storage` or `provision` again: both see it, say so
  and make a whole new key.
- **One command at a time changes the key,** on whichever computer. It puts the label `opscrew_key_run` on the
  secret with the key's ID and takes it away at the end. Another `provision` or `rotate storage` stops
  meanwhile and leaves the key as it is, as does one whose approval waited while the key changed. The label of
  a command that was cut off counts for 10 minutes at most.
- **What the key needs:** your own Google Cloud login needs the rights `storage.hmacKeys.create`, `get`,
  `list`, `update` and `delete` (the role Storage HMAC Key Admin has them), and `secretmanager.secrets.get` and `update`. An organisation can forbid
  such keys (`constraints/storage.restrictAuthTypes`). `provision` then says so: ask an administrator to
  allow them, or change the app to Google's own client.
- **Google's address for S3 clients doesn't have every feature of S3.** Try to upload, read and delete a
  file after the first deploy.
- **Google's client gets no key.** Create it without one, `new Storage()` or `storage.Client()`, and it
  finds the sign-in by itself. `design` names the files that pass a key file, and `npx opscrew adapt`
  changes them. On your own computer, set `GOOGLE_APPLICATION_CREDENTIALS` to a key file, or sign in with
  `gcloud auth application-default login`: the client reads either by itself.
- **An S3 client on your own computer** can go on using MinIO: put its keys in `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY`, which the client reads by itself, and pass an endpoint only when the
  environment has one. MinIO's own client doesn't work with the bucket: with it, OpsCrew keeps your
  storage unless you answer `false`, and `adapt` then changes the code to AWS's client.
- **AWS keys the app uses for something else** (SES, SQS, Bedrock) stop working when they are in
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, which then hold the bucket's key. Before the deploy,
  give that client keys under names of its own, such as `SES_ACCESS_KEY_ID`.
- **The key of your former storage** leaves Secret Manager with the apply, or the bucket's key takes its
  place there. `provision` names it: once the app runs with its bucket, revoke it where you made it,
  if nothing else uses it. A key in `GOOGLE_CREDENTIALS` or `GOOGLE_APPLICATION_CREDENTIALS` may be for another service too, such as Sheets, so it stays in Secret
  Manager, and only the app no longer gets it. If the app needs it, give the app's own service account the
  right to that service, or read the key from a variable of another name, such as `SHEETS_CREDENTIALS`.
  Once nothing uses it, delete it there yourself.
- **No file can be public.** An upload that asks for it (`makePublic()`, `predefinedAcl`, or
  `ACL: "public-read"` with an S3 client) fails. Show files through the app, or with a link it signs.
- **Signed links.** With Google's client, a link is only sure to work for 12 hours, even when the app asks
  for days. With an S3 client it works for 7 days at most, and no longer once the key is replaced. Sign a
  link when the page is opened, and don't store it or send it in an email. Google's clients for Node.js
  and Go sign without a key by themselves. The one for Python has to be told:

  ```python
  credentials, _ = google.auth.default()
  credentials.refresh(google.auth.transport.requests.Request())
  url = blob.generate_signed_url(
      version="v4",
      expiration=timedelta(minutes=5),
      service_account_email=credentials.service_account_email,
      access_token=credentials.token,
  )
  ```

  With `django-storages`, set `GS_IAM_SIGN_BLOB = True` and `GS_SA_EMAIL` instead. In Rails, put `iam: true`
  in the bucket's service in `config/storage.yml`. Laravel's `temporaryUrl()` needs nothing more.

  The app gets the right to sign links when OpsCrew sees in the code that it does. If it signs them in
  another way, run `npx opscrew design --set storage.signsLinks=true`: that stays until you set it to
  `false`. Without it, the right goes with the next `provision` once the code signs no link any more, and
  the approval says so.
- **Uploads from the browser:** when the app signs them, the bucket takes them from the app's own
  addresses only: its domain, or the address Google Cloud gives an app without one.
- **An upload in parts that nobody finished** is deleted after 7 days.
- **Your own storage stays** when the app's values name a bucket or an endpoint already, in `.env` or in
  what OpsCrew has of the app, and `design` says so. An example's value, such as `my-bucket` or
  `https://s3.example.com`, doesn't count, and `design` names each one it left out. The answer `keepExternalServices.s3` in
  `npx opscrew interview` decides it: `true` keeps your storage, with its name and keys as the app's
  variables, and `false` makes the bucket. OpsCrew doesn't copy files between the two.
- **An app that is deployed already** keeps its storage until you answer `false`, on any computer, also one
  without the infrastructure's state. The app may look for
  its files in the bucket before the next deploy: new copies of the version that runs now can use it right
  after `opscrew provision`. If the bucket is there already, copy the files to it, run `provision`, and then
  deploy. If `provision` makes it, it is empty: run that when nobody uploads files, copy the files as soon as
  the bucket is there, and then deploy. Either way, after the deploy copy once more what is missing in the
  bucket, without overwriting what is there: files uploaded until then may be in the old storage only. A bucket that an earlier OpsCrew made is then connected.
- **Going back to your own storage** (`true`) leaves the bucket and its files where they are, and you pay
  for what it holds. The app can't reach it any more from the next `provision` on, and the key goes.
- **`provision` deletes the bucket only when you type its name.** Once the app keeps its files elsewhere
  (`true`), take `target.components.storage` out of `opscrew/plan.yaml` to drop the bucket. The next
  `provision` names the bucket, counts the files, old versions and unfinished uploads in it, says that
  they are gone afterwards, and asks for its name. In a script that is
  `--approve <hash> --confirm <bucket's name>`. Without it nothing changes. Stop uploads
  first: a file that the app stores after OpsCrew deleted the others makes the cloud keep the bucket and the
  apply fail, and another `provision` then finishes it. When `opscrew/plan.yaml` only lost the bucket,
  `opscrew design` puts it back. A plan that would replace the bucket always stops: a setting changed that Google
  can't change in place, such as the region. Put it back in `opscrew/plan.yaml`.
- **Each environment** has a bucket and an account of its own.

### The release command

When the app has a release command (`app.releaseCommand` in `opscrew/plan.yaml`, its database migrations
for example), each deploy runs it once, before the new version gets any visitor. `design` finds the
usual ones, such as `prisma migrate deploy`; set another in
[`opscrew/declared.yaml`](declared-app.md) or in the plan.

- **Where it runs:** on Cloud Run as a job of its own, with the new image and the app's identity,
  network, settings and secrets. It costs only while it runs. On a Compute Engine server the deploy
  runs it in a container beside the app.
- **When it fails,** or takes longer than 30 minutes, the deploy stops there. The new version isn't
  started, and the one before it goes on. What a migration changed until then stays: fix it and push
  again. A command that takes too long is stopped: check that it exits when its work is done.
- **What it wrote:** the run on GitHub shows its last lines when it fails. The app's secrets, the
  passwords in its addresses, e-mail addresses and the rows that a database quotes in its errors are
  taken out inside the app's own container, before anything is logged. An image without a shell and
  `awk` can't take them out: then the run shows nothing of it and says so. On
  Cloud Run all of it is in the console, under the job's run that the deploy names, and on a server in
  `/opt/opscrew/release.log`.
- **What it can't take out:** it knows a secret as it is and with the escapes of JSON, and the longer texts
  inside a secret that is JSON. It doesn't recognise one in another form, such as Base64, so don't have
  the command print secrets. A line longer than 1000 characters is cut, and says so.
- **Never two at once:** a deploy waits for the one before it, also for a release command that a
  cancelled run left, and on a server for a new version that such a run still starts.
- **When you cancel the run** during the command, the command goes on to its end, and the new version
  isn't started. The next deploy waits for that end, for up to 35 minutes, and else changes nothing
  and says so. On Cloud Run and on a server, the command is stopped after its 30 minutes.
- **The version before keeps running meanwhile,** its workers too, on the changed database. So a
  migration has to work with both: add first, and take away in a later deploy. See
  [Migrations and the previous version](when-a-deploy-fails.md#migrations-and-the-previous-version).
- **Going back** is a commit that reverts the change, and a push. That deploy runs the older code's
  release command, which undoes no migration: the database stays as the newer version made it.
- **An app from before this** gets it with its next `design` and `provision`, whose approval names the
  command. If the app's start command runs the migrations too, take them out of there.
- **On Cloud Run your own account needs the role Logging Admin** (`roles/logging.admin`), or Owner, for
  `provision`: it makes a view of the logs with only this
  job's lines, the one thing of the logs that the deploy may read.

### Old versions of the app's files

OpsCrew's own Cloud Storage bucket keeps the old version of each file that the app replaces or deletes, for as long as
the database's backups are kept and never for less than 7 days. The next `opscrew provision` of an app
from before turns this on: its approval says so, and it replaces nothing. Old versions cost storage like
any other file.

That approval takes the app's name typed when it can delete old versions that are kept today: the first
time on a bucket that was there before, whenever the time gets shorter, and when the plan sets OpsCrew's
rule again because someone removed or changed it outside OpsCrew.

**A lifecycle rule of your own stays.** OpsCrew looks for one before the plan. When the bucket has one,
OpsCrew changes no rule and adds none, and says so. Old versions are then kept until a rule there deletes
them. A rule that OpsCrew added before stays beside yours and goes on deleting: Google has one list of
rules, which OpsCrew would have to write anew, yours included, to take its own away. Delete it yourself
if you want only yours. OpsCrew can't tell a new file from one whose old version a rule deleted, so
putting files back then removes no file as new. Google's rules have no name, so OpsCrew knows its own by
what it does: one that deletes replaced versions after as many days, and has no other condition, counts
as OpsCrew's.

Putting files back to an earlier moment copies old versions on top and deletes the files that weren't
there then, which leaves their versions too. So it can be undone the same way while the bucket keeps
those versions: **the result names the moment that undoes it**, just before its first change. Give exactly
that one, since what the app wrote before the run then stays. You approve how many files change, come back and are removed, with the first names. A
file that the app writes after OpsCrew looked is left as it is. When a run stops halfway, the same
command does what is left.

`npx opscrew restore <snapshot id or moment> --only files` does it, and `npx opscrew restore <id> --files`
puts the database back first, then the files: see
[A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
Until a restore of files that you began on this computer has ended, `npx opscrew provision` doesn't take the app's bucket from
it or delete it, and `npx opscrew destroy` doesn't start. OpsCrew doesn't know of one that began on another computer.

What can't come back:

- A file whose old version is gone: replaced or deleted longer ago than those days, or before the bucket kept versions.
- The content type or metadata of a file, when only those changed: OpsCrew compares what is in the files.
- For a moment longer ago than about 7 days, or from before the bucket kept versions, OpsCrew can't tell a new file from
  one whose old version is gone. It then leaves every file without a version from that moment as it is,
  and says how many. It does the same with what is left of a run after two hours.

Google Cloud also keeps what is deleted from the bucket for another 7 days (soft delete), unless you
turned that off, and counts its storage.

#### When you no longer need the files, or the app

`opscrew destroy` deletes the app and **keeps its bucket**: the destroy's approval and the end of the
run name it, what it holds, and what that costs a month. To delete it as well, with every file, old
version and unfinished upload in it, run:

```bash
npx opscrew destroy --delete-data
```

It asks for the app's name a second time for that (in a script, `--confirm <app>` covers both), and says
how many files go. The bucket goes last, when no app is left that writes to it, so nothing stops halfway
because of the files. When the cloud stops answering during it, run the same command again: it goes on
with the rest. It also works later, for a bucket that an earlier destroy kept. OpsCrew can't bring the
files back afterwards; Google's soft delete, above, keeps them for a week.

When somebody deleted the bucket at Google Cloud by hand, the destroy says that it is gone and deletes the rest. When a
destroy stops halfway, it says where the files are and which command goes on. `--delete-data` works only on
a computer that has the app's state, or that ran the destroy which kept the files: on any other one OpsCrew
can't tell whether the app still runs, so it stops and names the bucket.

While another run, on any computer, replaces the key of the app's bucket (`opscrew rotate storage`, or a
first `opscrew provision`), a destroy stops before anything is deleted and says until when to wait.

**Reconnecting.** When you deploy the app again, `opscrew provision` finds a bucket that a destroy kept,
says what is in it, and connects the app to it again with every file. It only takes one in your own
Google Cloud project with the marks OpsCrew gives this app's bucket (the labels `managed-by`, `app` and
`environment`), or, when marks are missing, the one that a destroy on this computer kept. At any other of that name it stops, before anything is made, and says what it found. It
never empties one.

**`opscrew status`** shows whether the app can reach its bucket, whether it is private, and what it
holds by Cloud Monitoring's daily count, which is free. It also names keys of the bucket's account that
the app doesn't use, which a run that stopped left there: `opscrew rotate storage` deletes them.

### The data task

OpsCrew's data task is one container inside the app's network. It reads the app's database to check a
restored copy, or puts a copy in the database's place. `provision` makes it with the infrastructure of
an app whose database is OpsCrew's, and its approval says so; an app from before gets it with its next
`provision`.

- **It runs only for a command of yours** that checks or restores the database, as a Cloud Run job, also
  for an app on Compute Engine, and ends by itself. It costs only while it runs, and nothing can connect
  to it.
- **The database's password** is in Secret Manager until the task has started. The job names that one
  version of the secret, and OpsCrew destroys it and takes its name out of the job after the run. It says
  so when it can't.
- **Its bucket** keeps a dump of the database for a week at most, and nothing else.
- **While it restores,** nobody else starts one: a second restore, undo or dump of the same database
  waits a few seconds and stops, also from another computer. Checks go on.
- **What runs by itself in the database** (MySQL's events, jobs of `pg_cron`) also runs on the restored
  copy, because that is a running server. OpsCrew turns the copy's MySQL events off, locks its tables while
  it reads them, and makes the events in the app's database, each on or off as it was, once all rows are
  there. On PostgreSQL it reads one moment of the copy, whatever writes there meanwhile. But a job that
  sends mail or calls an address does so from the copy too, as long as the copy exists.
- **PostgreSQL with logical replication:** a restore stops before any change when the app's database has a
  subscription or a logical replication slot. Drop it, restore, and set it up again.
- **MySQL that remembers old passwords:** a restore needs `password_history` and
  `password_reuse_interval` at 0, and stops before any change when they aren't.
- **Names that are OpsCrew's:** the databases `opscrew_data_try`, `opscrew_data_events`,
  `opscrew_data_new`, `opscrew_data_old` and `opscrew_data_base`, and the MySQL user `opscrew_data`.
  Don't use them for your own: a restore deletes what has one of these names.

### Workers and cron jobs

Cloud Run and a server run the app's [workers and cron jobs](workers-and-cron.md) beside its web process.
For an app that has any, `gcp-lean` picks a server large enough for all of them, or Cloud Run when that
costs less, and names the other's price. The other two presets stay on Cloud Run, and an app that is
deployed stays where it is.

An app that is deployed already gets them with the next `design`, `provision` and deploy. `provision`
names what it adds.

#### On Cloud Run

Each worker is a [worker pool](https://cloud.google.com/run/docs/deploy-worker-pools) of its own that
nothing can connect to, and each cron job a Cloud Run job that Cloud Scheduler starts. They get the app's
image, all of its settings and its private network.

- **Size:** a worker or a job gets at least 512 MB and one CPU, and at most 32 GB. A worker's copies run
  all month, at about $31 for the smallest in `us-central1`. A job costs what its runs take, and $0.10 a
  month for its schedule. The price leaves out what Google gives each account for free.
- **Time to finish:** Cloud Run gives a worker 10 seconds when it stops, whatever `stopGraceSeconds` says.
  `design` names each worker that asks for more. A job that takes longer is cut off, so make it safe to
  repeat, or choose a server.
- **A deploy** gives them the new version once the web process runs. When Google can't start one of them,
  the deploy fails and puts the version before back for the web process and for all of them.
- **What a deploy can't see:** Google says that a worker's new version is ready, and not whether the worker
  keeps running. A worker that starts and then fails doesn't fail the deploy: look at `npx opscrew logs`
  after a change of one.
- **A `single` worker:** a deploy stops the old one, waits until Google has done that and 30 seconds more,
  and then starts the new one. Nothing does its work in between. OpsCrew can't promise that it never runs
  twice when Google itself replaces a copy, so make its work safe to repeat.
- **When you take a worker or a job away, or change whether a worker is `single`,** merge the deploy
  workflow that `npx opscrew provision` writes before you push anything else. Until then every deploy fails
  before it changes anything, and the app keeps the version it has; the approval and the end of `provision`
  say so.
- **When you cancel a deploy,** GitHub ends the run about five minutes later, also while it puts things
  back. The run therefore starts with a `single` worker that it had stopped, and says of each what it does.
  What it didn't reach keeps the new version, and a `single` worker may stay stopped. Run the workflow
  again: it repairs whatever is left.
- **Cron jobs** start at their times in UTC. **When the next run is due, Google stops the one that still
  runs**, at the latest after 24 hours; a server lets it finish and skips the next one instead. `design`
  names each job's limit. A failed run isn't repeated. Cloud Scheduler can start a job twice in rare
  cases, so make it safe to repeat.
- **A job that calls a route** calls it at the app's own address, so Cloud Run's limit of five minutes for
  a request counts. An image whose only tool is bash can't do that: `design` turns the job off and says
  so. Give it a `command`.
- **Changes** of a command, a size or the copies come with the next deploy, and need no approval of the
  infrastructure. A new worker or job, another schedule, and taking one away do.
- **Cron jobs need Google's scheduler,** which some regions of Cloud Run don't have, Finland
  (`europe-north1`) among them. `design` then names the jobs and stops: choose another region, or a server,
  which starts its jobs itself.
- **`npx opscrew status`** shows each worker with its copies, `Ready` when Google calls its version so, and
  each job with its last run and whether its schedule is on.
  `npx opscrew logs` shows their lines too, with the worker's or job's name.

#### On a server

On a server (`--set compute=compute-engine`), they run in the same Docker Compose project as the app.

- **What they get:** the app's image and all of its settings, each in a container of its own with the
  memory, copies and time to finish of `opscrew/plan.yaml`. The jobs run in UTC, as
  [on any server](workers-and-cron.md#cron-jobs).
- **The server's size:** they have no price of their own, but they need memory. For a new server,
  `design` picks the cheapest size that holds the app with them. A size you chose and a server that
  runs already stay as they are: `design` warns when they are too small and names the size to choose.
  Another size stops and starts the server, and the approval says so.
  Without its last worker or job, the server stays as large as it is: `design` names the size it
  would choose now.
- **A deploy** starts the new version of the app first. Once it answers, each worker and the program
  that starts the jobs finish and stop before their new ones start, so none runs twice. When one of
  them doesn't keep running for 30 seconds, the earlier version of everything comes back and the
  deploy fails.
- **A job that still runs** when a deploy or a restart stops the jobs' program is cut off after
  10 seconds. See [Workers and cron jobs](workers-and-cron.md#cron-jobs).
- **Their logs and status:** `npx opscrew logs` shows the lines of the app, its workers (by name) and
  its jobs (`cron`). `status` says how many copies of each run and how often they restarted.

### A server's logs in Cloud Logging

On a server, nothing sends the containers' lines to Cloud Logging by itself, so OpsCrew sets that up.

- **The right:** `provision` gives the server's own account the role Logs Writer
  (`roles/logging.logWriter`), which lets it write log lines into the project and read none. The
  approval names it.
- **The timer:** the next deploy installs one, which once a minute sends the new lines of the app, its
  workers and its jobs, and how their containers do. It sends nothing of a database or of the system.
- **Late or missing lines:** a line can be about a minute late. One run sends at most 2,000 lines or
  1 MB, the newest, cuts a line at 4,000 characters, and says when it left lines out. When it can't
  reach Cloud Logging, it tries again the next minute; the app goes on either way. A deploy sends the
  newest lines once more before it replaces the containers, so only what they write as they end is lost.
- **Where they are:** in your Google project, for 30 days unless you changed that. Whoever may read the
  project's logs can read them, also what the app logs of its users.
- **What it costs:** the [first 50 GiB of logs a month](https://cloud.google.com/stackdriver/pricing)
  in a project are free, then 0.50 USD per GiB. One server sends about 50 GiB a month at most, and
  usually far less.
- **On the server** each container keeps up to 30 MB: `sudo docker logs opscrew-app-1`, after
  `gcloud compute ssh <server> --tunnel-through-iap`.

An app that was deployed before needs one `npx opscrew provision`, and then a deploy with the workflow
that it writes. Until then `logs` shows nothing of it.

### The app's settings

`npx opscrew design` lists every environment variable the app reads under `app.env` in
`opscrew/plan.yaml`: the ones you give, those OpsCrew generates (a session secret, for example) and
plain settings. A later `design` keeps your changes to that list.

`npx opscrew provision` fills them as on a server: from your terminal, from the file you name in
`OPSCREW_APP_ENV_FILE`, or by asking. When a value the app needs is missing in a script, it stops
before it changes anything and names it; set `optional: true` on a variable the app can do without.
The approval lists the names it will write. After the apply, OpsCrew writes the values to Secret Manager,
never into the infrastructure's plan or state, and the next run writes only what changed. A run that
stopped in between is finished by the next one. On a computer that has none of the values, those
Google Cloud already has stay as they are. An empty value counts as missing, and Secret Manager takes
values up to 64 KB: OpsCrew checks both before it plans anything.

Each value is a secret of its own, `opscrew_<app>_<environment>_<NAME>`, so apps in one project don't
read each other's. The deploy workflow attaches them to the app by name, and the app reads the values
when a deploy starts it, so **the app has its settings only after the first deploy**: merge the pull
request after `provision`. When you remove a variable from the plan, merge right after `provision`
too: the running version still names the deleted secret, and a new instance of it can't start.

**The approval says where a value came from when that isn't sure to be what the app uses.** For an app
that was provisioned before, it names each value that OpsCrew makes up, and each one that only this
computer's record has and Secret Manager lost, with what else has another. `provision --plan-only` prints the
same lines. If the app already has the value, bring the record first: `npx opscrew secrets restore`, or
run `provision` on the computer that has it.

**An app deployed with OpsCrew 0.2.17 or older** has its secrets under their bare names. The next
`provision` copies the values the running app reads to the new secrets. The old ones stay in Secret
Manager: the running app needs them until the next deploy, and another app may read them. Delete them
after that deploy. Its cache could only be used with Google's own sign-in, so `provision` makes a new
one that any Redis client can use, and leaves the old one (its name starts with `valkey-`) in your
project, where it **still costs**: delete it in the console after the deploy.

**Variables you set outside OpsCrew** (in the console, with `gcloud`, on the server) go with the next
deploy, which sets only what is in `opscrew/plan.yaml` and in Secret Manager.

On Cloud Run, each `provision` compares the running app's variables with those and names what differs,
never a value:

- **In the plan, with no value in Secret Manager:** `provision` copies the value there. Before the
  approved apply, which can delete the old service, it also keeps the value on this computer, with
  the app's other secrets: if the apply stops halfway, run `provision` again on the same computer.
- **In the plan, with another value in Secret Manager:** Secret Manager's stays, and the next deploy
  puts it back. The approval names the variable, and says how to use the value on the service
  instead: for a secret of yours, set the variable to it in your terminal and run
  `npx opscrew provision` again.
- **One that OpsCrew sets itself,** such as Laravel's `APP_ENV` or `LOG_CHANNEL`: the next deploy sets
  OpsCrew's value, and the approval names the variable. To keep yours, put `source: user` and
  `secret: true` on it under `app.env`: `provision` then copies the value to Secret Manager.
- **Not in the plan:** `provision` stops and names it. Run `npx opscrew design`, which lists what the
  app's code reads, or add it to `app.env` yourself. If the app needs it no longer, remove it from the
  service. One that OpsCrew set or stored for an earlier plan doesn't stop it: the approval says that
  the next deploy removes it.

For this, the account you sign in with needs `run.services.get`, `secretmanager.versions.get` and
`secretmanager.versions.access`. When Google Cloud refuses one, `provision` stops, names it, and has
changed nothing.

On a server:

- **A Compute Engine server that OpsCrew 0.2.17 or older made:** OpsCrew can't read
  `/opt/opscrew/compose.yml` there, and the next deploy replaces it. `provision` stops until the plan
  lists what the code reads, and asks for the values again.

## 4. Guardrails & security checks

Every GCP plan is checked deterministically by `@opscrew/secops` before you are asked to approve it:

- **Strict Workload Identity Federation:** Fails closed if `google_iam_workload_identity_pool_provider` omits `https://token.actions.githubusercontent.com` or lacks a strict `attribute_condition` pinning `assertion.repository`, `assertion.repository_id` and the environment. A condition without the ID passes only when it had none before the plan.
- **Zero static SA keys:** Blocks `google_service_account_key` resources completely.
- **No primitive roles:** Refuses `roles/owner`, `roles/editor`, and `roles/viewer` IAM bindings.
- **Direct VPC Egress only:** Blocks legacy `google_vpc_access_connector`.
- **Private Cloud SQL & uniform Cloud Storage:** Enforces `ipv4_enabled = false`, `uniform_bucket_level_access = true`, and `public_access_prevention = "enforced"`.
- **No secrets in Terraform state:** Blocks `google_secret_manager_secret_version` in HCL; secret values are written out-of-band via OpsCrew's GCP connector after plan-hash approval.
- **Firewall rules:** Refuses ingress firewall rules exposing ports `22`, `3306`, `5432`, `6379`, or `27017` to `0.0.0.0/0` or `::/0`.

Guardrails cannot be disabled silently — relaxing one requires an explicit reason under `target.exceptions` in `opscrew/plan.yaml`. A later `design` keeps both.

## 5. Custom domains with Cloudflare

When your domain stays on Cloudflare (`dns.provider: cloudflare`), `npx opscrew provision` needs a
Cloudflare token that can edit DNS in the domain's zone (`CLOUDFLARE_API_TOKEN`). Without the token,
or when the token can't see the zone, it stops before it changes anything.

**When the app gets another domain,** `npx opscrew provision` first deletes the records it wrote at the
domain before, right before it applies the infrastructure plan: a Cloudflare plan of its own that you
approve by its hash with the app's name typed (`--confirm <app>` in a script). Only records with OpsCrew's
comment that lead to this app go. If you refuse, or a record at the new domain is in the way
of the app's, nothing is changed. The records for the certificate check stay while anything else is at
the domain before. When OpsCrew can't reach that domain's zone, it lists the records for you to delete and goes on.
For an app on a server, it knows the domain before from the last run on the same computer.
While a [move](retarget.md) from a server to the cloud is under way it deletes none of them, and lists them for you to
delete once the move has ended.

After the infrastructure apply, OpsCrew shows a **Cloudflare records plan** with the records your
domain needs, all DNS only (not proxied):

- the `_acme-challenge` CNAME that Google Certificate Manager checks before it issues the domain's
  certificate;
- the domain's `A` record: the global load balancer's IP (`alb_ip`) on Cloud Run, or the server's
  IP on Compute Engine.

OpsCrew writes them only after you approve that plan's hash. If anything in the zone changes between
the plan and your approval, it writes nothing. It changes only records it created itself. If another
record is already at one of these names, it stops and names that record. It never asks you to
delete mail or text records: a CNAME can't sit beside them, so for a name that has them (often
the zone apex), use a subdomain. Certificate
Manager then issues the certificate on its own, usually within an hour.

Cloud Run without the global load balancer (the lean preset) serves only its `run.app` address. In
that case OpsCrew writes no record for your domain and tells you so. Choose the load balancer with
`npx opscrew design --set edge.service=global-alb-cloud-cdn`. If your DNS isn't on Cloudflare, OpsCrew
lists the records for you to create yourself.

In a script, run `npx opscrew provision --plan-only` first. After the first apply, it also prints the
Cloudflare records plan's hash, which you pass as one more `--approve`. `--yes` never approves it. The infrastructure plan is saved too: `--approve` with its hash applies exactly the plan you reviewed, without planning again. A hash whose plan was already applied plans afresh, and that new plan needs its own approval.

`npx opscrew status` shows the app's address. `npx opscrew verify` checks the domain, or that address
when there's no domain.

## 6. Day-2 operations & destroy

- `opscrew status`: whether the Cloud Run service runs, its address and the managed services, read through Google Cloud's API. `opscrew verify` checks your access and that the app answers over HTTPS.
- `opscrew logs`: the app's lines from Google Cloud Logging, secrets masked, oldest first; `--since` and `--tail` work. On a server they [can be a minute late](#a-servers-logs-in-cloud-logging). It can't follow (`--follow`), read one service (`--service`) or a failed release (`--failed`), and says so.
- `opscrew drift`: compares the infrastructure files with your plan and names what was changed at Google Cloud outside OpsCrew, setting by setting, the fewest and most copies (`minInstances`, `maxInstances`) included. It changes nothing.
- `opscrew advise`: advice on cost and safety, and to raise the most copies once autoscaling has run all of them for 24 hours. It changes nothing.
- `opscrew secure`: scans the repository and your domain's settings. Google Cloud runs the servers, so there is no server check.
- `opscrew snapshot list` and `opscrew snapshot`: list the backups Google Cloud keeps of the app's Cloud SQL database, and take one once you approve its hash. The approval names your Google Cloud project, the database and the backup, and OpsCrew checks the project again right before it takes it. `opscrew restore --drill` proves that one restores, in a throwaway database server that costs money while it runs, `opscrew snapshot delete <id>` deletes one you took, and `opscrew snapshot schedule on --keep <days>` sets how long Google Cloud keeps its daily ones: see [Snapshots and restores](snapshots.md#on-aws-azure-and-google-cloud). `opscrew restore <id>` puts one back in the app's own database, which keeps its address and login: see [A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
- `opscrew rotate app:<NAME>`: writes a secret's new value to Secret Manager once you approve its hash, which also names your Google Cloud project. Set the variable to the new value in your terminal first, and start a deploy afterwards; for a value OpsCrew generates, set nothing: it makes a new one. OpsCrew keeps no old value, so there is no undo. It writes only to a secret that this environment's own infrastructure state holds, and stops before any change otherwise. `opscrew rotate database` gives the app's Cloud SQL database a new password, and `opscrew rotate storage` replaces the key of an app whose S3 client uses OpsCrew's bucket (section 3). If Google Cloud stops answering halfway, OpsCrew says which secrets were written and which aren't confirmed; run the same command again, which is safe. Provision also writes the values set in its terminal, so don't leave an old one there.
- The infrastructure's state (`terraform.tfstate`, beside the files in the app's infrastructure folder) stays on the computer that ran `opscrew provision`, and the [recovery copy](secrets-recovery.md) doesn't hold it: keep a copy of it yourself. It has no password or value of the app in it. On a computer without it, `status`, `drift`, `advise`, `snapshot` and `rotate` say so and read nothing. OpsCrew uses the project of the environment's own infrastructure, also when `GOOGLE_CLOUD_PROJECT` names another one, and says so. When it can't read that project (without OpenTofu or Terraform on the computer, or after a first provision that stopped partway), `rotate` and `snapshot` stop before any change, and a command that only reads uses the project in the plan, else `GOOGLE_CLOUD_PROJECT`, and says so.
- Environments and apps can share a Google Cloud project: everything OpsCrew makes has the app and environment in its name. On Cloud Run, each app's deploys have a login of their own, which can change that app's service, workers and jobs and no other app's. For an app that OpsCrew 0.2.17 or an earlier version provisioned, run `npx opscrew provision` once: its deploys then get rights on its own service, workers and jobs only. Let some minutes pass before you deploy again, because Google Cloud takes a while to apply new rights. When a deploy says that its login has no rights, run `opscrew provision` and merge the deploy workflow that it writes. To keep them further apart, give one its own project before its first `opscrew provision`: `opscrew design --env staging --set pins.projectId=<project id>`. The approval of `opscrew provision` names the project, and the app's values go to that project whatever `GOOGLE_CLOUD_PROJECT` says.
- `opscrew stop`, `start` and `restart` act on the whole app: [how, and what a stopped app costs](start-stop.md#on-aws-azure-and-google-cloud).
- Not on Google Cloud: `opscrew rollback` (revert the commit and push instead). `opscrew retarget` moves an app [to Google Cloud](retarget.md#moving-to-aws-azure-or-google-cloud) and [from there to a server](retarget.md#moving-from-aws-azure-or-google-cloud-to-a-server), which keeps using its bucket when it has a [key](#the-apps-files) for it; files that the app reaches with Google's own library can't come along.
- OpsCrew also refuses these on Google Cloud, changing nothing, and says what to do instead: `opscrew dns` (set `dns.domain` in `opscrew/plan.yaml` and run `opscrew provision`), `opscrew values set` and `unset` (use `rotate`, or `app.env` and `opscrew provision`), `opscrew promote` and `env set --from <environment>` (each environment deploys its own branch), `opscrew db promote`, `db replica rebuild` and `db retire-source` (Google Cloud runs the database), `opscrew portainer`, `addon` and `unlock` (OpsCrew puts none of those beside the app), and `opscrew cloudflare move` (move the zone with its records in the Cloudflare dashboard).
- `opscrew destroy` — requires SHA-256 plan-hash approval plus typing your app's name (`allowDestroy: true`). Once the Google Cloud resources are gone, it shows a Cloudflare plan that deletes the records OpsCrew wrote for your domain (the Certificate Manager validation record and the domain's record), approved with the same typed name (`--confirm <app>` in a script). It deletes only the records this deployment wrote, those with OpsCrew's comment (Managed by OpsCrew) and the exact name, type and content the deployment's outputs gave them. Every other record in the zone stays, including another deployment's record at the same name. It keeps the validation records while another deployment's address record sits at the domain (they can be the same for both), and when the outputs list validation records, it removes the records of the domain the deployment was provisioned for, even when the plan now names another domain or none. Without validation records it uses the domain of the last `opscrew provision` on this computer; without one, the plan's, and it says so. Without a Cloudflare token, when the token can't see the zone, or when your DNS isn't on Cloudflare, the destroy still finishes and lists the records for you to delete yourself. Delete them: the A record points at the load balancer's IP, which goes back to Google Cloud and can be given to another customer, who could then serve their own site at your domain. If you refuse the records plan or a Cloudflare call fails, OpsCrew names the records left, and a later destroy has nothing left to delete, so it won't ask again: delete them in the Cloudflare dashboard (DNS → Records). Note: Google Cloud soft-deletes Workload Identity Pools for 30 days; if you re-provision the exact same app/environment within 30 days, undelete the pool with `gcloud iam workload-identity-pools undelete <pool-id> --location=global`.
