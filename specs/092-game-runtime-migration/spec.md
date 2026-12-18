# Specification: Move a game server between Docker and native LinuxGSM (092)

**Issue:** #371 · **Roadmap:** "Game server follow-ups", `092` · **Release:** 0.2.18 (the
founder, 2026-12-17) · **Approval:** the ADR 0043 amendment needs the founder ("Needs the founder"
below; plan.md, "The ADR 0043 amendment") · **Related:** #346 (082), #369 (B1), #370 (093), 094

## Why

An owner picks a game's runtime at the first deploy. Later they may want the other one. Native
LinuxGSM suits a game that runs better outside a container. Docker suits independent updates,
isolated game files, or several games on one machine.

Today neither way keeps the world:

- **Docker to native** on the same server is refused ("In-place migration is unsupported").
- **Native to Docker** starts an empty world. The old one stays in `/srv/gamesrv/<app>`, and nothing
  says so before the approval.

The owner's only way to keep a world is to copy it by hand, as root, between two layouts.

This feature adds one explicit command. It moves a game's saves, configs, mods, identity and
credentials between the two runtimes, on the server the game runs on. Every change goes through a
plan approved by its hash. The source stays untouched until the owner confirms. The old data goes
only with a second, destructive approval.

## Scope

**In:**
- Both directions, on the server the game runs on: Docker with a LinuxGSM image, and native
  LinuxGSM (082).
- `opscrew game migrate`, with `--finish`, `--abort` and `--discard`. The owner sets the new runtime
  the usual way (`opscrew/declared.yaml` and `opscrew design`, or `opscrew/plan.yaml`); the
  command moves the game there.
- A preview of both layouts, compatibility, disk space, ownership, ports, downtime, the backup and
  the rollback. Unknown layouts and missing prerequisites are refused before any change.
- A verified backup of everything carried, before the destination is touched.
- The source held stopped, so two copies of one world never run at once.
- The destination filled from the backup, started, and checked from outside and on the server. A
  failed check rolls back on its own.
- Interruption and retry in both directions.
- The finish deletes the old data and the backup, with `allowDestroy` and the app's name typed.
- Guards in the other commands, a line in `opscrew status`, and provision messages that name the
  command.
