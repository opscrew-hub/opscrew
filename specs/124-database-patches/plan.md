# Implementation plan: Database patches through provision (124)

**Status:** decided by the lead on 2027-01-01: D1 to D8 as recommended. "Decide" below marks what was open.

## Design

Two small things together; neither is enough alone (research R2, R4).

1. **Full tags** in `pins.ts` for the five images, so two versions can be compared from then on, by us and
   by Dependabot.
2. **One list of earlier pins,** `catalog/earlier-pins.ts`, widened from one PostgreSQL digest to every
   catalog image, each with the version inside. A digest on it is older than ours.

`keepNewerPins` stays the one place that decides. Each service of the Compose file is compared with the
committed service of the same name, and a job beside a database (`db-init`, `snapshot-db`, `drill-db`)
gets that database's image. Only a service the committed file lacks is looked for by its image (review of
#773: two databases of one image got each other's). For an image, in this order:

| The repository has | Result |
| --- | --- |
| the same digest as ours, under any tag of the image | committed line stays, no restart |
| another major, or another release line of MySQL, MariaDB, MongoDB or Meilisearch | committed line stays |
| a digest on the list | ours |
| a tag that names no full version (`17-alpine` against `17.12-alpine`, `latest`), digest unknown or none | committed line stays, reported |
| the same tag, digest unknown or none | committed line stays |
| anything else | the higher version wins, whatever its variant (`-alpine`, `-bookworm`) |

An image that stays is left exactly as the user wrote it, also without a digest or with Docker Hub's
prefix (`docker.io/library/`). Every service whose image does change is announced, whatever it had.

The function stays pure: no network, and `drift` gets the same answer. A second pure function compares the
two texts and returns the databases that change or were kept; the approval, the pull request and the
message read it.

An older OpsCrew is safe too: it doesn't know the newer digest, so it keeps it.

## What an existing app gets at its next provision

| The app | Result |
| --- | --- |
| Set up with 0.2.17 or older, database line untouched | The pull request moves PostgreSQL, MySQL, MariaDB, MongoDB and Valkey to this release's patch. Each restarts once at the deploy after the merge |
| Set up with 0.2.18, and our digest hasn't moved | Nothing changes |
| The same, and our digest has moved | As in the first row |
| Dependabot refreshed a release-line tag | Kept, with a message. Dependabot goes on with it |
| A newer full version | Kept |
| On the user's own Swarm | The approval says what moves; the restart comes with that approval, with no pull request. A rotation moves nothing: it sends the running images back |

Nobody gets a restart without merging a pull request or, on a Swarm, approving the deploy.

## Decisions

- **D1, Decide: which images get full tags?** Recommended: the issue's five. RabbitMQ, NATS, ClickHouse
  and Neo4j also name a line only; the list covers them as soon as their earlier digests are on it, with no
  new tags. So they get patches too, for a few lines of data.
- **D2, Decide: PostgreSQL with extensions.** Recommended: keep the tags, which have no PostgreSQL patch in
  them, and rely on the list. The pull request shows the PostgreSQL version from the list.
- **D3, Decide: an unknown digest under a release-line tag.** Recommended: keep it and say so, naming the
  line to change. Such an app has Dependabot, which goes on patching it. The alternative is to read the
  version from the image in the registry: it would move these apps as well, but adds a network call to every
  command that writes or compares files, and Docker Hub limits anonymous requests.
- **D4, Decide: pgvector 0.8.7 to 1.0.0.** Recommended: move it. 0.2.17 announced it, the deploy has the
  snapshot and the extension's update, and there is no other way to later PostgreSQL patches. 1.0 changes
  search defaults (research R5), so the pull request links pgvector's notes. The locked part becomes `pg17`.
  The cold restore and `db retire-source` then accept the listed pgvector images too.
- **D5, Decide: a snapshot before the restart (FR-12409).** Recommended: yes. It is the release's own
  snapshot, taken earlier in the same deploy, by widening `pgvectorUpgradeSnapshotStep`. It costs a longer
  deploy only when an image moved. It changes the deploy scripts, so `deploy-steps` gets a new revision.
  Without it the feature still keeps its promise. Portainer and Swarm have no such step; the guide says to
  take one first. After the review of #773: a stopped service is started and copied. One that isn't
  healthy is warned about and left out, pgvector too, since the new image may be what repairs it; once all
  are healthy the deploy takes the whole snapshot.
- **D6, Decide: keeping our pins current between releases.** Recommended: a weekly workflow that runs
  `outdated-pins.mjs --databases` and goes red when a patch is out. A red run is the lead's to handle
  already. No images are built, and the repository is public. Without it the promise holds only as often as
  someone runs the script.
- **D7, Decide: no minor updates from Dependabot for MongoDB, MySQL and MariaDB.** Recommended: yes, by
  adding them to `NO_MINOR_UPDATES`. Otherwise Dependabot can offer MongoDB 8.3 in the group "minor and
  patch". It reaches only repositories that get their `dependabot.yml` from now on, and no committed minor
  is changed.
- **D8, Decide: the order after a promotion** (standby on the app's server, updated after its primary).
  Recommended: leave it, as 057 did. PostgreSQL expects mixed minors to work, and the gap is one deploy.
  The guide says it.

## Risks

- **Many databases restart after one release,** each when its owner merges. The pull request says it; the
  changelog says it first.
- **A patch that needs a hand** (`REINDEX` in 17.12, a collation refresh after a new ICU). OpsCrew can't
  see whether an app is affected. The guide's section for that version is written with each pin refresh.
- **Ten seconds to stop** (Docker's default; OpsCrew sets no other for the databases). On a server Compose kills a database that hasn't stopped by then, and it
  recovers from its log. That is so for every restart today. A longer limit would itself recreate every
  database, so it isn't part of this.
- **A digest missing from the list** is kept and reported, never taken down. The script writes the list, so
  this needs a hand-made pin.
- **Reverting the pull request** takes the database to an older patch. MySQL supports that within 8.4;
  for MariaDB, MongoDB and Valkey no promise was found. The guide says to restore the snapshot instead.

## Constitution check

No new way to change anything: the same approval, pull request and deploy. The Swarm's approval stays
bound to the stack it sends. No secret is read. The version facts live once, in the catalog.
