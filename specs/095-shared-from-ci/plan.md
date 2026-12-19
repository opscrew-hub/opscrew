# Implementation Plan: A second app on a shared server, set up from CI (095)

**Branch:** `claude/095-shared-from-ci` · **Spec:** [spec.md](spec.md) · **Research:**
[research.md](research.md) · **Issue:** #438 · **Target:** 0.2.18

## Summary

A second app joins a server OpsCrew created for a first app without the first app's folder or
OpsCrew home: the first app exports a facts file, the second app's interview takes it, the second
app writes a join request with its own public key, and the first app applies a one-step host plan
(purpose `join`) that adds that key line, approved by its hash. From then on the second app runs
design, adapt and provision as today with its own key. Every step runs the same from a terminal or
from GitHub Actions (041). The folder route stays byte for byte as it is.

## Technical Context

- **Language:** TypeScript (strict ESM), Node 22, as the rest of the monorepo.
- **Packages touched:** `@opscrew/agents` (`src/shares`, the interview's server answer, the design
  and provision readers of the first app), `@opscrew/connector-ssh-host` (the `join` plan),
  `@opscrew/cli` (three commands and the report fields), `@opscrew/contracts` and `@opscrew/core`
  (two additive report fields), `docs/guide`.
- **New dependencies:** none. Sealing uses 041's `sealSecret`.
- **Testing:** Vitest with the fakes the shares tests already use (`provision/__fixtures__/
  second-app.ts`, the fake host adapter, the fake remote). No network, no real server.
- **Constraints:** the address never reaches a committed file, a pull request or a plain report;
  no secret in the facts, the request or any report; the first app's key read only in its own
  project.

## Constitution Check

| Principle | How 095 meets it |
|---|---|
| I. Safety gate | The only change, the join, is a host plan with policy findings and an approval bound to its SHA-256 hash; in CI the hash comes from a person's dispatch input (041). No standing approval. |
| II. The user owns everything | Both repositories, the server and the secrets stay the user's; the dashboard only carries files. |
| III. Dual IaC | Not touched: host plans only. |
| IV. Secrets never leak | The facts and the request hold no secret (tested against every fixture secret); in CI the facts travel sealed to the second repository's key (R2); the first app's key never leaves its project. |
| V. Deterministic first | No model call is added. |
| VI. Contracts first | `RunReport` gains `joinRequest?` and a `repository` secret place, both optional, `schemaVersion` stays 1. |
| VII. Test first | Each task starts with its failing tests; SC-1..5 are tests. |
| VIII. Typed adapters | The join goes through `@opscrew/connector-ssh-host`'s plan and apply. |
| IX. Plain language | Every refusal says what to do next and ends "Nothing was changed." |
| X. Simplicity | Reuses `secondAppKeyStep`, the joined login branch and 041's two runs; no new login path, no placeholder records (R6). |

No violation; nothing to justify.

## Decisions

### D1. The order (R1)

1. First app: `opscrew shares export` → the facts.
2. Second app: `opscrew interview`, answering `server.shares` with the facts file (or
   `$OPSCREW_SHARED_SERVER` in CI) → `own.shares.facts`, `own.joined`, the pinned host key.
3. Second app: `opscrew shares request` → its deploy key (made if missing) and the join request.
4. First app: `opscrew shares join --request …` → the `join` host plan, applied with its hash.
5. Second app: `opscrew design`, `adapt`, `provision`, as today, with its own key.
6. First app: `opscrew design` and `provision` take the second app's record (094's
   `target.sharedPorts`), as today.

Step 2 before step 4 means the second app's design and provision never see the first app's key: the
joined branch of `secondAppLogin` is the only one they take with a facts reference.

### D2. The reference (agents, `shared/server-record.ts`)

`OwnSharesSchema` becomes a union: today's `{ root, app?, environment }` (unchanged, parsed first)
or `{ facts: SharedServerFactsSchema }`. A facts reference requires `joined: true`. `readShares`,
`firstAppPaths` and every caller keep the folder branch as is; a helper `firstAppView(deps, ref)`
returns `FirstAppView` (`plan`, `address`, `login`, `hostKey`) from the folder (`firstApp`) or from
the facts. Design (`own-server-design.ts`) and provision (`provision/own.ts`) read through it.
Commands that need the folder (retarget beside, the Cloudflare move, `env add` on the shared
server) refuse a facts reference before any change (R3).

### D3. The facts (agents, `shares/facts.ts`)

**The schema's module (lead, 2026-12-19, during T9504):** `SharedServerFactsSchema` and its type
live in `shares/facts-schema.ts`, which imports only zod and `@opscrew/plan-schema`; `facts.ts`
re-exports them. `facts.ts` imports `first-app.ts`, which imports `shared/server-record.ts`, so
the server record reading the schema from `facts.ts` would be an import cycle.