- Tests of two Docker game apps on one server (the issue's criterion 4).
- The guide, and the ADR 0043 amendment the founder confirms.

**Out** (the issue's own limits):
- sharing writable game files between instances;
- several instances in one container;
- automatic replica scaling.

### Later

- **Another server in the same step.** Today: `opscrew retarget` first, then this command there.
- **Several native game servers on one machine:** feature 094. Until then a native destination
  needs a server of its own.
- **Shorter downtime:** a copy while the game runs, then a short catch-up after the stop.
- **Carrying backups:** LinuxGSM's own backups and the agent's world backups.
- **A compressed backup,** or a copy of it off the server.
- **Games the check can't reach:** games without A2S (other query protocols, after 090), and games
  whose saved data depends on the machine id (Hytale).
- **Other Docker images,** such as itzg's Minecraft image, to or from native.
- **Encrypted data (081)** and Portainer targets.
- **A tool in the MCP server** and the hosted dashboard's screens.
- **Catalog maps** of each game's saves, if owners ask for smaller copies.
- **Keeping the backup after the finish** (`--keep-backup`), if owners ask.

## User Scenarios & Testing

### User Story 1 - Docker to native on the same server (Priority: P1)

An owner runs Arma Reforger in the LinuxGSM Docker image on a server of its own. They set
`game.runtime: linuxgsm` in `opscrew/declared.yaml`, run `opscrew design`, then
`opscrew game migrate`.

**Acceptance:**
1. **Given** the plan, **when** the owner runs the command, **then** the preview shows the two
   layouts, what is carried, renamed and skipped, the space needed and free, the owner after the
   move, each public port, the downtime estimate, the backup and the rollback. Nothing changed.
2. **When** the owner approves the cutover, **then** OpsCrew stops the Docker game and keeps it
   stopped, makes and verifies the backup, installs LinuxGSM with the world laid in from the
   backup, starts it, and checks it.
3. **Then** the game answers from outside with the same map, game and capacity as before, on a
   port the plan publishes. The Docker files are byte for byte as they were.
4. **Then** OpsCrew opens a pull request with the native deploy files. The finish waits for it.

### User Story 2 - Native to Docker on the same server (Priority: P1)

An owner runs Valheim natively. They want Docker, to add a second game to the machine later.

**Acceptance:**
1. **The first run** shows the preview. On approval it holds the app's deploys (the move marker)
   and opens a pull request with the Docker deploy files. It stops: "merge it, then run again".
2. **After the merge,** a deploy builds and pulls the image but starts no game.
3. **The second run** checks the image: LinuxGSM's layout for the same game. On approval it stops
   and masks the native game, makes and verifies the backup, and lays the world into the Docker
   data folder, renamed. It then runs the deploy, which starts the game, and checks it.
4. **Then** Valheim's world under `.config/unity3d/IronGate/Valheim` is in the Docker data folder
   at the same path. `/srv/gamesrv/<app>` is byte for byte as it was.

### User Story 3 - Refused before any change (Priority: P1)

**Acceptance:** each case below stops after the preview, names what to do, and changes nothing on
the server, on GitHub or in the repository:
1. a native destination on a server with other apps. The message offers a server of its own:
   `opscrew retarget` there first, then this command;
2. a Docker game that isn't LinuxGSM's layout (`appDataPath` not `/data`, a console other than
   `linuxgsm`, or the agent off);
3. not enough free space, with the numbers;
4. a destination folder that already holds files;
5. a game that isn't running or doesn't answer A2S from this computer;
6. a carried link that leaves the home, or a game config that names the old absolute path.

### User Story 4 - A failed check rolls back (Priority: P1)

**Acceptance:**
1. **Given** the destination doesn't answer within the start timeout, **then** OpsCrew stops it,
   checks its ports are free, starts the source again and checks the source answers as before.
2. **Then** nothing is deleted: the source, the backup and the destination's copy stay. The plan is
   back to the source's runtime, and the reply says where the copy is.

### User Story 5 - Interrupted and run again (Priority: P1)

**Acceptance:**
1. **Given** the connection drops in any step of the cutover or of a rollback, **when** the owner
   runs the command again, **then** it shows the remaining steps, with those done marked in place,
   asks for approval again, and goes on.
2. **Then** the end state is the same as an uninterrupted run, in both directions.

### User Story 6 - The old data goes only with its own approval (Priority: P1)

**Acceptance:**
1. `--finish` lists what it deletes, with sizes: the old runtime's data, the agent's old world
   backups, LinuxGSM's own backups there, and the backup of the move. It needs `allowDestroy` and
   the app's name typed.
2. It deletes nothing while the backup's SHA-256 differs from the one recorded, or the new game
   isn't running.
3. `--abort` before the finish goes back to the source and keeps the destination's copy.
   `--discard` deletes that copy, with its own destructive approval.

### User Story 7 - Two Docker game apps on one server stay apart (Priority: P2)

An owner moved a game to Docker and adds two more game apps on that server: one of the same game
and one of another game.

**Acceptance:**
1. **Each app has its own:** Compose project name, data and backup folders, env files, memory
   limit and public ports. The ports don't overlap, and each game advertises the port the plan
   publishes for it.
2. A game update, a release rollback and a removal of one app leave the others' containers, files
   and ports as they were.

### User Story 8 - Fresh installs and ordinary provisions stay as they are (Priority: P1)

**Acceptance:**
1. A plan without a migration renders byte for byte as before: the `linuxgsm` step, its hash, the
   agent's steps, Compose, the workflow. The one exception is the refusal line of US8-2 in the
   `linuxgsm` step's script. The script's text isn't part of the hash, so no hash changes.
2. **Provision's two runtime switches:**
   - **Docker to native:** provision still refuses, and its message now names
     `opscrew game migrate`.
   - **Native to Docker:** provision still works. Its summary now says the world in
     `/srv/gamesrv/<app>` is not carried, and names the command.

### Edge Cases

- **The source game is stopped** by its owner: refused, since there is no answer to compare with.
- **The image changes** between the preview and the cutover: the cutover's check reads it again.
- **GitHub's workflow is an earlier OpsCrew's** and ignores the move marker: the first run proposes
  the new workflow and stops (as `opscrew retarget` does).
- **A deploy runs while the source is held:** it creates the Docker game's container without
  starting it. The finish removes it.
- **The server restarts mid-move:** the native unit stays masked, the Docker game stays down, and
  the next run goes on from the recorded step.
- **Two runs at once:** a lock on the server refuses the second.
- **The backup changes or disappears** before the finish: the finish refuses, and `--abort` still
  works.
- **Players played on the destination, then the owner aborts:** the abort says so first. Their
  progress stays in the destination's copy and is not merged back.
- **The disk fills during the backup or the copy:** that step fails, and the rollback starts the
  source again.
- **The deploy that starts the Docker game fails:** the rollback starts the source again.
- **RCON settings (091)** move as the destination plan states them. The password is delivered the
  destination's way: native through the deploy and the data helper, Docker through `app.env`.
- **The agent (ADR 0043):** the source's agent stops with the source. The destination's agent is
  installed with the destination plan's bounds. Natively it connects once the pull request's deploy
  writes its settings.
- **Another change in the same plan** (memory, ports, actions): refused. It waits for a provision
  after the finish.
- **Game ports.** A public port whose `containerPort` differs from `port` is refused: a native game
  can only advertise the port it binds.
- **An earlier attempt's copy is in the destination folder:** refused, naming `--discard`.

## Requirements

### The record in the plan (shared: `packages/plan-schema`)

- **FR-9201:** `gameServer.migration` records a move in progress:
  - `id`, matching `^m-[0-9]{8}-[0-9a-f]{6}$`;
  - `startedAt`;
  - `step`: `started` from the run's first server change until the check passes, then `cut-over`;
  - `from`: the source's `runtime`, `linuxgsm` and `agent`, as the plan on GitHub's branch has them;
  - `archive`, once the backup is verified: its `sha256`, `bytes` and `files`.
- **FR-9202:** The plan schema refuses:
  - `from.runtime` equal to `gameServer.runtime`;
  - `migration` beside `retarget`, `cloudflareMove` or `dataEncryption`;
  - a `migration` inside `from`.

  A plan without the field parses, and its generated schemas change only by the new optional
  shape. Design never writes the field. Only the migration writes and clears it.

### Preview and refusals (`packages/agents`)

- **FR-9210:** The two sides:
  - **the source** is the plan on GitHub's branch, the one the server runs, checked against the
    server;
  - **the destination** is the working copy's `opscrew/plan.yaml`.

  Nothing changes before the owner approves a plan. `--plan-only` stops after the preview.
- **FR-9211:** **The preview shows:**
  - **both layouts:** their folders, what is carried, renamed and skipped, with sizes and reasons
    (research.md R4);
  - **compatibility:** the same LinuxGSM game on both sides. For a Docker side, the image's
    `GAMESERVER` and `LGSM_*` paths;
  - **disk:** the space needed and free on each file system;
  - **the destination:** its owner, mode, and that its folder is absent or empty;
  - **ports:** each public port, with what holds it before and after. The firewall and DNS are
    unchanged;
  - **downtime:** an estimate, labelled as one;
  - **the backup:** where it goes, its size, how it is verified;
  - **the rollback:** what happens when the check fails, and until when `--abort` works;
  - **the finish:** what it deletes.
- **FR-9212:** **Refused before any change,** each with what to do:
  - **the target:** not a cloud server OpsCrew created or a server the user owns;
  - **the plans:** they don't change `gameServer.runtime`, or change more than `gameServer` and the
    fields that follow the runtime (plan.md D1);
  - **a Docker side that isn't LinuxGSM's layout:** the agent off, `appDataPath` other than `/data`,
    a console other than `linuxgsm`, or an image whose `GAMESERVER` or `LGSM_*` paths differ from
    research.md R3;
  - **the game:** a different server script on the two sides, or a source without
    `config-lgsm/<script>/` and a non-empty `serverfiles`;
  - **a Docker destination without its image:** the plan doesn't build from the repository's own
    Dockerfile (`app.build.builder: own-dockerfile`), or that file is missing. The guide shows a
    two-line one for LinuxGSM's image;
  - **a native source with scheduled jobs:** the game user has a crontab, which could start the game
    during the move. The message names the command that lists it;
  - **the denylist:** `hytserver`;
  - **the check:** no `gameServer.agent.query`; the query port, or a port the game advertises, not
    in `app.publicPorts` with `containerPort` equal to `port`; a source that isn't running or
    doesn't answer A2S from this computer;
  - **a native destination on a shared server:** other OpsCrew apps there, or `target.shares`. The
    message offers a server of its own: `opscrew retarget` first, then this command there;
  - **the destination folder:** it holds files. An earlier attempt's copy names `--discard`;
    anything else, moving it away;
  - **space:** not enough free, with the numbers (research.md R5);
  - **links:** a carried link that leaves the home;
  - **old paths:** a carried text file of at most 1 MiB, outside `.steam` and
    `serverfiles/steamapps`, that names the old home's absolute path. The message lists the files;
  - **the agent's paths:** a destination `worldDir`, `writableConfigs` path or `buildMarkerPath`
    that names nothing in the carried set after the renames. The native agent's data root is
    `serverfiles`, Docker's is the home, so the same file is named differently on each side;
  - **encryption:** `dataEncryption`;
  - **another move:** one in progress (`retarget` or `cloudflareMove`), or one of this feature
    already recorded.

### The server side (`packages/connectors/ssh-host`)

- **FR-9220:** A root `game-migrate` host step has these phases, each with check, apply and verify
  scripts, and params the host plan's hash binds:
  - `inspect` (read-only);
  - `prepare`: writes the move marker;
  - `hold`, `backup`, `seed-docker`, `settle`: removes the move marker once a Docker
    destination passed its check;
  - `release`, `purge-source`, `discard`.
- **FR-9221:** **The params name** the app and environment, the migration `id`, both runtimes and
  roots, the server script, the Docker image by digest, the Docker services that mount the game's
  data, the carried top-level names and the public ports. A check that finds the server different
  from them fails before its apply.
- **FR-9222:** **`hold`** stops the source and keeps it stopped (research.md R6):
  - **natively:** it stops, disables and masks the game's unit, and stops and disables the agent's;
  - **in Docker:** it stops and removes the services that mount the game's data (the game, its
    workers, the agent and its helpers) and writes the move marker, empty. Other services keep
    running;
  - **its verify:** no process of the source, and no listener or published port on the plan's
    public ports.
- **FR-9223:** **`backup`** writes into a root-only folder,
  `/srv/opscrew/game-migrations/<app>/<id>/` (mode `0700`, files `0600`):
  - an uncompressed tar of the carried set, read as the source's owner;
  - a manifest of every file's SHA-256, size and mode, and every link's target;
  - the archive's own SHA-256.

  It then compares the archive with the held source (`tar --diff`). The step fails on any
  difference, on a hard link, on a device or pipe, and on too little space.
- **FR-9224:** **The native destination** comes from the `linuxgsm` step with a new optional
  `seedFrom` param (the migration `id`). After the launcher is made and before the game-files
  probe, the step:
  - pipes the archive to the game user's `tar`, which lays it into the home under R4's renames;
  - checks every file against the manifest;
  - then lets the probe find the game, so no `auto-install` runs.

  Without `seedFrom`, the step's params, plan, hash and commands are as today.
- **FR-9225:** **`seed-docker`** lays the archive into `/srv/apps/<app>/game-data/<dataDir>`, as the
  deploy user, under R4's renames. It then checks every file against the manifest and writes
  `copied` into the move marker.
- **FR-9226:** **Links.** A link pointing inside the old home is laid down pointing to the same
  place in the new home, through the renames. Any other link was refused in the preview, and the
  apply refuses it again.
- **FR-9227:** **`release`** is the rollback:
  - **it stops the destination:** natively through the `linuxgsm` removal step without
    `purgeData`; in Docker the services `hold` names, with the marker written again;
  - **it checks** that the public ports are free;
  - **it puts the source's agent bounds back** (`game-agent`), when the agent is on;
  - **it starts the source again:** unmask, enable and start the unit and the agent; or remove the
    marker and `docker compose up -d` for the services `hold` stopped;
  - **it keeps** both copies and the backup;
  - **its verify** checks that the source runs.
- **FR-9228:** **`purge-source`** deletes the old runtime's data:
  - **natively:** through the `linuxgsm` removal step with `purgeData`, and the native agent's
    removal;
  - **in Docker:** the containers of the services `hold` stopped, when a deploy created them again,
    and `game-data/<dataDir>`, `game-backups/<dir>`, `game-control/<dataDir>` and
    `game-config-recovery/<dataDir>`. Other services stay;
  - **then** the move's folder.

  Its check refuses while the archive's SHA-256 differs from the recorded one, or the destination
  isn't running.
- **FR-9229:** **`discard`** deletes an aborted attempt's copy (the destination folder it filled)
  and that attempt's folder.
- **FR-9230:** **The state file.** Every phase appends to `<id>/state.json`: the step, its time and
  outcome, sizes, the archive's SHA-256, and the A2S baseline (map, folder, game, capacity). It
  never holds the server's name, a file's content or a secret. A lock on the folder lets one run at
  a time.

### The phase (`packages/agents`)

- **FR-9240:** **Native to Docker, the first run:**
  1. a host plan with `prepare`;
  2. the record, at `step: started`;
  3. a pull request with the Docker deploy files, through retarget's `proposeDeployFiles`;
  4. it stops.

  It refuses first when GitHub's workflow ignores the marker (retarget's `markerWorkflowStop`).
