# Tasks: 093 Supporting services on separate servers for native LinuxGSM games

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>" its section n). **Issue:** #370.

**Numbering:** T9301-T9399. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a server, a game or a model. Provision, design,
  retarget and the commands run against the existing fakes (`packages/agents/src/testing/own.ts`,
  the provider and host fakes). Workflows, Compose files, runbooks and host steps are rendered from
  fixture plans. T9308's live pass is the founder's.
- **No secret-shaped literal.** Every secret in a fixture is a `fakeSecret(kind)` value or a
  `{{FAKE:<kind>}}` marker copied with `materializeFixture()`. Every test that renders a workflow,
  runs a command or writes a report checks that no fixture secret appears where it shouldn't
  (SC-9303).
- **Private traffic only.** No task publishes a service on a public address or opens a public port
  the plan doesn't already name.
- **Shared files.** None changes. No task edits `packages/plan-schema`, `packages/contracts`,
  `packages/providers/registry` or the agents' provider wiring. If one seems needed, stop and report
  it.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D8).** Every existing fixture renders as before, byte for byte, with the same
  hashes: native games on one host, Docker apps with extra servers, Docker game servers. A task that
  changes a template's output bumps its revision in `TEMPLATE_REVISIONS` and says so.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. Vitest runs with `--maxWorkers=2`.

**Spec coverage:**
- **Placement:** FR-9301: T9302, T9305. FR-9302: T9305. FR-9303, FR-9304: T9305.
- **The deploy:** FR-9310 to FR-9316: T9302.
- **The game host:** FR-9320: T9303, T9305. FR-9321: T9305. FR-9322: T9302, T9305.
- **Commands:** FR-9330 to FR-9333: T9306.
- **Design, runbook, guide:** FR-9340, FR-9341: T9304. FR-9342: T9307.
- **The record:** FR-9350: T9301.
- **Success criteria:**
  - SC-9301: T9302, T9303, T9304, T9305;
  - SC-9302: T9302, T9305, T9308;
  - SC-9303: every task;
  - SC-9304: T9305;
  - SC-9305: T9306, T9308.

## Fixtures

Two layouts, each with two launchers (SC-9302). Every name, address and key is synthetic.

- **`packages/iac-templates/src/workflow/__fixtures__/native-servers.ts`** (T9302 creates it;
  T9304 reuses it): `nativeServersPlan({ host, game })`, with `host` `"hetzner"` or `"own"` and
  `game` `"armarserver"` or `"mcserver"`.
  - Built from `splitPlan()` in the same folder, with `gameServer.runtime: linuxgsm`,
    `deploy.strategy: recreate`, no web process, and one public UDP game port.
  - `armarserver` has PostgreSQL `db` on the extra server `data`; `mcserver` has MariaDB `mysql` on
    `data`.
  - **Variants:** a PostgreSQL pooler on `db`; public SSH closed; `environment.runner: server`; one
    service on the game host and one on `data`; a mesh-only network; `cicd.provider:
    forgejo-actions`; the game agent on.
- **`packages/agents/src/provision/__fixtures__/native-servers.ts`** (T9305 creates it; T9306
  reuses it): the same two layouts and launchers, built on `network/__fixtures__/plans.ts`
  (`splitPlan`, `networked`), with the host and provider fakes' facts for both servers.

## Wave 1: the record

