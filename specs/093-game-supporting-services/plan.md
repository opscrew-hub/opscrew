# Implementation Plan: Supporting services on separate servers for native LinuxGSM games (093)

**Issue:** #370 · **Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md)

## Summary

- **The refusal goes.** #369 refused a native game with services on extra servers in two places:
  provision and the workflow renderer. The plan schema already accepts the layout (research.md R1).
- **The deploy reuses split placement.** The native workflow runs the same extra-server steps a
  Docker app runs (ADR 0022), before it checks the game. No release snapshot: a native game has no
  release.
- **Secrets stay per server.** Each server gets its own services' env files. The game host gets the
  game's login in `app.env`, as a Docker app's server does.
- **Two small additions for a native game.** The deploy checks from the game host that each remote
  service answers on its private address. The game's unit starts after WireGuard.
- **Refused in v1, before any change:** a live service's move between servers and `retarget`.
- **Existing plans** render byte for byte: native games on one host, Docker apps with extra
  servers, Docker game servers.

No shared file changes. The standing approval doesn't change. The lead records a note in ADR 0043.

## Technical Context

- **Language:** TypeScript (strict ESM). The workflow and the host steps render shell.
- **Where it runs:** GitHub's runners or the environment's runner (the workflow), the user's
  servers over SSH (host steps and deploy steps).
- **Dependencies:** none. `nc` comes from `netcat-openbsd`, a LinuxGSM base package already in the
  host plan (`LINUXGSM_BASE_APT_PACKAGES`).
- **Testing:** Vitest. Workflow and runbook renders from fixture plans; provision, design, retarget
  and the commands against the existing fakes (`packages/agents/src/testing/own.ts`, the provider
  and host fakes, `network/__fixtures__/plans.ts`). Host steps as `linuxgsm.test.ts` tests them
  today. No Docker-gated test: a real link needs two servers, which is the founder's live pass.

## Constitution Check

- **I (Safety gate).** Every change is a plan approved by its hash: the infrastructure plan, each
  server's host plans, the LinuxGSM host plan. Moves and retarget are refused before any change.
  The standing approval's bounds don't change.
- **II (The user owns everything).** The Compose files, the workflow and the unit stay plain files
  in the repository and on the user's servers.
- **IV (Secrets never leak).** A service's env file reaches only its server. The reach check prints
  no secret. Fixtures use `fakeSecret` and `{{FAKE:<kind>}}` markers only.
- **V (Deterministic first).** No model is involved.
- **VI (Contracts first).** No contract or shared schema changes.
- **VII (Test first).** Each task starts with failing tests on fixture plans.
- **X (Simplicity).** The existing extra-server steps are reused as they are. No new dependency.

## Lead decisions

From the roadmap and the issue (recorded here so implementers read them from the repository):

- **Number, order and release.** The founder set the game-server order on 2026-12-15. The lead
  numbered 093 on 2026-12-17. The founder put 089 to 094 in 0.2.18 on 2026-12-17
  (`specs/roadmap.md`).
- **#370's scope.** The game stays on one host under systemd. Services go on their assigned hosts
  through the existing extra-server workflow. Private connectivity, per-host approvals, scoped
  secrets, health checks, backup schedules and teardown safeguards are kept. Own-server and cloud
  plans are tested with a remote database and two launchers. Single-host LinuxGSM and Docker mode
  are kept. No replication, no automatic data migration. Separate from #367 and #369.
- **#369's rule stands where the code still can't do it.** The refusal goes only where the deploy
  now handles the layout. What it doesn't handle (moves, retarget) is refused before any change.

Confirmed by the lead on 2026-12-17 (spec "Open questions for the lead", each as recommended):

- **D4, the game's login:** `app.env` on the game host whenever the plan has a service (Q1).
- **The record:** a note in ADR 0043 (Q2).
- **The issue:** #370 becomes `[093] …` with `feature/093` (Q3).
- **D5, the ordering:** `wg-quick.target` (Q4).
- **D7, refusals in v1:** live moves and retarget (Q5).
- **The single-host gap:** a separate bug, outside 093 (Q6).

