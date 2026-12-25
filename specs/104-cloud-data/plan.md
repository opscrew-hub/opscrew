# Plan: 104

Facts and sources: `research.md`. Code goes in `packages/agents/src/{snapshot,retarget}`, the
clouds' packages under `packages/providers`, and `packages/iac-templates` for the scripts.

## Decisions

1. **A data task does the work, inside the app's network.** It is one container that runs once and
   ends. Its image is the engine's own, by digest, the same the catalog uses. Its script comes from
   OpsCrew's templates. It has four jobs: `check` a database, `copy` one database into another,
   `dump` a database to a bucket, `load` one from a bucket.
   - **Where:** a Fargate task on AWS, a Container Apps job on Azure, a Cloud Run job on Google
     Cloud. On a cloud server with Compose, the same container runs on that server, through the
     channel its deploys use.
   - **Installed by `provision`** with the app's infrastructure, for apps with a managed database.
     It costs nothing while it doesn't run. An app without it is told to run `opscrew provision`.
   - **Access:** its own identity, which reads the database's login and one prefix of one bucket.
     The database's network rules name it. Nobody can start it from outside the account.
   - **Why:** the database is private and stays private, so nothing on the user's computer can reach
     it.
2. **A restore copies data; it never swaps the instance.** RDS and Azure restore only into a new
   instance. Swapping it in would change the address or need surgery on the Terraform state, and a
   plain apply halfway could destroy the live database. So: restore the snapshot into a throwaway
   copy, copy its data into the live database, remove the copy. All three clouds work the same way.
   Google can restore in place, but that overwrites the database at once and has no way back while
   it runs, so OpsCrew doesn't use it.
3. **PostgreSQL gets its data beside the old data, then swaps by name.** The data task loads into a
   new database in the live instance, closes the app's connections, renames both, and lets the app
   in again. The app is away for seconds. The old one is dropped once the app answers; if it
   doesn't, the names go back. Free space is checked first, and without room for both the plan says
   that it uses MySQL's way.
4. **MySQL has no rename.** The app's user is locked out, the database is emptied and loaded, and
   the user is let in again. The app is away while it loads. If the load fails, it runs again from
   the throwaway copy, which stays until the load succeeded or the user undoes the restore.
5. **The way back is prepared first.** AWS and Google: a snapshot by hand, waited for. Azure: the
   same, except on the burstable size, which takes none; there the way back is the cloud's point in
   time just before the restore, and the plan says so.
6. **A run can stop at any step.** The throwaway copy's name comes from the app, the environment and
   the snapshot. A record beside the state says which step is done. A rerun with the same snapshot
   goes on; another snapshot first removes what's left. Waits use the clouds' real times: every 15
   seconds, for up to two hours.
7. **A drill is a restore's first half.** Throwaway copy, `check` (every table is read, and counted
   per database), removal. It proves that the snapshot restores and can be read. It doesn't start
   the app, and says so. The three existing `run*RestoreDrill` functions get the right wait, network
   rules, size and private DNS.
8. **Snapshots:** `delete` follows the server's plan and typed id. `schedule` has no `off` and no
   other rhythm than the clouds' daily backup: `--keep <days>` goes into the plan and reaches the
   cloud at the next provision. The report names what else it asks for as not available there.
9. **Files:** object versioning is on in all three buckets, with old versions kept as long as the
   database's backups. One routine for all three: list versions, find each object's version at the
   moment, copy it on top, and put a delete marker on what didn't exist then. The user approves the
   counts and the first names.
10. **Moves get their own flow,** as sites have (`site.ts`), because a cloud has no Docker volumes
    for `MoveSide` to carry. It reuses the switch, the hold page, the record, `--finish` and `--abort`.
    - **To a cloud:** the new plan and its infrastructure; the first deploy, held until its data is
      there; a trial copy while the old side serves; the window (old app stopped, dump, load, files,
      release command, health check); the switch. The dump goes from the server into the bucket by
      a signed address that lives for the window only, and is deleted after the load.
    - **From a cloud:** the same, with `dump` in the cloud, and the server's own restore loads it.
    - **Refused before anything is made:** other services, MariaDB to MySQL and back, a newer engine
      version to an older one, extensions the other side doesn't have, and data folders where the
      cloud's compute has no disk. A cache starts empty, and the plan says so.