- [x] T9301 (lead) Record the decisions, the ADR 0043 note and the issue
  - **Accept:**
    - D1 to D9 are confirmed or changed in plan.md, and the answers to spec "Open questions for the
      lead" (Q1 to Q6) go in plan.md "Lead decisions";
    - the lead appends plan.md "The ADR 0043 note" to
      `docs/adr/0043-game-server-standing-approval.md`, adjusted to the answers. No constitution
      change;
    - #370 is retitled `[093] Deploy supporting services on separate servers for native LinuxGSM
      games`, labelled `feature/093` (created first), and its body lists the waves with their task
      IDs and links this `tasks.md`;
    - `specs/roadmap.md`'s 093 entry points to this folder;
    - Q6: the single-host gap gets its own `bug` issue, or a task here, as the lead decides.
  - **Depends:** nothing. The later waves may build meanwhile. The feature's pull request merges
    after this lands.

## Wave 2: the workflow and the unit

- [x] T9302 [P] The native workflow deploys services on extra servers
  - **Owns:**
    - in `packages/iac-templates/src/`:
      - `workflow/index.ts`: the refusal in `renderWorkflowFiles`, `linuxGsmWorkflow`,
        `deploySecretNamesFor`'s native branch, and the native push filter;
      - `workflow/linuxgsm.ts` (`linuxGsmCheckScript`) and `workflow/linuxgsm.test.ts`;
      - `runtime/linuxgsm.ts` with a new test: `nativeRemoteServices(plan)`, each enabled service
        on an extra server with its server, its private address and the port the app's login uses
        (the pooler's when it has one), and `hasRemoteServices(plan)`;
      - the new exports in `src/index.ts`;
      - `markers/index.ts` (`TEMPLATE_REVISIONS`) and `markers/__snapshots__/revisions.txt`;
      - `workflow/__fixtures__/native-servers.ts`, a new `workflow/linuxgsm-servers.test.ts`, its
        snapshots, and committed snapshots of today's native and split renders for D8.
  - **Reads:** D2, D3, D4, D6, D8; spec FR-9301, FR-9310 to FR-9316, FR-9322; research.md R2, R3;
    `extraServerSteps`, `serverDeploySecrets`, `publishedAddress`, `envFileWrites`.
  - **Depends:** nothing (T9301 may land meanwhile).
  - **Accept:**
    - **the refusal is gone:** `renderWorkflowFiles` and `renderDeployment` render each fixture
      layout. The test "refuses extra servers rather than silently ignoring their services" becomes
      one that checks the extra server's steps are there;
    - **the job's order** for each fixture: checkout, the steps for `data` (from
      `extraServerSteps` with no server snapshotting), then the game host's connect, then setup or
      the `app.env` write, the native agent's step, then the check;
    - **no release:** the extra server's step gets no `IMAGE`, `MODE` or `RUNNING`, and nothing
      refers to an image;
    - **secrets:**
      - `deploySecretNamesFor` adds `data`'s host and known hosts (only its known hosts with public
        SSH closed), the SSH key for a deploy in place, and the env secret of each service on
        `data`;
      - a service's env secret appears only in its own server's step;
      - the game host's steps name no service env secret of another server;
    - **the game's login (D4):** with every service on `data`, the game host gets `app.env` from
      `DEPLOY_SECRETS.appEnv` with `umask 077` in the app's folder, and no `docker compose` runs
      there. With one service on each server, the game host's service deploys as today, after
      `data`'s step;
    - **the reach check (D6):** for each service on another server, `nc -z -w 5 <private address>
      <port>`, with the pooler's port in the pooler variant. A failure exits 1 with the service's
      name, its server and `opscrew status`, and no secret. Run through `sh -n`;
    - **the push filter** holds `data`'s Compose file and its services' settings folders;
    - **Forgejo:** the `forgejo-actions` variant renders the same steps;
    - **byte identity (D8):** every existing native fixture (with and without services on the game
      host), every split fixture and every Docker game fixture renders byte for byte as the
      committed snapshots, step files included;
    - **the revision:** `gha-deploy` goes up by one, and `deploy-steps` when the moved step files
      change, with `revisions.txt`;
    - **the agent:** with the game agent on, `nativeGameAgentStep` and the bounds render as before.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates`, then `pnpm --filter @opscrew/iac-templates exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [x] T9303 [P] The game's unit starts after the private network
  - **Owns:** in `packages/connectors/ssh-host/src/`, `linuxgsm.ts` (`LinuxGsmUnitInput`,
    `renderLinuxGsmUnit`, `PlanLinuxGsmOptions`, `planLinuxGsm`) and its tests.
  - **Reads:** D5, D8; spec FR-9320; research.md R5.
  - **Depends:** nothing.
  - **Accept:**
    - **with `afterPrivateNetwork: true`,** the unit's `[Unit]` section has `Wants=wg-quick.target`
      and `After=wg-quick.target` after the `network-online.target` lines, and no `Requires=` or
      `BindsTo=`;
    - **without it,** the unit, the step and the host plan's hash are byte for byte as before, for
      every existing fixture (a committed snapshot);
    - **a running game:** applying a unit that changed only by these lines runs `daemon-reload` and
      `enable --now`, never `restart`. The step's description says the game isn't restarted;
    - **removal** with the option set removes the unit as today;
    - the rendered step passes `sh -n`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

## Wave 3: provision, design, retarget; the summary and the runbook

- [x] T9304 [P] The design summary and the runbook
  - **Owns:**
    - in `packages/agents/src/design/run.ts`, the native lines of the design summary only (near the
      `linuxGsmLines`, about line 2436), with their test;
    - in `packages/iac-templates/src/runbook/`, the native parts of `shared.ts` (`deploySections`,
      `serverCommands`) and `own.ts`, with their tests and snapshots.
  - **Reads:** D4, D6; spec FR-9340, FR-9341; `nativeRemoteServices` (T9302).
  - **Depends:** T9302.
  - **Accept:**
    - **the summary:** for each service on another server, one line with its server, the private
      address and port the game uses (the pooler's in the pooler variant), and that the game and
      any mod or plugin it loads reach it there with the login in `app.env` on the game host. The
      per-server price and delay lines stay;
    - **the runbook:** the "Bare-metal LinuxGSM" section lists each service with its server, says
      the workflow deploys them there, gives `app.env`'s path on the game host, and says to update
      the game's config by hand after `opscrew rotate`. `serverCommands` adds the extra server's
      `docker compose ps` line the way a Docker app's runbook does;
    - **unchanged** without a service on another server: the summary's lines and the runbook,
      byte for byte (snapshots);
    - neither prints a secret.
  - **Accept also (lead, from T9304's report):** for a native game with a service on another server,
    the runbook's "Database" row in At a glance, "## Components" (`components.ts`), the network table's
    `app` row (`network.ts`) and the own-server "Backups" section (`own.ts`) name the service's real
    server and say nothing Docker-only about the game host; `serverCommands` gives the extra server's
    full ssh line the way a Docker app's runbook does (`runbook/index.ts` passes what it needs). Owns
    grows by those files. A Docker app with extra servers keeps its text byte for byte.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/iac-templates`, then `pnpm --filter @opscrew/iac-templates exec vitest run src/runbook --maxWorkers=2`, then `pnpm --filter @opscrew/agents exec vitest run src/design --maxWorkers=2`.
  - **Effort:** medium.

