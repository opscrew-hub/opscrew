# Tasks: 091 Game RCON protocols and individually approved game controls

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>" its section n). **Issues:** #383, #391.

**Numbering:** T9101-T9199. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a game or a model. RCON is tested against fake
  servers over injected transports, in process. The agent scripts are tested the way
  `game-agent-script.test.ts` and `native-game-agent-script.test.ts` load them today: render into a
  temp folder, import, call the handlers. Only T9116 uses Docker, and only with
  `OPSCREW_DOCKER_TESTS=1`. T9110 is the founder's live step.
- **No secret-shaped literal.** RCON passwords in tests are `fakeSecret("generic-password")` with
  its hyphen removed (24 letters and digits); agent tokens are made the way today's agent tests
  make them. Every test that replies, audits or logs checks that none of them appears.
- **Synthetic transcripts only.** Fixtures copy the shape of T9110's recordings with made-up names,
  ids and passwords. No real player, server or address goes in a fixture.
- **Shared files.** Only T9103 and T9104 edit `packages/plan-schema`; both are the lead's. No task
  edits `packages/contracts` or `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D7).** A plan without `rcon.protocol`, `rcon.dialect` or `controls` renders byte
  for byte as before: the manifest, both agent scripts, Compose, the deploy steps, the host steps
  and every hash. A task that changes a rendered output for new-mode plans bumps its revision in
  `TEMPLATE_REVISIONS`, and says so.
- **Never resend.** Every adapter and handler test counts the command packets the fake received.
  More than one for a request fails the test.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- **Protocols and dialects in the plan:** FR-9101 to FR-9104: T9103 (source), T9104 (bercon,
  dialect, native). Also T9114.
- **Credentials:** FR-9110, FR-9181: T9113. FR-9111: T9111. FR-9112, FR-9113: T9112. FR-9114 to
  FR-9116: T9111, T9112.
- **Private reach:** FR-9120: T9111. FR-9121: T9112. FR-9122: T9114.
- **Receipts:** FR-9130 to FR-9132: T9105, T9106. FR-9133: T9111.
- **Controls:** FR-9140 to FR-9142: T9103, T9104, T9108. FR-9143 to FR-9146: T9108, T9111, T9112.
- **Moderation:** FR-9150 to FR-9156: T9104, T9107. FR-9156 natively: T9112.
- **Agents:** FR-9160 to FR-9163: T9109, T9111, T9112.
- **SecOps:** FR-9170: T9114.
- **Approval, design, guide:** FR-9180: T9111, T9113. FR-9182: T9113. FR-9183, FR-9184: T9115.
- **Order:** FR-9190: T9101, T9102, and the order.
- **Success criteria:**
  - SC-9101: T9111, T9112;
  - SC-9102, SC-9103: T9105, T9106, T9116;
  - SC-9104: T9107, T9116;
  - SC-9105: every task;
  - SC-9106: T9112, T9116;
  - SC-9107: T9111, T9112, T9114;
  - SC-9108: T9116;
  - SC-9109: T9111, T9112.

## Fixtures

Under `packages/server-agent/src/game-rcon/__fixtures__/`. T9105 to T9107 create them; later tasks
reuse them.

- **`source/`:** a login answered by an empty type 0 packet then the login's packet; a refused login
  (id -1); an answer; an empty answer; a packet over 4 KiB; a packet without its two NULs; a
  connection closed right after the command.
- **`bercon/`:** a login accepted and refused; a command acknowledged with a body, without a body,
  and with a three-part answer; one part missing; server messages before and after the
  acknowledgement; a bad CRC; a wrong header; an acknowledgement for another sequence number; an
  oversized datagram; no answer at all.
- **`arma-reforger/`** (shapes from T9110): `#players` empty, with three players, with two players
  of the same name, and with one id twice; `#ban list` pages 1 and 2; an unknown answer.
- **Fake servers:** `fake-source.ts` and `fake-bercon.ts` over the injected transports. They record
  every packet and can drop, delay, corrupt or split any of them.

## Wave 1: the approvals and the shared schema

- [x] T9101 (lead) Record Amendment A: typed controls over the approved actions
  - **Accept:**
    - the lead appends plan.md's "Amendment A" to `docs/adr/0043-game-server-standing-approval.md`,
      dated the day it lands, citing #391 and the lead's answer of 2026-12-16;
    - one issue carries the feature: the lead retitles #383 or #391 `[091] …`, closes the other
      with a pointer, and labels it `feature/091` (spec open question 1);
    - D1 to D8 are confirmed or changed in plan.md, with the spec's open questions answered there;
    - `AGENTS.md`'s `packages/server-agent` line names the RCON adapters and the controls: the lead
      edits it in the feature's pull request, once they exist.
  - **Depends:** nothing. No code of this feature merges to `main` before this lands.

- [x] T9102 (lead, needs the founder) Record Amendment B and the constitution change
  - **Accept:**
    - the lead posts spec "Needs the founder" with plan.md's "Amendment B" and "The constitution
      change" on the feature's issue, labelled `needs-founder`, with the lead's recommendation;
    - the founder confirms or changes the wording, item by item. The lead records each answer in
      plan.md the same day;
    - the lead appends Amendment B as confirmed, and changes the constitution's game-server bullet
      with a MINOR version bump and Last Amended set to the day it lands;
    - an item the founder declines leaves the feature: the lead removes its handlers, fields and
      Accept lines from these tasks before T9104 starts;
    - `needs-founder` comes off the issue.
  - **Depends:** the founder. T9104, and every line of T9106, T9107, T9111 to T9116 that needs
    `bercon`, a dialect, a moderation handler or native RCON, merge only after this.

