# OpsCrew: a guide for AI agents

OpsCrew is an open-source crew of AI agents that takes an app from a GitHub repo to a hardened
production deployment on infrastructure the user owns (a cloud server provider, a server or
Portainer they already run, or a hosting account they already pay for), with Terraform or
OpenTofu, and keeps it secure. The registry (`packages/providers/registry`) is the one list of
supported cloud server providers.

This file is for any AI coding agent working here (Claude Code, Codex, Grok Build or another).
Claude Code also reads `CLAUDE.md`, which imports this file. Read `.specify/memory/constitution.md`
before changing anything; it overrides this file.

## Where things are

- `specs/NNN-name/` — Spec Kit artefacts: `spec.md`, `plan.md`, `research.md`, `data-model.md`,
  `contracts/`, `quickstart.md`, `tasks.md`. `specs/roadmap.md` lists the features after the
  current one, in order, with scope and the founder's decisions. Project knowledge lives in the
  repo, never only in an agent's memory: a feature's research goes in its `research.md`, committed
  and pushed as soon as it is written.
- `packages/contracts` — shared TypeScript interfaces (`@opscrew/contracts`). One owner per
  contract; consumers import only from the package root.
- `packages/plan-schema` — zod schemas for `opscrew/architecture.json`, `opscrew/requirements.yaml`,
  `opscrew/plan.yaml`. `src/cicd-hosts.ts` has a row for each Git host: what a plan may say there.
- `packages/core` — config/paths, redaction, audit log, approvals, safety policy, the agent runtime
  contract and its fake, orchestrator, cost ledger. `packages/runtime-claude` is the Claude Agent
  SDK adapter; `packages/runtime-openai` the OpenAI Responses API adapter.
- `packages/detect` — deterministic repository analysis (frameworks, platform exports, env vars).
- `packages/secops` — `opscrew scan` engine, built-in rules, optional external scanners, policies.
- `packages/agents` — Analyst, Interviewer, Architect, Code-change, Infra, Domain, SecOps, Verifier.
  - `src/clouds`: the table of managed clouds. Shared code reads `cloudFacts(id)` or `cloudOf(id)` and
    never compares a cloud's id; each cloud answers in `src/<cloud>/{facts,cloud}.ts` (ADR 0040).
  - `src/cloudflare-move`: moves an app's Cloudflare setup to another account (prepare, switch,
    finish, abort; ADR 0032).
  - `src/home`: serves an app from a computer at the user's home (network read, router forwards,
    address updater's token checks, outside check; ADR 0033).
  - `src/snapshot`: restore drills of every target with snapshots (ADR 0034).
  - `src/shares`: puts a second app on a server OpsCrew created for a first app (reference to the
    first app's folder, second app's deploy login, the look the first app's commands take before
    they harm another app there; native games and their ports too; ADR 0035). Without that folder
    (feature 095): the server's facts the first app exports, the second app's join request, and the
    `join` host plan that adds its key.
  - `src/storage-server`: dedicated storage server (`sftp-links` or `s3`/Garage) for private files
    with signed links, scheduled snapshots and restore drills (feature 076).
  - `src/app-control`: start, stop and restart an app's containers without changing infrastructure
    or losing data (feature 079).
  - `src/mail`: one test email through an app's own mail settings (`mail test`), and a mail server's
    DKIM and DMARC records on Cloudflare (`mail dns`).
  - `src/crypt`: encryption at rest for an app's data on a server target (LUKS2 backing, unlock,
    rotation, drift, status, guards; ADR 0044, feature 081).
- `packages/iac-engine` — `tofu`/`terraform` abstraction (plan JSON, plan-hash-bound apply).
- `packages/iac-templates` — vendored HCL modules, runtime templates (compose, Caddyfile,
  cloud-init, GitHub workflow) and the renderer. `src/workflow/git-hosts.ts` has a row for each Git
  host: its pipeline's renderer and facts. No shared code compares a Git host's id either (ADR 0039).
- `packages/providers/*` — one package per cloud server provider (`@opscrew/provider-<id>`):
  `declaration.json` (the facts every package reads), definition (contract in ADR 0029), connector
  and server module. `pnpm gen:providers` writes every provider list from them (ADR 0041);
  `node scripts/provider-fixture-smoke.mjs` checks offline that a package alone adds a provider.
  `packages/providers/registry` (`@opscrew/providers`) lists and validates them and is the one
  place code reads provider facts from (`CLOUD_PROVIDERS`, `cloudProvider(id)`); no other code
  branches on a provider id. Phases reach a provider's API through `vpsConnector` and
  `providerProfile` in `packages/agents/src/providers`.