- [x] T9305 [P] Provision, the move refusal and the retarget refusal
  - **Owns:**
    - in `packages/agents/src/`:
      - `provision/run.ts`: the refusal at about line 683 goes; a native plan with `move` is refused
        there instead;
      - `provision/linuxgsm.ts`: `cloudLinuxGsmPlan` passes `afterPrivateNetwork` when
        `hasRemoteServices(plan)` and the network isn't mesh-only;
      - `design/moves.ts`: the move refusal;
      - `retarget/start.ts`: the retarget refusal;
      - their tests: `provision/own.test.ts`, a new `provision/linuxgsm-servers.test.ts`,
        `design/moves.test.ts`, the retarget tests, `drift/linuxgsm.test.ts`;
      - `provision/__fixtures__/native-servers.ts`.
  - **Reads:** D1, D5, D7, D8; spec FR-9301 to FR-9304, FR-9320 to FR-9322; research.md R1, R6;
    `provision/servers.ts`, `network/__fixtures__/plans.ts`.
  - **Depends:** T9302, T9303.
  - **Accept:**
    - **the four fixtures** (both layouts, both launchers) provision against the fakes:
      - every host plan (the extra server's setup on an owned server, each server's network, the
        LinuxGSM step) is shown and approved by its own hash, and nothing applies before its
        approval;
      - the game host's LinuxGSM step has the ordering lines; a native game with services only on
        the game host, or with a network for devices only, has none and keeps its hash;
      - the rendered workflow is T9302's;
      - the deploy secrets set for `data` are its own; the reporter's text, the audit log, the
        committed files, the commit messages and the pull request body hold no fixture secret;
    - **the old test** "refuses LinuxGSM with supporting services on extra servers before any apply"
      becomes one that plans both servers;
    - **moves (D7):** design refuses changing a deployed service's `server` for a native game,
      before writing `plan.yaml`, with the hint to keep it as it was. A service that never ran may
      go on any server. Provision refuses a native plan with `move` before any change;
    - **retarget (D7):** `opscrew retarget` of a native game with extra servers stops before any
      change, naming the game folder and the services to back up;
    - **each refusal** happens with no host apply, no provider call and no file written (SC-9304);
    - **drift** compares the unit with the ordering lines and reports nothing on a fresh install;
    - **unchanged:** a native game on one host and a Docker app with extra servers provision as
      before (their existing tests pass unchanged).
  - **Accept also (lead, from T9305's review):** the retarget refusal runs in `retarget/run.ts` right after reading the plan, before the web-process check and any phase, connection or file; design's native move refusal runs in `design/placement.ts` before the extra-server loop (no login prompt, connection, catalog call or `.opscrew/server.json` write); `move/index.ts`'s `finishMove` refuses a native plan too. Each is tested at the command level, and provision's refusal of a hand-edited native placement with no `move` has its own no-side-effect test. Owns grows by those three files and their tests.
  - **Accept also (lead, from T9305's re-review):** a native game already deployed on one host, with no `deployment.placement` recorded, can add a service that never ran on another server: provision records `placement` for every native plan (`provision/servers.ts`, `withPlacement`), and design and provision count a service as running only when it ran (in the recorded placement, or, with none recorded, in the plan last provisioned when that is known). A test deploys a one-host native game with no placement record and adds `db` on `data`. Owns grows by `provision/servers.ts` and its test.
  - **Accept also (lead, from T9305's third review):** what ran is read from the committed copy of the game host's Compose file (`HEAD`), so a `--plan-only` run or a failed one never makes a new service count as run; `opscrew verify` records, for a native plan with no placement, what ran (`withRanPlacement`), never the hand-edited `services[].server`; a Compose file with an empty `services:` key fails closed. Owns grows by `verify/run.ts` and its test.
  - **Accept also (T9302's report):** provision writes each extra server's Compose file for a native
    plan (`agents/provision/render.ts`, `renderServerCompose`), with a test of a native plan whose
    database is on `data`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run src/provision src/design src/retarget src/drift --maxWorkers=2`.
  - **Effort:** high.

## Wave 4: the commands across servers

- [x] T9306 The commands across servers for a native game
  - **Owns:** tests for the native fixtures in `packages/agents/src/<folder>/`, for each of
    `status`, `verify`, `secure`, `drift`, `logs`, `snapshot` and `destroy`, and fixes in those
    folders only where a test shows the layout is mishandled. Each fix is named in the report.
  - **Reads:** spec FR-9330 to FR-9333; docs/guide/split-placement.md "Every command covers every
    server" and "Removing a server".
  - **Depends:** T9305.
  - **Accept:**
    - **status:** the game's LinuxGSM line on the game host, `data` with its containers, and the
      private network's links;
    - **verify** checks the game's unit on the game host and names each server;
    - **secure** names each server and checks each service on `data` answers only on the private
      network;
    - **drift** reads both servers and names each;
    - **logs `--service db`** reads `data`; `opscrew logs` with no service reads the game's journal
      on the game host, as today;
    - **snapshots:** `opscrew snapshot` lists and takes a snapshot of `db` on `data`; the scheduled
      snapshots' crontab line is in `data`'s step (T9302);
    - **destroy (SC-9305):** lists both servers; a created server needs its typed name; on owned
      servers, without `--delete-data`, only OpsCrew's parts go and the game's files and user stay;
      with `--delete-data`, the warning names the game's files and `db`'s data before anything is
      deleted;
    - **removing `data`** from `servers` once nothing runs there asks for its typed name, as for a
      Docker app;
    - no output holds a fixture secret.
  - **Accept also (lead, from T9304's report):** the runbook's "Tear it down" (`runbook/index.ts`, `own.ts`) says what destroy does with a service's data on an owned extra server (`data`), matching destroy's behaviour, with a test.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run src/status src/verify src/secure src/drift src/logs src/snapshot src/destroy --maxWorkers=2`.
  - **Effort:** high.

## Wave 5: the guide and the gate

- [x] T9307 The guide
  - **Owns:** `docs/guide/game-server-agent.md` and `docs/guide/split-placement.md`.
  - **Reads:** plan.md "Security model", D1 to D7; spec "Edge Cases".
  - **Depends:** T9304, T9305, T9306.
  - **Accept:**
    - **game-server-agent.md:** "Keep supporting services on the same host" goes. A section on
      services on their own servers: a `plan.yaml` example (Arma Reforger with PostgreSQL on
      `data`), what the deploy does, the reach check, where the login is and that the owner copies
      it into the game's config (and again after `opscrew rotate`), the ordering after a reboot,
      that the game and its mods reach the services, and the D7 disclosure;
    - **what is refused** in v1 and why: a live service's move, retarget, GitLab CI, Azure
      Pipelines and Bitbucket Pipelines;
    - **restores:** stop the game first, since a restore doesn't stop a native game;
    - **split-placement.md:** a native game may use it; link to the section;
    - names no private project, domain or address;
    - `pnpm lint` passes.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [ ] T9308 (lead) The gate and the founder's live pass
  - **Accept:**
    - `pnpm check` passes on the feature branch, rebased on `main`;
    - the pull request says what it does, `Fixes #370`, the commands run and their results, and
      every open question;
    - **the founder's live pass** is listed in the pull request as steps, not run by the lead (it
      costs money):
      - **cloud:** a game host and `data` at Hetzner, the smallest types design picks. Arma Reforger
        with PostgreSQL on `data`. Provision, approve each plan, merge, let the workflow run.
        `opscrew status` shows the link; the reach check passed; `psql` from the game host with the
        login in `app.env` connects. Reboot the game host: the game comes back after the network.
        `opscrew destroy` with each server's typed name;
      - **own:** two servers the founder already has. Minecraft with MariaDB on the second. The same
        checks, then `opscrew destroy` keeps the game's files;
    - the results go in the pull request.
  - **Depends:** T9302 to T9307.
