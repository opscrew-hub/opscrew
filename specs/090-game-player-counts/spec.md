# Specification: Player counts from the game's local query port (090)

**Issue:** #385 · **Catalog side:** [opscrew-hub/templates#44](https://github.com/opscrew-hub/templates/issues/44)
· **Roadmap:** "Game server follow-ups", step 3 · **Approval:** the ADR 0043 amendment in plan.md
waits for the founder's confirmation · **Target:** 0.2.18

## Why

An owner of a game server wants to see how many players are online, the server's capacity and the
current map or scenario. Today the agent's `status` says only whether the game runs.

Most dedicated game servers answer a small read-only query on a UDP port for server browsers. Arma
Reforger answered Valve's A2S_INFO on its configured query port with 0 of 64 players and its
scenario, and needed no RCON password (#385).

This feature lets `status` ask the game itself, on the server, over the protocol and port the
approved plan names. It opens no port, sends no credential and never asks for player names.

## Scope

**In:**
- One optional plan field, `gameServer.agent.query: { protocol, port }`, bound by the plan's hash.
- One protocol in v1: Valve's A2S_INFO, challenge replies included.
- Optional, versioned fields in the `status` reply: online players, capacity, bots, map or
  scenario, the sample's time and its state.
- Both runtimes: native LinuxGSM (the agent queries the loopback address) and Docker (the agent
  queries the game over a private network only the two join).
- A capability in the agent's hello, so the dashboard knows when to expect the fields.
- A zod schema of the fields, and a JSON Schema generated from it, for readers.
- The ADR 0043 amendment (founder's confirmation), the approval note, the disclosure and the guide.

**Out:**
- **Player management and RCON.** Feature 091 (#383 and #391).
- **Player identities.** A2S_PLAYER, which returns names, is never sent. A2S_RULES isn't either.
- **Other protocols** (Minecraft's query, Quake 3, GameSpy and others). The schema refuses them
  until a later feature adds each one (plan.md, "Later").
- **Split A2S replies** in several packets. They read as `malformed`.
- **The catalog's declarations** (templates#44). The catalog proposes a protocol and a port; this
  feature consumes them through the plan only.
- **The dashboard's screens.** This repository defines the plan field, the reply and its schema.
- **A poller, history or graphs.** The agent queries only when `status` asks.
- **`opscrew status` and MCP showing counts.** The CLI doesn't talk to the agent.

## User Scenarios & Testing

### User Story 1 - See who's on an Arma Reforger server (Priority: P1)

An owner runs Arma Reforger on native LinuxGSM. The plan names `query: { protocol: a2s, port:
17777 }`, and allows `status`. The dashboard asks for `status`.

**Acceptance:**
1. **Given** the game runs and answers on 17777, **when** `status` runs, **then** the reply keeps
   `ok`, `status` and every field it had, and adds `query` with `state: "ok"`, `players: 0`,
   `maxPlayers: 64`, the scenario in `map`, and `sampledAt`.
2. **Given** the game first answers with a challenge, **then** the agent resends with it once and
   reads the info reply.
3. Zero players reads as `players: 0`, never as a missing field.

### User Story 2 - A Docker game on a non-default port (Priority: P1)

A Source-engine game runs in Docker. Its plan names `query: { protocol: a2s, port: 27016 }`, the
port the game answers on inside its container.

**Acceptance:**
1. **Given** the plan, **then** Compose adds a network `game-query` with `internal: true`, joined by
   `app` and `opscrew-game-agent` only. `app` keeps its other networks. Nothing is published.
2. **When** `status` runs, **then** the agent queries `app:27016` and replies as in story 1.

### User Story 3 - Telemetry fails, status still works (Priority: P1)

**Acceptance:**
1. **Given** the game is stopped, **then** `query.state` is `stopped` and nothing is sent.
2. **Given** no answer within 1.5 seconds, or a refused port, **then** `query.state` is
   `unavailable`.
3. **Given** a reply that is truncated, too large, split, from GoldSource, or a second challenge,
   **then** `query.state` is `malformed`.
4. In every case `ok`, `status` and `image` are what they would be without a query, and no count
   or map is in the reply.

### User Story 4 - Plans without a query, and older agents, keep working (Priority: P1)

**Acceptance:**
1. **A plan without `query`** renders the same output as before, byte for byte: both agent scripts,
   the bounds manifest, Compose, the host steps and every hash.
2. **An older agent** (a committed 0.2.17 script) given bounds with `query` answers `status` as
   before, with no `query` field and no datagram sent.
3. **A query-mode agent** given bounds without `query` sends nothing and adds no field.

### User Story 5 - Two Docker games on one server (Priority: P2)

**Acceptance:**
1. **Given** two apps with a query each, **then** each Compose project has its own `game-query`
   network, and each agent's bounds name only its own port.
2. An agent never sends to a host or port its request names. Only the bounds count.

### Edge Cases

- **The request tries to steer the query.** A `status` request carrying `host`, `port`, `protocol`
  or any other field queries exactly what the bounds name. Extra fields are ignored, as today.
- **Many `status` calls.** Calls during a query wait for it. A result is reused for 10 seconds.
  So at most 6 queries a minute, whatever the dashboard sends.
- **The game restarts.** A `stopped` status clears the kept result, so an old count never shows for
  a new run.
- **A late datagram** from an earlier query never reaches a later one: each query has its own
  socket, closed at its end.
- **Datagrams from elsewhere** are dropped: the socket is connected to the query address only.
- **A third challenge round.** At most one challenge is answered. A second is `malformed`.
- **Counts.** Each is a single byte, 0 to 255. `players` above `maxPlayers` (reserved slots) is
  reported as given.
- **The map.** Not UTF-8, a control character, or more than 128 characters: `map` is left out, and
  the counts still count. The name, folder and game strings are never returned.
- **A protocol the agent doesn't speak** in its bounds (a newer plan's, with an older script):
  `unsupported`, and nothing is sent.
- **The game binds its query to one public address only.** The loopback query gets no answer:
  `unavailable`. The guide says how to bind it.
- **The query port is also public.** Nothing changes. OpsCrew neither opens nor closes it for the
  query.
- **The game is still loading** and doesn't answer yet: `unavailable` until it does.
- **The port changes in the game's config by hand.** Queries go to the plan's port and read
  `unavailable` until the plan is updated and approved.

## Requirements

### The plan (shared: `packages/plan-schema`)

- **FR-9001:** `gameServer.agent.query` is an optional strict object `{ protocol, port }`.
  - It is allowed on both runtimes.
  - It needs `status` in `allowedActions`. Without it, the plan is refused, saying to add `status`.
- **FR-9002:** `protocol` is one of `GAME_QUERY_PROTOCOLS`, which holds only `a2s` in v1. Any other
  value is refused, naming the supported list. There is no default.
- **FR-9003:** `port` is 1 to 65535 and required, with no default. It is the port the game answers
  queries on: inside its container in Docker, on the server natively. It is not a public port, and
  OpsCrew opens nothing for it.
- **FR-9004:** **Unchanged plans.**
  - Every plan and declared app without `query` parses to the same value as before.
  - A declared native `game.agent` carries `query` into the plan unchanged (`declaredGameAgent`).
  - A declared `game.console` keeps the plan's `query`.
  - The generated JSON schemas change only by the new optional field.

### The bounds

- **FR-9005:** The bounds manifest carries `query` only when the plan has it. `schemaVersion` stays
  1 (research.md R9). The native host step's bounds check (`boundsSchema` in `ssh-host`) validates
  it.

### The query (`packages/server-agent`)

- **FR-9010:** **The exchange.**
  - A fresh UDP socket connected to the query address.
  - The A2S_INFO request, and with a challenge reply, the same request with the challenge appended,
    once.
  - 1500 ms for the whole exchange, then the socket closes. No other retry.
- **FR-9011:** **The reply's limits.** Each datagram is at most 1400 bytes. These are `malformed`:
  - a larger datagram;
  - a split reply (`FF FF FF FE`);
  - a GoldSource reply (`6D`);
  - a second challenge;
  - any other header;
  - a field cut short.
- **FR-9012:** **The sample** is `{ v: 1, protocol, state, sampledAt, players?, maxPlayers?, bots?,
  map? }`.
  - `state` is `ok`, `stopped`, `unavailable`, `malformed` or `unsupported`.
  - `players`, `maxPlayers` and `bots` come only with `ok`, as integers from 0 to 255.
  - `map` comes only with `ok`, when it is valid UTF-8, has no control character and has at most
    128 characters.
  - `sampledAt` is when the attempt ended (RFC 3339).
- **FR-9013:** **Reuse.** At most one query runs at a time, and calls during it share its result. A
  result is reused for 10 seconds after it ends. A `stopped` state clears it.
- **FR-9014:** **The schema.** `GameQuerySampleSchema` (zod) is exported from
  `@opscrew/server-agent`. `gen:schema` writes it as `schemas/game-query-v1.json` for the
  dashboard. Every output of the parser and the exchange passes it.
- **FR-9015:** **The fragment.** The codec, the exchange and the reuse are bundled into one generated
  script fragment for Node 18 and later, with no imports. The agent hands it the UDP socket maker
  and the clock. A test fails when the committed fragment is stale.

### The agents, both runtimes (`packages/iac-templates`, `packages/connectors/ssh-host`)

- **FR-9020:** **Query mode only with a query.** The agent scripts carry the fragment and the query
  code only when the plan names a query. Without one, both render byte for byte as before.
- **FR-9021:** **Part of `status`.** No new action and no timer. In query mode, with a query in its
  bounds, `status` adds `query` to its reply.
  - Only a running game is queried. Otherwise the state is `stopped`.
  - Telemetry never changes the reply's `ok`, `status` or `image`, and never fails the action.
- **FR-9022:** **Where.** Natively, `127.0.0.1:<port>`. In Docker, `app:<port>` (the game's
  service name). The host and port come only from the bounds, never from the request.
- **FR-9023:** **Unknown protocols fail closed.** A protocol in the bounds that the agent doesn't
  speak gives `unsupported`, and nothing is sent.
- **FR-9024:** **The hello.** In query mode, with a query in its bounds, the hello carries
  `query: { v: 1, protocol }`.
- **FR-9025:** **The audit.** The `status` entry adds `query: <state>`. It records no count and no
  map.
- **FR-9026:** **Docker.** With a query, Compose adds the network `game-query` (`internal: true`),
  joined by `app` and `opscrew-game-agent` only. `app` keeps every network it had. Nothing is
  published, and the scoped proxy gains no route.
- **FR-9027:** **Native.** The agent queries from its own process as `deploy`. No sudo rule, no
  helper and no unit change. The Node 18.15 floor stays.

### Approval and guide

- **FR-9030:** `gameAgentApprovalNote` names the query: its protocol, its port, and that the agent
  asks the game on the server itself.
- **FR-9031:** In Docker, with a query, `gameServerBoundsDisclosure` adds one sentence: the agent and
  the game share a private network, so a tampered agent can reach any port of the game's container
  on it, as with RCON's network. The design summary already shows the disclosure. Without a query,
  both texts are unchanged.
- **FR-9032:** `docs/guide/game-server-agent.md` documents the plan field, the reply, the states,
  the limits, the Docker network, binding the query to loopback, and the disclosure.

### The approval and the order

- **FR-9040:** The founder confirms the ADR 0043 amendment (plan.md). No code of this feature
  merges to `main` before the lead records it (T9001).
- **FR-9041:** The feature ships whole in 0.2.18. No release is cut between the merge of T9002 and
  the merge of the feature's pull request.

## Success Criteria

- **SC-9001:** A plan without `query` renders the same output as before, byte for byte, for every
  existing game fixture: the manifest, both agent scripts, Compose, the deploy steps, the host steps,
  and the plan and host-step hashes.
- **SC-9002:** On the Arma Reforger-shaped fixture (0 of 64, a scenario, a challenge first), the
  reply holds `players: 0`, `maxPlayers: 64` and the scenario, on both runtimes.
- **SC-9003:** Every malformed fixture gives `malformed`, and nothing throws. Truncating any valid
  fixture at every byte, and 1000 random datagrams, never throw. Every result passes
  `GameQuerySampleSchema`.
- **SC-9004:** No datagram goes anywhere but the bounds' port on the loopback address (native) or on
  `app` (Docker), whatever the request holds.
- **SC-9005:** With a game that never answers, `status` returns within 1.5 seconds of its usual
  time, with the same `ok`, `status` and `image`.
- **SC-9006:** The committed 0.2.17 agent scripts, given bounds with `query`, reply to `status` as
  before and send no datagram.
- **SC-9007:** 60 `status` calls in a minute send at most 6 queries.
- **SC-9008:** No reply, audit entry or log line from any test holds a fixture secret (`fakeSecret`
  values in the agents' environments) or a player name.

## Security & Trust Boundaries

- **The plan grants; nothing else does.** The protocol and the port live only in the plan and its
  root-owned bounds manifest, bound by the plan's hash. The catalog and the dashboard only propose.
  The request can't name a host, a port or a protocol.
- **What leaves the server:** three small numbers, a map name, a time and a state. Never
  the server's name, its rules, a player's name or the raw reply.
- **The game is untrusted.** Its reply is parsed within fixed limits. A tampered game can lie about
  its counts or stall until the deadline, and nothing more.
- **A leaked agent token** can ask for `status`, which it could already. It can't make the agent
  send more than 6 queries a minute, or send them anywhere else.
- **A tampered agent:**
  - **Docker:** it can reach any port of the game's container on `game-query`, not only the query
    port, as with RCON's network. It still has no inbound port and no new proxy route.
  - **Native:** nothing new. It could already send network traffic.
- **Root, the deploy user with Docker access, and a deploy runner in the `docker` group** can still
  exceed every bound (ADR 0043 D7). The plan, the design summary and the guide keep saying so.
