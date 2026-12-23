# Tasks: 081 Encryption at rest for an app's data on a server

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N, "CN" its design call N), [research.md](research.md), the draft
[ADR 0044](../../docs/adr/0044-encryption-at-rest-unlock.md). The plan's decisions are binding once
the lead approves them.

**Numbering**: T8101-T8199. `[P]` marks a task that can run beside the others of its wave; `[USn]`
names the spec's user story it serves.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches a cloud, GitHub or a model. Shell is tested against fake tools on
  `PATH` (`workflow/__fixtures__/sh.ts` and the ssh-host script tests are the pattern). Docker tests
  run only with `OPSCREW_DOCKER_TESTS=1`; those needing `cryptsetup` also need a privileged
  container with loop devices and skip with a clear message otherwise. T8121 is the only live step,
  and it is the founder's.
- **No key-shaped literal:** keys come from `fakeSecret(kind)`; a test that needs a known key
  builds it from bytes at run time.
- **The key never leaves standard input:** no task passes it in an argument, an environment
  variable on the server, a file or a plan. A test with a fake `cryptsetup` records its argv, its
  environment and the files the script wrote, and finds no key.
- **Shared files:** only T8102 edits `packages/plan-schema`, after the lead's go-ahead on the
  `[081]` issue. The agents' provider wiring (`packages/agents/src/providers`) is not expected to
  change; a task that finds it must change stops and asks on the issue. No task edits
  `packages/contracts` or `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile. No new dependency is needed; if one seems to be, stop and report.
- **Template revisions:** a task that changes a rendered output bumps its revision in
  `TEMPLATE_REVISIONS`, records `markers/__snapshots__/revisions.txt` again, and says so in its
  report. Every plan without `dataEncryption` renders byte for byte as before (SC-8106).
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once;
  `--maxWorkers=2`.
- **Worktrees:** each task in its own worktree from its dependency's branch. Commit with the
  Co-Authored-By trailer.

**Parallel lanes:**
- Wave 1: T8101 (lead, waits on the founder) beside T8102.
- Wave 2: T8103; then T8104; then T8105 and T8106 in parallel (disjoint files: T8105 the add-on,
  T8106 the move operations).
- Wave 3: T8107, T8108, T8109, T8111 and T8112 in parallel after T8103; T8110 after T8105.
- Wave 4: T8113 after T8102; T8114 after waves 2 and 3; T8115, T8116 and T8117 after T8114.
- Wave 5: T8118 beside wave 4 (after T8102 and T8114 for the canary).
- Wave 6: T8119 after wave 4.
- Wave 7: T8120 (lead), then T8121 (founder).
- 079 merged before T8110, T8115 and T8116 (the `.stopped` marker and the controllers' skip).
- One pull request (the lead, 2026-12-13): T8110, T8115 and T8116 land in #339 itself once 079
  merges, not in a follow-up. Until they're in, #339 isn't ready: its guide, its approved sentence
  and `--encrypt-data` promise the unlock they build. 081 ships in the release cut after #339
  merges.

**Spec coverage** (each FR and SC has at least one task):
- FR-8101: T8102, T8107, T8113; FR-8102, FR-8103: T8102, T8113; FR-8104: T8102, T8113;
- FR-8105, FR-8106: T8113 (FR-8106 also T8114, T8115); FR-8107, FR-8109: T8104;
- FR-8108: T8103, T8104, T8109, T8110, T8114, T8118; FR-8110: T8107; FR-8111, FR-8112: T8103, T8104;
- FR-8113: T8104, T8114; FR-8114: T8108; FR-8115: T8103, T8105, T8110; FR-8116: T8109;
- FR-8117, FR-8118: T8115; FR-8119: T8104, T8116; FR-8120: T8110; FR-8121: T8116;
- FR-8122, FR-8123: T8117; FR-8124: T8103, T8111, T8114; FR-8125: T8107, T8111;
- FR-8126, FR-8127: T8106, T8112, T8114; FR-8128: T8118; FR-8129: T8119;
- SC-8101: T8118; SC-8102: T8107; SC-8103: T8103, T8105; SC-8104: T8104; SC-8105: T8103, T8109,
  T8110, T8115; SC-8106: T8102, T8107, T8108; SC-8107: T8121.

## Wave 1: the approval and the plan field (shared, its own pull request, merged first)

- [x] T8101 (lead) ADR 0044, the constitution and `AGENTS.md`
  - **Accept:**
    - the founder confirms the wording in [constitution-amendment.md](constitution-amendment.md) on
      the `[081]` issue (`needs-founder` until then);
    - the constitution gets the Principle I bullet, version 1.15.0 (MINOR), Last Amended the day it
      lands; `AGENTS.md`'s "Safety rules" gets its sentence;
    - ADR 0044's status becomes Accepted with the date and the founder's confirmation;
    - the plan's design calls C1-C16 are confirmed or changed in plan.md.
  - **Depends:** the founder's answer. Waves 2-6 may build meanwhile; nothing merges to `main`
    before this lands.

- [x] T8102 (shared: plan-schema) [US1] [US4] [US5] `dataEncryption` and `encryptData`
  - **Owns:** a new `packages/plan-schema/src/data-encryption.ts` and `data-encryption.test.ts`; in
    `plan.ts`, only the plan's optional `dataEncryption` field and one call to the new cross-field
    check from the plan's refinement; in `requirements.ts`, only `encryptData`; the reserved-name
    check for `OPSCREW_DATA_KEY` where app variables are checked; the exports in `index.ts`;
    `packages/plan-schema/schemas/*.schema.json` (generated).
  - **Reads:** plan "Data model"; spec FR-8101-FR-8104; `storage-server.ts` for reading `volume`
    from `CLOUD_PROVIDER_DECLARATIONS`; `placement.ts` for where data services and replicas sit.
  - **Depends:** the lead's go-ahead on the `[081]` issue.
  - **Accept:**
    - `dataEncryption: { backing: "volume" | "file", sizeGb: int, unencryptedSwap?: "accepted" }`,
      strict; absent by default, and every existing fixture plan parses to the same value;
    - **refused, one test each, each message naming the field and what to do:** a target that isn't
      `vps-compose`; Portainer, Swarm, a hosting account, `localhost`, a server-less target; a
      preview environment's plan; a data service, kept data or a replica on a server other than the
      app's; `backing: volume` at a provider without `volume` or on an own server; `sizeGb` outside
      `volume.minGb..maxGb` (volume) or 1..1024 (file); `unencryptedSwap` off an own server;
    - `encryptData: z.boolean().optional()` in `RequirementsSchema`; existing requirements parse
      unchanged;
    - an app variable named `OPSCREW_DATA_KEY` is refused with a message saying the name is
      OpsCrew's;
    - the generated JSON schemas change only by the new optional fields (a test diff);
    - every TSDoc says what reads the field.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`.
  - **Effort:** high.

## Wave 2: on the server (ssh-host)

- [x] T8103 [US2] The scripts, the unit and the sudoers rule
  - **Owns:** a new `packages/connectors/ssh-host/src/crypt-files.ts` (renderers and the path
    constants: `CRYPT_DIR`, `CRYPT_FILE_DIR`, `UNLOCK_SCRIPT`, `HEADER_SCRIPT`, `UNLOCKED_DIR`,
    `CRYPT_LOG`, the marker text, the unit's and the mapper's names), `crypt-files.test.ts`,
    `crypt-script.test.ts`, `crypt.docker.test.ts`; their exports in `src/index.ts`.
  - **Reads:** design 4, 5 (the sudoers rule), 6 (the unit), 14; spec FR-8111, FR-8112, FR-8124;
    research R2, R3, R5, R6; `dns-updater.ts` and its script tests as the pattern of a rendered
    script with fake tools.
  - **Depends:** nothing.
  - **Accept:**
    - `renderUnlockScript()`, `renderHeaderScript()`, `renderCryptUnit(app)`, `renderCryptConfig(…)`,
      `renderCryptSudoers(app, deployUser)`, `CRYPT_TMPFILES_LINE`; each with its SHA-256 helper for
      the plan;
    - **the unlock script under `sh` with fake tools,** one test each: success (open, mount, marker,
      tmpfs marker, unit started, one `unlocked` line); `already` (stdin drained, nothing else run);
      a wrong key (cryptsetup exit 2: no mount, the loop it attached detached, `wrong-key`, exit 2);
      a wrong or missing marker (unmounted, closed, detached, `wrong-volume`, exit 3); `.stopped`
      present (mounted, unit not started); two at once (the second waits on the lock, then
      `already`); a bad app name, an unknown source, a missing or non-root config: refused before
      any tool runs;
    - **the key:** the fake `cryptsetup` records its argv, environment and fd 0; the key is only on
      fd 0; the script never reads stdin itself (a test feeds a key with no newline and one with,
      and checks the script's own reads); the script has no `set -x` and writes no file but the
      tmpfs marker and the log line;
    - every log line matches `^<UTC time> (check|deploy|user) (unlocked|already|wrong-key|wrong-volume|failed)$`;
    - the header script validates the app, writes only under `/run/opscrew` with umask 077, prints
      and removes;
    - **the unit:** `Type=oneshot`, `RemainAfterExit=yes`, `Requires=` and `After=docker.service`,
      `RequiresMountsFor=/srv/crypt/<app>`, `ExecStartPre=/usr/bin/mountpoint -q …`, start and stop of
      the app's Compose project, no `[Install]`;
    - **sudoers:** exactly four command lines with fixed arguments, plus
      `Defaults!/usr/local/sbin/opscrew-unlock !log_input, !log_output` so sudo's I/O logging never
      records the key (the lead, 2026-12-13, #339's review), except on Ubuntu 26.04's sudo-rs,
      which logs neither and refuses that line (#513); `visudo -cf` accepts it where
      `visudo` exists (skipped otherwise); a test with sudo's matching rules (or `sudo -l` in Docker)
      shows another app, another source or an extra argument refused (SC-8103);
    - **Docker** (`crypt.docker.test.ts`, design 14 points 1, 4, 5, 7, 8 and 10's header size): each
      result in the report and in a comment beside its assertion.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/crypt-files.test.ts src/crypt-script.test.ts src/crypt.docker.test.ts`.
  - **Effort:** xhigh.

- [x] T8104 [US1] [US5] The `data-crypt` host step
  - **Owns:** a new `packages/connectors/ssh-host/src/crypt.ts` and `crypt.test.ts`; in `types.ts`,
    `"data-crypt"` in `HOST_STEP_IDS`; the step's entry in `steps.ts` and its dispatch in `apply.ts`;
    the read-only check in `inspect.ts` (its `crypt` facts); the exports in `index.ts`; the
    `.snapshots` symlink.
  - **Reads:** design 3, 6, 7 (the symlink); spec FR-8107-FR-8109, FR-8113, FR-8119; `data-volume.ts`
    (076) for the device checks, the never-reformat rule and the immutable mount point;
    `privilege.ts` for root and `input`.
  - **Depends:** T8103.
  - **Accept:**
    - inputs zod-checked (app, backing, a by-id `devicePath` or the file path, `sizeGb`, key id, the
      scripts' and unit's hashes, swap facts); the key only as the apply's `input`, never in the plan;
    - **never reformat** (SC-8104), one shell test each: an empty device, an empty file, our LUKS2 with
      the marker (reused), another LUKS, ext4, another file system, a partition table, a wrong size, a
      missing path;
    - **the file:** refused below `sizeGb` + 2 GiB free; `fallocate` failure refused (no sparse
      fallback); 0600 in a 0700 folder;
    - **swap:** created server: other swap turned off and its fstab line commented with
      `# opscrew-crypt:`, zram and random-key dm-crypt left; own server: refused without
      `unencryptedSwap`, naming the device; with it, left on;
    - the mount point made and `chattr +i` while empty, on both server kinds; a refused attribute
      stops the step with a plain message;
    - mounted `nodev,nosuid`; the marker written or checked; `data/`, `volumes/`, `snapshots/`,
      `drill/` with the deploy user's owner; `.snapshots` a symlink to `snapshots/` (an existing
      folder with content stops the step: that is T8106's move);
    - the scripts, unit, tmpfiles line, config and sudoers rule installed (sudoers only after
      `visudo -cf`); the unit not enabled;
    - **the header backup** returned base64 between markers on stdout, its tmpfs file removed;
    - **growth:** a larger `sizeGb` grows the file (or follows the volume), `losetup -c`, `cryptsetup
      resize`, `resize2fs`, online; Docker point 6 decides whether the key goes to `resize`;
    - **read-only check:** backing, tmpfs marker, mount, marker, unit state, use, last five log lines,
      as zod-checked facts;
    - the step's shell has no `set -x` and passes `input` only to `cryptsetup … --key-file=-`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/crypt.test.ts src/inspect.test.ts src/setup-steps.test.ts src/apply.test.ts`.
  - **Effort:** xhigh.

- [x] T8105 [P] [US2] The `unlock-key` add-on (the standing approval's key)
  - **Owns:** in `packages/connectors/ssh-host/src/plan.ts`, the `unlock-key` kind beside
    `check-key` (`AddonEnableSchemas`, `AddonPlanKind`, the doc comment); in `constants.ts`,
    `UNLOCK_KEY_COMMENT`, `unlockKeyLine`, `UNLOCK_KEY_LINE_RE`, and the `deploy-key` step's keep rule
    for it; their tests (`addons.test.ts`, a new `unlock-key.test.ts`).
  - **Reads:** design 5; spec FR-8115; `previewKeyLine` and `check-key` as the pattern; ADR 0044 D3.
  - **Depends:** T8104.
  - **Accept:**
    - the line is `restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key>
      opscrew-unlock:<owner>/<repo>:<app>`; the line with that comment is replaced; other apps' and
      other repositories' lines stay; off removes only it; the plan shows the key's fingerprint and
      the bounds (app, source `check`, the script's SHA-256);
    - the `deploy-key` step keeps unlock lines as it keeps preview lines (a test that rewrites
      deploy's keys and finds the unlock line kept);
    - a shell test with a stub `sudo` shows the forced command ignores `SSH_ORIGINAL_COMMAND`
      (SC-8103);
    - planning it for another app on a shared server is refused as `check-key`'s rules say.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/unlock-key.test.ts src/addons.test.ts src/plan.test.ts`.
  - **Effort:** high.

- [x] T8106 [P] [US4] Moving the data in and out
  - **Owns:** a new `packages/connectors/ssh-host/src/crypt-move.ts`, `crypt-move.test.ts`,
    `crypt-move.docker.test.ts`; their exports in `index.ts`.
  - **Reads:** design 12; spec FR-8126, FR-8127; `startLock` in `iac-templates/src/workflow/switch.ts`
    as the shell's model (copied, not imported); 079's `.stopped` handling.
  - **Depends:** T8104.
  - **Accept:**
    - `planCryptMoveIn(…)` and `planCryptMoveOut(…)`: host plans with every folder and named volume
      listed by path with its byte count, the downtime estimate (bytes ÷ 100 MB/s, at least one
      minute, called an estimate), the typed name (`<app>-encrypt`; out: `allowDestroy` and
      `<app>-encryption`), and the line "older provider backups and snapshots still hold the data
      unencrypted; delete them in the provider's console";
    - **in, in order:** start lock; stop; `cp -a` each folder and volume, move `.snapshots`' content;
      compare counts and bytes; switch the Compose file to the one supplied (rendered with the field);
      start; wait for health; only then remove the old folders and volumes and `fstrim -v /`. A
      failure at any step before the removal puts back the old Compose file and starts the app on the
      old data (a test per failing step);
    - **out, in order:** the reverse copy, compare, start on the old paths, health; then stop the
      unit, unmount, close, detach, remove the file, the config, the unit, the sudoers rule, the
      tmpfiles line when no other app has `.crypt/`, `chattr -i` and remove the mount point; the
      symlink replaced by a folder;
    - a stopped app (079) stays stopped after either;
    - **Docker:** a PostgreSQL 17 data folder moved in and out starts and keeps a table's rows.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/crypt-move.test.ts src/crypt-move.docker.test.ts`.
  - **Effort:** xhigh.

## Wave 3: the rendered files (iac-templates)

- [x] T8107 [P] [US1] The data root, named volumes and the Compose file
  - **Owns:** a new `packages/iac-templates/src/runtime/data-root.ts` and its test; in
    `runtime/components.ts`, `serverDataFolder`'s and `dataMounts`' use of it and the local-driver
    volumes; the PostgreSQL generation folder's and the storage folders' use of it; the drill's data
    folder in `drill/` (path only); a new `src/runtime/crypt-paths.ts` (the copy of T8103's
    constants); `runtime/crypt.docker.test.ts`; `TEMPLATE_REVISIONS` and `revisions.txt`; changed
    snapshots; a new `packages/agents/src/crypt/paths-parity.test.ts`.
  - **Reads:** design 6 (layer 1), 7; spec FR-8110, FR-8125; `dataMounts`; 079's
    `marker-name.test.ts` for the parity test.
  - **Depends:** T8102, T8103.
  - **Accept:**
    - `dataRoot(plan)` is `/srv/crypt/<app>/data` with `dataEncryption`, `/srv/data/<app>` without;
      a test scans the package's sources for `/srv/data/` and fails on any use outside `data-root.ts`
      and its tests;
    - every bind of the environment's data is long syntax with `create_host_path: false`; named
      volumes are `driver: local` with `type: none`, `o: bind`, `device:
      /srv/crypt/<app>/volumes/<service>_<name>`;
    - every fixture plan without the field renders byte for byte as before (SC-8106);
    - **Docker** (design 14 points 2 and 3, SC-8102): with the empty immutable folder, `compose up`
      fails and nothing appears on the root disk; after a daemon restart the containers stay exited
      with no restart attempts; a local bind volume writes into its device and an image's content is
      copied up (or not: recorded); a missing device fails the start;
    - `paths-parity.test.ts`: ssh-host's and iac-templates' constants are equal.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/agents && pnpm --filter @opscrew/iac-templates exec vitest run src/runtime src/drill src/markers && pnpm --filter @opscrew/agents exec vitest run src/crypt/paths-parity.test.ts`.
  - **Effort:** xhigh.

- [x] T8108 [P] [US2] The edge's locked page
  - **Owns:** in `packages/iac-templates/src/edge/index.ts` and `nginx.ts`, the locked branch of an
    encrypted environment's site and the edge's read-only mount of `/run/opscrew/unlocked`; a new
    `edge/locked.ts` (the page) and `locked.test.ts`, `locked.docker.test.ts`; changed snapshots;
    the revisions.
  - **Reads:** design 6, 14 point 9; spec FR-8114; the edge's existing site renderers.
  - **Depends:** T8103 (the folder's name, through T8107's copy if merged first).
  - **Accept:**
    - with `dataEncryption`, every host of the environment answers 503 with `Retry-After: 300`,
      `Cache-Control: no-store` and a plain page ("This site's data is locked after a restart. It
      opens automatically within minutes, or when its owner unlocks it.") while
      `/run/opscrew/unlocked/<app>` is missing; Caddy (`file` matcher) and nginx (`-f`); the check's
      health path answers the same 503;
    - the edge mounts `/run/opscrew/unlocked` read-only; the tmpfiles line makes it exist at boot,
      so the edge never fails to start;
    - other apps' sites and every plan without the field are unchanged (snapshots);
    - **Docker:** Caddy and nginx each answer 503 without the marker and proxy with it, switching
      within one request.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/edge src/markers`.
  - **Effort:** high.

- [x] T8109 [P] [US2] The deploy's unlock
  - **Owns:** in `packages/iac-templates/src/workflow/`, the unlock step before the switch
    (`jobs.ts` and `switch.ts` where the deploy's steps are built; a new `crypt-unlock.ts` and its
    test); the self-hosted runner's variant; changed snapshots; the revisions.
  - **Reads:** design 8; spec FR-8116; `deploySecretName`, `githubEnvironment`; the existing SSH step.
  - **Depends:** T8103.
  - **Accept:**
    - with `dataEncryption`, one step before the switch: `env` holds only the data key's secret; `run`
      is `printf '%s\n' "$KEY" | ssh … "sudo -n /usr/local/sbin/opscrew-unlock <app> deploy"`; exit 0
      goes on; any other exit stops the job before the switch with the plain message and the outcome;
    - the secret's name appears nowhere else in the workflow (a test over the rendered YAML); never
      in `run:` text, `with:`, `GITHUB_ENV`, `GITHUB_OUTPUT`, artifacts or caches;
    - on a server deployed by its own runner, the step pipes to `ssh` on the server itself;
    - under `sh` with a stub `ssh`: unlocked, already, wrong key (the job fails before the switch);
    - plans without the field: the workflow is byte for byte the same.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow src/markers`.
  - **Effort:** high.

- [x] T8110 [US2] [US3] The scheduled check's unlock (the standing approval) and its alert
  - **Owns:** in `packages/connectors/ssh-host/src/constants.ts`, the `crypt` part of
    `CHECK_KEY_COMMAND` and the previous form kept in the known list; the check-key step's tests;
    `packages/iac-templates/check/check.mjs` and `check.d.mts`; `src/generated/check.ts` (generated);
    in `src/check/index.ts`, the `unlock-<env>` jobs and their secrets; their tests and snapshots.
  - **Reads:** design 9; spec FR-8115, FR-8120; ADR 0044 D2-D5; `CHECK_KEY_COMMAND`'s doc comment;
    `CONTROLLER_READ` for adding a part.
  - **Depends:** T8105; 079 merged.
  - **Accept:**
    - the command prints `scheduled <app> crypt locked` or `scheduled <app> crypt unlocked <seconds>`
      for each app folder with `.crypt/`, nothing for others; still one line with no `"`;
    - `check.mjs`'s copy matches (the existing parity test), and it parses the lines;
    - one job per encrypted environment: `needs: check`, `if:` it is locked, `environment:` its GitHub
      environment, only its two secrets in `env:`, the SSH key in a runner temp file 0600 removed in
      an `always()` step, the data key piped to `ssh`'s standard input; no other job sees them (a test
      over the YAML);
    - **alerts:** locked over two intervals or a failed unlock job opens one issue per environment and
      closes it on `unlocked`; while locked, missing scheduled snapshots read "locked";
    - with no encrypted environment, the workflow and `check.json` are byte for byte the same.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host --filter=@opscrew/iac-templates && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/addons.test.ts src/uptime-report-script.test.ts && pnpm --filter @opscrew/iac-templates exec vitest run src/check`.
  - **Effort:** xhigh.

- [x] T8111 [P] [US3] Snapshots and drills
  - **Owns:** in `packages/iac-templates/src/workflow/snapshot-script.ts`, the locked skip and the
    `crypt-header` part; in `src/drill/script.ts`, the locked skip and the free-space check's file
    system; their tests (shell with stubs) and the snapshot Docker test's encrypted case; the
    revisions.
  - **Reads:** design 11; spec FR-8124, FR-8125; ADR 0034 D5, D6.
  - **Depends:** T8103.
  - **Accept:**
    - while locked, the scheduled snapshot exits 0 writing nothing; a manual snapshot fails with
      "the data is locked; run opscrew unlock";
    - unlocked, `crypt-header` is the header script's output, gzipped, listed in the snapshot's
      manifest; the off-site copy carries it as it carries every part;
    - the drill's copy is under `/srv/crypt/<app>/drill`, its space check reads that file system,
      and while locked it records a skip ("the data is locked"), never a failure; ADR 0034's other
      bounds unchanged (existing tests pass);
    - plans without the field: scripts byte for byte the same.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/snapshot-script.test.ts src/workflow/snapshots.test.ts src/drill src/markers`.
  - **Effort:** high.

- [x] T8112 [P] [US1] [US4] The volume on the app's own server
  - **Owns:** in `packages/iac-templates/src/infra/servers.ts`, the app server's `module
    "volume_app"` and `volumeIds` when `backing: volume`; the root's output `crypt_volume`
    (`volume_id`, `device_path`, `size_gb`); `infra.test.ts`'s cases; changed snapshots.
  - **Reads:** plan "What the code does today" (volumes); 076's design 2 (the storage server's
    volume) as the model; `ModuleCall.volumeIds`.
  - **Depends:** T8102.
  - **Accept:**
    - with the fixture provider declaring `volume`, an encrypted plan with `backing: volume` renders
      the volume module named `<app>-app-volume`, attached to the app's server, `delete_protection`
      from the server's, and the output; validated by both engines with `OPSCREW_IT=1`;
    - a server replacement plans no volume deletion (an engine plan test, as 076's);
    - `backing: file` and plans without the field: the root byte for byte the same.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/infra`.
  - **Effort:** high.

## Wave 4: the agents and the CLI

- [x] T8113 [US1] [US5] Design, the requirements and `--encrypt-data`
  - **Owns:** a new `packages/agents/src/design/data-encryption.ts` and test; its call from design's
    plan building and summary; the interview's one question in `packages/agents/src/interview/`;
    a new `packages/agents/src/crypt/sentence.ts` (the locked sentence, shared) and test;
    `packages/cli/src/commands/design.ts`'s `--encrypt-data` / `--no-encrypt-data` and their tests.
  - **Reads:** design 1; spec FR-8102-FR-8106, User Stories 1 and 5; `design/storage-server.ts` for
    the volume's price and declaration; 080's sizing rows.
  - **Depends:** T8102.
  - **Accept:**
    - requirements' `encryptData` sets every new environment's field; the switch sets one
      environment's; a later design keeps a plan's own field (tests for each);
    - backing, size and cost as design 1 says; a file raises the server's disk need, and design picks
      a bigger size when needed (a test at Hetzner and at an own server);
    - the refusals of FR-8104 (and the CI platform: a non-GitHub pipeline refused), each message
      naming the way round;
    - **the sentence:** "After a reboot, the data stays locked until the next deploy, the scheduled
      check (every N minutes) or `opscrew unlock` opens it; until then the site answers 503." Variants
      for the check off and for a GitHub environment with reviewers (one test each); design's summary
      shows it;
    - own server: swap facts read during design; unencrypted swap refused with the device named
      unless `unencryptedSwap: accepted`;
    - the interview asks once for server targets, default no; other targets never;
    - no design call touches `packages/agents/src/providers` (if it must, stop and ask).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/design src/crypt src/interview && pnpm --filter opscrew exec vitest run src/commands/design.test.ts`.
  - **Effort:** high.

- [x] T8114 [US1] [US4] [US5] Provision: the key, the host plans, the move and the removal
  - **Owns:** a new `packages/agents/src/provision/data-encryption.ts` and tests; its calls from
    provision's server flow; the key's storage in the SOPS copy and the GitHub environment (through
    the existing secrets and GitHub helpers); the header backup's local copy under
    `.opscrew/crypt/<env>/`; the typed confirmations (`<app>-swap`, `<app>-encrypt`,
    `<app>-encryption`); destroy's handling of an encrypted environment in
    `packages/agents/src/destroy/`.
  - **Reads:** design 2, 3, 5, 12; spec FR-8107, FR-8108, FR-8113, FR-8124, FR-8126, FR-8127; 076's
    provision of the `data-volume` step; how `check-key` is provisioned.
  - **Depends:** T8104, T8105, T8106, T8107, T8112, T8113.
  - **Accept:**
    - **a new environment:** the key from injected randomness, registered with the redactor,
      written to the SOPS copy as `OPSCREW_DATA_KEY` and the unlock key's private half as
      `OPSCREW_UNLOCK_SSH_KEY`, set as GitHub environment secrets; the `data-crypt` plan (key at
      apply), then the `unlock-key` plan, each approved by its hash; the header backup age-encrypted
      to the environment's recipients in `.opscrew/crypt/<env>/header-<UTC time>.img.age`;
    - the host plan's text has the locked sentence and the bounds ADR 0044 D3 lists, and says who
      can exceed them (ADR 0044 D6);
    - **an own server with unencrypted swap and `unencryptedSwap: accepted`:** the approval also needs
      `<app>-swap` typed;
    - **a deployed environment turned on:** the move-in plan after `data-crypt`, `<app>-encrypt`
      typed; **turned off:** the move-out plan with `allowDestroy` and `<app>-encryption`, the
      volume through the infrastructure plan with its own typed name, the GitHub secrets deleted,
      the SOPS key kept with the plan's line saying why;
    - **destroy** of an encrypted environment lists the container and its key, and removes the GitHub
      secrets;
    - a provision interrupted after the key is stored and before the format reuses the stored key (a
      test), never generates a second one for a formatted container;
    - tests use the fake shell and fake GitHub; the key never appears in a plan, a message or an
      audit entry (a search in each test's outputs).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/provision/data-encryption.test.ts src/destroy src/secrets`.
  - **Effort:** xhigh.

- [x] T8115 [US2] `opscrew unlock`, `reboot` and the guards
  - **Owns:** a new `packages/agents/src/crypt/unlock.ts` and test, `crypt/guard.ts`
    (`requireUnlocked`) and test; a new `packages/cli/src/commands/unlock.ts` and test, its entry in
    the CLI's command list; in `packages/agents/src/reboot/run.ts`, the unlock after the server is
    back and the plan text; the guard's call in `snapshot/`, `restore` (with `--drill`), 079's
    `start`/`restart`, `rollback/`; the refusal in `retarget/` and `move/`; their tests.
  - **Reads:** design 10; spec FR-8117, FR-8118; `reboot/run.ts` (boot id binding); 079's commands.
  - **Depends:** T8114; 079 merged.
  - **Accept:**
    - `opscrew unlock [--env] [--approve <hash>]`: already unlocked → says so, nothing asked; locked →
      a plan with the server, backing, what starts and the boot id, its hash; after approval, the key
      from the SOPS copy on the script's standard input with `user`; each outcome a plain message
      (wrong key: "the key in your secrets doesn't open this data; if you rotated it, …"); an audit
      entry with the key id and outcome;
    - `--approve` with another boot's hash is refused;
    - `reboot`: the plan says the data locks and OpsCrew unlocks it after; it unlocks, then waits for
      health; with `.stopped`, it unlocks and doesn't wait;
    - each guarded command refuses while locked with "run `opscrew unlock` first"; `retarget` and
      `move` refuse an encrypted environment with the way round;
    - SC-8105: tests for success, wrong key, already, wrong volume, and two at once (a second CLI
      unlock while the first holds the lock).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/crypt src/reboot src/snapshot src/rollback src/retarget src/move && pnpm --filter opscrew exec vitest run src/commands/unlock.test.ts src/commands/reboot.test.ts`.
  - **Effort:** high.

- [x] T8116 [P] [US3] Status, drift, the controllers and the uptime report
  - **Owns:** in `packages/agents/src/status/`, the data line and its snapshot; in
    `packages/agents/src/drift/host.ts`, the crypt drift; in
    `packages/connectors/ssh-host/src/autoscale.ts` and `crash-loop.ts`, the locked skip and their
    script versions; in `uptime-report.ts`, the `locked` status; their tests.
  - **Reads:** design 3 (read-only check), 9; spec FR-8119, FR-8121; 079's T7907 (the controllers'
    skip) as the pattern.
  - **Depends:** T8114; 079 merged.
  - **Accept:**
    - status shows "Data: encrypted (file, 20 GB, 31% used), unlocked at <time> by the scheduled
      check" or "locked since the server started at <time>", and the last five unlock lines; nothing
      for an environment without the field;
    - drift reports a missing marker, mount point attribute, unit or script hash;
    - while `/run/opscrew/unlocked/<app>` is missing, the autoscaler and the crash-loop rollback exit
      at their skip writing nothing (shell tests with stubs); their versions go up by one;
    - the uptime report sends `locked`, not `down`, for a locked environment.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/agents exec vitest run src/status src/drift && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/autoscale.test.ts src/crash-loop.test.ts src/uptime-report.test.ts src/uptime-report-script.test.ts`.
  - **Effort:** high.

- [x] T8117 [P] [US3] Rotation: `data-key` and `unlock-key`
  - **Owns:** a new `packages/agents/src/rotate/data-key.ts` and test; in `rotate/inventory.ts`, the
    `data-key` and `unlock-key` entries; `unlock-key`'s rotation beside `check-key`'s in
    `rotate/keys*.ts`; in `packages/connectors/ssh-host/src/crypt.ts`, only a new `rotate` operation
    (add, test, kill) and its test; `packages/cli/src/commands/rotate.ts`'s names and test.
  - **Reads:** design 3, 10; spec FR-8122, FR-8123; research R6; T8103's Docker point 7.
  - **Depends:** T8114.
  - **Accept:**
    - **order:** generate; `luksAddKey` with both keys on file descriptors fed from standard input;
      `open --test-passphrase` with the new one; save to the SOPS copy and the GitHub environment;
      then `luksKillSlot` of the old slot; then a header backup (local and, at the next snapshot,
      off-site). The app keeps running (no stop in the commands);
    - interrupted after the add: both keys open (a test); `rotate data-key` again finds two slots and
      finishes with the key both stores hold;
    - the plan says "backups and provider snapshots made before this rotation still open with the old
      key; the volume key itself doesn't change";
    - the inventory lists both with their dates; `unlock-key` replaces the key line and the GitHub
      secret together;
    - no key in argv, environment, files, plans or messages (the fake-tool record).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/connector-ssh-host --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/rotate && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/crypt.test.ts && pnpm --filter opscrew exec vitest run src/commands/rotate.test.ts`.
  - **Effort:** xhigh.

## Wave 5: SecOps

- [x] T8118 [P] The `data-encryption` policies and the canary test
  - **Owns:** a new `packages/secops/src/policies/data-encryption.ts` and test; its entry in
    `policies/index.ts`; a new `packages/agents/src/provision/data-encryption-canary.test.ts`.
  - **Reads:** design 13; spec FR-8128, SC-8101; `policies/game-server.ts` as the pattern.
  - **Depends:** T8102 (policies); T8114 (the canary).
  - **Accept:**
    - each blocking rule of design 13 has a failing and a passing case; a failing one blocks the plan
      with a message naming the artefact (never the value);
    - the policies get the key's value only in memory, from the caller, and match it as base64, as
      hex of its bytes and raw;
    - **the canary (SC-8101):** a fake key through design, provision, deploy rendering, unlock,
      rotation and status in fakes; a search of every output (plans, rendered files, audit, messages,
      reports, the fake shell's argv and files) finds it only on the fake `cryptsetup`'s standard
      input and in the fake SOPS and GitHub stores.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/secops --filter=@opscrew/agents && pnpm --filter @opscrew/secops exec vitest run src/policies/data-encryption.test.ts && pnpm --filter @opscrew/agents exec vitest run src/provision/data-encryption-canary.test.ts`.
  - **Effort:** high.

## Wave 6: the guide

- [x] T8119 [US1] [US2] [US3] [US4] [US5] The encryption page
  - **Owns:** a new `docs/guide/encryption-at-rest.md`; its link in `docs/guide/index.md`; in
    `docs/guide/snapshots.md`, the `crypt-header` part and the locked skip; in `own-server.md`, the
    swap rule; in `security.md`'s `opscrew reboot` section, the unlock.
  - **Reads:** spec; plan designs 1-15 and C1-C16; ADR 0044; research R6, R7; the tasks' reports
    (Docker results).
  - **Depends:** wave 4.
  - **Accept:**
    - what it protects and what it doesn't (research R7, in plain words: "it closes the 'someone gets
      a copy of the disk' gap; it isn't a defence against someone on the running server");
    - turning it on (requirements, `--encrypt-data`), on for a deployed app (downtime, older provider
      backups) and off (the typed names);
    - the three unlocks, the locked page, the scheduled check's interval and GitHub's delays (cited
      from GitHub's docs), a reviewer on the environment;
    - where the key lives and who can use it (ADR 0044 D6); rotation and older backups; the header
      backup and how to restore it; swap; what stays unencrypted (C15);
    - opening the data by hand without OpsCrew (`losetup`, `cryptsetup open`, `mount`);
    - the cost (a volume line or disk) and the overhead the live pass measured, or "not measured yet"
      until T8121;
    - the shared-prose guard passes.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 7: the gate and the live pass

- [x] T8120 (lead) Review, `/simplify` and the gate
  - **Accept:**
    - wave 1 reviewed and merged alone, then waves 2-6;
    - each wave reviewed by an Opus reviewer; `/simplify` over the feature's diff;
    - `pnpm check` green, then the Docker tests (`OPSCREW_DOCKER_TESTS=1`, privileged) and the engine
      tests (`OPSCREW_IT=1`);
    - design 14's table filled from the reports, in plan.md;
    - `AGENTS.md`'s "Where things are" gains `packages/agents/src/crypt`.

- [ ] T8121 (Live, the founder) One small server end to end
  - **Needs:** a Hetzner Cloud project and a test domain, the smallest 2 GB type (cx23), removed at
    the end. File backing only, so no volume and no provider snapshot is bought. No secret, address
    or account id in the pull request or the issue.
  - **Steps:**
    1. Design with `--encrypt-data`, provision, deploy an app with PostgreSQL and kept files. Read
       `swapon --show` on the image (research "not read").
    2. `grep -a -c` the key's base64 over the root block device and `/srv`: zero.
    3. A reboot over SSH (`sudo reboot`), not `opscrew reboot`, which unlocks: the site answers 503
       "locked";
       `docker ps` shows the environment's containers exited, not restarting; nothing new under
       `/srv/crypt/<app>`.
    4. The scheduled check by `workflow_dispatch`: it unlocks; the issue and the server's log line.
    5. Reboot again; a deploy unlocks. Reboot again; `opscrew unlock` unlocks.
    6. `opscrew rotate data-key`; reboot; the check unlocks with the new key.
    7. A snapshot and `restore --drill`; the snapshot has `crypt-header`.
    8. `cryptsetup benchmark` and a short `pgbench` with and without encryption, recorded for the
       guide.
    9. Turn it off (typed names), then on again on the deployed app (the move in), checking rows.
    10. With deploys on the server's own runner (if tested): no file under the runner's folder holds
        the key after a run.
  - **Accept:** each step's result in `docs/e2e-coverage.md` ("N of M steps"); failures as new tasks.