## Decisions

### D1. The game host is the app's server; only services move

- The game runs where the plan's `target` says, as today. `servers` holds only extra servers, as
  ADR 0022 defines them. A server's name is never `app`.
- Services (`services[].server`) may go on any extra server. Companions, the game agent and the
  server agent stay on the game host.
- Every native refusal stays (spec FR-9302): no copies of the game, no scaling, no previews, no
  `shares`, no workers, cron or release command.

### D2. The deploy: the extra servers' steps, then the game

`linuxGsmWorkflow` in `packages/iac-templates/src/workflow/index.ts` becomes:

1. **Checkout**, when anything is uploaded: services on the game host, the server agent, or any
   extra server with something to run.
2. **`extraServerSteps(plan, ctx, [])`**: no server holds part of a release snapshot. The function
   already skips servers with nothing to run, writes each server's own env files and installs its
   snapshot crontab line.
3. **Connect** to the game host, then **setup** when something runs in Compose there (today's
   condition), or only the `app.env` write when nothing does (D4).
4. **The native agent's step**, unchanged.
5. **The check**: the reach check (D6), then today's unit check.

`renderWorkflowFiles` drops its refusal. `deploySecretNamesFor`'s native branch adds what D3 lists.
The push filter adds each extra server's Compose file and services' settings folders, as
`renderVpsFiles` does for a Docker app.

- **Why not the Docker path:** a native game has no image, release, switch or rollback. Reusing only
  `extraServerSteps` keeps the native workflow a check job, as #369 made it.
- **Forgejo and Gitea** inline `renderVpsFiles`, so they get this with no code of their own. One
  test proves it.
- **The template revision:** `gha-deploy` goes up by one, and `deploy-steps` when the moved step
  files change (the rule in `markers/index.ts`). Existing plans' rendered content stays byte for
  byte (D8).

### D3. Secrets per server

- **Each extra server:** its deploy secrets (host unless public SSH is closed, known hosts) and the
  env secrets of its own services. The deploy key too when the deploy runs in place (the server's
  runner), as `deploySecretNamesFor` does for a Docker app.
- **The game host:** today's native secrets, plus `app.env` under D4. Never another server's service
  env file.
- **The workflow** names each secret only in the step that writes it.

### D4. The game's login: `app.env` on the game host

- **What:** when the plan has an enabled service on any server, the workflow writes `app.env` into
  `/srv/apps/<app>` on the game host. It is owned by `deploy`, mode 0600 (`envFileWrites`, `umask
  077`), as it is today when a service runs on the game host.
- **What it holds:** the app's connection values, each at its service's private address (the same
  values a Docker app's container reads). Never a service's own env file.
- **Who reads it:** the owner, over SSH, to copy the login into the game's or plugin's config. The
  game user can't read it. Natively the game agent runs as `deploy` and can, as on one host today.
- **With nothing to run in Compose on the game host,** the step writes only `app.env` and runs no
  `docker compose`.
- **Why:** the app's login lives on the app's server for every app OpsCrew deploys. Keeping every
  secret off the game host leaves the owner no place on the server to read it, and no command prints
  it today. Writing it into the game's config is Later: it needs an ADR 0043 amendment (D5 of that
  ADR keeps secrets outside the standing approval).
- **Rotation:** `opscrew rotate` updates `app.env` at the next deploy. The game's copy is the
  owner's to update; the runbook and the guide say so.

### D5. The game starts after the private network

- **What:** with an enabled service on another server and a WireGuard network, the unit's `[Unit]`
  section adds `Wants=wg-quick.target` and `After=wg-quick.target`, after today's
  `network-online.target` lines.
- **Why the target:** WireGuard's own unit is `Before=wg-quick.target` and
  `WantedBy=… wg-quick.target` (research.md R5). Ordering after the target starts the game after
  every enabled interface, with no interface name in the unit. The network step picks the name per
  server when the port is taken, so the LinuxGSM step doesn't need it.