- **FR-9241:** **The cutover run** shows every host plan it may run and asks to approve each by its
  hash before the first change:
  - **the cutover:** `hold`, `backup`, then the destination: `linuxgsm` with `seedFrom` for
    native, `seed-docker` for Docker. Then `game-agent` with the destination's bounds, when the
    agent is on. For Docker the CLI then runs the deploy through retarget's `runDeployWorkflow`;
  - **the settle,** for a Docker destination only: `settle`, once the check passes;
  - **the rollback:** `release`. It runs only when a step after `hold` fails or the check fails.

  **On success,** the record moves to `step: cut-over` with `archive`. For Docker to native,
  OpsCrew then opens the pull request with the native deploy files.
- **FR-9242:** **A rerun** reads the state file and the record. It builds the remaining steps, with
  those done shown in place, and asks for approval again. A rollback that was interrupted goes on
  before anything else.

### The check (`packages/agents`)

- **FR-9250:** **The baseline.** From the owner's computer, the CLI sends A2S_INFO to the server's
  public address on the plan's query port, with 090's codec. It does so in the preview, and again
  right before `hold`. It keeps the map, folder, game and capacity. A failed query right before
  `hold` stops the run before any change.
- **FR-9251:** **The check passes** within the start timeout (15 minutes) when:
  - the destination's unit or container runs, and hasn't restarted for 60 seconds;
  - a destination process listens on each public port;
  - A2S_INFO answers with the baseline's map, folder, game and capacity;
  - the game port it advertises is one of `app.publicPorts`.