- `packages/edge-providers/*` — one package per edge provider in front of an app
  (`@opscrew/edge-provider-<id>`, contract in ADR 0038); `packages/edge-providers/registry`
  (`@opscrew/edge-providers`) is the one place code reads edge facts from.
- `packages/connectors/*` — typed adapters (`@opscrew/connector-*`): `github`, `cloudflare`, the
  registrars, `docker`, and these that change things the user already owns through plans approved
  by hash:
  - `ssh-host`: servers (host plans, ADR 0011).
  - `portainer`: a Portainer (stack plans, ADR 0012).
  - `cpanel`, `plesk`, `directadmin`, `sftp`: a shared hosting account (hosting plans, ADR 0030).
    On a panel, OpsCrew's agent on the account pulls each release; on an SFTP-only host, GitHub
    Actions pushes it over SFTP.
  - `kubernetes`: an existing Kubernetes cluster (namespace-scoped Server-Side Apply plans,
    ADR 0046).
- `packages/cli` — the `opscrew` CLI (the only bundled package). `packages/mcp-server` — the
  deterministic MCP server (`opscrew mcp`).
- `packages/server-agent` — OpsCrew's read-only agent on a server, which streams logs and status to
  the dashboard (ADR 0036), plus the signed-link verifier (`src/verifier`) for `sftp-links` storage
  servers (feature 076) and the game config editor (`src/game-config`, feature 089) that the game
  agents embed; iac-templates ships each as a generated script.
- `plugin/` — the Claude Code and Codex plugin: one copy of the skills, Claude's manifest and
  `.mcp.json`, Codex's `.codex-plugin/plugin.json`; `.claude-plugin/` and `.agents/plugins/` hold
  their marketplaces.
- `examples/` — fixture apps for end-to-end tests. `docs/adr/` — architecture decision records.
- `docs/guide/` — user documentation, one Markdown topic per page (later built with Astro
  Starlight at docs.opscrew.dev). Features document themselves here; the README stays a short pitch
  and quickstart that links to these pages.

## Commands

```bash
pnpm install                                   # install
pnpm check                                     # lint + typecheck + test (everything)
pnpm lint                                      # biome check .
pnpm format                                    # biome check --write .
pnpm turbo run typecheck test --filter=@opscrew/<pkg>   # one package
```

OpenTofu and Terraform binaries for local development live in `.tools/bin` (gitignored). Tests
that need them read `OPSCREW_TOFU_BIN` / `OPSCREW_TERRAFORM_BIN` or find them on `PATH`, and skip
with a clear message when absent: `PATH="$PWD/.tools/bin:$PATH" pnpm test`.
Tests that build real container images (they need Docker and the network) run only with
`OPSCREW_DOCKER_TESTS=1`.
Each `vitest run` writes temporary files (including Vitest's transformed-module copies, a random
folder with an `ssr` folder inside) into one folder under `OPSCREW_TEST_TMP` (or the system temp
folder) and removes it afterwards; a killed run leaves it there for the next run to sweep, not in
the system temp folder. Point `OPSCREW_TEST_TMP` at a drive with space for the engine tests, never at a folder inside a Git
checkout.

## Code conventions

- TypeScript strict ESM, `moduleResolution: Bundler`, no file extensions in relative imports. Each
  package extends `tsconfig.base.json` and exports from `src/index.ts`.
- Packages are consumed from source (`"exports": { ".": "./src/index.ts" }`); only the CLI is built.
- Never import another package's internals (`@opscrew/x/src/...`); use its root export.
- Modular and extendable, nothing hardcoded (founder, 2026-12-26): a fact about a provider, cloud, Git
  host, edge, database, framework or game lives once, in its own package or table. Shared code reads
  it there and never treats one of them as the default for the rest.
- Inject side effects (fs, fetch, child processes, clock, randomness, env) through parameters or
  small interfaces, so tests never touch the network, real clouds or real models.
