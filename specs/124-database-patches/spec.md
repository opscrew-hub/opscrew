# Specification: Database patches through provision (124)

**Feature:** `124` · **Target release:** 0.2.19 · **Origin:**
[#766](https://github.com/opscrew-hub/opscrew/issues/766), from
[#744](https://github.com/opscrew-hub/opscrew/pull/744)

## Goal

After updating OpsCrew, `opscrew provision` offers the database patches that release pins, in the pull
request it opens. It says which database moves from which version to which, and that it restarts once.
A database never goes to an older version, and never restarts for a change of text only.

## What exists

- Every database image is pinned by digest. A higher version in the repository is kept.
- Dependabot, where it is on, proposes newer images every week.
- The deploy updates a standby before its primary.

## What is missing

- PostgreSQL, MySQL, MariaDB, MongoDB and Valkey are pinned by release line. `provision` then keeps the
  digest in the repository, so an existing app gets no patch from it. The same holds for the PostgreSQL
  images with extensions.
- A pgvector database set up before 0.2.17 never moves at all.
- On the user's own Swarm a patch arrives, but silently, and an older OpsCrew can undo it.
- Neither the approval nor the pull request says that a database will restart.

## Functional requirements

- **FR-12401 (full versions):** OpsCrew pins the five images by full version and digest. The plan's
  version stays the release line (`17`, `8.4`).
- **FR-12402 (an older pin of OpsCrew's moves):** when the repository has an image an earlier release
  pinned, `provision` writes this release's. This covers pgvector and PostGIS, whose tags don't name the
  PostgreSQL patch.
- **FR-12403 (never down):** a database keeps its image when the repository has
  - a higher version or another major, whatever its variant, with or without a digest, or
  - a tag that names no full version, with a digest OpsCrew doesn't know (Dependabot refreshed it) or none.

  Two databases of one image are compared each by its own name.
- **FR-12404 (say what is kept):** in the second case `provision` names the database, says why it is kept
  and how to change the line by hand.
- **FR-12405 (no restart for nothing):** the same digest under another tag is no change: the committed
  line stays.
- **FR-12406 (announced):** the approval and the pull request list each database that changes, its version
  before and after, and that it restarts once at the deploy, with the link to the release notes' section of
  the guide. A version the tag doesn't show is taken from OpsCrew's list. That holds for every image that
  changes, also one OpsCrew never pinned.
- **FR-12407 (the major stays):** no patch crosses PostgreSQL's major version, whatever the extension's.
- **FR-12408 (own Swarm):** `provision` and `drift` compare with the images the Swarm runs, by the same
  rules, and the approval has the same lines. `rotate` moves no service to another image.
- **FR-12409 (a snapshot first):** on a server with release snapshots on, the deploy takes its snapshot
  before it recreates a database on another image. A failed copy stops the deploy with the old database
  running. Too little disk warns and goes on, as today (pgvector keeps stopping, on every server). A
  stopped database is started first. One that isn't healthy is warned about, doesn't stop the deploy, and
  is copied once it is healthy again.
- **FR-12410 (OpsCrew's side):** the release script lists a newer patch of each database as a patch, and
  moving a pin records the earlier one without anyone having to remember it.
- **FR-12411 (the guide and the changelog):** what arrives how, how to take a kept database further, and
  that reverting the pull request takes the database back.

## Out of scope

- New major versions, and choosing a patch in the plan.
- Patches without a merge by the user, or outside a deploy.
- AWS's database machines, which keep the image they were created with, and managed databases.
- Running `REINDEX` or other steps a release note asks for.
- Reading a digest's version from the registry (plan D3).

## Success criteria

- **SC-12401:** for each of the five images, a Compose file from 0.2.17 gets this release's image from
  `provision`, and the pull request names both versions.
- **SC-12402:** a file from 0.2.18 with an unchanged digest stays byte for byte as it is.
- **SC-12403:** a file with a newer full version, and one with an unknown digest under a release-line tag,
  keep their image; only the second gets a message.
- **SC-12404:** a pgvector 0.8.7 and a PostGIS database get this release's image; `pg17` never becomes
  `pg18`.
- **SC-12405:** an older OpsCrew leaves the newer database on a Swarm as it is.
- **SC-12406:** on a real server, the data is unchanged after the patch and the time without the
  database is recorded.