- **FR-9252:** **A failed check** runs the approved rollback. The reply says what failed, that the
  source runs again, and where the destination's copy and the backup are.

### Finish, abort and discard (`packages/agents`)

- **FR-9260:** **`--finish`** needs a host plan with `purge-source`, approved by its hash, with
  `allowDestroy` and the app's name typed. The prompt lists every folder it deletes, with sizes.
  - **It refuses** before the destination's deploy files are merged on GitHub's branch, or while
    the archive or the destination fails `purge-source`'s check.
  - **Then** it removes the record and publishes the final files when GitHub's branch needs them.
- **FR-9261:** **`--abort`** needs a host plan with `release`, approved by its hash.
  - **Before the hold** (native to Docker at `started`, waiting for its pull request), `release`
    only removes the marker. The source never stopped.
  - **After the seed,** it first says whether the destination's world changed since the seed, from
    the manifest.
  - **Then:** the plan's `gameServer` goes back to `from`, the record goes, and the state file marks
    the attempt aborted. When GitHub's branch holds the destination's deploy files, a pull request
    puts the source's back.
- **FR-9262:** **`--discard`** works only on an aborted attempt. It needs a host plan with
  `discard`, `allowDestroy` and the app's name typed.

### The other commands

- **FR-9270:** **While a migration is recorded, these refuse:**
  - `provision`, `destroy`, `rollback`;
  - `snapshot`, `restore` and `snapshot drill`;
  - `start`, `stop` and `restart`;
  - `retarget` and `cloudflare move`.

  Each names `opscrew game migrate`, `--finish` and `--abort`. `drift` reports the migration and
  proposes no change to the game. `opscrew status` shows the step, and an aborted attempt's copy.
