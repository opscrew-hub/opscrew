# Feature 104: Restore, restore drills and moves on AWS, Azure and Google Cloud

**Status**: planned for 0.2.18. **Issue**: [#541](https://github.com/opscrew-hub/opscrew/issues/541).
**Input**: found while building #531: features 034, 038 and 039 count these commands as built, and
none of them works for an app on a cloud. Builds on #540, which makes an app with a database work
there at all.

## User stories

**US1 (P1): put a snapshot back.** "I deleted rows by mistake. `opscrew restore <id>` brings back
the database of my app on AWS, as it does on a server."

1. **Given** a snapshot of the app's managed database, **when** the user approves its restore,
   **then** the live database holds the snapshot's data, at the same address with the same login,
   and the app answers.
2. **Given** a restore that fails at any step, **then** the app runs on the data it had, and a
   second run goes on or starts again without leaving a paid copy behind.
3. **Given** files in the app's bucket, **then** the user can put them back to the snapshot's time,
   with the database or alone.

**US2 (P1): prove that a snapshot restores.** `opscrew restore --drill` restores into a throwaway
copy that nothing outside reaches, reads all of it, says what it found, and removes the copy.

**US3 (P2): keep snapshots in order.** `opscrew snapshot delete` deletes a snapshot taken by hand,
and `opscrew snapshot schedule` shows and changes how long the cloud keeps its daily ones.

**US4 (P2): move the app** from a server to a cloud and back with `opscrew retarget`, data included,
with the old side untouched until `--finish`.

**US5 (P1): migrate the database with each deploy.** The app's release command
(`app.releaseCommand`, for example `prisma migrate deploy`) runs before a new version goes live, as
on a server. Today nothing runs it on a cloud, and `design` only warns (#540).

## Requirements

- **FR-10401** Every change needs a plan and an approval bound to its hash. A restore and a move
  also need the typed name, as on a server. A drill's plan names what it creates and its price.
- **FR-10402** A restore never replaces, renames or re-creates the live database's instance. Its
  address, its login, its settings and the Terraform state stay as they are.
- **FR-10403** Before a restore overwrites anything, the present data can be brought back: from a
  snapshot taken first, or from the cloud's point in time where a snapshot by hand isn't possible.
  The user is told which one, by its id or time.
- **FR-10404** The app stops for as short a time as the engine allows. The plan says how long the
  last comparable step took, or that OpsCrew doesn't know.
- **FR-10405** A throwaway copy has no public address. On AWS it accepts connections only from
  OpsCrew's data task; on Azure and Google Cloud it sits in the app's private network, and the
  approval says so. OpsCrew removes it in every outcome and checks that it's gone. When it can't, it says
  so with the copy's name and the command that removes it, and every later run tries first.
- **FR-10406** No database password, dump or signed address appears in a plan, a log, a report, the
  Terraform state or a process list.
- **FR-10407** Files go back to a moment by object versions. The plan counts the files that change,
  come back and are removed. A removed or replaced file keeps its version for as long as the bucket
  keeps versions.
- **FR-10408** `snapshot delete` deletes only a snapshot taken by hand, of this app's database.
  Automatic ones are left to the cloud, and OpsCrew says until when it keeps them.
- **FR-10409** `retarget` moves an app with at most one PostgreSQL or MySQL database, a cache, and
  files in a bucket. Before it creates anything, it refuses an app with other services or with a data
  folder of its own (SQLite too: no cloud target keeps one), and names them and the way that exists.
- **FR-10410** A move's data copy can be repeated. Until the switch, the old side serves. Until
  `--finish`, `--abort` brings the old side back.
- **FR-10413** A new database on the three clouds gets the same engine version as on a server
  (PostgreSQL 17, MySQL 8.4), so that a move isn't refused for an older one. A database that exists
  keeps the version it has: no provision upgrades or replaces it.
- **FR-10412** On every kind of compute on the three clouds, a deploy runs `app.releaseCommand` once,
  in the new image, with the app's settings and network, before the new version gets traffic. When
  it fails or takes too long, the deploy stops, the old version keeps serving, and the run shows the
  command's last lines, redacted. Two deploys never run it at the same time.
- **FR-10411** What isn't built is refused with a clear sentence: a scheduled drill, a restore of a
  cloud server's disk, and a move between two clouds.

## Success criteria

- **SC-10401** For each cloud and engine, a test runs the command from its options to the cloud's
  calls, against fakes that keep state: a restore, one that fails at each step, and its rerun.
- **SC-10402** After every tested outcome, the fake cloud holds no throwaway copy, or the run said
  so.
- **SC-10403** A container test runs the data task's own scripts against real PostgreSQL and MySQL
  containers: two databases in, the live one replaced, and its owner, grants, sequences and
  extensions as before.
- **SC-10404** The live test's steps are in `docs/e2e-coverage.md` for the founder. Nothing in this
  feature was tried in a real account.
