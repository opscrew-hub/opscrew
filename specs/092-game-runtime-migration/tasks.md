# Tasks: 092 Move a game server between Docker and native LinuxGSM

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>" its section n). **Issue:** #371.

**Numbering:** T9201-T9299. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a real game, a real server or a model.
  - Host scripts run in `src/__fixtures__/shell-harness.ts` against a temporary tree, and plans
    against `fake-host.ts`, as `linuxgsm.test.ts` does today.
  - The agents' flows run on fakes of the server (`RemoteExec`), GitHub and the A2S socket.
  - Only T9216 and T9217 use Docker, and only with `OPSCREW_DOCKER_TESTS=1`.
- **Synthetic fixtures only.** No real game files, saves, server names, addresses or captured
  replies. Game binaries are a few made-up bytes.
- **No secret-shaped literal.** Every secret in a fixture is a `{{FAKE:generic-password}}` marker
  copied with `materializeFixture()`, or a `fakeSecret("generic-password")` value. Every test that
  reads a reply, a preview, a state file, an audit entry or a log checks that none of them appears
  there.
- **Shared files.** Only T9202 edits `packages/plan-schema`, and the lead does it. Only T9203 edits
  a `package.json`'s dependencies or the lockfile, and the lead does it. No task edits
  `packages/contracts` or `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D12).** A plan without `migration` renders byte for byte as before, with the same
  host plan hashes. The only allowed difference is the `linuxgsm` step's refusal line that T9207
  rewords.
- **Nothing deleted by mistake.** Every script that deletes refuses a link in the path, and names
  only folders under the app's own roots. Its tests list every path it removes.
- **Platform checks.** Tests that need POSIX links, FIFOs, owners or GNU tar skip on Windows with a
  clear message. T9217 runs them in Linux containers.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- **The record:** FR-9201 and FR-9202: T9202.
- **Preview and refusals:** FR-9210 to FR-9212: T9209, with T9204's inspection.
- **The server side:**
  - FR-9220, FR-9221 and FR-9230: T9204;
  - FR-9222 and FR-9227: T9205;
  - FR-9223, FR-9225 and FR-9226: T9206;
  - FR-9224: T9207;
  - FR-9228 and FR-9229: T9208.
- **The phase and the check:** FR-9240 to FR-9242: T9211. FR-9250 to FR-9252: T9210, T9211.
- **The ends:** FR-9260 to FR-9262: T9212.
- **The other commands:** FR-9270: T9213. FR-9271: T9207, T9213.
- **The command, MCP, the guide:** FR-9280 and FR-9281: T9214. FR-9282: T9215.
- **The order:** FR-9290: T9201, and the order.
- **Success criteria:**
  - SC-9201: T9206, T9207, T9217;
  - SC-9202, SC-9203 and SC-9204: T9205, T9211, T9217;
  - SC-9205: T9209;
  - SC-9206: T9204, T9207, T9213;
  - SC-9207: every task;
  - SC-9208: T9216;
  - SC-9209: T9208, T9212.

## Fixtures

- **Home trees** live in `packages/connectors/ssh-host/src/__fixtures__/game-migrate/`, as small
  builders that write a tree into a temp folder. T9204 creates them; later tasks reuse them.
  - **`dockerArmar()`:** a Docker home for `armarserver`:
    - `serverfiles/ArmaReforgerServer` (mode `0755`) and a save under `serverfiles/profile/`;
    - `config-lgsm/armarserver/` with `common.cfg`, `armarserver.cfg` and
      `secrets-armarserver.cfg` (a fake password);
    - `data/`, `backup/`, `log/` and `.machine-id`;
    - under `.steam/`, one relative link and one absolute link into `/data/serverfiles`.
  - **`nativeValheim()`:** a native home for `vhserver`:
    - a world under `.config/unity3d/IronGate/Valheim/worlds_local/`;
    - `serverfiles/valheim_server.x86_64`, and `serverfiles/steamapps/libraryfolders.vdf` naming the
      old home's path (allowed: Steam's own);
    - `lgsm/config-lgsm/vhserver/` with a fake password in `secrets-vhserver.cfg`;
    - `lgsm/data`, `lgsm/backup`, `lgsm/modules`, `lgsm/config-default`, `lgsm/lock`, `lgsm/tmp`,
      `linuxgsm.sh`, the `vhserver` launcher and `log/`;
    - OpsCrew's `.tmux/`, `game-backups/` and `.opscrew-config-recovery/`;
    - an absolute link into `/srv/gamesrv/<app>/serverfiles`.
  - **Trees that break the map:** `linkOutside` (a link to a file under `/etc`), `oldPathInConfig`
    (a game config naming `/data/serverfiles/…`), `hardLink`, `fifo`, and `hytserver` (the
    denylist).
  - **The expected result** of each tree: the carried paths after the renames, as golden JSON.
- **Plans** live in `packages/agents/src/game-migrate/__fixtures__/plans.ts`. T9209 creates them
  by running design on declared fixtures:
  - Docker and native pairs for `armarserver` and `vhserver`, with `gameServer.agent.query`;
  - a pair that also changes memory (refused);
  - a pair whose public port has `containerPort` different from `port` (refused).
- **A2S replies** live in `packages/agents/src/game-migrate/__fixtures__/a2s.ts`. T9210 creates a
  small builder of its own, since no task imports another package's internals. It takes map,
  folder, game, max players, a distinctive server name, and an optional game port in the extra
  data.

## Wave 1: the approval and the shared pieces

- [ ] T9201 (lead, needs the founder) Record the ADR 0043 amendment
  - **Accept:**
    - the lead posts spec "Needs the founder" with plan.md's "The ADR 0043 amendment" on the
      feature's issue, labelled `needs-founder`, with the lead's recommendation;
    - the founder confirms or changes the wording, item by item. The lead records each answer in
      plan.md the same day;
    - the lead appends the amendment to `docs/adr/0043-game-server-standing-approval.md` as
      confirmed, with the day;
    - if the founder reads the automatic rollback as a new standing approval, the lead drafts the
      constitution's MINOR change for the founder before any wave 3 code merges;
    - an item the founder declines leaves the feature: the lead removes its steps and Accept lines
      from these tasks before wave 3 starts;
    - `needs-founder` comes off the issue.
  - **Depends:** the founder. T9202 and the feature's pull request merge only after this.

- [ ] T9202 (lead; shared: plan-schema) `gameServer.migration`
  - **Owns:**
    - in `packages/plan-schema`: `src/game-server.ts` (`GameMigrationSchema` and the `migration`
      field), `src/plan.ts` (the checks beside `retarget`, `cloudflareMove` and
      `dataEncryption`), their tests, the exports in `index.ts`, and `schemas/*.schema.json`
      (generated);
    - tests only in `packages/agents/src/design/`, for design keeping an existing `migration` and
      never adding one.
  - **Reads:** D4, D10; spec FR-9201, FR-9202.
  - **Depends:** built beside T9201; merges after it, in its own pull request.
  - **Accept:**
    - every existing fixture plan and declared app parses to the same value. The generated schemas
      change only by the new optional shape (a test diff);
    - a record of each direction parses, at `started` and at `cut-over` with `archive`;
    - **refused, one test each, each message naming the field and what to do:**
      - an `id` outside `^m-[0-9]{8}-[0-9a-f]{6}$`;
      - a `startedAt` that isn't RFC 3339;
      - an unknown `step`;
      - `from.runtime` equal to `gameServer.runtime`;
      - a `migration` inside `from`;
      - an extra key (every object is strict);
      - an `archive.sha256` that isn't 64 lowercase hex characters, and `bytes` or `files` that
        aren't safe non-negative integers;
      - `migration` beside `retarget`, `cloudflareMove` or `dataEncryption`;
    - `from.linuxgsm` and `from.agent` parse with the existing schemas of `linuxgsm` and `agent`;
    - design keeps an existing `migration` as it is, and never writes one;
    - every TSDoc says what reads the field (the migration, the guard, status and drift).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/plan-schema --filter=@opscrew/agents`,
    then `pnpm --filter @opscrew/plan-schema exec vitest run --maxWorkers=2`, then
    `pnpm --filter @opscrew/agents exec vitest run src/design --maxWorkers=2`.
  - **Effort:** medium.

- [ ] T9203 (lead; shared: dependencies) `@opscrew/server-agent` in `@opscrew/agents`
  - **Owns:** `packages/agents/package.json` (the dependency), `pnpm-lock.yaml`, and
    `packages/cli/package.json` only if its bundle check asks for the package.
  - **Reads:** D8; 090's tasks T9003 and T9004.
  - **Depends:** 090's T9003 and T9004 merged, so the A2S exchange is on
    `@opscrew/server-agent`'s root export.
  - **Accept:**
    - `@opscrew/server-agent` is a `workspace:*` dependency of `@opscrew/agents`;
    - no cycle: `@opscrew/server-agent` depends only on `@opscrew/core` and `zod`;
    - the lockfile is regenerated, and `pnpm install --frozen-lockfile` passes;
    - the CLI's bundle builds. The pull request notes its size change.
  - **Verify:** `pnpm install --frozen-lockfile`, then
    `pnpm turbo run typecheck build --filter=@opscrew/agents --filter=opscrew`.
  - **Effort:** medium.

## Wave 2: the server side (`packages/connectors/ssh-host`)

- [ ] T9204 The layout map, the step, the inspection, the state and the lock
  - **Owns:**
    - `src/game-migrate-layout.ts`, `src/game-migrate.ts`, and their tests;
    - empty phase modules `src/game-migrate-{hold,copy,end}.ts` whose phases fail closed with
      "This step isn't built yet", for T9205, T9206 and T9208 to fill;
    - `src/types.ts` (`game-migrate` in `HOST_STEP_IDS`), `src/steps.ts` (the dispatch), the root
      export in `src/index.ts`;
    - the fixtures under `src/__fixtures__/game-migrate/`;
    - in `packages/agents/src/drift/host.ts`, only the `game-migrate` title line and its `case`,
      which returns no finding.
  - **Reads:** D2, D3, D9, D11; research.md R2 to R4, R6; spec FR-9220, FR-9221, FR-9230;
    `linuxgsm.ts`, `native-game-agent.ts`, `__fixtures__/shell-harness.ts`, `fake-host.ts`.
  - **Depends:** nothing. It may start beside wave 1.
  - **Accept:**
    - **the map:**
      - `GAME_MIGRATION_LAYOUT` holds R4's rows, each skipped row with its reason;
      - `carriedPath(from, to, path)` and its inverse round-trip every fixture path;
      - each fixture tree gives its golden carried set;
    - **the params,** a strict schema (FR-9221). Refused, one test each, with a plain message:
      - an `id` outside the record's pattern, an unknown phase, equal runtimes;
      - a root that isn't `/srv/gamesrv/<app>` or `/srv/apps/<app>/game-data/<dataDir>` for this
        app, or that holds `..`;
      - a `serverScript` outside the `linuxgsm` step's pattern;
      - a Docker side without an image digest (`sha256:` and 64 hex characters);
      - a carried name that isn't one path segment, or isn't in the map's carried set;
      - a Docker service name outside Compose's pattern;
      - public ports in a shape `app.publicPorts` refuses;
    - **`inspect`,** read-only. It runs as the source's owner through `runuser` and reports:
      - each top-level entry's size and file count;
      - links that leave the home, with their paths; hard links, devices, pipes and sockets
        outside skipped entries;
      - text files of at most 1 MiB, outside `.steam` and `serverfiles/steamapps`, that hold the
        old home's absolute path, by name only;
      - natively, whether the game user has a crontab;
      - the destination root: absent, empty, an earlier attempt's copy (from its state file), or
        other files;
      - free space (`df -P`) where the backup and the destination go;
      - listeners on the public ports, with their owner; the unit's or the containers' state;
    - **the parser** turns that into a typed result. A test proves no file content can reach it,
      by planting the fake password in every fixture file and searching the result;
    - **the state file** (FR-9230) takes only its listed keys (a test tries others). A second run
      while the `flock` is held stops with a plain message;
    - **the move's folder** is made root-owned with mode `0700`. A link anywhere in its path is
      refused;
    - every phase but `inspect` fails closed until its task fills it (one test each);
    - every existing host plan fixture renders the same, with the same hash.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host --filter=@opscrew/agents`,
    then `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** xhigh.

- [ ] T9205 [P] Prepare, hold, settle and release
  - **Owns:** `src/game-migrate-hold.ts` and its tests.
  - **Reads:** D4, D5, D8, D9; research.md R1, R6; spec FR-9222, FR-9227; `linuxgsm.ts` (the
    unit and the removal); `packages/agents/src/retarget/server-ops.ts` (`markMove`, for how the
    marker is written).
  - **Depends:** T9204.
  - **Accept:**
    - **`prepare`** writes the empty marker as the deploy user, making `/srv/apps/<app>` first
      when it's missing. Run twice, it changes nothing the second time;
    - **`hold`, natively:**
      - it stops, disables and masks the game's unit, and stops and disables the agent's unit when
        it is installed;
      - its verify finds the unit masked and inactive, no process of `gamesrv-<app>`, and no
        listener on a public port;
    - **`hold`, in Docker:**
      - it checks that the services mounting `./game-data/<dataDir>` in the Compose file equal the
        params' list, and fails before any change when they don't;
      - it runs `docker compose rm --stop --force` for those services only (the recorded commands
        name no other service), then writes the empty marker;
      - its verify finds no container of those services and no published public port;
    - **`settle`** removes the marker only when it says `copied` and the Docker destination's
      services run;
    - **`release`** (FR-9227):
      - it stops a Docker destination's services and writes the marker again. A native
        destination is stopped by the `linuxgsm` removal step without `purgeData`, which runs
        before it in the rollback plan (a test of the plan's step order);
      - it fails while a public port is still held;
      - it unmasks, enables and starts the native source's unit and agent; or it removes the marker
        and runs `docker compose up -d` for the services `hold` stopped;
      - its verify finds the source running;
      - before any `hold` (the state file has none), it only removes the marker, and checks
        nothing about the ports the running source holds;
      - its scripts delete nothing but the marker (a test lists every `rm` they can run);
    - **each phase's check** reports done when its change is already there. A run interrupted after
      each command ends, when run again, in the same state as an uninterrupted one;
    - **never two at once:** the harness's stub `systemctl` and `docker` log every start and stop.
      No test sequence has the source and the destination running together.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then
    `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9206 [P] The backup and the Docker seed
  - **Owns:** `src/game-migrate-copy.ts` and its tests.
  - **Reads:** D6, D7, D9; research.md R4, R5; spec FR-9223, FR-9225, FR-9226.
  - **Depends:** T9204.
  - **Accept:**
    - **`backup`:**
      - the source's owner runs `tar -c` through `runuser`, for the carried names only, and root
        writes the stream into the move's folder with mode `0600`;
      - it writes the manifest and the archive's SHA-256, and records them in the state file;
      - `tar --compare` against the held source passes. A test that changes one source byte after
        the archive is written makes the step fail;
      - it refuses a hard link, a device, a pipe or a socket in the carried set, and too little
        space, each with a plain message;
      - a partial archive from an interrupted run is removed and made again;
      - the fake password's bytes are in the archive, and nowhere in the manifest, the state file
        or the step's output;
    - **the shared helpers,** exported for T9207:
      - the `--transform` rules for each direction;
      - the link rewrite: an absolute target in the old home points to the same place in the new
        home, through the renames (`/data/config-lgsm/…` becomes
        `/srv/gamesrv/<app>/lgsm/config-lgsm/…`, and back); a relative target stays; any other
        target fails;
      - the manifest check under the renames;
    - **`seed-docker`:**
      - the destination folder must be absent, or empty and owned by root or the deploy user. It is
        handed to the deploy user first. A folder with files is refused;
      - the deploy user extracts the archive with the renames;
      - each link is rewritten, then the manifest check runs;
      - it writes `copied` into the marker;
      - run again after it finished, its check reports done;
    - **on `nativeValheim()`:** the Docker copy holds the world at the same relative path,
      `config-lgsm/vhserver/` renamed, no skipped entry, and the same modes.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then
    `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** xhigh.

- [ ] T9207 The native seed in the `linuxgsm` step
  - **Owns:** `src/linuxgsm.ts` (`seedFrom`, the seed, the refusal line), `linuxgsm.test.ts` and
    `linuxgsm-install.test.ts`.
  - **Reads:** D7, D12; spec FR-9224, FR-9271; T9206's helpers.
  - **Depends:** T9206.
  - **Accept:**
    - **byte identity:** without `seedFrom`, every existing fixture's params, plan, hash and
      scripts are as before, except the refusal line below (a test that allows only that line to
      differ);
    - **`seedFrom`** takes the record's id pattern and is refused otherwise;
    - **with it,** after the launcher is made and before the game-files probe:
      - root checks the archive against the SHA-256 in the state file, and fails on a difference;
      - the game user extracts it with the renames. The links are rewritten, then the manifest
        check runs;
      - the probe then finds the game, so no `auto-install` runs (the recorded commands hold
        none);
      - "Existing game files … have no launcher" doesn't fire, since the launcher came first;
    - **Docker containers,** with `seedFrom`: a created, never-started `app` container (a held
      deploy's) doesn't refuse, and a running one does;
    - **the refusal line** for a Docker container without `seedFrom` now says to run
      `opscrew game migrate` to move the world, or to set `game.runtime` back to `docker`;
    - **on `dockerArmar()`:** the native home holds `serverfiles` and the save,
      `lgsm/config-lgsm/armarserver/` renamed, no `.machine-id`, `data/`, `backup/` or `log/`, and
      every file owned by `gamesrv-<app>`;
    - **run again** after it finished, the step's check reports nothing to do.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then
    `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9208 Purge the source, and discard an attempt
  - **Owns:** `src/game-migrate-end.ts` and its tests.
  - **Reads:** D4, D6; spec FR-9228, FR-9229, SC-9209; `linuxgsm.ts` (the removal with
    `purgeData`), `native-game-agent.ts` (its removal).
  - **Depends:** T9204, T9206.
  - **Accept:**
    - **`purge-source`'s check** refuses while the archive's SHA-256 differs from the state file's
      or the destination isn't running. Nothing is deleted then (the deleted-path list is empty);
    - **a Docker source:** it removes the held services' containers when a deploy created them
      again (no other service's), then `game-data/<dataDir>`, `game-backups/<dir>`,
      `game-control/<dataDir>`, `game-config-recovery/<dataDir>` and the marker, then the move's
      folder;
    - **a native source:** the finish plan runs the `linuxgsm` removal with `purgeData` and the
      native agent's removal first (a test of the plan's step order). The bounds manifest that the
      destination's agent uses stays. Then the phase removes the move's folder;
    - **`discard`** works only on an attempt whose state says `aborted` or `rolled-back`. It
      deletes the destination folder that attempt filled, then that attempt's folder. A native
      destination goes through the `linuxgsm` removal with `purgeData` in the discard plan;
    - **every removal** refuses a link in its path and uses `rm -rf --one-file-system`. The tests
      list every path each phase removes, on every fixture, and compare it with the expected list;
    - **run again** after it finished, each phase's check reports done.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then
    `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** high.

## Wave 3: the flows (`packages/agents`, `packages/cli`, `packages/mcp-server`)

- [ ] T9209 The preview and the refusals
  - **Owns:** `packages/agents/src/game-migrate/{preview,refusals,plans,texts}.ts`, their tests,
    and `__fixtures__/plans.ts`.
  - **Reads:** D1 to D5; research.md R4 to R8; spec FR-9210 to FR-9212, SC-9205.
  - **Depends:** T9202, T9204. The A2S baseline is an injected port until T9210.
  - **Accept:**
    - **the two plans:** the source is read from the deploy branch on the fake GitHub, and the
      destination from the working copy;
    - **`RUNTIME_FIELDS`:** a test runs design both ways on the fixtures and fails when the list
      misses a field that changes with the runtime;
    - **the preview** (FR-9211), for both directions on both games, as golden text:
      - the layouts, with what is carried, renamed and skipped, sizes and reasons;
      - compatibility, and the image's `GAMESERVER` and paths for a Docker source;
      - disk space needed and free, the destination's owner and mode;
      - each public port, with what holds it before and after;
      - the downtime estimate, labelled as one;
      - the backup, the rollback, and what the finish deletes;
    - **every FR-9212 case is refused,** one test each, with a message that says what to do;
    - **refusals change nothing:** after each one, the fake server records no apply, the fake
      GitHub no write, and the working copy is byte for byte the same;
    - **a shared native destination:** the message offers a server of its own with
      `opscrew retarget`, then `opscrew game migrate` there;
    - **an earlier attempt's copy** in the destination names `--discard`;
    - **`--plan-only`** stops after the preview.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then
    `pnpm --filter @opscrew/agents exec vitest run src/game-migrate --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9210 [P] The outside check
  - **Owns:** `packages/agents/src/game-migrate/check.ts`, its tests, and `__fixtures__/a2s.ts`.
  - **Reads:** D8; research.md R7; spec FR-9250 to FR-9252; 090's plan.md for the exchange.
  - **Depends:** T9203.
  - **Accept:**
    - **the baseline:** 090's exchange, through `@opscrew/server-agent`'s root export with an
      injected socket, sends A2S_INFO to the server's public address on the plan's query port;
    - **it keeps** map, folder, game and max players. The fixture's server name appears in no
      output, record or state (searched by its text);
    - **a failed baseline** refuses in the preview, and right before `hold` stops the run before
      any change;
    - **after the start,** it polls every 10 seconds on a fake clock, for at most 15 minutes. It
      passes only when the on-server status (T9204's `inspect`) and the A2S reply both pass;
    - **it fails, naming the reason,** for each of: another map, folder, game or capacity; an
      advertised game port outside `app.publicPorts`; a restart within 60 seconds; a public port
      without a listener of the destination; the timeout;
    - **a reply without a game port** in its extra data passes that part;
    - **the server's address** comes from where `opscrew verify` reads it, and is never written to
      a file.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then
    `pnpm --filter @opscrew/agents exec vitest run src/game-migrate --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9211 The cutover, the settle and the automatic rollback
  - **Owns:**
    - `packages/agents/src/game-migrate/run.ts` and its tests;
    - in `packages/agents/src/retarget/steps.ts`, only an extraction of the GitHub part of
      `proposeDeployFiles` and `runDeployWorkflow` into functions without a `MoveSession`.
      Retarget's tests pass unchanged.
  - **Reads:** D4, D5, D8, D9; spec FR-9240 to FR-9242, FR-9252, SC-9202 to SC-9204;
    `retarget/steps.ts`, `retarget/server-ops.ts`, `crypt/guard.ts`.
  - **Depends:** wave 2, T9209, T9210.
  - **Accept:**
    - **native to Docker, the first run:**
      - it applies `prepare` and saves the record at `started`;
      - it opens the pull request with the Docker files, and stops with "merge it, then run
        again";
      - an old workflow that ignores the marker refuses first, through `markerWorkflowStop`;
    - **while the marker holds,** a deploy of the Docker files starts no container that mounts the
      game's data (a test on the rendered start script and Compose file). During Docker to native,
      a deploy of either runtime's files never starts the Docker game;
    - **the cutover run:**
      - it lists every host plan it may run, each with its hash: the cutover, the settle (Docker
        only) and the rollback;
      - without a terminal, each needs its own `--approve <hash>`, and a missing one refuses before
        any change;
      - it takes the baseline again right before `hold`;
      - for Docker it runs the deploy after the seed, then the check, then `settle`;
      - on success the record says `cut-over` with `archive`. For Docker to native, the pull
        request with the native files opens after the check;
    - **the automatic rollback:**
      - a failure injected at each step after `hold`, and a failed check, apply the rollback plan;
      - the source runs again and answers the baseline;
      - the destination is stopped, with its ports free;
      - the fake server's deleted-path list is empty;
      - the record goes back to the source, and the state says `rolled-back`;
      - the reply names the destination's copy and `--discard`;
    - **never two at once:** the fake server logs every start and stop. No run, rollback or
      interruption has both games running;
    - **interruption:**
      - a connection dropped at each step, then a rerun, ends as an uninterrupted run, both ways;
      - the rerun shows done steps as `in-place`, with new hashes, and an old `--approve` hash
        doesn't apply;
      - an interrupted rollback goes on first;
    - **a second run** while the lock is held stops with a plain message;
    - **the audit** records each applied plan's step ids, hash and outcome, and nothing else.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then
    `pnpm --filter @opscrew/agents exec vitest run src/game-migrate src/retarget --maxWorkers=2`.
  - **Effort:** xhigh.

- [ ] T9212 Finish, abort and discard
  - **Owns:** `packages/agents/src/game-migrate/end.ts` and its tests.
  - **Reads:** D4, D8, D10; spec FR-9260 to FR-9262, SC-9209.
  - **Depends:** T9211, T9208.
  - **Accept:**
    - **`--finish`:**
      - it refuses before the destination's deploy files are merged on the deploy branch, naming
        the pull request;
      - it refuses when `purge-source`'s check fails: a changed archive, or a destination that
        doesn't run;
      - it lists each folder it deletes, with sizes;
      - it needs `allowDestroy` and the app's name typed, or `--confirm <app>` without a terminal.
        Another name refuses;
      - afterwards the record is gone, and the final files are published when the branch needs
        them;
    - **`--abort`:**
      - before the hold (native to Docker, waiting for its pull request), it only removes the
        marker, and the open pull request is named for the owner to close;
      - after the seed, it says first whether the destination's world changed since the seed, from
        the manifest;
      - it applies the `release` plan;
      - the plan's `gameServer` goes back to `from`, the record goes, and the state says
        `aborted`;
      - a pull request puts back the source's files when the branch holds the destination's;
      - with no move recorded, it says so and changes nothing;
    - **`--discard`:**
      - it works only on an aborted or rolled-back attempt, with `allowDestroy` and the app's name
        typed;
      - the deleted paths are exactly that attempt's folders.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then
    `pnpm --filter @opscrew/agents exec vitest run src/game-migrate --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9213 [P] Guards, status, drift and the provision summary
  - **Owns:**
    - `packages/agents/src/game-migrate/guard.ts` and its tests;
    - the guard's call, and its test, in each command FR-9270 lists: `provision`, `destroy`,
      `rollback`, `snapshot`, `restore`, `snapshot drill`, `start`, `stop`, `restart`, `retarget`
      and `cloudflare move`;
    - the line in `packages/agents/src/status/`, the note in `packages/agents/src/drift/`, and the
      native-to-Docker sentence in `packages/agents/src/provision/`.
  - **Reads:** D10; spec FR-9270, FR-9271; `crypt/guard.ts` and its callers.
  - **Depends:** T9202.
  - **Accept:**
    - **with a recorded move,** each listed command refuses before any change, one test each. The
      message names `opscrew game migrate`, `--finish` and `--abort`;
    - **without one,** every existing test of those commands passes unchanged;
    - **`drift`** reports the move and proposes no change to the game's steps;
    - **`opscrew status`** shows the step, and an aborted attempt's copy with its size when the
      server is reachable;
    - **provision from native to Docker** says that the world in `/srv/gamesrv/<app>` isn't
      carried, and names the command. Its plans and hashes are unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then
    `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

- [ ] T9214 The command and the MCP line
  - **Owns:**
    - `packages/cli/src/commands/game.ts`, its registration in `commands/index.ts`, its services in
      `src/deps.ts`, its tests, and the command in `src/plan-only.test.ts`'s list;
    - in `packages/mcp-server/src/server.ts`, one clause in the terminal-only line, and its test.
  - **Reads:** spec FR-9280, FR-9281; `commands/retarget.ts` and `commands/destroy.ts` for the
    flags.
  - **Depends:** T9212.
  - **Accept:**
    - `opscrew game migrate` takes `--plan-only`, `--approve <hash>` (repeatable), `--finish`,
      `--abort`, `--discard`, `--confirm <app>`, `--app` and `--env`;
    - `--finish`, `--abort` and `--discard` exclude each other, and a mix is refused;
    - without a terminal, each plan needs its hash, and each destroy its `--confirm`;
    - `--help` says what each form does, in plain English;
    - the exit codes are the ones `retarget` uses for each outcome;
    - the MCP server's terminal-only line names `npx opscrew game migrate`, with `--finish` and
      `--abort`. The list of MCP tools is unchanged (a test).
  - **Verify:** `pnpm turbo run typecheck --filter=opscrew --filter=@opscrew/mcp-server`, then
    `pnpm --filter opscrew exec vitest run --maxWorkers=2`, then
    `pnpm --filter @opscrew/mcp-server exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

## Wave 4: the guide and the containers

- [ ] T9215 The guide
  - **Owns:** `docs/guide/game-server-agent.md`.
  - **Reads:** spec FR-9282, "Security & Trust Boundaries"; plan.md D2 to D8; research.md R4.
  - **Depends:** wave 3.
  - **Accept:**
    - **removed:** "OpsCrew refuses an in-place migration from Docker. Back up the game and use a
      fresh dedicated host to switch runtimes.", and the "Switching back to Docker" bullet's advice
      to start over;
    - **a new section** covers:
      - the steps both ways, including the pull request and its merge for native to Docker;
      - the layout table;
      - each refusal and what to do;
      - the downtime estimate and the space needed;
      - the rollback, `--abort`, `--discard` and `--finish`;
      - the Dockerfile a Docker destination needs, for LinuxGSM's image;
      - the disclosure: root keeps a copy with the game's credentials until the finish, and the
        rollback runs without asking again;
    - plain English and short sentences, as the rest of the guide.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [ ] T9216 [P] Two game apps on one Docker host
  - **Owns:**
    - `packages/iac-templates/src/runtime/game-apps.test.ts` (offline) and
      `game-apps.docker.test.ts` (Docker-gated), and their fixtures under
      `runtime/__fixtures__/game-apps/`;
    - `packages/connectors/ssh-host/src/game-apps-ports.test.ts` (offline).
  - **Reads:** spec US7, SC-9208; `runtime/agent.docker.test.ts`, `pins.ts`,
    `public-ports.test.ts`, `second-app.test.ts`.
  - **Depends:** nothing in this feature. It tests what OpsCrew already renders.
  - **Accept:**
    - **offline:** three plans on one server: two `armarserver` apps and one `vhserver` app.
      - Their Compose project names, data folders, env files, memory limits and published ports
        are distinct;
      - each fake secret appears only in its own app's files;
      - each game's advertised port equals its published port;
      - a fourth plan that reuses a port gets the `public-port-conflict` finding;
    - **in containers,** with `OPSCREW_DOCKER_TESTS=1` (otherwise it skips with a clear message):
      - the three rendered projects run a synthetic A2S responder in `IMAGES.nodeAlpine`. Each
        answers with its own map and folder, and its own published port as the advertised port;
      - each answers on its published port on the Docker host's loopback address;
      - an update, a release rollback and a removal of the first app leave the other two
        containers' ids, start times, data checksums and answers unchanged;
      - each container, network and temp folder is removed after the test, pass or fail;
    - **a failure** that needs a change outside these tests is reported to the lead on the
      feature's pull request, not fixed here.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host`,
    then `pnpm --filter @opscrew/iac-templates exec vitest run src/runtime/game-apps.test.ts --maxWorkers=2`,
    then `pnpm --filter @opscrew/connector-ssh-host exec vitest run src/game-apps-ports.test.ts --maxWorkers=2`,
    then `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/runtime/game-apps.docker.test.ts --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9217 The host steps in containers, both directions (Docker-gated)
  - **Owns:** `packages/connectors/ssh-host/src/game-migrate.docker.test.ts`, and its runner
    scripts under `src/__fixtures__/game-migrate/`.
  - **Reads:** `crypt.docker.test.ts` for the pattern; plan.md D5 to D9.
  - **Depends:** T9205 to T9208.
  - **Accept:**
    - **runs** only with `OPSCREW_DOCKER_TESTS=1`, and otherwise skips with a clear message;
    - **the container:** the Debian image `crypt.docker.test.ts` uses, with real `tar`,
      `runuser`, `flock` and `ss`, and the users `deploy` and `gamesrv-test`;
    - **the stubs:** `systemctl` and `docker` start and stop a synthetic UDP listener as "the
      game", so the port checks run for real, and log every start and stop;
    - **both directions,** on `nativeValheim()` and `dockerArmar()`, cutover then finish:
      - every carried file arrives byte for byte, at its R4 path, with the new owner and its mode;
      - every skipped entry is absent;
      - the source is byte for byte unchanged until the finish;
    - **links:** a relative one stays, an absolute one inside the home is rewritten, one that
      leaves the home is refused;
    - **failures:** a fault at each phase after `hold` ends with the source running and nothing
      deleted. Faults include a full disk, from a small `tmpfs`;
    - **interruption:** a kill inside each phase, then a rerun, ends as an uninterrupted run;
    - **never two at once,** from the stubs' log;
    - **no fixture password** in any output or state file;
    - **cleanup:** each container and temp folder is removed after the test, pass or fail.
  - **Verify:** `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/connector-ssh-host exec vitest run src/game-migrate.docker.test.ts --maxWorkers=2`.
  - **Effort:** xhigh.

- [ ] T9218 (lead) The gate and the founder's live check
  - **Accept:**
    - `pnpm check` is green, and T9216's and T9217's Docker-gated runs pass. Their output goes in
      the feature's pull request;
    - **the founder's live check,** listed in the pull request as steps for the founder, on a server
      the founder chooses:
      - an Arma Reforger app from Docker to native: the check, an `update` after the move (Steam's
        files), then `--abort`, then the move again and `--finish`;
      - the same app back from native to Docker, then `--finish`;
      - the real downtime and copy rate of each move;
    - the lead records the results in plan.md's "Not settled here", and fixes the downtime rate in
      the guide when it differs;
    - the issue gets the lead's answer on its title and label (spec open question 1).
  - **Depends:** every other task.
