# Tasks: 095 A second app on a shared server, set up from CI

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>" its section n), [data-model.md](data-model.md),
[contracts/commands.md](contracts/commands.md), [quickstart.md](quickstart.md). **Issue:** #438.

**Numbering:** T9501-T9599. `[P]` marks a task that can run beside the others of its wave. `[USn]`
is the spec's user story n.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches GitHub, a server, a cloud or a model. Host plans are planned against
  synthetic host facts and applied to the fake host, as the shares and ssh-host tests do today
  (`packages/agents/src/provision/__fixtures__/second-app.ts`).
- **No secret-shaped literal.** Every secret in a fixture is a `{{FAKE:<kind>}}` marker copied with
  `materializeFixture()`, or a `fakeSecret(kind)` value. Every test that renders the facts, a
  request, a report, a summary or an error checks that none of the fixture's secrets appears there
  (FR-9502, SC-2).
- **No address in a committed file.** Fixture addresses are documentation ranges (`192.0.2.0/24`,
  `2001:db8::/32`), and no test writes the facts or a request inside a fixture repository folder.
- **Shared files.** Only T9501 edits `packages/contracts`. No task edits `packages/plan-schema` or
  `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D9, FR-9510, SC-5).** The folder route is untouched: every existing test of
  `src/shares`, the interview, design, provision, destroy, retarget, the Cloudflare move and the
  report passes unchanged, and no existing snapshot changes.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- FR-9501 (export): T9502, T9508. FR-9502 (no secret, never committed): T9501, T9502, T9505, T9506,
  T9509.
- FR-9503 (the second app reads the facts): T9504, T9505. FR-9504 (join request): T9506.
- FR-9505 (join plan): T9503, T9507. FR-9506 (person-typed approval): T9507, T9508, T9509.
- FR-9507 (pinned host key): T9504. FR-9508 (own key only): T9504, T9509.
- FR-9509 (ports afterwards): T9509. FR-9510 (terminal route unchanged): every task, T9509.
- FR-9511 (reports): T9501, T9508. FR-9512 (plain English): every task.
- SC-1 to SC-4: T9509. SC-5: every task.

## Fixtures

- **The first app** is the existing second-app fixture's first app
  (`provision/__fixtures__/second-app.ts`): a provisioned app on a created server, its address, its
  deploy key and its pinned host key in its own OpsCrew home.
- **The second project** is a fresh project folder with its **own** OpsCrew home (another
  `OPSCREW_HOME`), never the first's. T9509 adds a file-system fake that throws on any read of the
  first app's deploy key path from the second project's dependencies.

## Wave 1: the report (its own pull request: shared contracts)

- [x] T9501 (lead, shared: contracts) `joinRequest` and the `repository` secret place in `packages/contracts/src/run-report.ts` and `packages/core/src/report.ts`
  - **Owns:** `packages/contracts/src/run-report.ts`, `packages/core/src/report.ts`,
    `packages/core/src/report.test.ts`, the generated report schema if one exists, and
    `packages/connectors/github/src/sealed-sink.ts` with its test (the sink's `repository` target).
  - **Reads:** data-model.md "Report fields"; 041's `contracts/report-schema.md`.
  - **Accept:**
    - `RunReportSecretPlace` gains `{ kind: "repository"; repository: string }`; the schema takes
      `repository` only as `owner/repo` (`^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$`) and refuses
      anything else;
    - `RunReport` gains optional `joinRequest` with exactly data-model.md's fields
      (`schemaVersion: 1`, `kind: "opscrew-join-request"`, `app`, `environment`, `repository`,
      `publicKey` matching `^ssh-ed25519 [A-Za-z0-9+/]+={0,3}$`, `first: { app?, environment,
      name }`), strict;
    - `schemaVersion` stays `1`; every existing report test passes unchanged;
    - the redaction pass covers `joinRequest`'s names like the other plain fields, and leaves its
      public key whole, as it leaves the sealed boxes;
    - the sealed-secret sink seals a `repository` place only with that repository's key, passed
      as its `repository` target, and refuses a missing or another repository's key.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/contracts --filter=@opscrew/core`, then `pnpm --filter @opscrew/core exec vitest run --maxWorkers=2 src/report`.
  - **Effort:** medium.