- **FR-9271:** **Provision's runtime switches:**
  - **Docker to native:** the `linuxgsm` step's refusal names `opscrew game migrate`;
  - **native to Docker:** the summary says that the world in `/srv/gamesrv/<app>` is not carried,
    and names the command.

### The command, MCP and the guide

- **FR-9280:** `opscrew game migrate`, with:
  - `--plan-only`, `--approve <hash>`, `--finish`, `--abort`, `--discard`;
  - `--confirm <app>`, for the typed name in non-interactive mode;
  - `--app` and `--env`.

  Non-interactive runs need `--approve <hash>` for each plan. There is no blanket flag.
- **FR-9281:** The MCP server's terminal-only list names the command. No MCP tool runs it.
- **FR-9282:** **The guide** (`docs/guide/game-server-agent.md`) gets a section with:
  - the steps;
  - the layout table;
  - the refusals and what to do;
  - the downtime and the space;
  - the rollback, `--abort`, `--discard` and `--finish`;
  - the disclosure.

  It replaces "OpsCrew refuses an in-place migration from Docker".

### The approval and the order

- **FR-9290:** No code of this feature merges to `main` before the founder confirms the ADR 0043
  amendment and the lead records it (T9201). The feature ships whole.

## Success Criteria

- **SC-9201:** **The carried set arrives whole.** In the containers of T9217, in both directions:
  - every carried file arrives byte for byte, at its R4 path, with the destination's owner;
  - every skipped one is absent;
  - the source tree is byte for byte unchanged until `--finish`.
