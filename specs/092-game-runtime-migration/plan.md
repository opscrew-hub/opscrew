# Implementation Plan: Move a game server between Docker and native LinuxGSM (092)

**Issue:** #371 · **Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md)

## Summary

- **One command.** `opscrew game migrate` moves one app's game to the runtime the plan now names,
  on the server it runs on. `--finish`, `--abort` and `--discard` end it.
- **A map, not a guess.** Both runtimes keep the whole game in the LinuxGSM home. The move carries
  that home minus what each runtime makes again, and renames LinuxGSM's config folder (research.md
  R4). The same table drives the preview, the backup and the copy.
- **Order on the server.** Hold the source stopped. Back up what is carried and verify the backup.
  Lay the world into the destination as its owner. Start it, and check it from outside and on the
  server. A failed check rolls back on its own. Nothing is deleted before `--finish`.
- **Host plans, approved by their hash.** Every server change is a `game-migrate` host step, or the
  `linuxgsm` step with a new `seedFrom` param. The rollback's plan is approved with the cutover.
  The finish and `--discard` need `allowDestroy` and the app's name typed.
- **Reuse.** Retarget's move marker holds a Docker game. Its pull request and deploy helpers
  publish the new files and start a Docker destination. 090's A2S codec makes the outside check.
- **Plans without a migration** render byte for byte as today.

The move ends the bare-metal amendment's "no game data migration". It waits for the founder (spec
"Needs the founder"; "The ADR 0043 amendment" below). No code of this feature merges before the
lead records the founder's answer (T9201).

## Technical Context

- **Language:** TypeScript (strict ESM). The server side is POSIX shell in host-plan scripts, as
  every host step is today.
- **Server tools:** GNU tar, `sha256sum`, `systemctl`, `ss`, `runuser`, `flock`, and Docker Compose
  for a Docker side. All of them are on the servers OpsCrew supports (Debian and Ubuntu).
- **Dependencies:** `@opscrew/server-agent` becomes a workspace dependency of `@opscrew/agents`,
  for 090's A2S exchange (T9203, the lead's). No outside dependency.
- **Builds on:**
  - 082: the `linuxgsm` step, its removal, the native agent;
  - 090: `gameServer.agent.query` and the A2S codec (T9003, T9004);
  - retarget: the move marker, `proposeDeployFiles`, `markerWorkflowStop`, `runDeployWorkflow`;
  - 081: the guard pattern of `crypt/guard.ts`.
- **Testing:** Vitest.
  - Host scripts run against a fake `RemoteExec` with recorded commands, as `linuxgsm.test.ts`
    does.
  - The agents' flows run on fakes of the server, GitHub and the A2S socket.
  - Two Docker-gated tests: the host steps in containers (T9217) and two game apps on one host
    (T9216).

## Constitution Check

- **I (Safety gate).**
  - Every server change is a host plan approved by its hash. The params bind the app, both
    runtimes, their folders, the server script, the image's digest and the public ports.
  - The automatic rollback is a host plan approved with the cutover, before the first change. It
    never deletes.
  - The finish and `--discard` are destroys: `allowDestroy` and the app's name typed.
  - The change to ADR 0043's bare-metal text is the founder's (T9201).
- **II (The user owns everything).** The backup, the state file and both copies stay plain files on
  the user's server. Nothing goes to OpsCrew's services.
- **IV (Secrets never leak).** Credential files are copied as bytes and never read, parsed or
  logged. The state file and every reply carry names, sizes and hashes only.
- **V (Deterministic first).** No model is involved. The map, the checks and the scripts are fixed
  code.
- **VI (Contracts first).** The plan field is its own lead task (T9202). The layout map is one table
  in `@opscrew/connector-ssh-host`'s root export. No `packages/contracts` change.
- **VII (Test first).** Every task starts with failing tests on synthetic fixtures, interruption at
  each step included.
- **X (Lean dependencies).** No new outside dependency.

## Lead decisions