## Wave 2: the pieces

- [x] T9502 [P] [US1] The server facts in `packages/agents/src/shares/facts.ts`
  - **Owns:** `packages/agents/src/shares/facts.ts`, `facts.test.ts`.
  - **Reads:** D3; research R2, R3; data-model.md "Server facts"; `shares/first-app.ts`.
  - **Accept:**
    - `SharedServerFactsSchema` (strict) as data-model.md: `schemaVersion: 1`, `kind:
      "opscrew-shared-server"`, `app?`, `environment`, `plan` (`DeployPlanSchema`), `address`,
      `login: { host, port }`, `hostKey: { type, key }`;
    - `exportFacts(deps)` builds the facts from `firstApp(deps, { root: deps.paths.root, app,
      environment })`, so each of today's refusals (a second app, not a created server, a preview
      environment, previews on the server, public SSH closed, a private network, a move in
      progress, not provisioned, no address, key or pin on this computer) refuses the
      export too, one test each, each ending "Nothing was changed.". A native LinuxGSM game
      exports since 094 (#518); a second app with web is refused there;
    - `writeFactsFile(paths, file, facts)` refuses a path inside the repository folder (tested with
      a relative and an absolute path, and through `..`); writes mode 0600;
    - `sealFacts(facts, { repository, keyId, key })` returns a `secrets[]` entry named
      `OPSCREW_SHARED_SERVER` with place `{ kind: "repository", repository }`, using 041's
      `sealSecret`; its `encryptedValue` contains neither the address nor the plan's text;
    - `readFacts(text, source)` validates, recomputes the fingerprint from `hostKey.key`, and
      refuses: bad JSON, another `kind`, `schemaVersion` 2 ("update OpsCrew in both
      repositories"), an unparsable plan, a plan that is itself a second app, not a cloud target,
      or a preview environment;
    - no fixture secret appears in the facts' text.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares/facts`.
  - **Effort:** high.

- [x] T9503 [P] [US1] The `join` host plan in `packages/connectors/ssh-host/src/join.ts`
  - **Owns:** `packages/connectors/ssh-host/src/join.ts`, `join.test.ts`; in `types.ts` the
    `purpose` enum's `"join"`; in `plan.ts` only exporting `secondAppKeyStep` to `join.ts` (no
    behaviour change); the apply's dispatch for `purpose: "join"` in `apply.ts`; the export in
    `src/index.ts`.
  - **Reads:** D6; research R5, R6; `plan.ts` `secondAppKeyStep`, `secondAppPlan`, the second-app
    key script in `steps.ts`.
  - **Accept:**
    - `planJoin(facts, { app, repository, publicKey, first }, firstApp)` returns a host plan with
      `purpose: "join"` and exactly one step, `deploy-key`, `runAs: "login"`, whose `keys` is
      `ssh-ed25519 <key> opscrew-join <app>`;
    - `drop` holds the request's key and, when a record of `app` with the same repository exists,
      that record's `deployKey`: the old line goes (the same app joined again with another key);
    - the same key already there plans `in-place`;
    - **blocked findings, one test each, nothing applied:** `app` is the first app's name; a record
      of `app` names another repository; `first` names another app or environment than
      `firstApp`; the key is not `ssh-ed25519`; a line with options (`command="…" ssh-ed25519 …`)
      is refused by `PublicKeyLineSchema`;
    - the step's reason names the app, its repository and the key's SHA-256 fingerprint, and says:
      "This key can run Docker on the server, so it can reach the data of every app there, this
      app's included.";
    - applied to the fake host: the deploy user's `authorized_keys` gains that one line, every other
      line stays in its order; a changed other line makes the apply change nothing;
    - the plan's hash changes when any request field changes;
    - every existing ssh-host test passes unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2 src/join src/plan`.
  - **Effort:** high.

- [x] T9504 [US1] The facts reference and the second app's login in `packages/agents/src/shared/server-record.ts` and `packages/agents/src/shares/`
  - **Owns:** in `packages/agents/src`: `shared/server-record.ts` (`OwnSharesSchema`'s union),
    `shares/reference.ts`, `shares/first-app.ts` (`FirstAppView`, `firstAppView`),
    `shares/login.ts` (the facts' words), `shared/own-server-design.ts` and `provision/own.ts`
    (reading through `firstAppView` only), and the folder-only refusals in `retarget/beside.ts`,
    `cloudflare-move/session.ts` and `environments/add.ts`; their tests.
  - **Reads:** D2; research R3, R4; data-model.md "Facts reference".
  - **Depends:** T9502.
  - **Accept:**
    - `own.shares` parses today's folder reference to the same value, or `{ facts }`; a facts
      reference without `joined: true`, or with a user other than `deploy`, is refused;
    - `firstAppView(deps, ref)` returns `{ plan, address, login, hostKey }` from the folder
      (exactly `firstApp`'s values) or from the facts, reading nothing of any other folder or
      OpsCrew home with the facts (a fake file system proves it);
    - design and provision of a facts-joined second app run on the fake server with its own key;
    - a server presenting another host key stops, changing nothing, saying to export the facts
      again from the first app's project;
    - a login refused for the key stops with "the first app's project hasn't joined this app: run
      `opscrew shares join` there with this app's request (`opscrew shares request`)", ending
      "Nothing was changed.";
    - `retarget` beside, the Cloudflare move and `env add` on the shared server refuse a facts
      reference before any change, saying they need the first app's folder on this computer;
    - every existing test of these files passes unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares src/shared src/provision/own src/design src/retarget src/cloudflare-move src/environments`.
  - **Effort:** xhigh.

- [x] T9505 [US1] [US2] The interview takes the facts in `packages/agents/src/interview/own-server.ts` and `run.ts`
  - **Owns:** `packages/agents/src/interview/own-server.ts`, `interview/run.ts` (the shares branch
    only), and (lead, 2026-12-19, from T9504's report) `answersToSharedServer`'s callers:
    `retarget/answers.ts`, `retarget/types.ts` (`sharedServer`) and `environments/add.ts`
    (`shared.ref` and its `firstApp` call); their tests.
  - **Reads:** D4; contracts/commands.md "`opscrew interview`".
  - **Depends:** T9502, T9504.
  - **Accept:**
    - a `server.shares` answer that is a folder behaves byte for byte as before (existing tests);
    - a file answer reads the facts with `readFacts`; a file inside the repository folder is
      refused, saying to move it out and never commit it;
    - `$OPSCREW_SHARED_SERVER` reads the facts from that variable of the injected `env`; unset or
      empty refuses, naming the variable;
    - with the facts, `server.shares-app` and `server.shares-env` are not asked; `own` is recorded
      per data-model.md and the facts' host key pinned in `known_hosts`; the message says the
      server's address is saved on this computer only;
    - the interview's output and `requirements.yaml` hold no address and no fixture secret;
    - `answersToSharedServer` returns the folder or the facts reference (`OwnShares`). T9504 made
      a facts `previous` count as no folder named before; with the facts the answer is the facts
      reference. A retarget beside, or `env add` on the shared server, given a facts answer
      refuses before any change with T9504's `firstAppFolderNeeded`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/interview src/retarget src/environments`.
  - **Effort:** high.

- [x] T9506 [US1] The join request in `packages/agents/src/shares/request.ts`
  - **Owns:** `packages/agents/src/shares/request.ts`, `request.test.ts`.
  - **Reads:** D5; data-model.md "Join request".
  - **Depends:** T9504 (and T9501's type, through `@opscrew/contracts`).
  - **Accept:**
    - `joinRequest(deps)` refuses an app with no `own.shares`;
    - it runs `ensureDeployKey` (a second call returns the same key) and returns data-model.md's
      request: `publicKey` is type and key only, `repository` the `origin` remote's `owner/repo`
      as the host record reads it, `first` from the reference (facts or folder);
    - `writeRequestFile` writes mode 0600 and never inside the repository folder;
    - no fixture secret and no address appear in the request.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares/request`.
  - **Effort:** medium.

- [x] T9507 [US1] The join phase in `packages/agents/src/shares/join.ts`
  - **Owns:** `packages/agents/src/shares/join.ts`, `join.test.ts`, the export in
    `packages/agents/src/index.ts`; and (lead, 2026-12-19, from T9506's report) the `export`
    keyword on `RunReportJoinRequestSchema` in `packages/core/src/report.ts`, a new
    `packages/agents/src/shares/outside-repository.ts` with the "inside the repository folder"
    check `writeFactsFile` and `writeRequestFile` both carry today, and the calls to it in
    `shares/facts.ts`, `shares/request.ts` and (from T9505's report) `factsAnswer` in
    `interview/own-server.ts`.
  - **Reads:** D6; research R5; `provision/own.ts`'s second-app inspection and host apply.
  - **Depends:** T9503, T9506.
  - **Accept:**
    - `joinPhase(deps, request)` refuses in a project that is itself a second app, and every
      `firstApp` refusal, before any login;
    - it logs in with the first app's own login, inspects as a second app does (deploy, root
      through Docker in `SECOND_APP_ROOT_IMAGE`), calls `planJoin`, and asks `approvals.request`
      with the plan's hash; denied or another hash: the fake server is untouched;
    - approved: the line is added, the audit entry records the plan's hash, app and repository,
      and no fixture secret;
    - the summary shown before approval names the second app, its repository and its key's
      fingerprint, and D7's sentence;
    - `readJoinRequest(text, source)` reads a request (a file's text or `--request`'s JSON) with
      core's `RunReportJoinRequestSchema`, so the report and the phase check one shape: bad JSON,
      another `kind`, `schemaVersion` 2 and a key line with options each refuse, naming `source`,
      ending "Nothing was changed.";
    - `writeFactsFile`, `writeRequestFile` and the interview's `factsAnswer` refuse through the one
      shared check, with their own messages; their existing tests pass unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares/join`.
  - **Effort:** high.

- [x] T9512 [US3] Removing or moving an app that has the server's facts, in `packages/agents/src/destroy/own.ts` and `retarget/sides/own.ts`
  - **Owns:** `forgetJoined` and its callers in `packages/agents/src/destroy/own.ts` and
    `retarget/sides/own.ts`, their tests.
  - **Reads:** T9504's `own.shares` union and its rule that a facts reference is always `joined`.
  - **Depends:** T9504.
  - **Why (lead, 2026-12-19, from T9504's report):** `forgetJoined` strips `joined` and records
    the login again, so the app falls back to the first app's key. With the server's facts this
    computer never has that key, and the server record refuses a facts reference without
    `joined`, so the destroy or move would throw after its teardown.
  - **Accept:**
    - with a folder reference, `forgetJoined` behaves exactly as today (existing tests);
    - with a facts reference, the destroy removes the app's key and record as today, then drops
      the server record's connection to the shared server instead of keeping a facts reference
      without `joined`; nothing throws after the teardown; a later `opscrew interview` with fresh
      facts and a new join adds the app again;
    - the retarget away from the shared server does the same on its old side;
    - one test each, on the fake host, checking `.opscrew/server.json` after the run.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/destroy src/retarget`.
  - **Effort:** high.

## Wave 3: the commands and the whole flow

- [x] T9508 [US1] [US2] `opscrew shares export|request|join` in `packages/cli/src/commands/shares.ts`
  - **Owns:** `packages/cli/src/commands/shares.ts`, `shares.test.ts`, its registration in
    `packages/cli/src/program.ts`, and the report wiring in `packages/cli/src/report.ts` for
    `joinRequest` and the sealed facts; and (lead, 2026-12-19, from T9507's report) the exports
    of `exportFacts`, `writeFactsFile`, `sealFacts`, `joinRequest` and `writeRequestFile` in
    `packages/agents/src/index.ts`. `joinPhase` already takes `planOnly` (T9507) for
    `--plan-only`.
  - **Reads:** D7; contracts/commands.md; 041's `--plan-only` and `--approve` in
    `commands/rotate.ts` and `provision`.
  - **Depends:** T9501, T9502, T9506, T9507.
  - **Accept:**
    - each flag rule of contracts/commands.md's tables, one test each: `export --out` refused in CI
      and `--seal-*` refused in a terminal, each required where the table says;
    - `export` in CI: the report's `secrets[]` holds the one sealed entry with the `repository`
      place, and its plain fields hold no address;
    - `request`: prints or writes the request, and the report holds `joinRequest`;
    - `join --request` takes a file or a JSON value starting with `{`; `--plan-only` gives
      `status: "needs-approval"` with one host plan and its hash; `--approve <that hash>` applies;
      another hash applies nothing and fails;
    - each report's `nextSteps` as contracts/commands.md says;
    - none of the three is in `ACTIONS_EXCLUDED_OPS`; `--help` lists them;
    - (lead, 2026-12-19, from T9505's report) the CLI's `interview` help and the MCP interview
      tool's `server.shares` description name the facts file and `$OPSCREW_SHARED_SERVER` beside
      the folder, as the interview's own question does; T9508 owns those two texts too.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/cli`, then `pnpm --filter @opscrew/cli exec vitest run --maxWorkers=2 src/commands/shares src/report`.
  - **Effort:** high.

- [x] T9509 [US1] [US2] [US3] The two-folder flow in `packages/agents/src/shares/from-ci.test.ts`
  - **Owns:** `packages/agents/src/shares/from-ci.test.ts` and any fixture it adds under
    `packages/agents/src/shares/__fixtures__/`.
  - **Reads:** quickstart.md "Automated"; plan.md D1.
  - **Depends:** T9502 to T9507.
  - **Accept:**
    - plan.md D1's six steps run in two project folders with separate OpsCrew homes, against one
      fake server; both apps end recorded, and the first app's next design lists the second
      game's ports in `target.sharedPorts` (SC-1, FR-9509);
    - the facts, the request, every summary and every audit entry hold no fixture secret (SC-2);
    - the file-system fake that throws on the first app's key path outside the first project
      never throws (SC-3);
    - an apply with another hash, and one after the request changed, leave the fake server
      untouched (SC-4);
    - the second app's destroy removes its key line, folders and record with its own key, and the
      first app's next design drops its ports (User Story 3);
    - the same flow with the folder reference instead of the facts produces the same server state
      as today's route (FR-9510).
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares/from-ci`.
  - **Effort:** xhigh.

## Wave 4: the guide and the gate

- [x] T9510 [P] The guide in `docs/guide/shared-server.md` and `docs/guide/actions-runs.md`
  - **Owns:** `docs/guide/shared-server.md` (a section, "From GitHub Actions or without the first
    app's folder"), `docs/guide/actions-runs.md` (a pointer to it).
  - **Reads:** spec; plan.md D1, "Security model"; contracts/commands.md.
  - **Depends:** T9508.
  - **Accept:**
    - the section gives D1's steps with the terminal commands, and says which steps the dashboard
      runs in CI;
    - it says plainly that the facts hold the server's address and must never be committed, that a
      person approves the join by its hash, and what the second app's key can reach (D7);
    - it names what still needs the first app's folder (R3).
  - **Verify:** read it; Markdown isn't linted.
  - **Effort:** medium.

- [ ] T9511 (lead) The gate, the dashboard's contract and the live check
  - **Accept:**
    - the full check is green on the feature's branch with the current `main`;
    - the lead posts contracts/commands.md's "What the dashboard does" on #438 for the dashboard's
      lead;
    - the lead edits `AGENTS.md`'s `src/shares` line (the facts, the request and the join) in the
      feature's pull request;
    - the founder runs quickstart.md's live check, and the pull request records the result;
    - every review finding is fixed before the merge; 0.2.18's changelog names the feature.
    - after 094's T9402 (`target.sharedPorts`) is on `main` and merged into the feature's branch,
      the two `it.todo` cases T9509 left in `from-ci.test.ts` run as tests: the first app's next
      design lists the second game's ports, and drops them after the second app's destroy
      (lead, 2026-12-19: T9509's report, 094 wasn't merged yet).
  - **Depends:** every other task; 094's T9402.

## Order and parallel work

- **Wave 1** (T9501) merges first, in its own pull request.
- **Wave 2:** T9502 and T9503 in parallel (different packages); then T9504; then T9505 and T9506 in
  parallel (different files); then T9507; T9512 any time after T9504.
- **Wave 3:** T9508, then T9509 (it can start beside T9508: it calls the agents directly).
- **Wave 4:** T9510 beside T9509; T9511 last.
- **MVP:** User Story 1 is the feature: T9501 to T9509. User Story 2 comes with the same tasks
  (T9505, T9508); User Story 3 needs T9512 (lead, 2026-12-19) and is tested in T9509.