- **SC-9202:** **Never two at once.** In every cutover, rollback and abort test, the harness records
  each start and stop. The source and the destination never run at the same moment.
- **SC-9203:** **Every failure rolls back.** A failure at each step after `hold`, and a failed
  check, end with:
  - the source running, and the destination stopped with its ports free;
  - nothing deleted.
- **SC-9204:** **Reruns end the same.** An interruption at each step, then a rerun, ends in the
  same state as an uninterrupted run, in both directions.
- **SC-9205:** **Refusals change nothing.** Each FR-9212 case is refused with no write: the fake
  server, GitHub and the working copy record none.
- **SC-9206:** **Byte identity.** Every existing fixture plan without `migration` renders byte for
  byte as before, with the same host plan hashes: the `linuxgsm` step, the agent's steps, Compose
  and the workflow. The only changed bytes are the refusal line FR-9271 rewords in the `linuxgsm`
  step's script, which no hash covers.
- **SC-9207:** **No secret leaves.** No fixture secret appears in any output, plan, state file,
  audit entry or log: a `secrets-common.cfg` value, or a config password.
- **SC-9208:** **Two Docker game apps stay apart.** For three apps on one server, the rendered
  outputs are distinct (US7). In T9216's containers, an update, a rollback and a removal of one
  leave the others unchanged.
- **SC-9209:** **Deletions are bounded.** `purge-source` deletes nothing when the archive's SHA-256
  differs. `discard` deletes only the aborted attempt's folders (a test lists every path removed).

## Security & Trust Boundaries

- **Approvals.**
  - Every server change is a host plan approved by its hash. The rollback is a second host plan,
    approved with the cutover.
  - The finish and `--discard` are destructive: `allowDestroy` and the app's name typed.
  - Nothing is ever deleted by a rollback or an abort.