- [x] T9103 (lead, shared: plan-schema) Controls, the `source` protocol field, handlers over actions
  - **Owns:**
    - in `packages/plan-schema`: `src/game-server.ts` (`controls`, `GameControlSchema`, the
      parameter schemas, `GAME_CONTROL_HANDLERS` for the action handlers and `test.ping`,
      `rcon.protocol` with `source` only), `src/declared.ts` (the same fields on `game.agent` and
      `game.rcon`), their tests, the exports in `index.ts`, and `schemas/*.schema.json`
      (generated);
    - in `packages/iac-templates/src/runtime/game-agent.ts`, only a guard that refuses
      `controls` and `rcon.protocol` in `checkGameServerAgent` with a plain message, so they fail
      closed until T9111 and T9112 merge.
  - **Reads:** D1, D4; spec FR-9101, FR-9140 to FR-9143; plan.md "Lead decisions".
  - **Depends:** built beside T9101; merges after it, in its own pull request.
  - **Accept:**
    - every existing fixture plan and declared app parses to the same value. The generated schemas
      change only by the new optional shapes (a test diff);
    - `rcon.protocol: source` parses; an absent `protocol` parses to no field (no default
      written);
    - a plan with the example controls of plan.md D1 that use action handlers and `test.ping`
      parses;
    - **refused, one test each, each message naming the field and what to do:**
      - more than 32 controls, or two with the same `id`;
      - an `id` outside the pattern; a `version` of 0 or 1000;
      - an unknown handler; `console-command` or `config-edit` as a handler;
      - an action handler whose action isn't in `allowedActions`;
      - `requires` that doesn't match the plan's runtime or console (T9104 adds `dialect`);
      - a parameter name outside its pattern, or a secret-shaped one (`isSecretGameConfigKey`);
      - a `string` without `pattern` or `maxLength`, a `pattern` not anchored with `^` and `$`,
        or a `maxLength` over 128;
      - `min > max`, an unsafe integer limit, an `enum` over 32 values or with a value over 64
        characters;
      - an action handler given a parameter it doesn't take, or limits wider than its own
        (`console-stream`'s `tail` outside 1 to 500);
    - every TSDoc says what reads the field.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/iac-templates`.
  - **Effort:** high.

- [x] T9104 (lead, shared: plan-schema) `bercon`, the `arma-reforger` dialect, moderation handlers, native RCON
  - **Owns:** in `packages/plan-schema`: `src/game-server.ts` (`bercon`, `rcon.dialect`,
    `GAME_RCON_DIALECTS`, the moderation handlers in `GAME_CONTROL_HANDLERS` with their fixed
    arguments and permissions, `checkGameRuntime` and `checkGameRcon` for D1's table),
    `src/declared.ts`, their tests, the exports, and the generated schemas.
  - **Reads:** D1, D5; spec FR-9101 to FR-9104, FR-9141, FR-9150 to FR-9156.
  - **Depends:** T9102 and T9103. Its own pull request. No longer waits on T9110 (deferred).
  - **Accept:**
    - each row of D1's table parses, for the plan and the declared app;
    - **refused, one test each, with a message saying what to change:**
      - `dialect: arma-reforger` with `protocol: source`;
      - `rcon` natively without `dialect: arma-reforger`, or with another `serverScript`;
      - `console: rcon` natively (today's message stays);
      - `rcon` in Docker with neither `console: rcon` nor a dialect;
      - a moderation handler without a dialect, or with one that lacks it;
      - `requires.dialect` that doesn't match `rcon.dialect`;
      - `players.ban`'s `durationSeconds` limits outside 60 to 31536000, or `min` of 0;
    - `GAME_RCON_DIALECTS["arma-reforger"]` lists announce as unsupported, and every handler with
      its permission (spec FR-9150);
    - a helper `gameRconPermission(agent)` returns `monitor` when `players.list` is the only
      moderation handler, `admin` otherwise, and `undefined` without a dialect;
    - the existing `rcon` messages for plans without the new fields are unchanged;
    - **handed over by 094's T9402 (094 plan.md Q9), once 094's `ports` is on `main`:**
      - a native game's `ports[].set: "agent"` is valid only with `agent.rcon` on that same moved
        port, and refused otherwise with a message naming `ports[].set`;
      - `agent.rcon.port`, when set, is the moved port of one of `ports`' entries (094 FR-9403);
      - T9402's test "refuses set: agent until feature 091's agent.rcon is in the schema" flips
        to accept it.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`.
  - **Effort:** high.

## Wave 2: the adapters and the control core (`packages/server-agent`)

- [x] T9105 [P] The adapter interface, receipts, transports and the `source` adapter
  - **Owns:** `packages/server-agent/src/game-rcon/{adapter,receipt,transport,source}.ts` and their
    tests; `__fixtures__/source/` and `fake-source.ts`.
  - **Reads:** D2; research.md R2, R3, R7; `rconPacket` and `rconCommand` in
    `packages/iac-templates/src/runtime/game-agent-script.ts`.
  - **Depends:** nothing.
  - **Accept:**
    - **the same protocol as today:** against the fake, a login, a command and its first answer give
      the same bytes on the wire as `rconCommand` does (a captured comparison);
    - **receipts, one test each:** no connection, a refused login, a login timeout and a malformed
      login answer give `none`; a timeout or a close after the command packet gives `unknown`; an
      empty answer gives `acknowledged`; a body gives `answered`;
    - **never twice:** the fake counts one command packet in every case, and one login after a
      refusal;
    - **sessions:** a session's second step runs only when the first step's `check` continues; a
      stop ends it with the step's code and sends nothing more;
    - **bounds:** 5 seconds per command, at most 8 KiB of answer (16 KiB for `bercon`), at most four steps; an oversized
      or truncated packet is `malformed` or `oversized`, never an answer;
    - the password is never in a result, an error message or a thrown error's text.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** high.

- [x] T9106 [P] The `bercon` adapter (UDP)
  - **Owns:** `game-rcon/{bercon,crc32}.ts` and their tests; `__fixtures__/bercon/` and
    `fake-bercon.ts`.
  - **Reads:** D2; research.md R4, R6, R7.
  - **Depends:** T9105's interface (it may start on a copy). Merges after T9102.
  - **Accept:**
    - **CRC32:** matches known vectors, and every packet the adapter sends has a header the fake's
      independent check accepts;
    - **login:** accepted and refused; no answer gives `none` after at most three login datagrams;
    - **one command datagram per step,** whatever is lost, delayed or corrupted (the fake's count);
    - **answers:** a body in the acknowledgement is `answered`; split answers are joined in order,
      at most 16 parts; a missing part at the deadline gives `acknowledged` with no answer text;
    - **server messages:** each one is acknowledged with its sequence number, inside and after the
      window; a matching message within 2 seconds of the acknowledgement is the answer only when
      the step's `match` accepts it;
    - **refused packets:** a bad CRC, a wrong header, another sequence number and an oversized
      datagram are dropped, never read as the answer;
    - **the end:** `@logout` after the last step, then the socket closes, on success and on error;
    - **no answer after the command:** `unknown`, and nothing is sent again.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** xhigh.

- [x] T9107 [P] The `arma-reforger` dialect
  - **Owns:** `game-rcon/dialects/arma-reforger.ts` and its tests; `__fixtures__/arma-reforger/`.
  - **Reads:** D5; spec FR-9150 to FR-9155; research.md R4, R8; T9110's transcripts.
  - **Depends:** T9105. It may start on the shapes of research.md R4; it merges after T9102 and
    T9110, with its parsers matching the transcripts.
  - **Accept:**
    - **the lines:** each handler builds exactly the line of FR-9150 from validated values; a test
      feeds names with spaces, quotes, `#`, `;` and newlines as `playerName` and checks none
      reaches the line;
    - **the parsers:** each roster and ban list fixture parses to its entries; an unknown answer
      is `ambiguous`; at most 256 entries;
    - **resolving, one test each, and the fake records no acting command:**
      - the player is gone: `player-gone`;
      - the id has another name: `player-changed`;
      - the id twice: `ambiguous`;
      - two players of the same name with different ids: the id given decides;
      - an unban whose id is on no read page: `ban-gone`;
    - **capabilities:** announce is unsupported, and asking for it gives `no-handler`;
    - `identityId` matches the pattern T9110 settled; anything else is `invalid-args`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** high.

- [x] T9108 [P] The control core
  - **Owns:** `packages/server-agent/src/game-controls/{handlers,args,dispatch,audit}.ts` and their
    tests.
  - **Reads:** D4; spec FR-9140 to FR-9146; plan.md "Lead decisions".
  - **Depends:** T9103's shapes (it may start on a copy).
  - **Accept:**
    - **the checks of D4, in order, one test each,** each refusal sending nothing: the rate limit,
      `busy`, `not-granted`, `stale-version`, `no-handler`, `invalid-args` (an unknown key, a
      missing one, a wrong type, out of limits, against the pattern, over `maxLength`), then the
      RCON states (`restart-needed`, `rcon-refused`, `rcon-off`) and `game-stopped`;
    - **action handlers** call the injected action port with the control's arguments, and the
      reply adds `controlId` and `controlVersion`;
    - **`test.ping`** echoes validated arguments and calls no port;
    - **the handler table** equals plan-schema's `GAME_CONTROL_HANDLERS` (checked by T9111's parity
      test; this task exports it);
    - **the audit entry** holds the id, version, handler, outcome, code and receipt; values only
      for integers, booleans, enums and `playerId`; lengths for strings, names and `identityId`s;
      never an answer's text;
    - **one at a time:** a second control while one runs is `busy`, at once.
  - **Accept also (review of #425):** a `string` value is tested against
    `new RegExp("^(?:" + pattern + ")$", "u")`, never the bare pattern, so a top-level alternation
    such as `^a|b$` refuses `a-free-text`; one test.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** high.

- [x] T9109 The generated fragment
  - **Owns:** `game-controls/main.ts`; `scripts/gen-bundle.ts` (one more output);
    `src/generated/game-controls.ts`; `src/game-controls-bundle.test.ts`; the exports in
    `src/index.ts`.
  - **Reads:** `scripts/gen-bundle.ts`, `src/bundle.test.ts`, and 089's `game-config` output when it
    has landed.
  - **Depends:** T9105 to T9108 (T9106 and T9107 may be left out of a first build behind a flag the
    entry reads, if T9102 is late; the lead decides).
  - **Accept:**
    - `GAME_CONTROLS_SCRIPT` is an IIFE that sets only `OpsCrewGameControls`;
    - it is built for `node18`, imports only `node:net`, `node:dgram`, `node:crypto` and
      `node:buffer`, and has no `eval`, `Function` or dynamic `import`;
    - the test fails when the committed fragment is stale;
    - run under Node in a test, the fragment passes a `players.kick` round trip against the fake
      BERCon server and a command against the fake Source server.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** medium.

- [ ] T9110 (lead, the founder's live step) Transcripts from a representative Arma Reforger server
  - **Deferred (the founder, 2026-12-23):** the feature is completed without the capture, and it
    becomes the feature's live check after the merge. Until then, T9104, T9106 and T9107 build
    on research.md R4's documented BERCon framing and the synthetic fixtures already in
    `packages/server-agent/src/game-rcon/__fixtures__/arma-reforger/`, and no merge waits on it.
    When the capture runs, the steps below still apply. If it differs (the framing, the
    `#players` or `#ban list` shapes, `identityId`'s pattern), the fix goes forward on `main`
    under this task, with research.md R4 updated, before the release notes call Arma Reforger
    verified. The guide (T9115) says plainly that Arma Reforger's RCON is built from its
    documentation and not yet checked against a live server.
  - **Accept:**
    - the lead posts the steps on the feature's issue: on the founder's existing Arma Reforger test
      server, with RCON on loopback and one client connected, record the raw datagrams of a
      login (right and wrong password), `#players`, `#ban list 1`, an unknown command and
      `@logout`, with a small capture script the lead supplies, read-only (it sends no kick or
      ban);
    - the founder runs them; no recording, address or name goes in the repository;
    - the lead writes from them what research.md R4 left open, in research.md: the framing (BERCon
      or not), where answers come (acknowledgement or server messages), the `#players` and
      `#ban list` shapes, and `identityId`'s pattern;
    - the lead commits synthetic fixtures with those shapes (made-up names, ids and passwords) in
      `packages/server-agent/src/game-rcon/__fixtures__/arma-reforger/`;
    - if the framing differs from BERCon, the lead renames or changes the protocol in plan.md before
      T9104 merges.
  - **Depends:** the founder. Beside wave 2.
  - **Accept also (T9104's report):** if the transcripts show another `identityId` shape, change
    `GAME_CONTROL_HANDLERS["bans.remove"]`'s pattern (today a UUID, `maxLength` 36) and its test.
  - **Accept also (the review of #457):** the capture also reads a ban list page past the end
    (`#ban list 2` on a one-page list), since an unban reads until such a page. A later step, with
    the founder's yes, shows how the game answers a kick that works and one it refuses: an
    acknowledged kick or ban counts as sent only, because a refusal that comes as a server message
    can't be told from success yet.

## Wave 3: the agents on the server

- [x] T9111 Docker: the new mode, the manifest, `console-command` receipts, the approval note
  - **Owns:**
    - in `packages/iac-templates/src/`: `runtime/game-agent-script.ts` and `runtime/game-agent.ts`
      (the manifest for both runtimes, `checkGameServerAgent`, `gameAgentApprovalNote`), with their
      tests and snapshots; `TEMPLATE_REVISIONS` and `markers/__snapshots__/revisions.txt`;
    - committed byte-identity snapshots of today's outputs for every game fixture plan, if 089
      hasn't committed them already;
    - the parity test between plan-schema's tables and the fragment's.
  - **Reads:** D1, D2, D4, D7; spec FR-9111, FR-9120, FR-9133, FR-9144 to FR-9146, FR-9160,
    FR-9161, FR-9180.
  - **Depends:** T9103, T9109. Lines that need `bercon` or a dialect: T9104.
  - **Accept:**
    - **byte identity:** without the new fields, every existing game fixture plan renders as the
      snapshots, byte for byte, with the same hashes (`game-agent.mjs`, the manifest, Compose, the
      deploy steps); a legacy `console-command` over RCON replies and audits as today;
    - **the manifest:** version 3 with the new fields; for a native plan it also carries the
      derived `rcon.configFile` (`<serverScript>_config.json`) and `rcon.permission`
      (`gameRconPermission`); version 1 and 2 plans are unchanged;
    - **versions:** the new-mode script loads only version 3 and stays down on 1 or 2 with a plain
      error saying to apply the newest plan, and the other way round (one test each);
    - **`console-command`** in the new mode picks the adapter by `rcon.protocol` and replies with a
      receipt (spec FR-9130); a `none` and an `unknown` reply each say what to do next;
    - **controls** through `handleAction` on the fake servers: an action handler, `test.ping`,
      `players.list` and `players.kick`, and each refusal of D4;
    - **the password:** read from the inspect, added to the redaction set; a refused login sets
      `rcon.state: "refused"`, and no further login happens until the container's `StartedAt`
      changes;
    - **the hello** carries `controls` and `rcon` in the new mode only;
    - **UDP:** Compose is unchanged for `bercon`: the same `game-rcon` network, no `ports:` entry;
    - **parity:** plan-schema's handler and dialect tables equal the fragment's;
    - **the older agent:** 089's committed 0.2.17 `game-agent.mjs` given a `control` request and a
      version 3 manifest acts on neither;
    - **the approval note:** it lists each control, the protocol, dialect, port, where it is
      reachable, the permission and the disclosure; it is unchanged without the new fields.
  - **Accept also (T9108's report):** the dispatcher's `withinRateLimit` reads the host's shared
    60-a-minute window without counting again (the WebSocket loop already counts every message), so a
    control counts once; `rate-limited` stays unaudited, as the host audits it once per window; pass
    `hostBusy` from the agent's `mutating`/`updateInFlight`. T9104's moderation handlers route to the
    dialect port with no dispatcher change (one test).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** xhigh.

- [x] T9112 Native: controls, Arma Reforger's RCON on loopback, the sync, the credential
  - **Owns:**
    - `packages/iac-templates/src/runtime/native-game-agent-script.ts` and `native-game-data.ts`,
      with their tests;
    - in `packages/iac-templates/src/workflow/game-agent.ts`, `nativeGameAgentStep` only, with its
      tests;
    - in `packages/connectors/ssh-host/src/native-game-agent.ts`, the version 3 bounds checks only,
      with its tests.
  - **Reads:** D3, D4, D5, D7; spec FR-9112 to FR-9116, FR-9121, FR-9156, FR-9162, FR-9163; 089's
    T8903 JSON adapter and T8909 helper mode.
  - **Depends:** T9109, and T9111's manifest builder (it may start on a hand-written manifest).
    RCON lines: T9104. Built on 089's T8903 and T8909.
  - **Accept:**
    - **byte identity:** without the new fields, the native script, the helper, the host step,
      `scriptSha256`, the installation fingerprint and the host plan's hash are unchanged for every
      existing fixture;
    - **controls:** action handlers and `test.ping` run natively; changing handlers set the
      `mutating` flag; reads don't;
    - **the credential:** `nativeGameAgentStep` adds `OPSCREW_GAME_RCON_PASSWORD` to what it pipes
      into `game-agent.env` only for a plan with `rcon`; a value outside `^[A-Za-z0-9]{24,128}$`
      stops the step with a plain error; a test checks the rendered step never puts the value in
      an argument or an `echo`;
    - **the sync (`rcon-config`):**
      - the agent sends it at start, with the password on standard input; a test records the
        helper's argv and environment and finds no password;
      - the helper reloads the bounds and refuses unless they name `arma-reforger`;
      - on the synthetic `armar-server.json` (089's fixture), it sets the four fields of FR-9113
        and every other byte stays;
      - it takes no path, field or address from the request;
      - with `rcon` gone from the bounds, it writes an empty password;
      - the reply is `{ changed }`, never the file or the password;
    - **`rcon.state`:** `restart-needed` when the sync changed the file after the game's
      `ActiveEnterTimestamp` (read with an unprivileged `systemctl show`), then `ready` once the
      game has started again; `refused` after a refused login, with no further login;
    - **loopback:** the adapter connects only to the loopback address and the bounds' port;
    - **no fallback:** an RCON control never goes through tmux, and `console-command` never through
      RCON (a test of each);
    - **no new sudo rule** in any rendered output (a snapshot), and no new open port;
    - **the older agent:** 089's committed native script given a `control` request and a version 3
      manifest acts on neither.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host`.
  - **Effort:** xhigh.

- [x] T9113 [P] Design: the password, the declared fields, the summary, the console default
  - **Owns:** `packages/agents/src/design/run.ts` and its tests (`rconPasswordVariable`,
    `withRconPassword`, the merge of `declared.game`, the design summary's line).
  - **Reads:** D3; spec FR-9104, FR-9110, FR-9180 to FR-9182.
  - **Depends:** T9103. Lines for `bercon`, dialects and native RCON: T9104.
  - **Accept:**
    - **the password:** design generates `passwordVar` for every plan with `rcon` (native included,
      and Docker with a dialect but another console); a template that declares it is refused, as
      today;
    - **declared fields:** `game.agent.controls`, `game.agent.rcon` and `game.rcon`'s new fields
      reach the plan unchanged, and design adds no control;
    - **the console default:** a re-design keeps an existing plan's console when the declared app
      names none, and takes a declared console as today; design never picks RCON by itself (a test
      of each);
    - **the summary line:** a separate line lists each control, the protocol, dialect, port, where
      it is reachable and the permission; it is absent without the new fields.
  - **Accept also (T9104's report):** the declared `game.rcon` description no longer says "With
    console: rcon only" (re-pin the declared-schema hash); a declared app setting both `game.rcon`
    and `game.agent.rcon` is refused with a plain message naming which to keep.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** high.

## Wave 4: SecOps, the guide, the containers

- [x] T9114 [P] SecOps rules
  - **Owns:** `packages/secops/src/policies/game-server.ts` and its test.
  - **Reads:** spec FR-9122, FR-9170.
  - **Depends:** T9103; the `bercon` and dialect rules after T9104.
  - **Accept:**
    - one block per rule of FR-9170, each naming the field and what to change;
    - the public-port check matches the RCON port's transport: UDP for `bercon`, TCP for `source`;
    - the generated-secret check covers every plan with `rcon`, native included;
    - a plan without the new fields gets the same findings as today (a snapshot).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/secops`.
  - **Effort:** medium.

- [x] T9115 [P] The guide, the compatibility matrix and the LinuxGSM check
  - **Owns:** `docs/guide/game-server-agent.md`; `scripts/linuxgsm-rcon-audit.mjs`;
    `scripts/__fixtures__/linuxgsm-rcon-audit/` (two small synthetic `info_game.sh` files).
  - **Reads:** plan.md "Security model", D1 to D5; research.md R4, R5.
  - **Depends:** T9111, T9112.
  - **Accept:**
    - **the matrix:** protocol families by runtime (supported, unverified, unsupported, with the
      reason), the `arma-reforger` dialect's handlers and their game permissions, and announce as
      unsupported;
    - **a table of LinuxGSM's parsers** that read RCON settings (research.md R5), each with its
      family or "unverified";
    - **controls:** the plan's shape, versions, parameters, the request, every refusal code and what
      to do;
    - **receipts:** what each means, and that OpsCrew never sends a command twice;
    - **credentials:** generation, delivery, rotation with `opscrew rotate`, `restart-needed`, and
      removal (what stays in the game's config, and how to turn RCON off by hand);
    - **the disclosure,** as Amendment B words it once confirmed;
    - **Arma Reforger's status (T9110 deferred):** the `arma-reforger` dialect and BERCon are built
      from the game's documentation and synthetic transcripts and are not yet checked against a
      live server. The matrix marks them so until T9110 runs;
    - **the check:** `node scripts/linuxgsm-rcon-audit.mjs <info_game.sh> <guide>` lists the parsers
      that read RCON settings and exits 1 when one is missing from the guide's table; it exits 0 on
      the complete fixture and 1 on the fixture with an extra parser. The guide says to run it on
      the pinned `info_game.sh` whenever `LINUXGSM_RELEASE` changes;
    - `pnpm lint` passes.
  - **Verify:** `pnpm lint && node scripts/linuxgsm-rcon-audit.mjs scripts/__fixtures__/linuxgsm-rcon-audit/complete.sh docs/guide/game-server-agent.md && ! node scripts/linuxgsm-rcon-audit.mjs scripts/__fixtures__/linuxgsm-rcon-audit/extra-parser.sh docs/guide/game-server-agent.md`.
  - **Effort:** medium.

- [x] T9116 Both runtimes in containers (Docker-gated)
  - **Owns:** `packages/iac-templates/src/runtime/game-rcon.docker.test.ts`; its synthetic RCON
    server and runner scripts under `runtime/__fixtures__/`.
  - **Reads:** `runtime/agent.docker.test.ts` and `runtime/crypt.docker.test.ts` for the pattern;
    `pins.ts`; 089's `game-config.docker.test.ts`.
  - **Depends:** T9111, T9112.
  - **Accept:**
    - **runs** only with `OPSCREW_DOCKER_TESTS=1`, and otherwise skips with a clear message;
    - **the synthetic servers** run in `IMAGES.nodeAlpine` with no outside network: one BERCon
      server speaking the transcripts' shapes, one Source server;
    - **Docker:** the rendered new-mode `game-agent.mjs` runs as uid 1000 with a read-only root, on
      an `internal: true` network with the BERCon server; it runs `players.list`, `players.kick`,
      a refused login and a dropped acknowledgement (`unknown`); a second agent with a legacy plan
      runs `console-command` against the Source server and replies as today;
    - **native:** a digest-pinned `debian:bookworm-slim` container with `nodejs` and `sudo`, a
      `deploy` and a `gamesrv-test` user, the root-owned helper and bounds; the rendered agent runs
      the sync on a synthetic config, then the same controls over loopback;
    - **checks on both:** the server's packet log shows one command per request; no fixture
      password or token in any reply, audit line or log; the config's other bytes unchanged
      natively;
    - **cleanup:** each container, network and temp folder is removed after the test, pass or fail;
    - **the result** goes in the feature's pull request, with a live run on the founder's
      representative server listed there as steps for the founder.
  - **Verify:** `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/runtime/game-rcon.docker.test.ts --maxWorkers=2`.
  - **Effort:** high.

- [x] T9120 A script of the repository before each start of a native game (#609)
  - **Owns:** `packages/plan-schema/src/game-server.ts` (`startScript` only) with its generated schemas;
    `packages/connectors/ssh-host/src/start-script.ts` and where the LinuxGSM step and the update helper
    use it; `packages/iac-templates/src/workflow/game-release.ts` and
    `runtime/native-game-start-script.ts` and where the native deploy and agent use them;
    `packages/agents/src/provision/start-script.ts` and `status/start-script.ts` and their callers;
    ADR 0043's amendment of 2026-12-25; the guide's section; the coverage row.
  - **Reads:** ADR 0043; `linuxgsm.ts`; `native-game-agent-script.ts`; `workflow/index.ts`.
  - **Depends:** nothing. #600 (T9117) and #601 change the same agent and step.
  - **Accept:**
    - **the plan** may name one script and up to 16 files it reads, as paths in the repository
      without links or `..`; a game without it keeps its host plan, hash, unit and agent;
    - **the check:** the root-owned helper runs its own copy of the script, and only when that copy
      has the SHA-256 the approved host plan holds;
    - **every start** of the unit goes through it, never beside a running game;
    - **as the game's user,** in the unit's sandbox, with no secret in its environment, for up to
      30 minutes, and with no process left behind;
    - **a failure** keeps the game stopped, with no retry; the agent, `status` and `logs` name the
      script, its exit code and its last lines, masked;
    - **the deploy** replaces the script and its files in one step, on every Git host, and an
      earlier commit brings its own files back;
    - **a script or list of files that isn't approved** changes nothing at the deploy: the last approved
      script and its files stay in use together, and the deploy, `status` and the agent
      (`startScriptWaiting`) say that another waits;
    - **the agent's `stop`** ends a running script, and the game stays stopped;
    - **after a boot** the agent answers while the script runs, and changes nothing but by a `stop`;
    - **checked** under a real systemd in a container; a live check stays open
      (`docs/e2e-coverage.md`).
  - **Verify:** `pnpm check`, and `gh workflow run docker-tests.yml --ref <branch> -f package=@opscrew/connector-ssh-host -f files="src/start-script.docker.test.ts"`.
  - **Effort:** high.

## Wave 5: the LinuxGSM games' own RCON (#600)

- [x] T9117 `console: rcon` on bare metal for the games in `LINUXGSM_RCON_GAMES`
  - **Owns:** `packages/plan-schema/src/linuxgsm-rcon.ts` and the native rules in `game-server.ts`;
    `packages/server-agent/src/game-rcon-native/**`; `packages/iac-templates/src/runtime/native-game-rcon.ts`
    and the native agent's scripts; the bounds and the `ufw` step in `packages/connectors/ssh-host`;
    `packages/secops/src/policies/game-server.ts`; design, provision and rotate in `packages/agents`; the
    guide; ADR 0043's 2026-12-25 amendment.
  - **Reads:** plan.md D9, research.md R10, #600.
  - **Depends:** T9112.
  - **Accept:**
    - every entry is written, written again without a change, preserves the rest of its file, is turned off
      and refuses a malformed file;
    - the plan, SecOps and the bounds refuse another protocol, a dialect, a public or taken port and a game
      left out, with the reason;
    - `ok` only when the game answered, one login and one command, never the tmux session instead;
    - plans without it keep their bytes, but for unreleased ones with `controls` and no RCON;
    - no entry counts as checked live before a live test.
  - **Verify:** `pnpm check`.
  - **Effort:** max.
- [x] T9118 The consoles of GoldSrc, Quake's family, Rust, 7 Days to Die and Satisfactory (#601)
  - **Owns:** T9117's files; `packages/agents/src/values`; ADR 0043's #601 amendment.
  - **Reads:** plan.md D10, research.md R11, #601.
  - **Depends:** T9117.
  - **Accept:**
    - RCON on a public port passes for the games marked `port: public` alone, and the approval, the design
      summary, SecOps and the guide say that the port is public;
    - a generated password of 32 characters, used only inside the server; one somebody set stays;
    - a refused password isn't sent again before the game's next start; a used-up limit is `unknown`;
    - Rust's and 7 Days to Die's ports stay private as T9117's do;
    - Satisfactory's token is the owner's, and the agent runs without it.
  - **Verify:** `pnpm check`.
  - **Effort:** max.

## Wave 6: more dialects (#634)

- [x] T9119 Each dialect sets its ids, its scripts and its transport
  - **Owns:** `packages/plan-schema/src/game-server.ts` and its schema; `packages/server-agent/src/game-controls/**`
    and `src/game-rcon/dialects/**`; `packages/iac-templates/src/runtime/native-game-*.ts`, `game-agent*.ts`;
    `packages/secops/src/policies/game-server.ts`; the approval note and design's summary in `packages/agents`.
  - **Reads:** plan.md D5, D9, D10, D11; ADR 0043; #634 section 1.
  - **Accept:**
    - string and integer ids, checked by the dialect's own pattern in the plan, the manifest and the agent,
      with the parity test over every dialect;
    - `nativeServerScripts` is a list everywhere `nativeServerScript` was read;
    - every plan without a dialect keeps its bytes and hashes;
    - names are cleaned of control, line-separator and direction characters, cut to 64 characters and compared
      in that form, so that a player with an empty or a long name can be chosen;
    - `config-edit` can't be granted a setting that OpsCrew writes for RCON, with a dialect as with
      `console: rcon`, nor a parent of one; the plan and SecOps refuse it.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
- [x] T9122 Minecraft Java
  - **Owns:** T9119's files; the guide.
  - **Depends:** T9119.
  - **Accept:**
    - the roster, kick, permanent ban and ban list, each by UUID and with no name on a line; a handler
      that needs a name is left out and reported on #634;
    - unban by UUID, sending the name from `banned-players.json` under ADR 0043's one exception. Tests: a name
      outside `^[A-Za-z0-9_]{1,16}$` (a space, a line break, `@a`, 17 characters, empty), a UUID that is
      missing or listed twice, and a name listed under two UUIDs each send nothing; a UUID still in the file
      afterwards is `ambiguous`; no other control can reach the exception;
    - Docker and `mcserver`, `pmcserver`; a changed language, a plugin's text or a forged name is `ambiguous`;
    - a container test against a real server started with no player: an empty roster, a kick of someone gone.
  - **Verify:** `pnpm check`, and `docker-tests.yml` for the container test.
  - **Effort:** high.
- [x] T9121 Quake III, RTCW, Enemy Territory, Quake 2, QuakeWorld, CoD4x, and Rust's roster
  - **Owns:** T9119's files; the guide.
  - **Depends:** T9119.
  - **Accept:**
    - only the handlers #634 confirms for each; fixtures written from the quoted source, with its address;
    - no address of a player in a reply, a log, an audit entry or an error;
    - names that imitate a row, a slot that changed hands and CoD4x's `sv_legacymode` fail closed;
    - the guide lists which game has which control, and that none was tried on a live server.
  - **Verify:** `pnpm check`.
  - **Effort:** high.

## Wave 7: more games (#634)

The formats and their sources are in research.md R12. Every task's Accept also includes, as for T9121: only
the handlers listed; fixtures written from the quoted source with its address; no player address in a reply,
log, audit entry or error; names that imitate a row make the answer `ambiguous`; a list that can't be shown
whole is `ambiguous`; the guide lists the game's controls and says none was tried on a live server. A game is
named only in the dialect's table entry, its own file and its fixtures. Owns "the dialect's own" means its
entry in `packages/plan-schema/src/game-server.ts`, `packages/server-agent/src/game-rcon/dialects/<file>.ts`
with its test and `__fixtures__/<id>/`, and the guide. All depend on #658, and
every game (T9125 to T9137) on T9138 too.

- [ ] T9123 One function checks and places a player's name, for every dialect
  - **Owns:** `packages/server-agent/src/game-rcon/dialects/name-arg.ts` and its test; `dialects/common.ts`;
    the dialect interface in `packages/plan-schema/src/game-server.ts`; the contract that carries a control's
    refusal code; the guide.
  - **Reads:** ADR 0043's #634 amendment, "Games that act only on names"; plan.md D11; research.md R12.
  - **Depends:** T9119, #658.
  - **Accept:**
    - a dialect gives only its anchored pattern of allowed characters, an `encode` description (bare word, or
      quoted with the game's escapes, if any) and how the game compares names (exact, without case, by part);
    - the caller sends the chosen entry's id, never a name. For a list with names alone the id is the
      first 32 hex characters of the raw name's SHA-256, so the text for the line comes from the roster or ban list read right
      before;
    - two refusals with fixed codes, promised to the dashboard on #634: `name-unsafe` (the name can't be sent
      exactly as it is) and `name-shared` (more than one player or ban has a name the game would match).
      Nothing is sent in either case. Both codes are in the contract, and the guide says what each means;
    - nothing is removed, replaced or cut; line breaks, control and direction characters are always
      `name-unsafe`, as is a name the game could read as a slot, an id or a selector;
    - tests decode each encoded line the way the game splits it and get the listed name back exactly; quotes,
      `;`, backslashes, line breaks, selectors, numbers, a name that is part of another and two players of one
      name are covered, and every refusal shows zero command packets.
  - **Verify:** `pnpm check`.
  - **Effort:** xhigh.
  - **Size:** M.
- [ ] T9124 Source RCON answers in several packets are joined
  - **Owns:** `packages/server-agent/src/game-rcon/source.ts` and its test; `__fixtures__/source/`.
  - **Reads:** plan.md D11; research.md R12 (Source engine, Sandstorm, Squad).
  - **Depends:** #658. Check first what #658 already joins.
  - **Accept:**
    - packets with the step's id are joined up to the step's byte limit, with a proven end (a dialect's end
      marker or a follow-up packet the game answers, shown from a source); without the end, `ambiguous`;
    - other packet types and ids are still skipped; no command is sent twice; dialects without joining keep
      their behaviour and bytes;
    - Garry's Mod's size byte: a dialect can ask for padding, so that no packet's size byte is 0x16.
  - **Verify:** `pnpm check`.
  - **Effort:** xhigh.
  - **Size:** M.
- [ ] T9138 An agent carries only its own game's dialect
  - **Owns:** `packages/server-agent/scripts/gen-bundle.ts`, `src/generated/`, `src/game-controls/main.ts`,
    `src/game-rcon-native/main.ts` and `src/index.ts` with their tests;
    `packages/iac-templates/src/runtime/{game-agent-script,native-game-agent-script,native-game-rcon}.ts` with
    their tests and snapshots; the script limits in `packages/connectors/ssh-host`; plan.md D11.
  - **Reads:** plan.md D6, D11; how #658 embeds the dialects.
  - **Depends:** #658, #674.
  - **Accept:**
    - the generated fragments are one for the controls and RCON themselves, without any dialect, and one for
      each dialect; a plan's agent embeds the first and, with `rcon.dialect`, that one dialect's;
    - an agent without a dialect embeds none;
    - adding a dialect leaves the rendered script of every other agent byte-identical: a test renders one agent
      for each dialect and one without, and shows that none contains another dialect's code;
    - a new dialect needs its file, its table entry and one line in the list that the generator reads;
    - the size limits go back to what the largest agent needs, with the figures in plan.md.
  - **Verify:** `pnpm check`.
  - **Effort:** xhigh.
  - **Size:** M.
- [ ] T9125 Source engine: TF2, CS: Source, CS:GO, Garry's Mod, Left 4 Dead 2
  - **Owns:** the dialect's own (`source-engine.ts`).
  - **Reads:** research.md R12, "Source engine".
  - **Depends:** T9119, T9124.
  - **Accept:**
    - list, kick, timed and permanent ban, `bans.list`, `bans.remove`; integers and fixed words only;
    - the row count equals the status line's humans and bots; CS:GO's appended log lines are dropped;
    - ban and unban are proven by `listid`, kick by `status`; permanent bans are followed by `writeid`, and the
      guide says what makes them survive a restart;
    - `l4dserver` isn't offered.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** L.
- [ ] T9126 GoldSrc
  - **Owns:** the dialect's own (`goldsrc.ts`).
  - **Reads:** research.md R11, R12 "Counter-Strike 1.6".
  - **Depends:** T9119.
  - **Accept:**
    - all six handlers over the GoldSrc adapter, its split packets joined;
    - unban by the number from a `listid` read right before, matched to the chosen id;
    - a refused password is never sent again (R11).
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9127 Counter-Strike 2: list and kick
  - **Owns:** the dialect's own (`cs2.ts`).
  - **Reads:** research.md R12, "Counter-Strike 2".
  - **Depends:** T9119, T9124.
  - **Accept:** `status` rows with names holding quotes; `kickid`, proven by a second `status`; no ban handler.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.
- [ ] T9128 BattlEye: Arma 3 and DayZ
  - **Owns:** the dialect's own (`battleye.ts`).
  - **Reads:** research.md R12, "Arma 3 and DayZ".
  - **Depends:** T9119.
  - **Accept:**
    - all six handlers; the id is the GUID, the slot is read right before and must hold that GUID;
    - `removeBan`'s number is read right before; a GUID banned twice or a changed list is `ambiguous`;
    - IP bans are not listed and can't be removed.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9129 Squad and Squad 44
  - **Owns:** the dialect's own (`squad.ts`).
  - **Reads:** research.md R12, "Squad and Squad 44".
  - **Depends:** T9119, T9124.
  - **Accept:** list, kick and permanent ban by online id; success only on the quoted answer prefixes; the
    second header proves the list; disconnected players are not listed; no ban list, unban or timed ban.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9130 ARK: Survival Evolved
  - **Owns:** the dialect's own (`ark.ts`).
  - **Reads:** research.md R12, "ARK".
  - **Depends:** T9119, T9124.
  - **Accept:** list, kick and permanent ban by SteamID64, success only on the exact answer; no `bans.remove`,
    since no ban list shows whom to unban (the lead, 2026-12-26). The guide names the console command.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.
- [ ] T9131 Insurgency: Sandstorm
  - **Owns:** the dialect's own (`sandstorm.ts`).
  - **Reads:** research.md R12, "Insurgency: Sandstorm".
  - **Depends:** T9119, T9124.
  - **Accept:** all handlers but the timed ban; `bans.list` from `Bans.json`, read as Minecraft's ban file is;
    ban and unban proven by the file, otherwise `ambiguous`; bots can't be chosen.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9132 Rust: kick, ban and unban
  - **Owns:** #658's Rust dialect and its table entry; the guide.
  - **Reads:** research.md R12, "Rust".
  - **Depends:** T9119, T9121.
  - **Accept:** kick, permanent ban with a fixed word as the name, `bans.list` from `banlistex`, unban;
    `server.writecfg` after a change; names in ban rows that hold quotes make the answer `ambiguous`.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9133 Factorio (names)
  - **Owns:** the dialect's own (`factorio.ts`).
  - **Reads:** research.md R12, "Factorio"; ADR 0043's #634 amendment.
  - **Depends:** T9119, T9123.
  - **Accept:** list, kick, permanent ban, `bans.list` from `server-banlist.json`, `bans.remove`; names go
    through T9123 alone, without spaces, compared without case; every line begins with a fixed `/` command.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9134 Project Zomboid (names): list and kick
  - **Owns:** the dialect's own (`zomboid.ts`).
  - **Reads:** research.md R12, "Project Zomboid".
  - **Depends:** T9119, T9123.
  - **Accept:** `kickuser` through T9123, quoted with no escape, `"`, `\` and `;` refused, compared by case
    and part; the count line matches the rows; a kick is proven by a second list; no ban handler.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.
- [ ] T9135 Conan Exiles: list and kick
  - **Owns:** the dialect's own (`conan.ts`).
  - **Reads:** research.md R12, "Conan Exiles".
  - **Depends:** T9119.
  - **Accept:** the six columns, `kickplayer platformid`, proven by a second list; no ban handlers, since the
    form of a filled `listbans` rests on one reading (the lead, 2026-12-26). The dialect passes
    `zeroId` on over native `source` (`native-game-rcon.ts`; found reviewing #658).
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.
- [ ] T9136 Palworld: list and kick
  - **Owns:** the dialect's own (`palworld.ts`).
  - **Reads:** research.md R12, "Palworld".
  - **Depends:** T9119.
  - **Accept:** rows split from the right, a row without a whole id is `ambiguous`; `KickPlayer`, proven by a
    second list; the guide says RCON is deprecated. `zeroId` is passed on as in T9135.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.
- [ ] T9137 7 Days to Die: list and kick
  - **Owns:** the dialect's own (`seven-days.ts`), over the telnet adapter.
  - **Reads:** research.md R11, R12 "7 Days to Die".
  - **Depends:** T9119.
  - **Accept:** rows anchored around `id=` and `pos=`, `Total of N` equals the rows, log lines ignored;
    `kick <entity id>`, proven by a second list; no ban handlers. Telnet respects `maxAnswerBytes`
    (`game-rcon-native/main.ts`; found reviewing #658).
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** S.

### #666, second part: answers in Docker for four more LinuxGSM games

- [ ] T9139 Rust and 7 Days to Die: `rcon.commands` over `webrcon` and `telnet` in Docker
  - **Owns:** the `gameServer.agent.rcon` rules in `packages/plan-schema/src/game-server.ts`, the Docker agent's
    RCON client in `packages/iac-templates/src/runtime/game-agent.ts` with its templates, the guide.
  - **Reads:** #674, `game-rcon-native`'s clients, `LINUXGSM_RCON_GAMES`.
  - **Depends:** T9138 on `main`, which decides what the agent's script carries.
  - **Accept:** the bare-metal clients are used, not copied, and only a game of that protocol carries one. As
    for `source`: only over the private network, a public or published RCON port is refused, a wrong password
    is an error and the command is never typed into the session instead, and the answer keeps its protocol's
    limit and masking. A container test for each game's client has a right and a wrong password.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
- [ ] T9140 A declared, generated secret as `passwordVar` (ARK, Palworld)
  - **Owns:** the `passwordVar` check in `packages/agents/src/design/run.ts` and its plan-schema rule, the guide.
  - **Accept:** a variable in `app.env` is accepted only with `secret: true` and `source: generated`; one the
    user types stays refused, as does the agent's own token. The 24 characters stay the least, also after a
    `rotate`. The plan's text says that this password makes a player an admin. Palworld needs nothing of its
    own; the guide says that its developer has deprecated RCON.
  - **Verify:** `pnpm check`.
  - **Effort:** medium.
  - **Size:** S.
- [ ] T9141 FiveM: answers over RCON on the game's public port, in Docker and without it
  - **Condition:** opening an admin login on a public port in Docker is a new exception, so the founder confirms
    it to the lead before the merge (the dashboard's lead reported his yes on 2026-12-27).
  - **Owns:** a `fivemserver` row in `packages/plan-schema/src/linuxgsm-rcon.ts`, the public port rule in
    `packages/plan-schema/src/game-server.ts`, the approval's text, the guide.
  - **Depends:** T9139.
  - **First:** in FXServer's source or a container, confirm that it answers on the game's own port, that it speaks
    the `quake` client's protocol, and how it limits requests. If not, stop and report the size on #666.
  - **Accept:** as "Consoles on the game's public port" (#601): only when the plan asks, OpsCrew's own
    32-character password and never a declared one, the public console named in the design summary and in the
    approval, which also says that FiveM's RCON is off until OpsCrew sets the password. The agent uses it only
    inside the server or the private network, and never sends a refused password again. Only the RCON line of
    `server.cfg` changes, and the licence key in that file is never shown. The exception names this one game
    and protocol; every other public RCON port in Docker stays refused. A real container answers a command
    and refuses a wrong password.
  - **Verify:** `pnpm check`.
  - **Effort:** high.
  - **Size:** M.