- **Why not `Requires=`:** a failed network would then stop the game. `Wants=` lets it start anyway.
- **Where:** `renderLinuxGsmUnit` takes one optional input, `afterPrivateNetwork: true`.
  `cloudLinuxGsmPlan` in `packages/agents/src/provision/linuxgsm.ts` sets it from the plan. Drift
  builds its expected step through the same function (`drift/linuxgsm.ts`), so it agrees.
- **Byte identity:** without the input the unit renders as today, so every existing LinuxGSM host
  plan keeps its hash. A native game with a network for devices only gets no change.
- **Applying it:** the step runs `daemon-reload` and `enable --now`, which doesn't restart a running
  game.
- **Mesh-only networks (056):** no ordering in v1 (Later).

### D6. The reach check from the game host

- **What:** before the unit check, for each enabled service on another server:
  `nc -z -w 5 <private address> <port>`, with the port the app's login uses (the pooler's when the
  service has one).
- **Why:** the extra servers' steps prove each service is healthy on its server. They don't prove
  the game host reaches it. A firewall in front of a server that blocks the network's UDP port is
  the usual failure (docs/guide/split-placement.md, "A link is down").
- **On failure:** `The game server can't reach <service> on the server <name> over the private
  network. Run opscrew status to see the link.` and exit 1. No secret, and no address beyond what
  the committed plan holds.
- **Cost:** one TCP connect per service per deploy, with no login.

### D7. Refused in v1, before any change

- **A live service's move between servers** (`designMove` in `design/moves.ts`, and provision for a
  plan with `move`). A move stops the app's containers during its window; a native game has none,
  so it would keep writing to the old copy. #370 asks for no data migration. A service that never
  ran may go on any server.
- **`opscrew retarget` of a native game with extra servers** (`retarget/start.ts`). Untested
  together (research.md R6).
- **Messages:** plain English, each with what to do next. Design's: keep `services[].server` as it
  was; a service that never ran may go on any server. Retarget's: OpsCrew can't move a LinuxGSM game
  with services on other servers yet; it names the game folder and the services to back up before
  moving by hand. Both are Later.

### D8. Byte identity

- **Unchanged, byte for byte, with the same hashes:** every existing fixture of a native game on one
  host (with and without services), of a Docker app with extra servers and of a Docker game server.
  That covers the workflow, its step files, Compose files, the LinuxGSM and game-agent host steps
  and the host plans' hashes.
- **Tests:** committed snapshots of today's renders, compared before and after.

### D9. Where the code goes

- **`packages/iac-templates`:**
  - `workflow/index.ts`: the refusal goes; `linuxGsmWorkflow` (D2); `deploySecretNamesFor`'s native
    branch (D3); the push filter.
  - `workflow/linuxgsm.ts`: `linuxGsmCheckScript` takes the reach lines (D6).
  - `runtime/linuxgsm.ts`: `nativeRemoteServices(plan)` (each service on an extra server with its
    server, private address and the port the login uses) and `hasRemoteServices(plan)`, exported
    for the summary, the runbook and provision.
  - `markers/index.ts`: `TEMPLATE_REVISIONS`.
  - `runbook/shared.ts` (and `runbook/own.ts` if its native line needs it): FR-9341.
- **`packages/connectors/ssh-host/src/linuxgsm.ts`:** `afterPrivateNetwork` (D5).
- **`packages/agents`:**
  - `provision/run.ts`: the refusal goes; a native plan with `move` is refused (D7).
  - `provision/linuxgsm.ts`: `cloudLinuxGsmPlan` sets `afterPrivateNetwork` (D5).
  - `design/moves.ts`: the move refusal (D7).
  - `retarget/start.ts`: the retarget refusal (D7).
  - `design/run.ts`: the summary line (FR-9340).
  - `status`, `verify`, `secure`, `drift`, `logs`, `snapshot`, `destroy`: tests, and fixes only
    where a test shows a native game with extra servers is mishandled.
- **`docs/guide/`:** `game-server-agent.md`, `split-placement.md`.
- **`docs/adr/0043-…`:** the lead (T9301).

## Security model

- **Approvals:** unchanged kinds. The infrastructure plan, each server's host plans and the
  LinuxGSM host plan, each approved by its hash. The workflow's steps are the ones a Docker app's
  extra servers already run.
