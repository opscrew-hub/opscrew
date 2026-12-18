# Tasks: 090 Player counts from the game's local query port

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n, "Q<n>" its lead
question n), [research.md](research.md) ("R<n>" its section n). **Issue:** #385.

**Numbering:** T9001-T9099. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a real game or a model.
  - The codec and the exchange are tested with synthetic datagrams through an injected socket.
  - The agent scripts are loaded the way `game-agent-script.test.ts` and
    `native-game-agent-script.test.ts` load them today. A fake A2S server on the loopback address,
    inside the test process, answers with the fixtures, as the RCON tests' fake TCP server does.
    Nothing leaves the machine.
- **No real replies.** Every datagram is built from the fixtures below. No captured traffic, no real
  server names, no player names.
- **No secret-shaped literal.** The agents' tokens and the game's environment use `fakeSecret(kind)`.
  Every test that reads a reply or an audit entry checks that none of them appears there.
- **Shared files.** Only T9002 edits `packages/plan-schema`, and the lead does it. No task edits
  `packages/contracts` or `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D7).** A plan without `query` renders byte for byte as before. That covers the
  manifest, both agent scripts, Compose, the deploy steps, the host steps and every hash. A task that
  changes a marked template's bytes for query plans bumps its revision in `TEMPLATE_REVISIONS`, and
  says so.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- **The plan:** FR-9001 to FR-9004: T9002.
- **The bounds:** FR-9005: T9006, T9007.
- **The query:** FR-9010 to FR-9013: T9003, T9004. FR-9014: T9003, T9005. FR-9015: T9005.
- **The agents:** FR-9020 to FR-9025: T9006, T9007. FR-9026: T9006. FR-9027: T9007.
- **Approval and guide:** FR-9030 and FR-9031: T9006. FR-9032: T9008.
- **The order:** FR-9040: T9001. FR-9041: the order, and T9009.
- **Success criteria:**
  - SC-9001: T9006, T9007;
  - SC-9002: T9003, T9006, T9007;
  - SC-9003: T9003, T9004;
  - SC-9004 and SC-9005: T9004, T9006, T9007;
  - SC-9006: T9006, T9007;
  - SC-9007: T9004;
  - SC-9008: every task.

## Fixtures

Fixtures live in `packages/server-agent/src/game-query/__fixtures__/a2s.ts`, as small builders and
named byte arrays. T9003 creates them, and T9004 and T9005 reuse them. T9006 and T9007 build the few
replies they need with a small builder of their own, since they never import another package's
internals.

- **`challenge(key)`:** `FF FF FF FF 41` and a 4-byte key.
- **`info(fields)`:** a builder for `FF FF FF FF 49` replies, in research.md R3's order, with
  defaults for every field.
- **Named replies:**
  - `reforger`: protocol 17, 0 of 64 players, 0 bots, a synthetic scenario name in `map`, a
    distinctive server name, folder and game (to prove they never come out);
  - `sourceWithExtras`: a Source game with the extra-data flag set and its port, Steam id and
    keywords after the version;
  - `ship`: app id 2400 with The Ship's three extra bytes;
  - `full`: 255 of 255 players and 255 bots;
  - `overfull`: 70 of 64 (reserved slots);
  - `mapAtLimit` (128 characters), `mapTooLong` (129), `mapControl` (holds `\x07`),
    `mapNotUtf8` (a lone continuation byte).
- **Malformed:**
  - `split`: `FF FF FF FE` and a plausible split header;
  - `goldSource`: `FF FF FF FF 6D` and an old-style body;
  - `wrongType`: `FF FF FF FF 44`;
  - `noHeader`: a body without `FF FF FF FF`;
  - `empty`: zero bytes;
  - `oversized`: 1401 bytes that start like `reforger`;
  - `shortChallenge`: `FF FF FF FF 41` with 3 key bytes.
- **Made at test time:** every valid reply cut at every byte, and 1000 random datagrams from a seeded
  generator.

## Wave 1: the approval and the plan field

- [ ] T9001 (lead) Record the ADR 0043 amendment
  - **Accept:**
    - the founder confirms the wording in plan.md, "The ADR 0043 amendment", on #385. The lead adds
      `needs-founder` to #385 while it waits, and removes it after;
    - the lead appends the amendment, dated the day it lands, with the founder's confirmation;
    - the lead confirms that no constitution change is needed (plan.md, after the amendment), or
      records the change the founder asks for;
    - `AGENTS.md`'s `packages/server-agent` line names the query fragment: the lead edits it in the
      feature's pull request, once the fragment exists;
    - Q1 to Q6 are confirmed or changed in plan.md, "Lead decisions";
    - D1 to D8 are confirmed or changed in plan.md.
  - **Depends:** the founder's confirmation. Nothing of this feature merges to `main` before this
    lands. Wave 2 may build meanwhile.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium (lead).

- [ ] T9002 (lead; shared: plan-schema) `gameServer.agent.query`
  - **Owns:**
    - in `packages/plan-schema`: `src/game-server.ts` (`GAME_QUERY_PROTOCOLS`,
      `GameQueryProtocolSchema`, `GameServerQuerySchema`, the `query` field and its `status` check),
      `game-server.test.ts`, the exports in `index.ts`, and `schemas/*.schema.json` (generated);
    - tests only in `packages/agents/src/design/` for `declaredGameAgent`.
  - **Reads:** D2; spec FR-9001 to FR-9004.
  - **Depends:** built beside T9001; merges only after T9001 lands, in its own pull request. Until
    T9006 and T9007, `buildGameAgentBounds` leaves `query` out, so no server changes.
  - **Accept:**
    - every existing fixture plan and declared app parses to the same value. The generated schemas
      change only by the new optional field (a test diff);
    - `query: { protocol: a2s, port: 17777 }` parses with `runtime: linuxgsm` and with Docker;
    - **refused, one test each, each message naming the field and what to do:**
      - a protocol other than `a2s` (`minecraft`, `A2S`, an empty string), naming the supported
        list;
      - a missing port, port 0, port 65536 and a port that isn't an integer;
      - an extra key in `query` (the object is strict);
      - `query` without `status` in `allowedActions`, saying to add `status`;
    - **design:**
      - a declared native `game.agent` with `query` reaches the plan unchanged through
        `declaredGameAgent`;
      - a declared Docker `game.console` keeps the plan's `query`;
      - design adds no `query` of its own;
    - every TSDoc says what reads the field (the bounds manifest, both agents).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/agents`.
  - **Effort:** medium.

## Wave 2: the codec, the exchange and the fragment (`packages/server-agent`)

- [x] T9003 The A2S codec and the sample's schema
  - **Owns:** `packages/server-agent/src/game-query/{a2s,schema}.ts` and their tests; the fixtures in
    `game-query/__fixtures__/a2s.ts`.
  - **Reads:** D4, D5, D6; research.md R3, R8.
  - **Depends:** nothing. It may start beside wave 1.
  - **Accept:**
    - **the request:**
      - without a challenge: `FF FF FF FF 54`, `Source Engine Query`, then a NUL (25 bytes);
      - with one: the same, then the 4 key bytes as received (29 bytes);
    - **`parseA2sReply` returns** a challenge, an info result or `malformed`, and never throws;
    - **info:**
      - `reforger` gives 0 players, 64 max, 0 bots and the scenario;
      - `sourceWithExtras` and `ship` give their counts, and the fields after VAC are ignored;
      - `full` gives 255, 255 and 255; `overfull` gives 70 of 64 as is;
      - zero is `0`, never a missing field;
    - **the map:**
      - `mapAtLimit` keeps its map;
      - `mapTooLong`, `mapControl` and `mapNotUtf8` leave `map` out and keep the counts;
      - the server name, folder and game never appear in any output (searched by their text);
    - **malformed:** `split`, `goldSource`, `wrongType`, `noHeader`, `empty`, `oversized`,
      `shortChallenge`, and every valid reply cut at every byte;
    - **robustness:** 1000 random datagrams from a seeded generator never throw;
    - **`GameQuerySampleSchema`:**
      - it accepts an `ok` sample with counts, and a `stopped` one without;
      - it refuses counts or `map` without `ok`, a count of 256 or -1, a map of 129 characters, an
        unknown state, and a `protocol` with capitals or over 32 characters;
      - it accepts an `unsupported` sample naming a protocol other than `a2s`;
      - `sampledAt` must be RFC 3339.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** high.

- [x] T9004 The exchange and the reuse window
  - **Owns:** `game-query/{exchange,reuse}.ts` and their tests, with a fake socket and a fake clock.
  - **Reads:** D3, D5, D6; research.md R6, R8.
  - **Depends:** T9003.
  - **Accept:**
    - **the socket:**
      - one fresh socket per query, connected to the given host and port before the first send;
      - closed on the reply, on an error and at the deadline (the fake records each call);
      - the host and the port come only from the arguments;
    - **the challenge round:**
      - a challenge, then info: `ok`, two sends, the second carrying the key;
      - a second challenge: `malformed`, and no third send;
    - **failures:**
      - no reply: `unavailable` at 1500 ms, the socket closed; a reply after that is ignored;
      - `ECONNREFUSED` on the socket: `unavailable` at once;
      - a datagram over 1400 bytes: `malformed`;
      - a socket maker that throws: `unavailable`;
    - **`sampledAt`** is the fake clock's time when the attempt ended;
    - **reuse:**
      - calls during a query share it: one socket;
      - a call within 10 seconds of a query's end gets its result, with its first `sampledAt`;
      - after 10 seconds, a new query runs;
      - `stopped` sends nothing, gives `stopped`, and clears the kept result;
      - one call a second for a minute starts at most 6 queries;
    - **unknown protocols:** any protocol but `a2s` gives `unsupported`, and no socket is made;
    - **the schema:** every result passes `GameQuerySampleSchema`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** high.

- [x] T9005 The fragment and the JSON Schema
  - **Owns:**
    - `game-query/main.ts`;
    - `scripts/gen-bundle.ts` (a new output) and `src/generated/game-query.ts`;
    - `src/game-query-bundle.test.ts`;
    - `scripts/gen-schema.ts` (a second output) and `schemas/game-query-v1.json`;
    - the exports in `src/index.ts`: `GAME_QUERY_SCRIPT`, `GAME_QUERY_PROTOCOLS_SPOKEN`,
      `GameQuerySampleSchema` and its type.
  - **Reads:** `scripts/gen-bundle.ts`, `src/bundle.test.ts`, `scripts/gen-schema.ts`.
  - **Depends:** T9004. If feature 089's T8907 changed `gen-bundle.ts` first, rebase onto it.
  - **Accept:**
    - `GAME_QUERY_SCRIPT` is an IIFE that sets only `OpsCrewGameQuery`, with `protocols` and
      `createGameQuery`;
    - it is built for `node18`. Its text has no `import`, `require(`, `eval(`, `Function(`,
      `process.env` or `node:` (a test reads the text), so it reaches only the socket maker it is
      given;
    - it is under 16 KiB;
    - the test fails when the committed fragment is stale;
    - the fragment, run under Node in a test with a fake socket maker, gives T9004's `reforger`
      sample after a challenge;
    - `schemas/game-query-v1.json` is generated from `GameQuerySampleSchema`, and a test fails when
      it is stale;
    - `GAME_QUERY_PROTOCOLS_SPOKEN` is `["a2s"]` and equals the fragment's `protocols`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/server-agent`.
  - **Effort:** medium.

## Wave 3: the agents on the server

- [ ] T9006 [P] Docker: query mode, the bounds, the network, the approval note
  - **Owns:**
    - in `packages/iac-templates/src/runtime/`: `game-agent-script.ts` and `game-agent.ts`, with
      their tests and snapshots;
    - `TEMPLATE_REVISIONS` and `markers/__snapshots__/revisions.txt`, only if a marked template
      changes.
  - **Reads:** D3, D5, D6, D7; spec FR-9005, FR-9020 to FR-9026, FR-9030, FR-9031.
  - Accept also (from the #422 review, 2026-12-17): the agent creates the query inside a try, so a
    bounds file with a bad `query` never crashes the agent or fails `status`: the reply then carries
    `query: { v: 1, state: "unsupported", … }` and the audit records it; the agent copies the shared
    sample into its reply and never changes it in place.
  - **Depends:** T9002, T9005, and feature 089's pull request merged (Q4).
  - **Accept:**
    - **byte identity:** without `query`, every existing game fixture plan renders as feature 089's
      snapshots, byte for byte, with the same hashes: `game-agent.mjs`, the manifest, Compose and
      the deploy steps;
    - **the bounds:** `query` appears only when the plan has it, `schemaVersion` doesn't change, and
      the bounds hash changes only for query plans;
    - **query mode:** with `query`, the script embeds `GAME_QUERY_SCRIPT`, imports `node:dgram` and
      sets `QUERY_HOST = SERVICE`. Without it, none of these;
    - **through `handleAction`,** with a fake A2S server on the loopback address (`QUERY_HOST`
      patched as the RCON tests patch `RCON_HOST`):
      - a running game: an `ok` sample; with a challenge first, too;
      - no answer: `unavailable` within 1.5 seconds, and `ok`, `status` and `image` equal the reply
        without a query;
      - a stopped container: `stopped`, and the fake server gets no datagram;
      - a malformed reply: `malformed`;
      - a request carrying `host`, `port` or `protocol`: the fake server sees only the bounds' port;
      - bounds naming `protocol: minecraft` (written by hand): `unsupported`, and no datagram;
    - **the hello** carries `query: { v: 1, protocol: "a2s" }` only in query mode with a query in
      the bounds;
    - **the audit:** the `status` entry has `query: <state>`, and no count or map;
    - **older agents:** feature 089's committed `game-agent-0.2.17.mjs`, given bounds with `query`,
      replies to `status` as before, and the fake server gets no datagram;
    - **a query-mode script with bounds without `query`** adds no field and sends nothing;
    - **Compose:**
      - `game-query` has `internal: true`, and only `app` and `opscrew-game-agent` join it;
      - `app` keeps every network it had, and with RCON it has both `game-rcon` and `game-query`;
      - nothing is published, and the proxy's Caddyfile is unchanged;
      - two apps' Compose files each have their own `game-query`, and each bounds its own port;
    - **the approval note** names the protocol and the port. **The disclosure** adds the Docker
      sentence only with a query. Both are unchanged without one;
    - `GAME_QUERY_PROTOCOLS_SPOKEN` equals `GAME_QUERY_PROTOCOLS` from `@opscrew/plan-schema`;
    - every `query` in every reply passes `GameQuerySampleSchema`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** high.

- [ ] T9007 [P] Native LinuxGSM: query mode in the agent, the host step's bounds
  - **Owns:**
    - `packages/iac-templates/src/runtime/native-game-agent-script.ts` and its tests;
    - in `packages/connectors/ssh-host/src/native-game-agent.ts`, `query` in `boundsSchema` only,
      with its tests.
  - **Reads:** D3, D5, D6, D7; spec FR-9005, FR-9020 to FR-9025, FR-9027.
  - Accept also (from the #422 review, 2026-12-17): the agent creates the query inside a try, so a
    bounds file with a bad `query` never crashes the agent or fails `status`: the reply then carries
    `query: { v: 1, state: "unsupported", … }` and the audit records it; the agent copies the shared
    sample into its reply and never changes it in place.
  - **Depends:** T9002, T9005, and feature 089's pull request merged (Q4).
  - **Accept:**
    - **byte identity:** without `query`, the native script, the data helper, the host step,
      `scriptSha256`, the installation fingerprint and the host plan's hash are unchanged, byte for
      byte, for every existing fixture;
    - **the host step:** `boundsSchema` accepts `query` and refuses a bad port. A step with `query`
      has the same sudoers file and the same unit as one without: no new sudo rule, no unit change;
    - **through `createAgent`,** with a fake A2S server on the loopback address at the bounds' port:
      - `active` with live tasks: an `ok` sample; with a challenge first, too;
      - `inactive` or `failed`: `stopped`, and no datagram;
      - no answer: `unavailable` within 1.5 seconds, the rest of the reply unchanged;
      - a malformed reply: `malformed`;
      - an unknown protocol in the bounds: `unsupported`, and no datagram;
    - **where:** datagrams go only to `127.0.0.1` at the bounds' port. A request's `host`, `port` or
      `protocol` changes nothing;
    - **concurrency:** `status` stays a non-changing action, so it still answers during a
      `world-backup` or a `game-update`. Concurrent `status` calls share one query;
    - **the hello** carries `query` only in query mode with a query in the bounds;
    - **the audit:** the `status` entry has `query: <state>`, and no count or map;
    - **older agents:** feature 089's committed copy of the native script, given bounds with
      `query`, replies to `status` as before and sends no datagram;
    - **Node 18:** the query-mode script passes `node --check` and uses nothing newer than Node
      18.15.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host`.
  - **Effort:** high.

## Wave 4: the guide and the gate

- [ ] T9008 The guide
  - **Owns:** `docs/guide/game-server-agent.md`.
  - **Reads:** plan.md "Security model", D2 to D6; research.md R4, R6.
  - **Depends:** T9006, T9007.
  - **Accept:**
    - **the plan field:** a native Arma Reforger example and a Docker Source-engine example, and
      where to find a game's query port;
    - **the reply:** each state and what to do about it, and that zero is `0`;
    - **the limits:** the deadline, the reuse window, at most 6 queries a minute, and a suggestion
      to poll no faster than every 30 seconds;
    - **where the query goes,** per runtime. The port isn't public, and OpsCrew opens nothing for
      it;
    - **binding:** a game that binds its query to one public address only reads `unavailable`;
      bind it to all addresses or to loopback;
    - **what never leaves the server:** the server's name, its rules, player names, the raw reply;
    - **older agents** and plans without a query;
    - **the disclosure,** as the amendment words it;
    - `pnpm lint` passes.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [ ] T9009 (lead) The gate and the founder's live check
  - **Depends:** T9008.
  - **Accept:**
    - `pnpm check` is green on the feature branch, rebased on `main`;
    - every review finding is fixed before the merge;
    - the pull request lists the founder's live check as steps:
      - on a native Arma Reforger server, add `query` with the game's `a2s` port and approve the
        host plan;
      - ask for `status` from the dashboard: 0 of the game's capacity and the scenario;
      - stop the game: `stopped`; start it: `ok` again within 10 seconds of the next `status`;
      - the same on a Docker Source-engine game, if one is at hand;
    - the result is recorded on the pull request.
  - **Verify:** `pnpm check`.
  - **Effort:** medium (lead).
