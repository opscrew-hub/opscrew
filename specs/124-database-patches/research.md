# Research: Database patches through provision (124)

Read in the code of `main` at `2bd24ac76` and on the named pages, 2027-01-01. Paths are under
`packages/` unless they start with `docs/`. Nothing was run on a server. Image facts come from Docker
Hub's tag API and the images' own configuration in its registry.

## The pins

**R1, one table, one place that reads it.** `IMAGES` in `iac-templates/src/pins.ts:65-77` and `:164-203`.
`serviceImageKey` picks `postgres`, `pgvector` or `postgis` from the plan's extensions
(`iac-templates/src/catalog/index.ts:70-80`), and every renderer asks `serviceImageRef`: servers
(`runtime/components.ts:432`), Portainer (`portainer-target/stack.ts:298`, `snapshots.ts:188`), Swarm
(`swarm/snapshots.ts:1369`), snapshots and drills (`workflow/snapshots.ts:256`). Two more users have
their own copy or reference: Gitea's database (`gitea/compose.ts:155`) and AWS's database machine
(`providers/aws/src/ec2-db.ts:142-173`).

**R2, what each tag says today, and what is inside:**

| Image | Tag in `pins.ts` | First release to 0.2.17 | 0.2.18 | Full tag with the same digest as 0.2.18 |
| --- | --- | --- | --- | --- |
| PostgreSQL | `17-alpine` | 17.11 (`eee6c6e1`) | 17.12 (`84962f84`) | `17.12-alpine` |
| MySQL | `8.4` | 8.4.13 (`76f03588`) | 8.4.13.1 (`40cbe63f`) | `8.4.13`, `8.4.13.1` |
| MariaDB | `12.3` | 12.3.3 (`99c125f1`) | 12.3.4 (`b34e1f2b`) | `12.3.4` |
| MongoDB | `8.0` | 8.0.34 (`4a4ab5d4`) | 8.0.40 (`409c6c0c`) | `8.0.40` |
| Valkey | `8-alpine` | 8.1.10 (`081c2f5c`) | 8.1.13 (`082126f4`) | `8.1.13-alpine` |
| Redis | `8.10.2-alpine`, then `8.10.5-alpine` | 8.10.2 | 8.10.5 | has one already |
| pgvector | `0.8.7-pg17-trixie` (before 0.2.17), then `1.0.0-pg17-trixie` | PostgreSQL 17.12 in both | the same | none names the PostgreSQL patch |
| PostGIS | `17-3.7-alpine` (since 0.2.12) | PostgreSQL 17.12, PostGIS 3.7.0 (`357cbb8c`) | the same versions, rebuilt (`5e7de529`) | none |

