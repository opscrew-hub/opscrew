# Tasks: 079 Start, stop and restart an environment's app

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md). The plan's decisions are binding once the lead approves them, and
so are the lead's answers to its questions.

**Numbering**: T7901-T7999.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches a server, Portainer, Cloudflare, GitHub or the network. Hosts are a
  fake `RemoteExec` (`connectors/ssh-host/src/__fixtures__/fake-host.ts`) or a stub `docker` under
  `sh` (`shell-harness.ts`, `workflow/__fixtures__/sh.ts`); Portainer is its fake client. T7914 is
  the only live step, on `localhost`.
- **Names never from input:** a service name reaches a server only after it was checked against the
  plan and the containers read, and as its own word of a fixed command. A test in each task that
  builds a command proves it with a name like `app;rm` or `$(id)`.
- **No secrets:** plans, audits, messages and `report.json` hold names, ids, states and times only.
  Tests that touch `.env` use `fakeSecret`.
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Shared files:** none in this feature if the lead accepts plan Q2. Never edit `tasks.md`,
  `specs/**`, `packages/contracts`, `packages/plan-schema`, root configuration, a `package.json`'s
  dependencies or the lockfile. No new dependency is needed; if one seems to be, stop and report.
- **Templates:** a task that changes a rendered output bumps its template revision in
  `TEMPLATE_REVISIONS`, records `markers/__snapshots__/revisions.txt` again, and says so in its
  report.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once.
- **Worktrees:** each task gets its own worktree from its dependency's branch. Commit with the
  Co-Authored-By trailer.

