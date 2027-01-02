# Tasks: The server deploys only commits the user signed (123)

Read `spec.md`, `plan.md` and `research.md` first, then 122's. Wave 1 is one pull request, `claude/123-release`. Test first. Values that
look like secrets are made in the test. Container tests run on GitHub, never on Windows.

Wave 2 is a second pull request, `claude/123-signed`, after wave 1 is merged. The founder approved its words in the constitution on
2027-01-02 (1.20.0).

## Wave 1: no runner, releases from the user's computer

- [ ] T12301 (shared: plan-schema) The setting
  - **Owns:** `packages/plan-schema/src/plan.ts` and the schema files beside it, `packages/agents/src/design/**`,
    `packages/agents/src/environments/{runner,set,add}.ts`, with tests.
  - **Accept:** FR-12301's setting. `runner: none` needs `secrets: server`. Each of the first version's limits is refused, with the
    reason and what to do, in the schema or in `design`. SC-12304: a plan without the setting renders as before.
  - **Effort:** high.
- [ ] T12302 The release script
  - **Owns:** `packages/iac-templates/src/release/**`, and the parts of `packages/iac-templates/src/workflow/{pipeline-shell,switch}.ts` that
    need a variant for an image that is only local, with tests.
  - **Depends:** T12301.
  - **Accept:** D4, FR-12305. `opscrew/runtime/release.sh` comes from `serverSteps`, with no second copy of the deploy's logic: the same
    holds, pause, checks, snapshot and automatic rollback. It runs as `deploy`. Container tests on Linux: a deploy, a release that
    doesn't start and so goes back, a held app, a full disk, and two releases at once. The old image stays for a rollback and is
    never removed as unused.
  - **Effort:** xhigh.
- [ ] T12303 The build
  - **Owns:** `packages/agents/src/release/build/**`, `packages/iac-templates/src/release/build.ts`, with tests.
  - **Depends:** T12302.
  - **Accept:** FR-12304, D3, D3a. The choice by the server's free memory; the builder's limit, which goes with its build; the files
    of the commit, never of the working folder; build values that reach no layer, log or history; another architecture; a cut
    connection while the image is sent; both sides compare the image's id. Container tests build in both places.
  - **Effort:** xhigh.
- [ ] T12304 `opscrew release`
  - **Owns:** `packages/agents/src/release/**`, `packages/cli/src/commands/release.ts`, with tests.
  - **Depends:** T12303.
  - **Accept:** FR-12303, FR-12305, D5. The list comes from the local repository, and control characters in names and messages are
    shown harmlessly. The approval is bound to the commit, the environment, the script's hash and where it is built. A script
    (`--approve <hash>`) works as elsewhere. A commit that isn't on this computer, a changed `opscrew/` that isn't committed, and a
    server whose running commit this computer doesn't know each say what to do. The run is in the audit log.
  - **Effort:** xhigh.
- [ ] T12305 `opscrew rollback` and the commands that start a pipeline
  - **Owns:** `packages/agents/src/{rollback,values,rotate,promote}/**`, `packages/agents/src/shared/deploy-run.ts`,
    `packages/agents/src/provision/steps.ts`, with tests.
  - **Depends:** T12304, and #775.
  - **Accept:** FR-12306, FR-12307. A test lists every caller that starts or follows a pipeline (research R3) and fails on one that is new.
    What can't work yet is refused by name before it changes anything.
  - **Effort:** xhigh.
- [ ] T12306 The move off the runner
  - **Owns:** `packages/agents/src/provision/**`, `packages/agents/src/runners/**`, `packages/connectors/ssh-host/src/**` (the step),
    with tests.
  - **Depends:** T12304.
  - **Accept:** FR-12302, D10, SC-12302. The order is: releases work, then the runner goes, then the host's secrets, then the deploy
    key is rotated, then the pipeline's file goes by pull request. Stopped at each step and run again. Until the last one,
    `status` and `secure` say that the protection isn't on yet, and what is missing. The way back to a runner works too.
    From #795's review: the old pipeline's file and its runner are both gone at the end, and until then a push still deploys and
    every text says so. An app with a pipeline can't be added beside an app without one on the same server. The move records the
    commit that runs, so the first release can list what changed. Code that expects a pipeline file (`provision/run.ts`,
    `workflows-update.ts`, `promotion.ts`), `deploysOnTheirOwn` and `requireBranchFree` know a plan without one.
  - **Effort:** xhigh.
- [ ] T12307 `status`, `secure`, `drift`, MCP and the guide
  - **Owns:** `packages/agents/src/{status,secure,drift}/**`, `packages/mcp-server/src/**`, `plugin/skills/**`, `docs/guide/**`,
    `docs/e2e-coverage.md`, `docs/e2e.md`.
  - **Depends:** T12305, T12306.
  - **Accept:** FR-12308. The guide says what the feature stops and what it doesn't (research R8), that a server which may be altered
    already should be replaced, and how long a release takes in each place. SC-12303 with the Git host's fake switched off.
    From #795's review: the MCP environment tools accept `none`; the guide says that `docker image prune -a` deletes the image a
    rollback needs, and that a secret under 4 characters, or one that a build prints in another form, isn't masked in its log.
  - **Effort:** high.