From the issue (#371, the acceptance criteria), recorded here so implementers read them from the
repository:

- **Both directions,** with known layouts only. Unknown layouts and missing prerequisites are
  refused before any change.
- **The preview** shows both layouts, compatibility, disk space, the destination's ownership,
  ports, downtime, the verified backup and the rollback.
- **The approval** binds the instance, the source and the destination.
- **The order:** stop the source before its ports change hands. Copy only mapped saves, configs,
  mods and game identity. Keep credentials safe. Keep the original data.
- **The check:** the destination starts, loads the intended world and answers the game and query
  checks. On failure, release the destination's ports and restore the source.
- **Deleting the source** needs its own approval.
- **A Docker destination:** tests of two apps on one host, two of one game and two different games.
  Distinct names, volumes, secrets, memory limits and ports, and advertised endpoints that match.
  An update, a rollback or a removal of one leaves the other alone.
- **A native destination** that would share its server is refused, and a separate one is offered.
- **Interruption and retry** are tested both ways. Fresh installs stay independent.
- **Out of scope:** shared writable game files, several instances in one container, automatic
  replica scaling.
- **Order and release.** The founder set the game-server order on 2026-12-15 and put 089 to 093 in
  0.2.18 on 2026-12-17. The roadmap numbers this feature 092.

Confirmed by the lead on 2026-12-18 (spec "Open questions for the lead", each as recommended; the founder approved the command name `game migrate` and the ADR 0043 amendment on 2026-12-18):

- **The command and its flags** (spec FR-9280), with the direction taken from the plan.
- **Same server only.** A move to another server is `opscrew retarget` first.
- **The carried set** is the home minus what is made again (D2), the game build included.
- **Which games:** the rule of FR-9212 with the denylist `hytserver` (D3).
- **Backups stay behind** and go at the finish. The move's backup is deleted at the finish too.
- **The outside check** runs from the owner's computer with 090's codec (D8).

## Decisions

### D1. Same server, and the plan names the direction

- **The owner sets the new runtime the usual way:** `game.runtime` in `opscrew/declared.yaml` and
  `opscrew design`, or `opscrew/plan.yaml` by hand. Design fills what the runtime needs, such as a
  native game's `aptPackages`. The command never guesses them.
- **The source** is the plan committed on the deploy branch (`plan.cicd.branch`) on GitHub: the plan
  the server runs. The server's inspection must agree with it. **The destination** is the working
  copy's `opscrew/plan.yaml`.
- **Nothing else changes in the same move.** With `gameServer` and the fields that follow the
  runtime left out, the two plans must be equal. One constant, `RUNTIME_FIELDS`, lists those fields;
  a test runs design both ways on the fixtures and fails when the list misses one. Memory, ports and
  actions wait for a provision after the finish.
- **Same server.** A move to another server and runtime in one step is "Later". The refusal for a
  shared native destination names `opscrew retarget` to a server of its own, then this command
  there.

### D2. The layout map

One table, `GAME_MIGRATION_LAYOUT`, in `packages/connectors/ssh-host/src/game-migrate-layout.ts`,
exported from the package root. It lists, for research.md R4's rows:

- **carried:** everything in the home not listed below, at the same relative path;
- **renamed:** `config-lgsm` in Docker and `lgsm/config-lgsm` natively;
- **skipped, with the reason shown in the preview:**
  - LinuxGSM's data, backups, logs, lock and temp folders;
  - the launcher, `linuxgsm.sh`, `lgsm/modules`, `lgsm/config-default`;
  - the Docker image's `.machine-id`;
  - OpsCrew's own `.tmux`, `game-backups` and `.opscrew-config-recovery`.

The inspection, the backup's file list, the seed's renames and the preview all read this table. A
new row is one change in one place.

The carried set is the home minus what is made again, not a list of save folders. Nothing that
persists can live outside the home in either runtime (R4). So this covers every LinuxGSM game's
saves, configs, mods and identity without a per-game list. `serverfiles` moves whole, so the
destination starts on the same build, with no download while the game is down.

### D3. Which games and images

- **The game:** any LinuxGSM server script that passes FR-9212, except the denylist. The denylist
  is one constant, `GAME_MIGRATION_DENYLIST = ["hytserver"]`: Hytale's saved credentials depend on
  the machine id (R3). Fixtures cover `armarserver` (saves in `serverfiles`) and `vhserver` (saves
  under `.config`).
- **A Docker side** must be LinuxGSM's layout:
  - the agent on, with `console: linuxgsm` and `appDataPath: /data`;
  - an image whose `GAMESERVER` equals the other side's `serverScript`, and whose `LGSM_*` paths
    equal R3's.

  The image check reads only those named variables, from `docker image inspect` of the digest the
  deploy pulled (R8). For a Docker source it runs in the preview. For a Docker destination it runs
  in the second run, after the held deploy pulled the image.
- **Versions.** The image's LinuxGSM comes from its `master` branch. The native side's is the pinned
  `linuxgsm.sh`. Their instance configs are plain variable assignments that both read. The game
  build is the same on both sides, since it is carried. A mismatch shows up as a failed start, and
  the rollback answers it.

### D4. The runs, and the plans each one approves

**Docker to native:**

| Run | Host plans approved | On the server | On GitHub |
|---|---|---|---|
| `game migrate` | cutover: `hold`, `backup`, `linuxgsm` with `seedFrom`, `game-agent`; rollback: `release` | the game moves; the rollback runs on a failure | after the check: a pull request with the native files |
| `--finish` | `purge-source`, with `allowDestroy` | the Docker game's data, the agent's backups there and the move's backup go | refused until the pull request is merged |

**Native to Docker:**

| Run | Host plans approved | On the server | On GitHub |
|---|---|---|---|
| `game migrate` | `prepare` | the move marker, empty; the native game keeps running | a pull request with the Docker files; the run stops |
| (merge) | none | the deploy builds and pulls the image, creates `app` and starts nothing | |
| `game migrate` | cutover: `hold`, `backup`, `seed-docker`, `game-agent`; settle; rollback: `release` | the game moves; the CLI runs the deploy, which starts it; `settle` removes the marker after the check | |
| `--finish` | `purge-source`, with `allowDestroy` | the native install, its user, its agent and the move's backup go | |

- **Why the orders differ.** A native game is started by the host plan, so its pull request can come
  after the check. A Docker game is started by a deploy, so its files must be on GitHub's branch
  first, held by the marker.
- **The record** (`gameServer.migration`, T9202) is saved before each run's first server change.
  It says `started` until the check passes, then `cut-over` with the archive's hash and size.
- **Before the native-to-Docker first run,** retarget's `markerWorkflowStop` refuses when GitHub's
  workflow is an earlier OpsCrew's that ignores the marker. It proposes the new workflow first.
- **A deploy during the move never starts the source game.** In Docker the empty marker holds it.
  Natively the unit is masked.
- **`--abort` before the hold** (native to Docker, waiting for its pull request) only removes the
  marker. The native game never stopped. The owner closes the open pull request.

### D5. Holding the source

- **Natively:**
  - `systemctl stop`, `disable` and `mask` on `opscrew-gamesrv-<app>.service`;
  - the same, without the mask, on the native agent's unit;
  - **verify:** `pgrep -u gamesrv-<app>` finds nothing.

  A masked unit can't start, also not through the agent's fixed `systemctl start` rule. A crontab
  of the game user is refused in the preview (FR-9212), since a scheduled `monitor` would start the
  game.
- **In Docker:**
  - `docker compose rm --stop --force` for the services that mount `game-data/<dataDir>`. That is
    the game, its workers, the agent and its helpers, read from the rendered Compose file;
  - then the marker, empty.

  Other services keep running. Compose's `restart: unless-stopped` doesn't bring back a removed
  container.
- **Both:** the verify finds no listener and no published port on any of the plan's public ports
  (`ss -H -lntu`, `docker ps --format`). A port still held fails the step, and the rollback starts
  the source again.

### D6. The backup

- **Where:** `/srv/opscrew/game-migrations/<app>/<id>/`, root-owned, mode `0700`. Files are `0600`.
  It sits beside OpsCrew's other per-app root folders, outside every folder a game, a deploy or an
  agent can write.
- **What:**
  - `source.tar`: GNU tar, POSIX format, uncompressed. The source's owner reads the files
    (`runuser -u <owner> -- tar -c …`) and root writes the stream into the folder;
  - `manifest.json`: for each member, its relative path, kind, size, mode, and SHA-256 or link
    target. Never content;
  - `source.tar.sha256`;
  - `state.json` (D9).
- **Refused while building it:** a hard link, a device, a pipe or a socket in the carried set, and
  too little space (the preview's numbers, read again).
- **Verified before the destination is touched:**
  - `tar --compare` of the archive against the held source: content, size, mode and time;
  - the manifest against the archive's members;
  - the archive's SHA-256, written down.

  Any difference fails the step. The rollback then starts the source again.

### D7. Laying the world into the destination

- **Natively:** the `linuxgsm` step gets an optional `seedFrom` param: the migration id.
  - With it, after the launcher is made and before the game-files probe, root checks the archive
    against the SHA-256 the backup wrote into the state file. It then pipes the archive to
    `runuser -u gamesrv-<app> -- tar -x --no-same-owner --preserve-permissions`, with the renames
    as `--transform` rules. The hash can't be a param: the backup runs in the same plan.
  - The probe then finds the game files, so no `auto-install` runs. The step's other refusals
    still apply.
  - The `game-agent` step that follows installs the destination's bounds.

  Without `seedFrom`, the step's params, plan and hash are as today.
- **In Docker:** `seed-docker` does the same into `/srv/apps/<app>/game-data/<dataDir>`, as the
  deploy user.
  - Docker may have made that folder as root when the held deploy created `app`. The step accepts
    it only empty, and hands it to the deploy user first.
  - It then writes `copied` into the marker.
- **Links:**
  - a link whose target is inside the old home points to the same place in the new home, through
    the renames. The old home is `/data` for a Docker side, as the game sees it, and
    `/srv/gamesrv/<app>` natively;
  - a relative link stays as it is;
  - any other link was refused in the preview, and the step refuses it again.
- **The check of the copy:** every file's SHA-256, size and mode, and every link's target after the
  rewrite, against the manifest under the renames.
- **The destination folder** must be absent or empty before the seed (FR-9212). A seed never
  merges into existing files.

### D8. The check, and the automatic rollback

- **The baseline** comes from the CLI on the owner's computer, with 090's A2S exchange through
  `@opscrew/server-agent`'s root export. It sends A2S_INFO to the server's public address on the
  plan's query port, once in the preview and once right before `hold`. It keeps the map, folder,
  game and capacity, never the server's name.
- **The check after the start** passes within 15 minutes when:
  - **on the server:** the destination's unit is active, or its container runs, with no restart for
    60 seconds. Each public port has a listener of the destination: a process of
    `gamesrv-<app>`, or the container's published port;
  - **from outside:** A2S_INFO matches the baseline's four fields. The game port in its extra data,
    when there is one, is one of `app.publicPorts`.

  The CLI polls every 10 seconds.
- **On a failure,** at any step after `hold` or in the check, the CLI applies the approved
  `release` plan:
  1. stop the destination;
  2. verify its ports are free;
  3. put the source's agent bounds back;
  4. unmask and start the source, or remove the marker and start its services;
  5. check that the source runs, and that the outside query matches the baseline again.

  Nothing is deleted. The record goes back to the source, and the state file marks the attempt
  `rolled-back`. The reply names the destination's copy and `--discard`.

### D9. Interruption and retry

- **On the server,** `state.json` records each phase's start and end, and a `flock` on the
  folder's `lock` file lets one run at a time.
- **Idempotent checks.** Each phase's check script reports whether its change is already there:
  - the unit is masked;
  - the archive exists with its recorded hash;
  - the destination matches the manifest;
  - the marker says `copied`.

  A rerun builds the remaining plan with done steps `in-place`, shows it, and asks for approval
  again. The hashes differ from the first run's, so an old `--approve` can't apply a different
  plan.
- **A half-written step:** a partial archive, or a partial copy without its manifest check. It is
  removed and made again by its own phase. The half-written copy is the destination's, which the
  move made itself, never the source.
- **An interrupted rollback** goes on before anything else on the next run of any `game migrate`
  form.
- **A failed or lost deploy dispatch** (native to Docker): the rerun dispatches it again. A deploy
  with `copied` is idempotent.
- **Tests** kill the connection inside each phase's apply and after it, in both directions. They
  then compare the end state with an uninterrupted run (SC-9204).

### D10. The record and the other commands

- **`gameServer.migration`** (T9202) is the working copy's sign that a move is in progress. The
  server's `state.json` is the source of truth for what happened. A rerun reconciles the two, and
  the server wins on what was done.
- **A guard,** `requireNoGameMigration(plan, command)` in
  `packages/agents/src/game-migrate/guard.ts`, is called by the commands FR-9270 lists, as
  `requireUnlocked` is for 081. It names `opscrew game migrate`, `--finish` and `--abort`.
- **`drift`** reports the migration and proposes nothing for the game's steps while it lasts.
- **`opscrew status`** shows the step, and an aborted attempt's copy with its size.

### D11. Where the code goes

- **`packages/connectors/ssh-host`:**
  - `game-migrate-layout.ts`: the map;
  - `game-migrate.ts`: the step's params schema, the dispatch to the phases, the inspection snippet
    with its parser, the state file and the lock;
  - `game-migrate-hold.ts`: `prepare`, `hold`, `settle` and `release`;
  - `game-migrate-copy.ts`: `backup`, `seed-docker`, the manifest, the renames and the link
    rewrite, which the `linuxgsm` step's seed reuses;
  - `game-migrate-end.ts`: `purge-source` and `discard`;
  - `linuxgsm.ts`: `seedFrom`, and the refusal message;
  - `types.ts` (`HOST_STEP_IDS`) and `steps.ts` (the dispatch);
  - the root export.

  Adding the step id also needs one title line and one `case` in `packages/agents/src/drift/host.ts`
  (T9204).
- **`packages/agents/src/game-migrate/`:**
  - `preview.ts` and `refusals.ts`: the preview and FR-9212;
  - `check.ts`: the baseline and the check;
  - `run.ts`: the runs and the rollback;
  - `end.ts`: `--finish`, `--abort` and `--discard`;
  - `guard.ts`, `texts.ts`, `index.ts`.

  The guard calls go into each command FR-9270 lists. The status line, the drift note and the
  provision summary go in their folders.
- **Retarget's helpers take a `MoveSession`.** T9211 may extract the GitHub part of
  `proposeDeployFiles` and `runDeployWorkflow` into session-free functions in
  `packages/agents/src/retarget/`, with retarget's behaviour and tests unchanged.
- **`packages/cli`:** `src/commands/game.ts` (`game migrate`), its services in `deps.ts`, and the
  command in `plan-only.test.ts`'s list.
- **`packages/mcp-server`:** one clause in the terminal-only line of `src/server.ts`.
- **`docs/guide/game-server-agent.md`:** the guide.

### D12. Byte identity

A plan without `migration` renders as today, byte for byte, with the same host plan hashes:

- the `linuxgsm` step, its removal, the native agent;
- the Docker agent, Compose, the deploy workflow and its start script.

`seedFrom` is left out of the params when absent, so the hash input doesn't change.

**The one exception** is FR-9271's refusal line in the `linuxgsm` step's script ("In-place
migration is unsupported…"), which now names `opscrew game migrate`. The step's script text isn't
part of its hash, so no hash changes. The provision summary's sentence is shown to the owner and
is in no plan. A test runs every existing fixture plan of `ssh-host` and `iac-templates` before
and after, and allows only that line to differ.

## Security model

- **Who approves what:**
  - the preview changes nothing;
  - the cutover, its settle and its rollback are approved together, by their hashes, before the
    first change;
  - the finish and `--discard` are destroys, with `allowDestroy` and the app's name typed.
- **What root does:** it reads the archive it wrote, writes and deletes its own folder, stops and
  starts units and containers, and runs `runuser` and `docker compose`. It never follows a link in a
  game's folder, and never writes there except through the owner's `tar`.
- **What the owners do:** the source's owner reads the source, and the destination's owner writes
  the destination. The game user never reads the backup folder.
- **Credentials:** `secrets-*.cfg` and passwords in game configs travel inside the archive as bytes.
  They are never read, parsed, logged or sent. The archive stays in the root-only folder until the
  finish or `--discard`. RCON settings (091) follow the destination plan's delivery.
- **What leaves the server:** names, sizes, counts, modes, hashes, and the list of files that hold
  the old path. Never a file's content.
- **The outside check** sends only A2S_INFO, and keeps only the map, folder, game and capacity.
- **Who can exceed the bounds** is as ADR 0043 D7 says, for each runtime. During the move, root
  holds a full copy of the game's files. The guide says so.

## The ADR 0043 amendment (approved by the founder on 2026-12-18)

The bare-metal amendment (2026-12-14, #346) says: "Preserve existing installations and refuse
in-place conversion from a Docker deployment. There is no automatic container removal or game data
migration." The proposed text below keeps provision's refusal and adds the explicit migration. The
lead posts it on the feature's issue for the founder (T9201) and appends it as confirmed:

> ## Amendment (2026-12-17, #371): moving a game between Docker and native LinuxGSM
>
> **Context.** The bare-metal amendment (2026-12-14) refuses in-place conversion from Docker, with
> no automatic container removal or game data migration. An owner who changes a game's runtime
> starts an empty world, or copies the old one by hand as root.
>
> **Decision (the founder, 2026-12-18).**
> - **Provision is unchanged.** It still refuses an in-place conversion from Docker, and still never
>   moves game data. A fresh install is as before.
> - **An explicit migration.** `opscrew game migrate` may move one app's game between Docker with a
>   LinuxGSM image and native LinuxGSM, on the server it runs on. Each change is a host plan
>   approved by its hash. The params bind the app, the environment, both runtimes, their folders,
>   the server script, the image's digest and the public ports.
> - **The order.**
>   1. It stops the source and holds it stopped: a masked unit, or removed containers and a move
>      marker. Two copies of one world never run.
>   2. It writes a root-only backup of the carried files, and verifies it against the held source
>      before it writes the destination.
>   3. It lays the files into the destination as the destination's owner. It carries only
>      LinuxGSM's home, minus what each runtime makes again.
>   4. It starts the destination and checks it on the server and from outside.
> - **Automatic rollback.** The owner approves the rollback's host plan with the cutover's, before
>   the first change. When a step after the stop fails, or the check fails, the rollback runs
>   without asking again:
>   - it stops the destination;
>   - it checks that the destination's ports are free;
>   - it puts the source's bounds back;
>   - it starts the source.
>
>   It deletes nothing.
> - **Deletion.** The old runtime's data, its containers, its backups and the move's backup go only
>   by a separate plan. That plan needs `allowDestroy` and the app's name typed. It runs only while
>   the backup's recorded SHA-256 matches and the new game runs.
> - **The agent.** The source's agent stops with the source. The cutover's plan installs the
>   destination's bounds, as any change of bounds is installed. The rollback installs the source's
>   again. No bound widens.
> - **Credentials.** The game's own credential files are copied as bytes. They are never read,
>   parsed, logged or sent. They stay on the server, in the root-only backup and the destination,
>   until the finish or a discard.
> - **Unchanged:**
>   - the actions and their bounds;
>   - no new sudo rule;
>   - nothing runs inside the game's processes;
>   - where a native game may share a server is set by the other amendments (feature 094, #424).
>
> **What this widens (D7's disclosure).**
> - During a move, root reads the game's files and keeps a copy of them, credentials included, in
>   a root-only folder until the finish.
> - The rollback runs without a second approval, inside the plan the owner approved.
> - The guide and the approval prompt say this plainly.

**No constitution change is proposed.** Principle I already requires a plan, policy checks and an
approval bound to the plan's hash for every change. Every step here, the rollback included, is
approved that way before the first change. If the founder reads the automatic rollback as a new
standing approval, the lead drafts a MINOR change to Principle I's game-server bullet for the
founder in T9201.

## Shared files

- **`packages/plan-schema`:** T9202 only, the lead's, in its own pull request.
- **`packages/agents/package.json` (`@opscrew/server-agent`) and `pnpm-lock.yaml`:** T9203, the
  lead's.
- **`docs/adr/0043-…`:** the lead (T9201).
- **No task edits** `packages/contracts`, `packages/providers/registry`, the constitution,
  `AGENTS.md` or `CLAUDE.md`.

## Order

1. **Wave 1, the approval and the shared pieces.**
   - T9201 (the lead) posts the amendment for the founder and records the answer.
   - T9202 (the lead, shared) is built beside it and merges after T9201, in its own pull request.
   - T9203 (the lead, shared) adds the dependency once 090's T9003 and T9004 have merged.
2. **Wave 2, the server side,** in `packages/connectors/ssh-host`:
   - T9204 first;
   - then T9205 and T9206 in parallel;
   - then T9207 (it uses T9206's copy helpers) and T9208.

   Wave 2 doesn't wait for T9201. It merges only with the feature's pull request.
3. **Wave 3, the flows,** in `packages/agents`, `packages/cli` and `packages/mcp-server`:
   - T9209 after T9202 and T9204; T9210 after T9203;
   - T9211 after wave 2, T9209 and T9210;
   - T9212 after T9211;
   - T9213 after T9202;
   - T9214 after T9212.
4. **Wave 4:**
   - T9215 (the guide) after wave 3;
   - T9216 (two game apps on one host) at any time: it tests what OpsCrew already renders;
   - T9217 (the host steps in containers) after wave 2;
   - T9218 (the lead): the gate and the founder's live check.
5. **No release** between T9202's merge and the feature's pull request: the field alone would let a
   plan say a move is in progress that nothing can finish. The feature lands as one pull request
   after T9202's.

### If the founder's answer comes after the 0.2.18 cut

The feature moves to the next release whole. No part of it is useful alone: a preview without the
move, or a move without the rollback, would mislead.

## Not settled here

- **The firewall by runtime.** A Docker game's published port passes Docker's own chains. A native
  game's port passes the host's `INPUT` rules. If OpsCrew's firewall rules for a public port differ
  between the runtimes, the cutover needs the destination's firewall step, and the rollback the
  source's. T9204's inspection reads both. If they differ, the lead adds the step to T9205's plan
  before T9211. The outside check catches a miss either way.
- **The start script under the marker.** The held deploy runs
  `docker compose up --no-start --no-deps app` and exits. T9211 proves that no container mounting
  the game's data starts while the marker holds. If the agent's container started earlier in the
  script, that is a template change for the lead to decide.
- **Steam's files after a move.** SteamCMD's files name the old install folder (R4). Offline tests
  run no SteamCMD, so the founder's live check (T9218) runs `update` on the destination after the
  move. If it fails there, LinuxGSM's `validate` is the fix to document.
- **The downtime estimate's rate** (50 MB/s per pass) is conservative. The founder's live check
  records the real rate. The guide states the estimate as one.