- Sources: `git show <tag>:packages/iac-templates/src/pins.ts`;
  [postgres](https://hub.docker.com/_/postgres/tags), [mysql](https://hub.docker.com/_/mysql/tags),
  [mariadb](https://hub.docker.com/_/mariadb/tags), [mongo](https://hub.docker.com/_/mongo/tags),
  [valkey](https://hub.docker.com/r/valkey/valkey/tags),
  [pgvector](https://hub.docker.com/r/pgvector/pgvector/tags),
  [postgis](https://hub.docker.com/r/postgis/postgis/tags). The version inside is the image's own
  `PG_VERSION`, `MYSQL_VERSION`, `MARIADB_VERSION`, `MONGO_VERSION` or `VALKEY_VERSION`.
- **A tag can move under the same version.** MySQL's `8.4.13` now names the image of 8.4.13.1. So even a
  full tag doesn't always tell two digests apart.
- RabbitMQ (`4.3`), NATS (`2.15-alpine`), ClickHouse (`26.3`) and Neo4j (`2026.09-community`) also name a
  release line only (`pins.ts`). They have the same gap, outside the issue's list.

## What decides which pin an app gets

**R3, `keepNewerPins` (`iac-templates/src/pins-carry.ts:61-98`) compares the committed file with the
rendered one.** Every file OpsCrew writes goes through it (`agents/src/shared/files.ts:193-207`).
- The same tag: the committed digest stays (`:68`). This is the whole gap: `postgres:17-alpine` stays on
  the digest of the day the app was set up.
- Otherwise the higher tag wins, and a major version stays for the locked images (`:70`).
- So an app that runs a newer full version keeps it already.

**R4, moving the pins to full tags alone would break the promise.** `17-alpine` counts as lower than
`17.12-alpine` (missing numbers are zero, `:29-31`). An app whose Dependabot already brought `17-alpine` to
the build of 17.13 would be taken **down** to OpsCrew's 17.12. Nothing in the file says which patch a
digest holds.

**R5, pgvector is held back for good.** pgvector is in `EXTENSION_NO_MAJOR_UPDATES`
(`dependabot/index.ts:56-59`), and the rule reads the major from the front of the tag, which is the
extension's (`0` against `1`), not PostgreSQL's (`-pg17`). Databases set up before 0.2.17 stay on
0.8.7 although the changelog of 0.2.17 announced 1.0.0 and the deploy has a snapshot and an
`ALTER EXTENSION … UPDATE` step for it. pgvector publishes each new image with the extension's newest
version, so such an app would get no PostgreSQL patch either. Two commands also accept only this
release's pgvector image and refuse an app on 0.8.7: the cold restore
(`agents/src/snapshot/cold-postgres.ts:128`) and `db retire-source`
(`agents/src/provision/postgres-rebuild-retire.ts:339`). Found by reading, not reproduced.
- pgvector 1.0 changes search behaviour: iterative scans are on by default for HNSW, and IVFFlat's default
  number of probes is now `sqrt(lists)`; some filtered queries should be rewritten first
  ([README](https://github.com/pgvector/pgvector#upgrading)).

**R6, a list of earlier digests exists in two places,** each for another reason: `addons/earlier-pins.ts`
and `catalog/earlier-pins.ts` (one PostgreSQL digest, read by `provision/postgres-rebuild-host.ts:358`). A
committed digest on such a list is older than the release that lists it. That answers R4 for every app
Dependabot never touched, without the network.

## What the user sees

**R7, how the change arrives.** `provision` compares the files, asks for one approval that lists paths
(`agents/src/shared/files.ts:519-524`), and opens or updates the pull request, whose text groups paths
("The runtime the app runs with", `agents/src/provision/publish.ts:1411-1483`). Neither names an image or a
restart; the guide says so (`docs/guide/supply-chain.md:103-122`). `wording.note` and `appNote` are existing
places for such a sentence.

**R8, other commands that write the Compose file bring a new pin along too,** as they do Caddy's today.

**R9, Dependabot.** Where the repository had no configuration, OpsCrew adds a weekly one that covers the
Compose folders of each environment (`iac-templates/src/dependabot/index.ts:88-94`, `:200-209`): minor and
patch grouped, no major for the locked images (not Valkey). The user owns the file afterwards. It sees
nothing of an app on the user's own Swarm (`:200-202`), nor of another Git host than GitHub.
- With `17-alpine@…` it refreshes the digest; with `17.12-alpine@…` it proposes `17.13-alpine`.
  **Unverified** on GitHub's pages; it is what our guide says and what #744 saw.
- MongoDB, MySQL and MariaDB may be offered another minor (MongoDB 8.3 exists:
  [release notes](https://www.mongodb.com/docs/manual/release-notes/8.0/)). That is so today as well.

## What a changed image does

**R10, a server.** The deploy pulls every image first (`iac-templates/src/workflow/switch.ts:4350`), then
runs `docker compose up -d --no-deps --wait` for the services (`:4288`), then the release command, then
the app's switch. Compose recreates a container whose configuration or image changed and keeps its volumes
([Docker](https://docs.docker.com/reference/cli/docker/compose/up/)). So:
- the database is away from its stop until it is healthy, with the download already done. The guide says
  "usually for a few seconds"; **nobody measured it**;
- the old version of the app runs meanwhile and must reconnect by itself;
- a changed tag with the same digest also counts as a change, and would restart the database for nothing.

**R11, no snapshot comes first.** The release snapshot is taken after the services restarted
(`switch.ts:4383`). Only a pgvector database gets one before (`workflow/snapshots.ts:2068-2108`), which the
release snapshot then doesn't repeat (`:2042`). Extra servers take theirs before (`switch.ts:4655-4660`).

**R12, a standby (057).** A standby's server is updated before the primary's
(`iac-templates/src/workflow/index.ts:2147-2151`), which is PostgreSQL's advice: different minor releases
most likely work but aren't formally supported, so update the standby first
([docs](https://www.postgresql.org/docs/17/warm-standby.html)). Both read the same rendered image. After a
promotion, with the standby on the app's server, the order is reversed; 057 accepted that
(`specs/057-database-replicas/plan.md`, follow-ups).

**R13, several servers.** Each runs its own Compose file from the same pull request, in one deploy, before
the app's switch. A failure there stops the deploy.

**R14, Portainer.** The stack template is a committed file, so the same rule and the same pull request
apply. Portainer recreates the changed database; no snapshot is taken first.

**R15, the user's own Swarm.** There is no committed file: `provision` renders the stack from the pins
(`agents/src/own/swarm.ts:499-518`) and sends it after an approval. A new pin therefore arrives today,
unannounced, and nothing compares versions: an older OpsCrew on another computer takes the database down.
The running images can be read (`swarmServiceVersions`, `connectors/ssh-host/src/swarm.ts:774-795`).
Databases stop before the new one starts (`iac-templates/src/swarm/stack.ts:19`).

**R16, encrypted data (081).** Only the folder differs. The volume stays open while a container is
recreated. When it is locked, the deploy refuses (`switch.ts:2016-2018`). Nothing to build.

**R17, snapshots, restores and drills.** The databases are copied as dumps and Valkey and Redis as `.rdb`
(`workflow/snapshots.ts:240-250`). The check that refuses another image covers only services copied as
files (`agents/src/snapshot/restore-checks.ts:222-243`), so a copy from another patch restores. A drill
uses the app's own Compose file, so it runs the same patch as the app.

**R18, a code rollback keeps the database's image,** since it uses the branch's current files. Reverting
the pull request in Git does take the database's image back.

**R19, AWS's database machine** keeps the image it was created with (`docs/guide/supply-chain.md:147`).
Gitea's own database follows OpsCrew's pin through Gitea's host plan.

## Versions: what each project promises

- **PostgreSQL:** minor releases at least every two months; no dump needed, but "always read the release
  notes first" ([policy](https://www.postgresql.org/support/versioning/)). 17.12 asks some users to
  `REINDEX` ([notes](https://www.postgresql.org/docs/release/17.12/)). The image's Alpine and ICU versions
  can change with a patch, which can need a collation refresh (already in the guide).
- **MySQL:** an in-place upgrade within 8.4 is supported
  ([upgrade paths](https://dev.mysql.com/doc/refman/8.4/en/upgrade-paths.html)). So is an **in-place
  downgrade** within 8.4, contrary to what we assumed
  ([downgrading](https://dev.mysql.com/doc/refman/8.4/en/downgrading.html)).
- **MariaDB:** a minor upgrade doesn't change the data dictionary; running `mariadb-upgrade` is still
  recommended as a check; the way back is a backup
  ([docs](https://mariadb.com/docs/server/server-management/install-and-upgrade-mariadb/upgrading/upgrading-between-minor-versions-on-linux)).
- **MongoDB:** replace the binary and restart, with a current backup
  ([patch upgrades](https://www.mongodb.com/docs/manual/tutorial/upgrade-revision/)). Going down a patch:
  **unverified**. `requireMongoKernel` covers the kernel limits.
- **Valkey:** patch and minor upgrades are meant to be safe; nothing is promised for going down
  ([releases](https://valkey.io/topics/releases/)).

## Who keeps the pins current

**R20, a person, before each release:** `outdated-pins.mjs`, then the steps in `docs/releasing.md:69-116`.
No schedule and no Dependabot covers the images (`.github/dependabot.yml` has the actions only).
- **The script would miss PostgreSQL patches after this change.** `sameLine`
  (`iac-templates/scripts/outdated-pins-lib.ts`) treats a version of two numbers as a line, so
  `17.12-alpine` to `17.13-alpine` would be listed as `newer`, which the steps say to leave alone.
- It can't see a PostgreSQL patch in pgvector's or PostGIS's image except as a new digest or tag.

**R21, the plan's version field is unaffected.** `checkServiceVersion` compares at the plan's precision
(`catalog/index.ts:118-134`), so `17` and `8.4` still match. Live-test helpers use `pinnedVersion` as the
plan's version and would write `17.12`; they should use `defaultVersion`.