- **Credentials** (`secrets-*.cfg`, passwords in game configs) are copied as bytes:
  - they are never read, parsed or logged by OpsCrew's code;
  - during the move they sit in the root-only backup folder and in the destination, owned by its
    user;
  - they never leave the server;
  - the finish deletes the backup.
- **Owners, not root, touch game files.** The source is read as its owner, the destination written
  as its owner, through pipes. Root never follows a link inside a game's folder.
- **What leaves the server:**
  - folder names, sizes, counts and modes;
  - the names of files that hold the old path;
  - the A2S fields map, folder, game and capacity.

  Never a file's content, a server name or a secret.
- **The outside check** sends A2S_INFO only, twice before the move and while waiting after it.
- **Who can exceed the bounds** is as ADR 0043 D7 says, for each runtime. During the move:
  - the deploy user can read a Docker side's files, as today;
  - root can read the backup.

  The guide says so.

## Needs the founder

These change ADR 0043's decisions or the safety model, so they are the founder's to confirm, not
the lead's. plan.md "The ADR 0043 amendment" gives the proposed wording.

1. **Ending the refusal of in-place conversion.** The bare-metal amendment (2026-12-14) says:
   "Preserve existing installations and refuse in-place conversion from a Docker deployment. There
   is no automatic container removal or game data migration." This feature keeps the refusal in
   `opscrew provision`. It adds an explicit migration that removes a Docker game's containers and
   moves its data, through hash-approved plans.
2. **An automatic rollback inside the cutover's approval.** The owner approves the cutover's host
   plans and its rollback's together, before the first change. The rollback then runs without
   asking again when the check fails. It stops the new game, starts the old one, and deletes
   nothing.
3. **Credentials copied on the server during the move.** The game's credential files go into a
   root-only backup and into the destination, and stay until the finish or `--discard`.

No constitution change is proposed. No standing approval changes: the agent's bounds are installed
again by the cutover's hash-approved plan, as any change of a bound is.

## Questions for the lead (answered 2026-12-18: each as recommended)

1. **The issue.** #371 is titled `[core] …`. Retitle it `[092] …` and label it `feature/092`?
   Recommendation: yes.
2. **The command.** `opscrew game migrate`, with the direction taken from the plan, and `--finish`,
   `--abort` and `--discard`. The alternative is `--to native|docker` with the command editing the
   plan. It can't guess a native game's `aptPackages`, so the plan should say. Recommendation:
   `game migrate`, direction from the plan. Is a new command name outward-facing enough to need the
   founder?
3. **What is carried.** The LinuxGSM home minus what is made again, game files included
   (research.md R4), or per-game lists of saves from the catalog. Recommendation: the home, since
   nothing persistent can live elsewhere and the game keeps its build; catalog lists later.
4. **Which games.** Every LinuxGSM game that passes FR-9212 and answers A2S, except `hytserver`.
   The other choice is an allowlist. Recommendation: the rule with the denylist, with fixtures for
   `armarserver` and `vhserver`.
5. **Backups not carried.** LinuxGSM's own backups and the agent's world backups stay with the
   source, and the finish deletes them, listed with sizes. Recommendation: yes for v1.
6. **The backup at the finish.** It is deleted with the source. Recommendation: delete it, and add
   `--keep-backup` later if owners ask; the finish's prompt suggests a snapshot first.
7. **Old absolute paths in configs.** Refuse, or warn. Recommendation: refuse. A native game would
   fail to write there; a Docker game would write outside the folder that persists.
8. **The outside check's dependency.** The check runs on the owner's computer with 090's A2S codec,
   so `@opscrew/agents` needs `@opscrew/server-agent` (a workspace dependency, T9203).
   Recommendation: yes. It also proves the firewall lets the game through.
9. **Native to Docker through `provision`.** Today it starts an empty world without a word. This
   draft adds a sentence to its summary and keeps the behaviour. Recommendation: the sentence.
   Refusing would change specified behaviour of 082.
10. **The release.** If the founder confirms after the 0.2.18 cut, the whole feature moves to the
    next release. Recommendation: the whole feature or nothing.
