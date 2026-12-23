# Tasks: 094 Several native LinuxGSM game servers on one machine

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n, "Q<n>" its
open question n, "F<n>" what needs the founder), [research.md](research.md) ("R<n>" its section
n). **Issue:** opened by the lead from this spec.

**Numbering:** T9401-T9499. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a server, a game or a model. Host plans are planned
  against synthetic host facts and applied to the fake host, as the ssh-host tests do today. The
  ports helper is rendered into a temp folder and run under Node on synthetic files.
- **No secret-shaped literal.** Every secret in a fixture is a `{{FAKE:<kind>}}` marker copied with
  `materializeFixture()`, or a `fakeSecret(kind)` value. Every test that renders a finding, a step,
  a summary or an error checks that none of them appears there.
- **Shared files.** Only T9402 edits `packages/plan-schema`. No task edits `packages/contracts` or
  `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D9).** A plan without `ports`, `diskGb` and `sharedPorts` renders byte for byte
  as before: steps, scripts, Terraform variables and every hash. The two exceptions are Q4's ufw on
  created servers and Q6's memory; the tasks that make them say so in their tests. A task that
  changes a rendered output bumps its revision in `TEMPLATE_REVISIONS`, and says so.
- **One game's names only.** Every step a task adds names only its own app's user, paths, units,
  helpers, sudoers file and ufw comment. A test with two apps checks it.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- **The plan:** FR-9401 to FR-9409: T9402. FR-9409 also T9407.
- **Ports in design:** FR-9410 to FR-9412: T9408. FR-9413: T9411.
- **The server:**
  - FR-9414 and FR-9415: T9404, T9405;
  - FR-9416 and FR-9417: T9405 (created servers), T9403 (own servers);
  - FR-9418 to FR-9424: T9403;
  - FR-9418 also T9412.
- **Firewalls in the first app's plan:** FR-9425: T9406. FR-9426: T9410. FR-9427 and FR-9428:
  T9412.
- **Capacity:** FR-9430 to FR-9434: T9409. Wiring: T9410, T9411, T9412.
- **Commands:** FR-9435: T9411. FR-9436 and FR-9437: T9412. FR-9438: T9411.
- **Isolation, SecOps, approval:** FR-9440 to FR-9442: T9403, T9405, T9413. FR-9443: T9407.
  FR-9444: T9401.
- **Guide and order:** FR-9450: T9414. FR-9451: T9401, T9415, and the order.
- **Success criteria:**
  - SC-9401: T9415 (F2);
  - SC-9402: every task, and T9415;
  - SC-9403: T9413;
  - SC-9404: T9409, T9411, T9412;
  - SC-9405: every task;
  - SC-9406: T9403, T9410.

## Fixtures

- **`packages/iac-templates/src/runtime/__fixtures__/linuxgsm-ports/`** (T9404 creates them):
  - `armarserver_config.json`: the shape of Game-Server-Configs' `armar/server.json` (research.md
    R3): `bindPort` and `publicPort` 2001, `a2s.port` 17777, `rcon.port` 19999. Fake secrets in
    `rcon.password`, `game.password` and `game.passwordAdmin`, 4-space indents;
  - `server.properties`: Minecraft's `server-port`, `query.port` and `rcon.port`, a fake
    `rcon.password`, `!` comments, no final newline.
- **`packages/connectors/ssh-host/src/__fixtures__/linuxgsm-ports/`** (T9405 creates them):
  - `vhserver.cfg`: an instance config with the owner's own lines and no managed block;
  - `vhserver-managed.cfg`: the same, with OpsCrew's block at the end;
  - `secrets-vhserver.cfg`: assigns `port=` and a fake password.
- **Host facts with two games** are built in test code from the existing fake-host helpers: two
  records, two `gamesrv-*` users, listeners on 2456/udp and 2457/udp, one on 19999/udp on the
  loopback address, and one Docker publication.

## Wave 1: the approval and the plan

- [x] T9401 (lead, needs the founder) Record the ADR 0043 and ADR 0035 amendments
  - **Accept:**
    - the founder confirms or changes plan.md F1's wording on 094's issue. The `needs-founder`
      label comes off;
    - the lead appends the ADR 0043 amendment, dated the day it lands, with the founder's
      confirmation;
    - the lead appends the ADR 0035 amendment (plan.md, "The ADR 0035 amendment");
    - `AGENTS.md`'s `src/shares` line names native games: the lead edits it in the feature's pull
      request;
    - Q1 to Q10 are decided, and plan.md's "Lead decisions" records each answer;
    - the lead reports the created-server ufw gap (Q4) on 094's issue as a finding, when opening
      it.
  - **Depends:** the founder's confirmation of F1. Nothing of this feature merges to `main` before
    it lands. Waves 2 to 4 may build meanwhile.

- [ ] T9402 (lead, shared: plan-schema) `ports`, `portOffset`, `diskGb` and `sharedPorts`
  - **Owns:** in `packages/plan-schema`:
    - `src/game-server.ts`: the ports schema, its targets, the checks of FR-9401 to FR-9405 and
      FR-9409;
    - `src/public-ports.ts`: `serverPublicPortsOf`;
    - `src/plan.ts`: the cloud target's `sharedPorts`, and `checkGameServer`'s shares rule;
    - `src/declared.ts`: the declared game's `ports` and `diskGb`;
    - `game-server.test.ts`, `public-ports` tests, `declared.test.ts`, the exports in `index.ts`,
      and `schemas/*.schema.json` (generated).
  - **Reads:** D2, D5, D6, Q5, Q9; spec FR-9401 to FR-9409; feature 089's pointer and format rules
    in `src/game-server.ts`.
  - **Depends:** built beside T9401. Merges only after T9401 lands, in its own pull request, and
    after 091's T9104 when that merges first (Q9).
  - **Accept:**
    - every existing fixture plan and declared app parses to the same value. The generated schemas
      change only by the new optional shapes (a test diff);
    - Valheim's and Arma Reforger's `ports` from plan.md D2 parse, with and without `portOffset`;
    - a native game with `target.shares` and `memoryMb`, `diskGb` and `ports` parses. Each missing
      field is refused, the message naming it;
    - `serverPublicPortsOf` returns the app's, the companions' and `sharedPorts`' ports, in that
      order;
    - **refused, one test each, each message naming the field and what to do:**
      - **an entry:**
        - a duplicate name;
        - two entries with the same port and protocol;
        - a `default + portOffset` under 1024 or over 65535;
        - no entry with targets;
        - `agent` without `agent.rcon`, or with a different port (only when 091's schema is in,
          Q9);
      - **a target:**
        - an `lgsm` variable not matching `^(?:[a-z][a-z0-9]{0,30})?port$` (Valheim's is `port` alone);
        - a file through `lgsm` or `config-lgsm`, naming a `secrets-*` file, or absolute;
        - a format whose extension doesn't fit;
        - a pointer 089 refuses, other than for its port-named rule;
        - two targets on the same variable, or on the same file and pointer;
      - **the plan:**
        - `portOffset` without `ports`, or outside 0 to 1000;
        - a public entry's moved port missing from `app.publicPorts`, or an extra native port
          there;
        - a non-public entry in `app.publicPorts`;
        - `agent.query.port` not a moved `udp` entry's port;
        - a `writableConfigs` field or key that a target writes;
        - `diskGb` outside 1 to 4096;
      - **`sharedPorts`:**
        - on an own target;
        - more than 128 entries;
        - a duplicate;
        - one of the plan's own ports, 22/tcp, 80/tcp, 443/tcp or 443/udp;
      - **a declared app:** `portOffset` or `sharedPorts`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/plan-schema`, then `pnpm --filter @opscrew/plan-schema exec vitest run --maxWorkers=2`.
  - **Effort:** high.

## Wave 2: the pieces

- [ ] T9403 [P] Records, claims and the first app's ports on the host
  - **Owns:** in `packages/connectors/ssh-host/src`:
    - `facts.ts`: the record's `web`;
    - `findings.ts`: `claimFindings`' no-domain rules, the new findings;
    - `plan.ts`: `secondAppConflicts`, `secondAppPlan`'s claim, `ufwStep`'s stale rule, the own
      teardown's ports;
    - `steps.ts` and `types.ts`: the first app's description's ports and `web`;
    - their tests.
  - **Reads:** D5, D7, Q7; spec FR-9417 (own servers) and FR-9418 to FR-9424; research.md R1, R4,
    R7.
  - **Depends:** T9402.
  - **Accept:**
    - a record written for an app with no web has `web: false`. A web app's record is unchanged
      byte for byte;
    - two native games without domains on one own server: no no-domain finding. A web app without
      a domain next to them still gets one;
    - an old native-game record without `web` gets a finding whose hint says to run that app's
      `opscrew provision` again;
    - a second app's claim with a port the first app's plan holds (public, or a LinuxGSM entry) is
      blocked, naming the first app and the port. The same against another second app's record;
    - a second app with web on a first app without web is blocked;
    - **access modes:** a public game next to a `web-filter` or `tunnel` app is blocked, both as a
      second app and on an own server, and the reverse (FR-9424);
    - **stale ufw rules on an own server:**
      - with another app present, a stale `opscrew-public-port` rule that no other active record
        lists is removed;
      - one another record lists stays;
      - with no other app, the plan is byte for byte as before;
    - **an own-server teardown** closes the app's own ports that no other active record lists, and
      keeps the rest (Q7);
    - **a second app's teardown** includes `linuxGsmTeardownStep` through the login's Docker root
      when the app is a native game (FR-9418);
    - every existing ssh-host snapshot and hash is unchanged for plans without the new fields.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9404 [P] The ports helper's renderer
  - **Owns:** in `packages/iac-templates`: `src/runtime/linuxgsm-ports.ts`, its test, the fixtures
    under `src/runtime/__fixtures__/linuxgsm-ports/`, the export in `src/index.ts`, and the
    helper's entry in `TEMPLATE_REVISIONS`.
  - **Reads:** D4; spec FR-9414 and FR-9415; `@opscrew/server-agent`'s `GAME_CONFIG_SCRIPT` (089
    T8907); `runtime/native-game-data.ts` for how a helper embeds a fragment.
  - **Depends:** 089's T8907 (the fragment) on `main`.
  - **Accept:**
    - `renderLinuxGsmPortsHelper()` returns the script and its SHA-256, the same bytes on every
      call;
    - **the script** reads `{ mode, targets }` from standard input, where `mode` is `check` or
      `write` and targets are `{ file, format, pointer, value }`. It refuses:
      - a path outside `serverfiles`, through `lgsm` or `config-lgsm`, naming `secrets-*`, or
        through a link;
      - a value that isn't an integer from 1024 to 65535;
    - **check mode** answers the targets that differ, by file and pointer, never a value read from
      the file;
    - **write mode:**
      - changes only the named values with 089's adapters and their atomic write;
      - Arma Reforger's fixture round-trips every other byte, its fake secrets included;
      - so does Minecraft's;
    - a missing file or field fails with the file and the pointer named;
    - no fake secret of a fixture appears in any output or error.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates`, then `pnpm --filter @opscrew/iac-templates exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [ ] T9405 The `linuxgsm` step: ports, ufw on created servers, removal
  - **Owns:** in `packages/connectors/ssh-host/src`: `linuxgsm.ts`, a new `linuxgsm-ports.ts`,
    their tests, and the fixtures under `__fixtures__/linuxgsm-ports/`.
  - **Reads:** D4, D5, D8, Q4, Q10; spec FR-9414 to FR-9417 and FR-9440; research.md R3, R4, R5.
  - **Depends:** T9402, T9404.
  - **Accept:**
    - **the parameters:** `LinuxGsmInstallParamsSchema` gains:
      - the managed variables and their values;
      - the file targets and the helper's SHA-256;
      - on a created server, the public ports and the ufw comment `opscrew-game-port <app>`.

      A plan without `ports` and with no public ports keeps its params and hash;
    - **the managed block:**
      - written as the game user (`runuser`), at the end of `<script>.cfg`, replacing an earlier
        block and keeping the owner's lines;
      - when the file is missing, the block is the whole file;
      - the fixture tests cover both;
    - **blocked steps:**
      - when `secrets-<script>.cfg` assigns a managed variable. The finding names the file and the
        variable, and the fixture's fake password appears nowhere;
      - when the helper's check mode reports a missing file or field;
    - **file targets** are written through the helper as the game user. The step installs `nodejs`
      only with file targets and no agent;
    - **inspection:** with every value in place, the step is in place. With one differing, the step
      stops the game, writes, starts it, and its title says the game restarts;
    - **ufw on a created server:**
      - each public port is allowed with the game's own comment;
      - a rule with its own comment the plan no longer lists is deleted;
      - a rule with another game's comment, or with `opscrew-public-port`, is never touched;
      - a first game's plan with public ports now opens them (Q4's fix, named in the test);
    - **removal** deletes the rules with its own comment, and nothing of a second game's (a
      two-game fake host).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host`, then `pnpm --filter @opscrew/connector-ssh-host exec vitest run --maxWorkers=2`.
  - **Effort:** xhigh.

- [ ] T9406 [P] The firewalls read `serverPublicPortsOf`
  - **Owns:** the `allPublicPortsOf` call sites for the cloud firewall in
    `packages/iac-templates/src/infra/index.ts` and `src/infra/own.ts`, and their tests;
    `packages/agents/src/secure/server-firewall.ts` and its test.
  - **Reads:** D5; spec FR-9425; research.md R4.
  - **Depends:** T9402.
  - **Accept:**
    - a cloud plan with `sharedPorts` renders `public_ports` with the app's ports, then the shared
      ones. So does the server's own firewall script;
    - every plan without `sharedPorts` renders byte for byte as before (the existing snapshots
      pass untouched).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/agents`, then `pnpm --filter @opscrew/iac-templates exec vitest run --maxWorkers=2`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/secure`.
  - **Effort:** medium.

- [ ] T9407 [P] SecOps rules
  - **Owns:** `packages/secops/src/policies/game-server.ts` and its test.
  - **Reads:** spec FR-9443, FR-9409; D2, Q5.
  - **Depends:** T9402.
  - **Accept:**
    - `game-server-linuxgsm-single-app` no longer refuses `target.shares`. Its id and message
      change to say what a shared native game needs;
    - an error refuses a native game with `target.shares` and no `memoryMb`, `diskGb` or `ports`,
      naming each missing field;
    - an error refuses a `writableConfigs` grant on a field or key a `ports` target writes;
    - the existing rules' results are unchanged for every existing fixture plan.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/secops`, then `pnpm --filter @opscrew/secops exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

- [ ] T9408 [P] The offset picker
  - **Owns:** `packages/agents/src/design/game-ports.ts` and its test.
  - **Reads:** D3; spec FR-9410 to FR-9412; `publicPortHostFindings` in ssh-host's `plan.ts` for
    what counts as taken.
  - **Depends:** T9402.
  - **Accept:**
    - `pickGamePortOffset(entries, taken, current?)` is pure;
    - **free defaults** give 0;
    - **2456/udp held** gives 10 for Valheim's two entries;
    - **a held loopback-only port** (a non-public entry) moves the offset too;
    - **an installed game** (`current` given) keeps its offset when its ports are free. When one is
      held, it returns a refusal naming the holder;
    - **nothing free up to 1000:** a refusal naming every holder;
    - **`takenPorts(facts, first, records, self)`** builds the set from host facts: SSH, the web
      ports, listeners on every address (this game's own excluded), records, the first app's
      ports, WireGuard, add-ons and Docker publications. Each is tested on synthetic facts.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/design/game-ports`.
  - **Effort:** medium.

- [ ] T9409 [P] Capacity
  - **Owns:** `packages/agents/src/design/game-capacity.ts` and its test;
    `packages/agents/src/shared/memory.ts` (`appMemoryLimits` for native games,
    `serverEdgeMemoryMb` with no web) and its test.
  - **Reads:** D6, Q5, Q6; spec FR-9430 to FR-9434; research.md R6; `design/servers.ts`,
    `design/sizing.ts`, `provision/server-fit.ts`.
  - **Depends:** T9402.
  - **Accept:**
    - a native game's memory is `linuxgsm.memoryMb`, plus 64 MB with its agent. Without
      `memoryMb`, it is counted as today (Q6's change named in the test);
    - apps that all have no web count no edge memory when they share a server;
    - **`gameServerFit(...)`:**
      - on synthetic facts, refuses on memory or on disk (`diskGb` plus 10 GB);
      - on a created server, the refusal names the cheapest offer of the given provider and
        location that holds every app, with memory, disk and monthly price, and says to change
        the size from the first app's folder;
      - on an own server, it names the memory and disk needed;
    - `diskGb` adds to `sizeFor`'s extra disk for a game alone on its server;
    - no other app's memory figure changes (the existing tests pass untouched).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/design src/shared`.
  - **Effort:** high.

## Wave 3: the commands

- [ ] T9410 Shares: native first and second apps, `sharedPorts`
  - **Owns:** in `packages/agents/src`: `shares/first-app.ts`, `shares/guard.ts`, a new
    `shares/ports.ts`, `shared/own-server-design.ts`, and their tests.
  - **Reads:** D5, D6, D7, Q3, Q8; spec FR-9426, FR-9431 to FR-9433; ADR 0035.
  - **Depends:** T9403, T9408, T9409.
  - **Accept:**
    - `sharingProblem` accepts a native first app. It refuses a second app with web on a first app
      without web;
    - `hostDescription` gives the first app's public and LinuxGSM ports and `web`;
    - **`sharedPortsOf(records, first)`:**
      - lists every active second app's recorded public ports, Docker apps' included (Q8);
      - is sorted, with no duplicates;
      - leaves out the first app's own ports;
    - **when the server can't be reached,** the first app's design keeps the previous
      `sharedPorts` and says so;
    - `requireSecondAppFits` uses T9409's fit, with the first app's and every record's memory;
    - the access-mode refusal holds for a native second app next to a proxied first app (SC-9406).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares src/shared`.
  - **Effort:** high.

- [ ] T9411 [P] Design: the shared native game
  - **Owns:** in `packages/agents/src`: `design/run.ts` (the shares refusals near lines 3085 and
    3242, the offset, the fit, the first app's `sharedPorts`, and the summary lines);
    `declared/apply.ts`; their tests.
  - **Reads:** D2, D3, D6, plan.md "Security model"; spec FR-9413, FR-9435, FR-9438.
  - **Depends:** T9408, T9409, T9410.
  - **Accept:**
    - design of a declared native game with `shares` writes `portOffset` and the moved
      `app.publicPorts`, `agent.query.port` and `agent.rcon.port` (when present);
    - **the summary** names:
      - the server's other apps;
      - the ports and the offset;
      - memory and disk;
      - the one-line reach across games;
    - an installed game keeps its offset. A taken port refuses, naming the holder;
    - a server too small refuses before `plan.yaml` is written, with T9409's message;
    - the first app's design writes `target.sharedPorts` from the records;
    - `gameServerBoundsDisclosure`'s output is unchanged (a snapshot);
    - a native game alone on its server designs exactly as before when its declared app has no
      `ports` or `diskGb`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/design src/declared`.
  - **Effort:** xhigh.

- [ ] T9412 [P] Provision, destroy, status and retarget
  - **Owns:** in `packages/agents/src`: `provision/linuxgsm.ts`, `provision/own.ts`,
    `provision/run.ts` (the `sharedPorts` look), `provision/server-fit.ts`, `destroy/own.ts`,
    `status/other-apps.ts`, `retarget/beside.ts`, and their tests.
  - **Reads:** D5, D6, D8; spec FR-9418, FR-9427, FR-9428, FR-9431, FR-9436, FR-9437.
  - **Depends:** T9405, T9406, T9410.
  - **Accept:**
    - `applyOwnLinuxGsm` installs a second app's native game through its login's Docker root, as
      `applyCloudLinuxGsm` does;
    - the second app's provision ends with the first app's next step, naming the ports. Its
      `status` says the ports aren't open in the cloud firewall until the first app's plan lists
      them;
    - **the first app's provision** refuses before any infrastructure change when an active
      record's port is missing from `sharedPorts`, naming the app, the ports and the command.
      When the server can't be reached, it refuses or warns as FR-9427 says (amended 2026-12-23);
    - `requireServerFit` counts a native game's memory (T9409) and refuses on disk;
    - the second app's `opscrew destroy` removes its native game and its own ufw rules, and nothing
      of the first app's (fake host);
    - `opscrew retarget` beside another app refuses a native game, saying to provision it as a
      second app;
    - existing provision, destroy and retarget tests pass untouched.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/provision src/destroy src/status src/retarget`.
  - **Effort:** xhigh.

## Wave 4: proof, guide and gate

- [ ] T9413 Two games on one server, end to end on the fake host
  - **Owns:** `packages/agents/src/shares/native-games.test.ts` (new).
  - **Reads:** spec User Stories 1, 2 and 5; SC-9403.
  - **Depends:** T9411, T9412.
  - **Accept:**
    - **a created server:** a Valheim first app, then a second Valheim world, design and provision
      each. The second gets offset 10 and ports 2466 and 2467. The first app's design then lists
      them in `sharedPorts`;
    - **an own server:** two native games, neither with a domain;
    - **isolation:** each step of each game names only its own user, home, units, helpers,
      sudoers file, bounds, credentials, backups, marker and ufw comment;
    - **removal:** destroying the second leaves every file, unit, sudoers file, ufw rule and record
      of the first. The reverse holds on the own server;
    - **refusals:** a game next to an app behind the proxy, and a server too small;
    - no fake secret appears in a plan, finding, summary or audit entry.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents`, then `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/shares/native-games`.
  - **Effort:** high.

- [ ] T9414 [P] The guide
  - **Owns:** `docs/guide/game-server-agent.md` (a section, "Several games on one server"),
    `docs/guide/shared-server.md`, `docs/guide/several-apps.md`, `docs/guide/public-ports.md`.
  - **Reads:** spec; plan.md D2 to D7 and "Security model".
  - **Depends:** T9411, T9412.
  - **Accept:**
    - the section shows plan.md D2's two examples, the offset, the fit, and the order of steps
      for a second game, the first app's step included;
    - it says plainly that every game's agent runs as the same deploy login, and what that reaches;
    - the other pages link to it and say what changed: native games can share, records'
      `web: false`, `sharedPorts`;
    - `pnpm lint` passes.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [ ] T9415 (lead) The gate and the founder's live check
  - **Accept:**
    - `pnpm check` is green on the feature's branch, rebased on `main`;
    - the pull request lists the two byte-identity exceptions (Q4, Q6). The lead names them in
      0.2.18's changelog section;
    - the founder runs F2's live check, and the pull request records the result: both worlds
      answer from outside, and the first stays whole after the second's removal;
    - every review finding is fixed before the merge.
  - **Depends:** every other task.