**Parallel lanes (two implementers):**
- Wave 1: T7901 and T7902 [P].
- Wave 2: T7903 (after T7901, T7902) and T7904 (after T7902) [P]; then T7905.
- Wave 3: T7906 after T7905.
- Wave 4: T7907, T7908 and T7909 [P] after T7901 (they don't need the commands); T7910 after T7903
  and T7904; T7911 only if the lead keeps plan Q3/Q4, after T7901.
- Wave 5: T7912 after T7906 and T7910.
- Wave 6: T7913, then T7914.

## Wave 1: the host operation and the plan

- [ ] T7901 [P] The host adapter's app-control operation and the stopped marker
  - **Owns:** a new `packages/connectors/ssh-host/src/app-control.ts` and `app-control.test.ts`; the
    app-control export block of `packages/connectors/ssh-host/src/index.ts`.
  - **Reads:** design 3; FR-7905, FR-7906, FR-7911, FR-7912; research R1-R4; `startLock`,
    `heldProbe` and `pausedProbe` in `iac-templates/src/workflow/switch.ts` as the shell's model;
    `copy-control.ts` for the adapter's style; `status/servers.ts`'s `ServerShell.docker`.
  - **Depends:** nothing.
  - **Accept:**
    - `STOPPED_MARKER = ".stopped"` and a strict `StoppedMarkerSchema` (`stoppedAt` UTC to the
      second, `runId` `^[A-Za-z0-9][A-Za-z0-9-]{0,63}$`);
    - `readAppControl(docker, app)` runs one fixed, read-only command and returns zod-checked
      `AppControlFacts`: each container of the app's project (not one-off) with id, service, state,
      start time and image id; the marker, or `unreadable` for anything the schema refuses (its
      text never in a message); whether `.start.lock` is held; whether `.snapshots/.held` exists and
      its holder; `.controllers/active-copies`'s names; the installed crash-loop and autoscale
      scripts' versions when present. An app name that fails `AppNameSchema` throws before any
      command; a container whose service isn't a Compose name is dropped;
    - `containersFingerprint(containers)` equals the hash the script computes (a test runs the
      script under `sh` with a stub `docker` and compares, with containers in several orders);
    - `applyAppControl(docker, { app, steps, expected, marker })` builds one fixed script: the lock
      (`flock -n`, exit 75; on `localhost` only where `flock` exists), the held check (exit 76), the
      fingerprint check (exit 77), each step's command (`stop` with or without `-t 120`, `start`
      with or without `--wait --wait-timeout 300`, `restart --no-deps`), `failed-step <n>` and exit
      78 on a failure, then the marker written (`mktemp` and `mv`) or removed, only when every step
      passed;
    - exits map to `PHASE_PRECONDITION` (75: "a deploy or OpsCrew's controller is changing the app
      right now", 76: "a restore or a credential rotation holds the app"), `PLAN_HASH_MISMATCH` (77)
      and `COMMAND_FAILED` (78 and others, naming the step's verb and services, never Compose's
      output), each message ending "nothing else was changed on this server" where true;
    - a service that fails the Compose-name pattern (`app;rm`, `$(id)`, `../x`, empty, 64
      characters) throws `INVALID_INPUT` before any command; names are separate words;
    - under `sh` with a stub `docker`: each exit code, the marker written with the given JSON and
      removed, and no marker change after a failed step.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/app-control.test.ts`.
  - **Effort:** high.

- [ ] T7902 [P] The plan: selection, data services, order, refusals, hash and approval
  - **Owns:** a new `packages/agents/src/app-control/plan.ts` and `plan.test.ts`, and a new
    `packages/agents/src/app-control/index.ts` exporting what this task adds.
  - **Reads:** design 2, 4, 5; FR-7902-FR-7904, FR-7907-FR-7910; `reboot/run.ts`
    (`isServerRebootRequest`, `noServerToReboot`, the details' tail); `status/components.ts`
    (`plannedComponents`, `componentServer`); `plan-schema`'s `webServers`, `workerServers`,
    `appCopyServers`, `replicasOn`, `companionsOf`, `isServerlessProvider`, `isHostingProvider`,
    `isManagedCloudProvider`.
  - **Depends:** nothing (it takes the containers as a plain input type of its own, which T7903
    fills from T7901's facts).
  - **Accept:**
    - `servicesByServer(plan)`: per server, the plan's Compose services (web, workers, cron,
      companions, services, poolers, standbys, the game agent); never the server agent or its proxy;
      copy servers carry the app and their workers;
    - `isDataService`: table test over every catalog kind; Valkey, Redis and Dragonfly data unless
      in cache mode (`options.mode` not `"queue"`), with a test that renders their Compose command
      and finds `--appendonly no` exactly for the cache ones; a standby is data; a companion with
      `volumes` is data, one without is not; a pooler, the web process (even with
      `storage.files`), workers and cron are not (plan Q7);
    - `selection(plan, verb, service?)`: an unknown name refused with every name listed and
      "Nothing was changed."; a data service with `stop` or `restart` refused with "<name> keeps the
      app's data (<kind's title>), so OpsCrew doesn't stop or restart it alone, nothing was changed:
      stop or restart the whole app instead."; with `start` allowed;
    - `steps(plan, verb, selection)`: the order of design 2 for a plan with copies, an extra
      server and both kinds of services, for stop, start and restart; `-t 120` only on data
      services; `--wait` only on their start; `restart --no-deps` for one service; the copy servers
      a start covers follow an `activeCopies` input;
    - `targetRefusal(plan, verb)`: one test per target of FR-7907 with its message ("<Stopping|
      Starting|Restarting> the app is not available on <target>, nothing was changed.") and hint;
      undefined for a cloud server provider, `own`, `own` with `home`, `localhost` and Portainer
      without `swarm`;
    - `appControlHash(input)`: SC-7903, each field changed alone changes the hash; the containers'
      order doesn't;
    - `appControlRequest(...)`: `remote-exec`, the title, the details (each server, each container
      shortened, "volumes stay" for stop, "applies no change; deploy for that" for restart, a line
      for other apps on a shared server, a line when a controller's version predates the marker),
      the binding tail and the hash; `confirmPhrase` the app's name for stop only;
    - `isAppControlRequest`: true for such a request; false for a changed tail, another hash,
      `allowDestroy`, another title or kind.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/app-control/plan.test.ts`.
  - **Effort:** high.

## Wave 2: the runs and the commands

- [ ] T7903 [P] The run on servers and `localhost`
  - **Owns:** new `packages/agents/src/app-control/run.ts`, `servers.ts` and their tests; the
    exports they add to `app-control/index.ts`; the `app-control` line of
    `packages/agents/src/index.ts`.
  - **Reads:** design 3-6, 9; FR-7905, FR-7906, FR-7912, FR-7917; spec US1, US2, Edge Cases;
    `reboot/run.ts` (`snapshotRun`, `requireNoDeployOrMove`, the approval and audit flow);
    `status/servers.ts` (`serverShell`); `localhost/services.ts` (`localExec`).
  - **Depends:** T7901, T7902.
  - **Accept:**
    - `controlApp(deps, { verb, service?, approved?, services? })` refuses the targets of FR-7907
      and a move or a running deploy before any read; reads every server's facts; refuses an
      unreachable server, a container that is gone (start), a held app and a locked one, naming
      the server; ends with "nothing to do" when nothing would change (US Edge Cases, including a
      stop that writes only a missing marker);
    - with `approved` hashes and none equal to the new hash in a non-interactive run, throws
      `PLAN_HASH_MISMATCH` before the request, with the hint to make a new plan;
    - after approval and `assertApprovedRemoteExec`, runs `applyAppControl` server by server in
      design 2's order with the fingerprint from the plan; the marker written for a whole-app stop
      (`stoppedAt` from `deps.clock`, the run id from `GITHUB_RUN_ID`/`GITHUB_RUN_ATTEMPT` in an
      Actions run, else `local-<12 hex>` from an injected source) and removed for a whole-app start
      or restart; nothing for one service (plan Q6);
    - a failure on the second of three servers stops there and says which servers changed, which
      didn't, and to run the same command again;
    - `localhost` goes through `localExec`; an own server whose login needs sudo goes through
      `ServerShell.docker`;
    - audit entries per design 9, with no value, address or command output (a `fakeSecret` in the
      fake host's `.env` appears in none);
    - after a start or restart of the whole app, the app's health is checked as reboot does, unless
      it has no web process.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/app-control`.
  - **Effort:** xhigh.

- [ ] T7904 [P] The run on Portainer
  - **Owns:** a new `packages/agents/src/app-control/portainer.ts` and `portainer.test.ts`; its
    export in `app-control/index.ts`.
  - **Reads:** design 8; spec US4; research R5, R6; `snapshot/portainer.ts` (`portainerPlace`,
    `stackContainers`); `connectors/portainer/src/apply.ts` (`waitForDeploy`'s start rule).
  - **Depends:** T7902.
  - **Accept:**
    - `--service` refused before any call: "Portainer starts and stops a whole stack, so --service is
      not available on Portainer, nothing was changed. Run the command without --service.";
    - the plan names the stack (id, status) and its containers; the hash covers them; stop needs the
      typed name;
    - stop calls `stopStack` and waits for status 2; start calls `startStack` and waits as
      `waitForDeploy` does for a start; restart does both with one approval; a failure names
      Portainer's message and what to do;
    - a stopped stack's stop and an active stack's start end with "nothing to do", calling nothing;
      a stack deploying (status 3) is refused ("Portainer is deploying the stack; try again when it
      is done");
    - with `approved` hashes and no match: `PLAN_HASH_MISMATCH` before the request;
    - audit entries with the stack id and run id only.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/app-control/portainer.test.ts`.
  - **Effort:** high.

- [ ] T7905 The commands `opscrew start`, `stop` and `restart`
  - **Owns:** a new `packages/cli/src/commands/app-control.ts` and `app-control.test.ts`; its
    registration in `packages/cli/src/commands/index.ts`; in `packages/cli/src/approval.ts`, the
    `isAppControlRequest` line and its test in `approval.test.ts`; the `appControl` services entry
    in `packages/cli/src/deps.ts`; the three commands' rows in `packages/cli/src/plan-only.test.ts`
    and `program.test.ts` where they list commands.
  - **Reads:** design 1; FR-7901, FR-7904; `commands/reboot.ts` and its test; `FlagConfirmation`,
    `checkConfirmName`.
  - **Depends:** T7903, T7904.
  - **Accept:**
    - the three commands with the options of FR-7901 (`--confirm` on stop only) and descriptions
      that say restart applies no change and stop needs the app's name;
    - in a terminal: the plan, then yes or no (start, restart) or the typed name (stop);
    - in a script: `--approve <hash>` grants start and restart; stop also needs `--confirm <app
      name>`, and a wrong `--confirm` is refused before the plan; `--yes` grants nothing;
      `--plan-only` with `--approve` is refused as reboot's;
    - `--plan-only` prints the plan and its hash and changes nothing;
    - exit codes 0, 1 and 2 as reboot's, one test each;
    - next steps after each outcome (`opscrew start<flags>` after a stop, `opscrew status<flags>`
      after a start or restart).
  - **Verify:** `pnpm turbo run typecheck --filter=opscrew && pnpm --filter opscrew exec vitest run src/commands/app-control.test.ts src/approval.test.ts src/plan-only.test.ts src/program.test.ts`.
  - **Effort:** high.

## Wave 3: `operate` and the report

- [ ] T7906 Two runs in GitHub Actions and `report.json`
  - **Owns:** new `packages/cli/src/commands/app-control-report.test.ts`; in
    `docs/guide/actions-runs.md`, the three ops in its list of ops.
  - **Reads:** FR-7918; spec US3; 041's spec and `contracts/report-schema.md`; `cli/src/report.ts`.
  - **Depends:** T7905.
  - **Accept:** with `OPSCREW_ACTIONS_RUN=1`, `--report` and fakes:
    - run 1 of each op writes `needs-approval` with one `remote-exec` plan, its `planHash`, and for
      stop `needsConfirm: true` and `confirmPhrase` the app's name; the fakes record no change;
    - run 2 with `--approve` (and `--confirm` for stop) writes `ok`, the change and next steps;
    - a fake deploy between the runs: run 2 writes `failed`, `failure.code` `PLAN_HASH_MISMATCH`, a
      plain `firstLine` and the next step, and nothing changes;
    - run 2 twice with one hash: the second fails the same way;
    - `--service` naming a data service with stop writes `failed` with the refusal and the next
      step;
    - a `localhost` plan and a home server plan are refused before anything runs;
    - every report parses with `RunReportSchema`; a `fakeSecret` in the app's `.env` is in no report.
  - **Verify:** `pnpm turbo run typecheck --filter=opscrew && pnpm --filter opscrew exec vitest run src/commands/app-control-report.test.ts src/report.test.ts && pnpm lint`.
  - **Effort:** medium.

## Wave 4: the marker's readers

- [ ] T7907 [P] The controllers skip a stopped app
  - **Owns:** in `packages/connectors/ssh-host/src/autoscale.ts` and `crash-loop.ts`, the skip and
    the script versions; their tests in `autoscale.test.ts` and `crash-loop.test.ts`.
  - **Reads:** design 6; FR-7914; ADR 0042 D1, D6, D7; the canary skip in both scripts.
  - **Depends:** T7901 (the marker's name).
  - **Accept:**
    - with `.stopped` in the app's folder, `autoscale.sh` exits at its existing skip and
      `crash-loop.sh` before its lease: no decision container, no `paused`, no state or action
      written (run under `sh` with stubs, as the existing script tests do);
    - without it, every existing test passes unchanged;
    - `AUTOSCALE_SCRIPT_VERSION` and `CRASH_LOOP_SCRIPT_VERSION` go up by one; the host plan
      replaces an older copy and never a newer one (existing tests updated).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/autoscale.test.ts src/crash-loop.test.ts src/autoscale-pool.test.ts`.
  - **Effort:** medium.

- [ ] T7908 [P] Every deploy starts a stopped app and removes the marker
  - **Owns:** in `packages/iac-templates/src/workflow/switch.ts`, a `STOPPED_MARKER` constant (also
    exported from the package root) and the start script's lines after its refusals; the copy and
    extra servers' deploy lines (found from `switchCommands`' callers in `workflow/index.ts` and
    `servers.ts`); in `workflow/portainer.ts`, only the health-failure message (plan Q1, if the lead
    keeps it); `TEMPLATE_REVISIONS` and `markers/__snapshots__/revisions.txt`; the matching tests
    and snapshots; a new `packages/agents/src/app-control/marker-name.test.ts` (agents depend on
    both packages, iac-templates doesn't depend on the host adapter).
  - **Reads:** design 7; FR-7913; research R6; `startLock`, `heldProbe`, `pausedRefusalLines`, the
    steady services' start and the pre-release snapshot in `switchCommands`.
  - **Depends:** T7901 (the marker's name, mirrored).
  - **Accept:**
    - on the app's server, after the lock and the paused and held refusals: with the marker, the
      data services start (`docker compose start --wait`) before the pre-release snapshot and the
      release, then the marker is removed; without it, the script is unchanged in behaviour;
    - a deploy refused by the paused or held check leaves the marker;
    - the copy servers' and extra servers' scripts remove it the same way;
    - rollback and promote use the same script (a test each);
    - under `sh` with a stub `docker` (`workflow/__fixtures__/sh.ts`): a stopped app's deploy runs
      the data services' start first and ends with no marker;
    - Q1: the Portainer deploy's health-failure message has the line about `opscrew start`;
    - `marker-name.test.ts`: the host adapter's and iac-templates' `STOPPED_MARKER` are equal;
    - the revisions are bumped and recorded; changed snapshots are listed in the report.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/agents && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/switch.test.ts src/workflow/servers.test.ts src/workflow/portainer-deploy.test.ts src/markers/revisions.test.ts && pnpm --filter @opscrew/agents exec vitest run src/app-control/marker-name.test.ts`.
  - **Effort:** high.

- [ ] T7909 [P] The uptime check knows a stop on purpose
  - **Owns:** in `packages/connectors/ssh-host/src/uptime-report.ts`, the `app` item and the
    version; `packages/iac-templates/uptime/worker.mjs` and `worker.d.mts`, regenerated
    `packages/iac-templates/src/generated/uptime.ts`; in `packages/connectors/cloudflare/src/uptime.ts`,
    only the states' schema if it needs `stopped`; their tests.
  - **Reads:** design 7; FR-7916; spec US5 4; 046's spec (US1, US4).
  - **Depends:** T7901 (the marker's name and schema).
  - **Accept:**
    - `uptime-report.sh` (version 3) sends an `app` item, `stopped` with `since` from a valid marker
      or `running`, and a change of it sends a report; an invalid marker counts as `running` and its
      text is never sent;
    - the Worker: a `stopped` report then a failing probe writes `stopped` and posts the stopped
      message once, never "down"; a success from `stopped` posts "runs again"; a `stopped` report
      reaching a `down` hostname whose failure began at or after `stoppedAt` posts the correction
      once and switches it; a failure that began before `stoppedAt` stays down; a `running` report
      clears the entry;
    - `gen:modules` regenerates the bundle and its SHA-256; the freshness test passes.
  - **Verify:** `pnpm --filter @opscrew/iac-templates gen:modules && pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host --filter=@opscrew/iac-templates --filter=@opscrew/connector-cloudflare && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/uptime-report.test.ts src/uptime-report-script.test.ts && pnpm --filter @opscrew/iac-templates exec vitest run src/uptime && pnpm --filter @opscrew/connector-cloudflare exec vitest run src/uptime.test.ts`.
  - **Effort:** high.

- [ ] T7910 `opscrew status` says the app is stopped
  - **Owns:** a new `packages/agents/src/status/stopped.ts` and `stopped.test.ts`; in
    `packages/agents/src/status/run.ts`, only the call and the app's line; the assertions in
    `packages/cli/src/commands/status.test.ts`.
  - **Reads:** design 6; FR-7915; spec US2 5, US5 3.
  - **Depends:** T7903, T7904.
  - **Accept:**
    - with the marker on the app's server: "The app: stopped (since <time>) on <servers>. Start it
      with `opscrew start<flags>`.", and the site check's failure shown as expected, not as a fault;
    - on Portainer with stack status 2: "stopped (Portainer reports the stack stopped)";
    - a one-service stop: that service shows stopped, as today, and no "app stopped" line;
    - an unreadable marker: the app's line says the marker can't be read, without its text;
    - no marker: output unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/status/stopped.test.ts src/status/status.test.ts && pnpm --filter opscrew exec vitest run src/commands/status.test.ts`.
  - **Effort:** medium.

- [ ] T7911 The scheduled check, scheduled snapshots and reboot
  - **Owns:** as the lead's answer scopes it: the check key's command in
    `packages/connectors/ssh-host/src/constants.ts` and its host step; `packages/iac-templates/check/check.mjs`;
    the scheduled snapshot's skip in `packages/iac-templates/src/workflow/snapshot-script.ts`;
    in `packages/agents/src/reboot/run.ts`, the stopped line and the skipped health wait; their tests.
  - **Reads:** plan Q3, Q4; design 6.
  - **Depends:** T7901.
  - **Accept:** with the marker, the scheduled check reports "stopped on purpose (since <time>)" and
    skips the health probe; the scheduled snapshot records "skipped: the app is stopped" and fails
    nothing; reboot's plan says the app is stopped and stays stopped, and doesn't wait for its health.
    Without it, everything is unchanged.
  - **Verify:** set by the lead with the answer (the touched files' tests only).
  - **Effort:** high.

## Wave 5: the guide

- [ ] T7912 The guide page
  - **Owns:** a new `docs/guide/start-stop.md`; its link in `docs/guide/index.md` under "Once your
    app runs".
  - **Reads:** FR-7919; spec Scope, all stories, Edge Cases; plan design 2, 6, 7, Q1 and the lead's
    answers.
  - **Depends:** T7906, T7910 (and T7911 if kept).
  - **Accept:**
    - the three commands with examples (`--env`, `--app`, `--service`), what each does, and the
      equivalent `docker compose` commands for a user without OpsCrew;
    - the approval: the plan, its hash, that it works once, the typed name for stop, the two runs in
      Actions with `--plan-only`, `--approve` and `--confirm`;
    - where it works and where it doesn't (each refused target with what to do instead);
    - data services: which they are, why one alone isn't stopped or restarted, the order, volumes
      kept;
    - the stopped marker and what it changes (controllers, status, uptime check, and the rare down
      message followed by a correction);
    - a deploy starts a stopped app, except a pushed deploy on Portainer (Q1);
    - restart versus deploy (research R1); Portainer's restart re-creates the containers (R5);
    - a stopped app stays stopped across a server reboot (R4);
    - no secret, address or account id in examples.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 6: the lead

- [ ] T7913 (lead) Review, `/simplify` and the gate
  - **Accept:**
    - an Opus reviewer reviews the pull request against spec and plan, the host operation's script
      (T7901) and the deploy script change (T7908) with xhigh effort;
    - `/simplify` runs over the feature's diff;
    - `pnpm check` is green;
    - the generated bundles' freshness tests (`uptime`, `controllers`, `server-agent`) pass;
    - every refusal of SC-7901 is in a test, and `git grep` finds no service name built from input
      in a command string.

- [ ] T7914 (lead, free) A live check on `localhost`
  - **Needs:** Docker on the lead's computer, an example app from `examples/` deployed with
    `opscrew provision` to `localhost`, a throwaway folder outside the repository. No account, no
    server, no money.
  - **Steps:**
    1. `opscrew stop` with the typed name: the containers stop, the volumes stay, `.stopped` is in
       the app's folder, `opscrew status` says stopped.
    2. `opscrew start`: the data services start first, the app answers, the marker is gone.
    3. `opscrew restart` and `opscrew restart --service app`; `opscrew stop --service <db>` is refused.
    4. `--plan-only` then `--approve <hash>` (and `--confirm` for stop) in a non-interactive shell;
       the same hash again fails with `PLAN_HASH_MISMATCH`.
    5. Stop, then `opscrew provision`: the app runs again and the marker is gone.
  - **Accept:** each step's result in the pull request ("N of 5 steps", with what was skipped and
    why), and any failure as a new task.
