# Tasks: Database patches through provision (124)

One pull request, `claude/124-database-patches`. D1 to D8 of `plan.md` are
decided as recommended. Part A is T12401 to T12404, part B the rest.

- [ ] T12401 The pins, the list and the rule
  - **Owns:** `packages/iac-templates/src/pins.ts`, `src/pins-carry.ts`, `src/catalog/earlier-pins.ts`,
    `src/index.ts`, `packages/providers/aws/src/ec2-db.ts` (the same refs), and the tests and snapshots
    these change; `packages/cli/test/live/**` where a helper takes its plan's version from
    `pinnedVersion`.
  - **Accept:** FR-12401 to FR-12403, FR-12405 and FR-12407; D1, D2 and D4. The list has every digest of a
    catalog image that a release pinned under a tag we still use or replace, read from the release tags,
    with the version inside. One test per row of the plan's table, for each of the five images, pgvector
    and PostGIS, and one with this release's text as the older side. Existing callers of
    `EARLIER_POSTGRES_PINS` keep their meaning.
  - **Effort:** high.
- [ ] T12402 Say what moves, what stays and what restarts
  - **Owns:** `packages/iac-templates/src/pins-carry.ts` (the comparing function),
    `packages/agents/src/shared/files.ts`, `packages/agents/src/provision/{publish,run,own,portainer-flow}.ts`,
    with tests.
  - **Depends:** T12401.
  - **Accept:** FR-12404 and FR-12406, SC-12401 to SC-12403. The lines are in the approval, in a new and an
    updated pull request, for a server, extra servers, a standby and Portainer. Without a changed database
    the texts are as today.
  - **Effort:** high.
- [ ] T12403 The user's own Swarm
  - **Owns:** `packages/agents/src/own/swarm.ts`, `packages/agents/src/provision/own-swarm.ts`,
    `packages/agents/src/drift/own-swarm.ts`, `packages/agents/src/rotate/own-swarm.ts`,
    `packages/agents/src/retarget/sides/portainer.ts`, `packages/iac-templates/src/pins-carry.ts`, with
    tests.
  - **Depends:** T12402.
  - **Accept:** FR-12408, SC-12405. Every stage of the stack names the same image. A first deploy behaves as
    today. When the stack exists but its images can't be read, provision and rotate stop before anything
    changes, say why and what to do next, and drift says that it couldn't compare. The approval's hash
    covers the stack that is sent.
  - **Effort:** high.
- [ ] T12404 pgvector images of earlier releases in the cold restore and `db retire-source` (D4)
  - **Owns:** `packages/agents/src/snapshot/cold-postgres.ts`,
    `packages/agents/src/provision/postgres-rebuild*.ts`, with tests.
  - **Depends:** T12401.
  - **Accept:** both first have a failing test with 0.8.7, then accept it and run that same image
    everywhere they now use this release's. An image not on the list is still refused.
  - **Effort:** medium.
- [ ] T12405 The snapshot before the restart (D5)
  - **Owns:** `packages/iac-templates/src/workflow/{snapshots,switch}.ts`,
    `packages/iac-templates/src/markers/index.ts`, with tests and snapshots.
  - **Accept:** FR-12409. One snapshot per deploy, not two. Nothing runs when no image moved, on a
    rollback, a canary or a first deploy. The script stays within GitHub's limit. A container test on GitHub
    takes a database from the earlier digest to this one and finds its rows.
  - **Effort:** high.
- [ ] T12406 OpsCrew's side (D6, D7)
  - **Owns:** `packages/iac-templates/scripts/**`, `packages/iac-templates/src/outdated-pins.test.ts`,
    `packages/iac-templates/src/dependabot/**`, `.github/workflows/database-pins.yml`,
    `docs/releasing.md`.
  - **Depends:** T12401.
  - **Accept:** FR-12410. `17.12-alpine` to `17.13-alpine` is a `patch`. `update-pins.mjs` adds the image
    it replaces to the list, with the version inside, and running it twice adds nothing. The workflow has
    read access only. The release steps name what is left to do by hand: the release notes.
  - **Effort:** medium.
- [ ] T12407 The guide and the changelog's entry
  - **Owns:** `docs/guide/supply-chain.md`, `docs/guide/databases.md`, `docs/guide/docker-swarm.md`,
    `docs/guide/portainer-target.md`, `docs/e2e-coverage.md`, `docs/e2e.md`.
  - **Depends:** T12402, T12403, T12405.
  - **Accept:** FR-12411. "When an image changes" matches the plan's table. `databases.md` names the current
    pgvector tag. The changelog's text is in the pull request's description for the lead.
  - **Effort:** low.
- [ ] T12408 (live, the founder, after the release) A patch on a real server
  - **Accept:** SC-12406. An app with PostgreSQL and a standby, set up with 0.2.17, then `provision` with
    this release: the pull request names both versions; after the merge the standby restarts before the
    primary, a counted table is unchanged, and the seconds without the database are recorded in
    `docs/e2e-coverage.md`. It costs two small servers for about an hour.