- **Network:** a service on another server listens only on its private address. The filter admits
  the app's servers and granted devices. The game host publishes nothing new. No public port beyond
  the plan's: the game's ports, SSH, the network's UDP port.
- **Secrets:** per server (D3). The game's login on the game host (D4), deploy-owned, mode 0600. The
  reach check uses no login.
- **What the game reaches:** each service's port at its private address, with the login the owner
  gives it. The game's mods and plugins run as the game user and reach the same. The guide and the
  design summary say so.
- **The agent:** no change to its bounds, scripts or reach. It is given nothing for the other
  servers.
- **Who can exceed bounds:** as ADR 0043 D7 says. Also, a server's runner on the game host holds the
  deploy key to the other servers during each job (ADR 0022).

## The ADR 0043 note (the lead's to record; widens nothing)

The lead appends it to `docs/adr/0043-game-server-standing-approval.md` (T9301):

> ## Amendment (2026-12-17, #370): supporting services on separate servers for bare-metal LinuxGSM
>
> **Context.** A native game may need a private database for itself or its plugins. #369 refused
> services on extra servers for bare-metal LinuxGSM, so the deploy wouldn't skip them silently.
>
> **Decision (the lead, 2026-12-17).**
> - **The game stays alone on its host** under systemd. Its services may run on extra servers, as
>   ADR 0022 places them: each server set up by its own host plans approved by their hashes, joined
>   by the app's private network, each service published only on its server's private address. The
>   deploy workflow updates them before it checks the game, and checks that the game host reaches
>   each of them.
> - **The game's login** is in `app.env` on the game host (deploy, mode 0600), as for any app. The
>   owner copies it into the game's config. OpsCrew writes no secret into a game file.
> - **After a reboot** the game's unit starts after WireGuard's interfaces (`Wants=` and `After=
>   wg-quick.target`), only when a service runs on another server.
> - **Refused before any change:** moving a live game's service between servers, and retarget of a
>   native game with extra servers.
> - **Unchanged:** the agent, its bounds, scripts and reach; the game host's public ports; the
>   approval kinds.
>
> **What it reaches (D7's disclosure).** The game and any mod or plugin it loads reach each service
> at its private address with the login the owner gives it, as an app's container does in ADR 0022.
> The design summary and the guide say so.

No constitution change: the game-server bullet already keeps servers, firewall ports and secrets
outside the standing approval.

## Shared files

- **None.** No task edits `packages/plan-schema`, `packages/contracts`,
  `packages/providers/registry`, the agents' provider wiring, root configuration or the lockfile.
- **`docs/adr/0043-…`:** the lead (T9301). `AGENTS.md` and `CLAUDE.md` don't change.

## Order

1. **Wave 1:** T9301, the lead: the ADR note, the issue's title and label, D1 to D9 confirmed or
   changed here. The later waves may build meanwhile. The feature's pull request merges after
   T9301.
2. **Wave 2:** T9302 (the workflow) and T9303 (the unit) in parallel.
3. **Wave 3:** T9304 (the summary and the runbook) after T9302, and T9305 (provision, design,
   retarget) after T9302 and T9303, in parallel.
4. **Wave 4:** T9306 (the commands) after T9305.
5. **Wave 5:** T9307 (the guide) after T9304 to T9306, then T9308 (the lead's gate and the
   founder's live pass).
6. **One pull request** for the feature, into `main`. No wave needs its own: none changes a shared
   file.
7. **Neighbours:** nothing here waits on another feature; whichever merges second rebases.
   - T9303 changes `ssh-host/src/linuxgsm.ts`, which 094 will change too.
   - T9304's summary line sits near the lines 089 (T8908) and 091 (T9113) add to
     `design/run.ts`.
   - 089 to 091 don't change the files of T9302, T9303 and T9305.

## Not settled here

- **The catalog and the dashboard** may write `servers` into a game's plan. That is theirs; this
  feature reads only `opscrew/plan.yaml`.
- **Which games' plugins reconnect** after their database restarts is the catalog's to record.

## Later

See spec.md "Later".