`exportFacts(deps)` runs `firstApp` on the project itself (every refusal of today's checks) and
builds the facts (data-model.md). Output: a file (`--out`, refused inside the repository folder),
or in CI a sealed `secrets[]` entry for the second repository (R2), with `--out` refused in CI so
the address never reaches the runner's workspace by itself. `readFacts(text)` validates with zod,
the plan with `DeployPlanSchema`, and refuses the facts of a second app, a preview environment or
a non-cloud target again.

### D4. The interview (agents, `interview/own-server.ts`, `interview/run.ts`)

**Rerunning the interview (lead, 2026-12-19, from T9505's report):** with a facts reference
recorded and no `server.*` answer given, the interview does not reuse it: an answers file falls
through to a server of the user's own, and a terminal asks `server.shares` again with no default.
Kept: the facts can be stale (the first app's server rebuilt), CI always passes
`server.shares: $OPSCREW_SHARED_SERVER`, and asking again costs a terminal user one answer.

The `server.shares` answer is a folder (today), a file (the facts) or the literal
`$OPSCREW_SHARED_SERVER` (the facts from that environment variable). A facts file inside the
repository folder is refused, saying to move it out and never commit it. With the facts it skips
`server.shares-app` and `server.shares-env` (the facts name them), records `own` (R4) and says it
saved the server's address on this computer only.

### D5. The join request (agents, `shares/request.ts`)

`joinRequest(deps)` needs a facts or folder reference (a folder-route app may use it too), runs
`ensureDeployKey` and returns `{ schemaVersion: 1, app, environment, repository, publicKey,
first: { app, environment } }`. `repository` is the app's `owner/repo` read as its host record's
repository is today (the `origin` remote, `repositoryUrl`), so the join shows the repository the
second app's record will name. The CLI writes it to `--out` or prints it, and puts it in `report.json` (`joinRequest`).

### D6. The join plan (connector-ssh-host, `join.ts`; agents, `shares/join.ts`)

`planJoin(facts, request, first)` returns a `HostPlan` with `purpose: "join"` and one `deploy-key`
step from `secondAppKeyStep` (R5): the line `ssh-ed25519 <key> opscrew-join <app>`, `drop` the
request's key and the key of the app's record if there is one, the other lines pinned. Blocked
findings: the name is the first app's or another repository's app; the request names another first
app or environment; the key is not `ssh-ed25519`. The apply runs the existing second-app key script
as the deploy login. `HostPlanSchema.purpose` gains `"join"`.

The agents' `joinPhase` logs in with the first app's own login (its own project, its own key: the
first app is never a second app here), inspects as a second app does (deploy, root through Docker
in `SECOND_APP_ROOT_IMAGE`), plans, shows the summary with D7's words, and applies after
`approvals.request` with the plan's hash. Audit as every host apply.

### D7. The CLI (`packages/cli`)

`opscrew shares export|request|join`, each with `--app`/`--env` as every command, and the report
(041) for each: `status`, `summary`, `nextSteps` (FR-9511). `join` takes `--plan-only` and
`--approve` as `provision` does. None is in `ACTIONS_EXCLUDED_OPS`. The MCP server gets no tool: the
three are terminal and CI commands, as retarget is.

### D8. CI

`opscrew-cloud.yml` is the dashboard's workflow (041's contract), not a core template. Its side is
the dashboard's (spec: Out): dispatching the runs, writing the sealed secret into the second
repository, passing `secrets.OPSCREW_SHARED_SERVER` to the second app's interview run as an
environment variable of the same name, and carrying the request. The core's contract for it is
[contracts/commands.md](contracts/commands.md); the lead posts it on #438 for the dashboard's lead.

### D9. Byte identity (FR-9510, SC-5)

Every existing shares, interview, design, provision, destroy and report test passes unchanged; no
snapshot changes outside new files.

## Security model

- **Who can add a key:** only a person who can dispatch the first repository's workflow and types
  the hash a plan run showed, after seeing the second app's repository and key fingerprint.
- **A tampered request** changes the plan and so the hash; an apply with the old hash changes
  nothing.
- **A stale or swapped server:** the second app pins the facts' host key and refuses another.
- **What the second key can do:** run Docker as deploy, so reach every app's data on the server
  (D7 of ADR 0035): said in the join plan's summary, as the terminal route says it today.
- **What leaks where:** the address only sealed (CI) or in a local file outside the repositories
  (terminal); the second repository's name in the first repository's run page (R7, accepted).

## Shared files

- `packages/contracts` (`run-report.ts`): `joinRequest?` and the `repository` secret place. The
  lead's own change, additive; it lands as wave 1's own pull request first (AGENTS.md: a wave that
  changes contracts gets its own pull request).
- No change to `plan-schema`, the providers registry or the agents' provider wiring.

## Order

Wave 1 (contracts, own pull request) → wave 2 (agents and connector, in parallel by package) →
wave 3 (CLI and the two-folder end-to-end test) → wave 4 (docs). Details in
`tasks.md`.

## Not settled here

Nothing for the founder: the approval model is the one the founder approved on #438 (2026-12-18),
and 095 ships in 0.2.18 with the rest.