12. **The release command runs as the data task does,** but in the app's own image and with the
    app's identity and settings: a Fargate task, a Container Apps job, a Cloud Run job. The deploy
    workflow starts it after the image is pushed and before the new version is live, and waits for
    it. On a cloud server with Compose (EC2, an Azure virtual machine, Compute Engine), the deploy
    runs it in a container beside the app, with the same 30 minutes, the same cleaning of its output
    and the same last lines. On Azure and Google Cloud it has a step of its own before the one that
    starts the new version, and on EC2 the start script ends when its connection is gone, so a run
    cancelled during the command starts no new version. Known secrets are masked as they are, with
    JSON's escapes, and as the longer texts inside a JSON secret, before a line is cut to 1000
    characters; other encodings aren't recognised. Lambda and Lightsail refuse a release command at
    design. On AWS the wait for an earlier command is a step of its own, and a deploy with a release
    command signs in again before a sign-in to AWS or Azure can end. On Compute Engine both of its
    steps take the same lock.
11. **Not built:** a scheduled drill (it would create paid instances with a standing approval), a
    restore of a cloud server's disk, and moves between two clouds. Each is refused in one sentence.

## Safety

- Principle I: every path has a plan, its hash and the approval. Overwriting data needs the typed
  name. No standing approval is added.
- Principle IV: logins reach the data task by the cloud's secret reference, never as a value in its
  definition. Its output is counts and fixed words. An error text is redacted before it is cut.
- The throwaway copy keeps production's data and logins. It has its own network rule with no way in
  except the data task, and no public address.

## Decided while building (T10401, 2026-12-25)

- **Azure dumps and loads only during a move.** OpsCrew's policy refuses a storage account that is
  open to the internet, and a private one needs a private endpoint that costs about $7 a month. So
  the data task there has `check`, `copy`, `finish` and `undo`, which restores and drills need. A
  move takes the dump another way ("Decided before the moves"). The policy stays as it is.
- **Azure App Service and VM + Compose get the task on request.** It needs a Container Apps
  environment of its own there, about $22 a month, so it exists only with
  `--set network.dataSubnetCidr=…`. A restore or drill without it says so, with the price. On
  Container Apps it runs in the app's environment and costs nothing while idle.
- **AWS: a release that changes the task's script or image asks for the typed confirmation,** since
  a new task definition replaces the old one. The rule for destroys isn't loosened for it.
- **AWS without a NAT gateway: the task has a public address for outgoing traffic only,** with no
  rule that lets anything in. The guide says so.
- **The login reaches the task when a run starts and is deleted after it,** so whoever can start the
  task without OpsCrew (on Google Cloud the deploy identity can) gets one without a login.
- **Two more jobs, `finish` and `undo`,** for the way back of decision 3.

## Decided before the moves (T10405, 2026-12-25)

- **Two separate sides.** During a move the new side has its own infrastructure folder and its own
  local records, so the two never share a state file, passwords or a plan. `--finish` moves the new
  side to the normal place and runs the existing destroy on the old plan; `retarget.from` keeps the
  whole old plan for `--abort`.
- **Order:** all refusals; provision without the app's DNS record; a trial copy; deploy and check at
  the cloud's own address; the approval of the DNS plan, before the window, so that refusing it can't
  leave the app offline; the window (stop, dump, load, files, deploy with the release command, check);
  the switch.
- **The dump reaches Azure through the app's own container registry,** which already takes images
  from outside. The first design, a throwaway storage account that admits only the old server's
  address, needed an exception in the policy against public storage accounts, and it failed for an old
  server in the same region or with IPv6 only. Now the old server pushes with a short-lived token for
  one repository made for the move. The dump is encrypted before it leaves, with a key made for the
  move, because the deploy's and the app's identities can read the registry; its hash is checked
  before the load. The repository and the key are deleted on every path. AWS and Google Cloud take
  the dump at a signed address of the app's bucket. To be confirmed in Microsoft's documentation
  before it is built.
- **After the switch, `--abort` loses what the app wrote at the cloud since then.** The typed
  confirmation says so.
- **Azure's certificate** may come only once the domain points there. The plan then says how long
  HTTPS is away; confirm it in Microsoft's documentation first, and avoid it if there is a way.