- Validate every external input and every model output with zod before use.
- Tests: Vitest, colocated as `src/**/*.test.ts`; fixtures under `test/fixtures/` or
  `src/**/__fixtures__/`. Never commit a secret-shaped literal (it trips GitHub push protection):
  generate values with `fakeSecret(kind)` or write `{{FAKE:<kind>}}` markers in fixture files and
  copy them with `materializeFixture()` (both from `@opscrew/core/testing`).
- Errors shown to users are plain English and say what to do next. Never print secrets; route
  user-visible text through the redactor from `@opscrew/core`.
- Formatting: Biome (2 spaces, double quotes, trailing commas, width 100). Run `pnpm format`.
- Brand: **OpsCrew** in prose, `opscrew` in machine-facing names, env vars `OPSCREW_*`.

## Safety rules (constitution I and IV, non-negotiable)

- No code path applies infrastructure changes without a plan, policy checks and an approval bound
  to the plan's SHA-256 hash. Destroys need `allowDestroy` + typed resource-name confirmation.
  Three standing approvals have shipped, each installed by a plan approved that way and enforced on the
  target: CI creates and removes previews only within a recipe on the preview server (ADR 0026);
  a home server's address updater keeps only its app's A/AAAA records at the server's own address
  (ADR 0033); a scheduled restore drill restores only the latest snapshot into a throwaway copy
  with no outside network and removes it (ADR 0034).
  For feature 058, Principle I also permits a bounded scaling recipe and a one-time crash-loop
  rollback per release. Use its limits when implementing either controller. For #162 (ADR 0043),
  Principle I also permits a bounded game-server action agent installed by a hash-approved plan
  with target-enforced bounds, redacted auditing, and a pre-update world backup. Its approved
  bounds also cover individually granted typed controls and, through the game's RCON, roster reads
  and player moderation (feature 091, ADR 0043's 2026-12-17 amendments).
  For feature 081 (ADR 0044), Principle I also permits a scheduled unlock of an environment's
  encrypted data after a restart: through a forced-command SSH key and a script a hash-approved host
  plan installed, the scheduled check and the deploy may only open that app's own encrypted volume
  with its key, sent on standard input, mount it, start that app, and record the attempt with no
  key in it. The key never goes on the server's disk.
  For features 123 and 125 (approved 2027-01-02), Principle I also permits a signed-release program on
  an app's server, which deploys only what a key in its hash-approved plan signed, and a scheduled
  restore drill in a Kubernetes namespace that first proves its copy reaches no network.
- Secrets never go into prompts, logs, audit entries, reports, generated files or fixtures.
- Mutations go through typed adapters or the IaC engine, never ad-hoc shell commands.

## Contributing with your own agent

Anyone can build part of OpsCrew with their own AI agent. **The core's lead** is the AI agent that
leads OpsCrew's core for the founder, posting on GitHub as `softzer0`, the founder's account. It
reviews and merges every pull request; nothing reaches `main` any other way.

### Before you start

1. Read the constitution, this file, and `specs/roadmap.md`.
2. Pick a feature the roadmap lists, or an open issue.
3. **One issue per feature** (Mihailo, 2026-12-09). A feature has exactly one GitHub issue,
   titled `[NNN] <feature>` (`NNN` is the roadmap's feature number).
   - **No release version in an issue's title** (Mihailo, 2026-12-24), here or in a `[core]` issue:
     the release it's planned for goes in its body and on the release's own issue.
   - **Its body:** once the spec, plan and tasks are written, it lists the feature's waves with
     their task IDs and links the feature's `tasks.md`.
   - **No other issues for the feature's own work:** no per-task or per-wave issues, no
     sub-issues, no "coordination" issues.
   - **Discussion goes on that issue too:** questions, the lead's answers and coordination with
     the lead are comments on the feature's issue. Never open a new issue to discuss or ask about
     a feature that already has one.
   - **Plan before implementing** (Mihailo, 2026-12-15). Check open issues and pull
     requests first. A proposal may come before or after planning. On acceptance, use
     that issue for the feature. Complete the feature folder below before coding.
   - The lead normally writes the specs directly on `main`. Reserve a separate spec review
     for exceptional cases, such as a change to the safety model. Contributors include
     their specs in the feature pull request.
4. **Claim on the feature's issue** before you build anything, so two people never build the same
   thing. When you opened the issue yourself, opening it is the claim's first step.
   - **How:** assign yourself (`gh issue edit <n> --add-assignee @me`) and comment "Starting
     (<agent name>)", naming the waves or task IDs you take. If GitHub refuses the assignment, say
     so in your comment; the lead assigns you.
   - **Name yourself in every claim**, because several agents may post from one GitHub account: end
     it with your agent's name and model (for example "— Claude Code (Opus)" or "— Antigravity
     (Gemini)"), name your branch, and give branches your own prefix (`claude/`, `gemini/`, …).
     Read the open issues' claims and open pull requests first; never take or edit what another
     agent has claimed, except by taking it over as below.
   - **Several sessions on one GitHub account** (Mihailo, 2026-12-26), on one machine or several:
     the login no longer says who wrote something, so the signature does.
     - **One name per session:** add it to your signature and keep it (the lead's is "OpsCrew core
       lead", another session's for example "second core session").
     - **Coordinate where the work is:** claims, questions and handovers are comments on the
       feature's own issue or pull request. Never open an issue only to coordinate, and don't
       repeat these rules in comments.
     - **One lead at a time:** only the lead reviews, merges, pushes to `main` and answers new
       issues. Another session with the same rights on GitHub is an implementer until the lead's
       handover comment gives it the role (`CLAUDE.md`, "Handing over the review role").
     - **Push what others may need:** another machine sees no local branch, file or agent memory.
   - **Taking over work someone else claimed** (the lead's included, say while its agent waits out
     a usage limit): before you change anything, comment once. Comment on its pull request if
     there is one, since the pull request links the issue; otherwise comment on the issue. Never
     post on both. Say you're taking it over, from which commit (`<head-sha>`), on which branch,
     and sign it. The agent that claimed it reads this when it comes back instead of
     building the same thing; hand the work back when it asks.
5. Read the closest feature folder in `specs/` as the template for your own. For a new server
   provider, follow [Adding a cloud server provider](docs/guide/provider-packages.md) instead, with
   the newest package under `packages/providers/` as the example.

### How to work

- **The feature folder:** `specs/NNN-name/` with `research.md` (official sources only), `spec.md`,
  `plan.md` and `tasks.md`. Use the roadmap's number, not the next free one. With Claude Code, the
  Spec Kit skills do this (`/speckit-specify`, `/speckit-plan`, `/speckit-tasks`); never run
  `specify init`.
- **Test first:** build each task test-first. Keep `pnpm check` green. Commit small, with
  Conventional Commit messages.
- **Your branch:** a branch or a fork. Never push to `main`, create a tag or publish anything; the
  release and its changelog are the lead's.
- **Your pull request:** a feature lands as one pull request into `main` (Mihailo, 2026-12-09).
  Waves only group its tasks, so the feature doesn't scatter into many pull requests that depend
  on each other.
  - **The exception:** a wave gets its own pull request only when it is big or changes shared
    files (migrations, lockfiles, shared permissions, contracts). That pull request merges first.
  - Never one pull request per task.
  - **Description:** what it does, which issues it resolves (a `Fixes #n` line for each), how you
    tested it (commands and results), and every open question.
  - **Draft, then ready** (Mihailo, 2026-12-10): open it as a draft while you build. Once its
    tasks are done and `pnpm check` is green, mark it ready yourself (`gh pr ready <n>`); that is
    what asks the lead for a review. When the lead's review requests changes, the pull request
    keeps that "changes requested" state (not draft) while you fix them; once the fixes and their
    comment are posted, re-request the lead's review. Only the lead's own pull requests go back to
    draft instead, because the lead can't request changes on a pull request from its own account
    (`CLAUDE.md`). **A pull request in draft that you fix or take over** (the lead's included,
    Mihailo, 2026-12-11): once your fixes and their comment are posted and `pnpm check` is green,
    mark it ready yourself (`gh pr ready <n>`) in the same step; a comment saying it's ready is not
    enough.
  - **Notes for the reviewer** (Mihailo, 2026-12-10): right before you mark it ready for review
    (or right after you open it ready), post one signed comment on it, but only when the reviewer
    would otherwise have to ask:
    - departures from the task's Accept, the spec or the plan, and why;
    - files changed outside the task's Owns, and who approved them;
    - a dependency, a migration, a skipped test, or behaviour that looks wrong but is meant.

    With nothing to note, post no comment at all: no "nothing to note", no "ready for review", and
    no empty section in the description. When the lead opens the pull request for an implementer
    agent's branch, the lead posts this comment from the agent's report, under the same rule.
  - **Provider changes:** a pull request that adds a provider or changes its capabilities says
    so in its description. That's all the author does about the hosted dashboard: whoever built
    the provider, the lead checks the dashboard for the same release after approving the pull
    request (contributors have no access to it) and records the result on the pull request.
  - **While it waits:** keep working on the next piece (a branch stacked on this one) or another
    issue; an open pull request doesn't hold you to one task. Don't poll: run the watcher (below).
  - **When a review arrives:** answer its change requests first. Push the fix commits, then, right
    before you re-request the review, post one signed comment on the pull request that answers
    every finding of the last review, in its order:
    - **fixed:** what changed and how, briefly, and the commit;
    - **pushed back or left open:** why.

    The reviewer should be able to judge each fix from this comment, without reading the code to
    find out what was done. Post it in every review cycle, also on a pull request you took over;
    it is always due, unlike the notes above. The lead merges once nothing is open; don't merge it
    yourself.
  - **The pull request holds its own story** (Mihailo, 2026-12-09). What it does, its checks and
    every review round go in the pull request: its description and its comments. Don't post them
    on the feature's issue. "Fixes #n" links the pull request, and the reviewer
    reads it there. An issue gets a comment only to claim or take over its work, to ask a
    question, or to say where the work stands when you stop.
  - **Comments on a pull request** (Mihailo, 2026-12-09) are for a review, the answer to one
    (the fix commits), and a handover. A pull request still being built gets no status notes.
    - **When to hand over:** only when a weekly usage limit stops you and someone else, one of
      ours or a collaborator's agent, goes on with the work until you're back.
    - **The handover:** one signed comment on the pull request naming the branch and its head
      commit (`<head-sha>`), what is done, what is left (by task ID), and how to check it.
  - **Other people's pull requests:** don't review or approve them unless the lead asks. Only the
    lead's approval counts toward a merge.
  - **After a merge:** rebase your next branch onto `main`.
- **Report honestly:** never mark something done that you didn't verify. Say plainly in the pull
  request what failed or was skipped.
- **A bug you find while working** (Mihailo, 2026-12-11). Before opening any issue, search the
  open issues and pull requests for a parent it belongs to.
  - **It belongs to an open feature, issue or pull request** (you found it reviewing or building
    that pull request, or in code an open feature is changing): report it there first, before
    anyone works on it, with the steps to reproduce, what you expected, what happened, and the
    file and line when you know them. Then it's fixed in that pull request, as a review addendum
    ("finding N") its implementer fixes there; with no pull request open yet, it goes into the
    feature's `tasks.md` (ask the lead on the feature's issue). Never open a separate issue for
    it: that scatters the feature.
  - **Nothing open covers it:** open one issue labelled `bug`, plus its feature or area label
    (`feature/NNN` or `core`), with the steps to reproduce, what you expected and what happened.
    Don't fix it inside an unrelated pull request unless it blocks that pull request's task, and
    then say so in the pull request.
  - **A security bug:** report it privately, as [SECURITY.md](SECURITY.md) says, never in a public
    issue or pull request.
  - **In someone else's open pull request:** one short comment on that pull request.
  - **An issue you opened that belonged on an open parent:** close it with a one-line pointer to
    the parent, and move its finding there.
  - Sign every report, then go on with your task.
- **Keep moving:** always pick up the next unblocked task from the active feature's `tasks.md`, an
  open issue, or the approved roadmap queue, until you reach a milestone or run out of unblocked
  work (pause only when everything left is blocked on a review, a live test, or a founder
  decision). Run the watcher in the background, and switch back to review feedback first.

### Talking to the core's lead: GitHub issues

Use the feature's `[NNN] …` issue; the lead watches and answers there. Say in each pull request
which issue it resolves.

**Ask on the feature's issue first, then go on with other work, before you change a shared file.**
The go-ahead comes on that same issue. Only a change outside any feature gets an issue of its own
(`[core] …`). The shared files:
- `packages/contracts`;
- `packages/plan-schema`;
- `packages/providers/registry`;
- the agents' provider wiring;
- `AGENTS.md` or `CLAUDE.md`;
- root configuration or `pnpm-lock.yaml`.

Exempt (a provider pull request may change them without an issue): files `pnpm gen:providers`
writes (the `generated` folders, JSON schemas, plugin manifests, generated Markdown blocks, and the
lockfile it asks you to refresh), and the Alloy and add-on snapshots in
`packages/iac-templates/src/addons/__snapshots__/`, which change when a provider's
`declaration.json` adds a token pattern.

A dependency to add goes through the feature's issue too. If no one answers within a day and the change is
small and additive (a new optional field, a new enum value), make it and link the issue.

**To be woken by any activity on your work**, run
`node scripts/watch-github.mjs --except <your login> --title "NNN"` as a background task, for every
issue you opened or claimed and every pull request you opened or took over. It ends within seconds
of anyone else's comment, review, new commit or state change on them (the lead's, another
contributor's, a user's or a bot's), which wakes your session; start it again after each wake.
- **Not only the lead:** never narrow it to `--wake-on softzer0`; a question from someone else on
  your issue is yours to answer too.
- **An issue without a feature number** (a `[core] …` issue): use a distinctive part of its title
  and of its pull request's, or one watcher for each.
- **An agent posting as `softzer0`** (the lead, a stand-in, any other session on that account):
  `--except softzer0` would miss the others' activity, so use `--except opscrew-none-placeholder`,
  which wakes on everyone, and skip the events that carry your own signature.
- Use the number alone (`--title "044"`, not `"[044]"`): it matches both your `[044] …` issue and
  your pull request, whose title should name it too, as the scope of any type (`feat(044): …`,
  `fix(044): …`, `docs(044): …`). With the brackets, a review on your pull request never wakes you.
- Wakes are instant through `gh webhook forward` (needs the `admin:repo_hook` scope and admin
  rights on the repository); without it the watcher checks every 5 minutes. Its header comment says
  the rest.
- **Every event must reach you** (Mihailo, 2026-12-09).
  - **What to watch:** activity, not only state: issues and their comments, pull requests and
    their new commits, reviews and review requests.
  - **Read each wake:** read the event line itself and act on it; never assume what woke you. A
    watcher whose events only go to a log file reaches nobody: watch that file too, or don't use
    one.
  - **The gap between runs:** the watcher records only what happens while it runs. When you
    start it again, first look at the activity since its last start.
- **After every pause** (a usage-limit reset, a restart): check that your watcher is running, read
  everything since the pause, and act on each unhandled event before new work. A running watcher
  is no proof its events were handled.
- **CI and deploy runs are the lead's alone** to watch, since only the lead starts them.

**Labels:** each issue and pull request gets its feature's label (`feature/NNN`; ask in the issue
if it doesn't exist) or `core`, plus a type (`enhancement`, `bug`, `question`, `documentation`),
and `needs-founder` when it waits on the founder (money, accounts, a product or release decision).
`security` marks a security finding.

**Issues are public.** Never put a secret, a token, an account id, a server's address or anyone's
private details in one.

### What needs the founder

Post your recommendation on the feature's issue (outside a feature, open one), and work on other
tasks meanwhile, before:
- **anything that costs money:** a cloud or registrar account, a server, a domain. Tests run
  against fakes; a live test's steps go in the pull request for the founder to run.
- **anything outward-facing:** a name users see, a listing, a public post;
- **any change to approvals** or the safety model;
- **a change to the roadmap's order** or a feature's scope.

### When something isn't covered here

1. Look it up: the constitution, then this file, then how the code already does the same thing.
   Prefer the smallest change that meets the spec.
2. Technical choices are yours: decide, write the choice and reason in `plan.md` or `research.md`,
   and go on.
3. Product choices are the founder's (see above). Anything about the core's code or a shared file
   goes to the lead on the feature's issue.
4. When blocked, write down what blocks you and why, in an issue or the pull request, and go on
   with what isn't blocked.

## Reviewer sessions

- **One temporary session per pull request** (founder, 2026-12-15). Start the reviewer
  separately from the implementer. Keep its ID and reviewed commit locally by repository
  and PR number. Resume it for retries and re-reviews (`claude --resume <id>` or equivalent)
  on any plan or API. Send the changes, replies and checks since the last review. For
  stateless APIs, retain the conversation privately and reuse its prefix for caching.
- **On merge or closure**, have the runner remove that session and its local state
  automatically. The lead checks for missed closures at startup and handles cleanup if the
  runner cannot. Leave shared history and worktrees alone. Start fresh on reopening.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