- [ ] T12308 A live release on a real server (in the founder's queue: it costs money)
  - **Accept:** a move off a runner, a release built in each place, one that fails and goes back, a rollback and a changed value, on
    a server with 2 GB and one with 4 GB. The steps are in `docs/e2e.md`.

## Wave 2: signed releases that the server picks up

- [ ] T12309 (shared: plan-schema, contracts) The ADR, the setting and the read key
  - **Owns:** `docs/adr/` (the next free number), `packages/plan-schema/src/plan.ts` and the schema files beside it,
    `packages/contracts/src/git-platform.ts` and the adapters of GitHub, GitLab, Forgejo and Gitea, with tests.
  - **Depends:** wave 1 merged.
  - **Accept:** the ADR names the trust boundary, each bound of Principle I's bullet and where the server enforces it. FR-12309's list
    of public keys, each with a name, only with `runner: none`; a private key in the field is refused and never repeated in the
    message. A Git host outside GitHub, GitLab, Forgejo and Gitea is refused with the reason. Read-only deploy keys can be added,
    found again and removed on all four, and a conformance test holds each adapter to "read-only".
  - **Effort:** high.
- [ ] T12310 The program on the server
  - **Owns:** `packages/iac-templates/src/release/signed/**`, with tests.
  - **Depends:** T12309.
  - **Accept:** D6, D7, D8, FR-12310, FR-12311, FR-12312. One fixed script, no value of the user's in its text. Container tests on
    Linux against a hostile Git host for each line of SC-12301, and also: a tag whose inner name or number differs; a lightweight
    tag; a tag on a tag, a tree or a file; an SSH signature with another namespace; GPG and X.509 signatures; a key that was taken
    out; another deployment's id; an expired tag, and a server whose clock is wrong; a thousand tags; a repository too large for the
    disk; names with control characters, spaces and a leading dash; a fetch that never ends; two runs at once; power lost right
    after the number is written. Nothing of a commit runs, and nothing of it is read as Git configuration, before the check passes.
    The running version stays in every case.
  - **Effort:** xhigh.
- [ ] T12311 Setting it up, changing keys, turning it off
  - **Owns:** `packages/connectors/ssh-host/src/**` (the step), `packages/agents/src/release/signed/**`, with tests.
  - **Depends:** T12310.
  - **Accept:** FR-12309, FR-12314, FR-12315, FR-12316. A host plan approved by hash installs the program, the keys and the timer and
    shows each key's fingerprint and name; nothing else changes them. The plan is offered only after a test signature passed the
    same check as on the server. A key is replaced with the Git host switched off. Turning it off removes the program, the timer,
    the read key on both sides and its folder, and wave 1's `release` works on. A rebuilt or moved server gets a new deployment id.
    Stopped at each step and run again.
  - **Effort:** xhigh.
- [ ] T12312 `opscrew release --sign`, `rollback --sign`, `status`, `secure`, `drift`
  - **Owns:** `packages/agents/src/release/**`, `packages/agents/src/{rollback,status,secure,drift}/**`,
    `packages/cli/src/commands/{release,rollback}.ts`, with tests.
  - **Depends:** T12311.
  - **Accept:** FR-12312, FR-12313, D9. The same list as `release`, then the tag made by the user's own Git with their key and pushed.
    It follows the deploy when the computer reaches the server, and says how to look when it doesn't. A release over SSH and one
    from a tag can't run at once, and neither makes the other's number invalid. `status` shows a refused tag's reason and key's
    name; `secure` and `drift` notice a changed program, key list, timer or configuration. The audit log has every signed tag.
  - **Effort:** xhigh.
- [ ] T12313 The guide
  - **Owns:** `docs/guide/**`, `plugin/skills/**`, `docs/e2e.md`, `docs/e2e-coverage.md`.
  - **Depends:** T12312.
  - **Accept:** the guide says what a signed tag proves and what it doesn't (a stolen computer, a commit the user signed without
    reading), how to make a key that needs a touch, what to do when a key is lost or stolen, and how to release without OpsCrew
    (`git tag -s`). SC-12303 for wave 2, with the Git host's fake read-only.
  - **Effort:** medium.
- [ ] T12314 A review by someone who tries to break it
  - **Depends:** T12312.
  - **Accept:** a fresh reviewer who wrote none of it, with the constitution's bullet, the ADR and a running container, tries to make the
    server run something the user didn't sign, run something twice, or stop releases for good. Every finding is fixed before the merge.
  - **Effort:** xhigh.
- [ ] T12315 A live signed release (in the founder's queue: it costs money)
  - **Accept:** on a real server and a real repository: a signed release, an unsigned and a replayed tag that are refused, a rollback
    and a replaced key. The steps are in `docs/e2e.md`.
