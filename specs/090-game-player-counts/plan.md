# Implementation Plan: Player counts from the game's local query port (090)

**Issue:** #385 · **Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) ·
**Catalog side:** [opscrew-hub/templates#44](https://github.com/opscrew-hub/templates/issues/44)

## Summary

`status` learns to ask the game how many players are on.

- **The plan** names the protocol and the port, bound by its hash. v1 has one protocol, Valve's
  A2S_INFO.
- **The agent** sends one bounded query to the game on the server itself, only when `status` asks
  and the game runs. It keeps the result for 10 seconds.
- **The reply** gains an optional, versioned `query` field. Every field it had stays as it was,
  whatever the query does.
- **Natively,** the agent queries the loopback address. **In Docker,** it queries `app` over a new
  private network only the two join, as RCON already does.
- **Plans without a query** render byte for byte as today, agent scripts included.

The Docker network widens what a tampered agent can reach. That needs an ADR 0043 amendment, which
the founder confirms (below), before any code of this feature merges.

## Technical Context

- **Language:** TypeScript (strict ESM) for the schema and the codec. Generated plain JavaScript
  runs on the server.
- **Server runtimes:**
  - Docker: Node 24 (`node:24-alpine`) as the deploy uid, read-only root, no capabilities.
  - Native: Debian's or Ubuntu's `nodejs`, 18.15 or newer, as `deploy` under systemd.
- **Bundling:** esbuild, already a dev dependency of `packages/server-agent`
  (`scripts/gen-bundle.ts`).
- **No new dependency** (research.md R7).
- **Testing:** Vitest.
  - The codec and the exchange are tested with synthetic datagrams through an injected socket.
  - The agent scripts are loaded the way `game-agent-script.test.ts` and
    `native-game-agent-script.test.ts` already load them. A fake A2S server on the loopback address
    in the test process answers, as the RCON tests' fake TCP server does. Nothing leaves the
    machine.

## Constitution Check

- **I (Safety gate).**
  - The protocol and the port live only in the plan and its root-owned bounds, bound by the plan's
    hash. A change is a new plan and a new approval.
  - The query is part of `status`, an action the constitution already lists. No new action, so no
    constitution change.
  - The Docker network widens a tampered agent's reach, so ADR 0043 gets an amendment, confirmed by
    the founder (T9001). The approval note and the disclosure say so plainly.
- **II (The user owns everything).** The query code is part of the agent's plain script on the
  user's server.
- **IV (Secrets never leak).** No credential is sent or read. The reply passes the agent's redactor
  like every reply. The audit records only the state.
- **V (Deterministic first).** No model. The codec is deterministic code.
- **VI (Contracts first).** The plan-schema change is its own task (T9002), done by the lead. The
  fragment and the schema are reached only through `@opscrew/server-agent`'s root export. No change
  to `packages/contracts`.
- **VII (Test first).** Every task starts with failing tests on synthetic fixtures.
- **X (Lean dependencies).** No new dependency. GameDig was weighed and rejected (research.md R7).

## Decisions

### D1. Part of `status`, on demand, no poller

- **What.** The agent queries the game while it answers `status`. Nothing runs on a timer.
- **Why.** The issue asks to reuse a local provider before adding a poller. None fits (research.md
  R2): OpsCrew's read-only agent can't reach the game and isn't on native servers, and LinuxGSM's
  query only checks that the game answers.
- **Why not a new action.** `status` is already approved, rate-limited and audited. A new action
  would need a constitution change for a read the owner already sees as "status".
- **Requires `status`.** A plan with `query` but without `status` is refused.

### D2. The plan names the protocol and the port

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm: { serverScript: armarserver }
  agent:
    enabled: true
    console: linuxgsm
    allowedActions: [status, start, stop, restart]
    query: { protocol: a2s, port: 17777 }
```

- **The shape.** `GameServerQuerySchema`, a strict object:
  - `protocol`: `GameQueryProtocolSchema`, an enum of `GAME_QUERY_PROTOCOLS = ["a2s"]`;
  - `port`: `PortSchema`, required.
- **No defaults.** Arma Reforger's query port has no reliable default (research.md R4). The catalog
  proposes the port and the owner approves it with the plan.
- **Fail closed.** An unknown protocol is refused by the schema. An agent that meets a protocol it
  doesn't speak sends nothing (D6).
- **The declared app.** A native `game.agent` reuses `GameServerAgentSchema`, so it carries `query`
  with no new declared field. Docker plans take `query` from `opscrew/plan.yaml`, as feature 089's
  typed grants do.
- **A shared file.** T9002 is the only task that edits `packages/plan-schema`.

### D3. Where the query goes

- **Native:** `127.0.0.1:<port>`, from the agent's own process as `deploy`. No sudo rule, helper or
  unit change (research.md R6).
- **Docker:** `app:<port>`, over a new network `game-query`:
  - `internal: true`, so it has no way out;
  - joined by `app` and `opscrew-game-agent` only;
  - present only when the plan has a query;
  - separate from RCON's `game-rcon`, so each feature's network has one reason to exist. A plan
    with both gets both.
- **`app` keeps its networks.** `gameAgentAppNetworks` adds `game-query` to whatever list `app`
  has, as it adds `game-rcon` today.
- **The host is fixed in the script.** `QUERY_HOST` is `SERVICE` in Docker (the tests patch it to
  the loopback address, as they do `RCON_HOST`) and `127.0.0.1` natively. The request can't name
  one.

### D4. The A2S client: own code, bundled, zod at the readers' boundary

- **Where:** `packages/server-agent/src/game-query/`:
  - `a2s.ts`: `a2sInfoRequest(challenge?)` and `parseA2sReply(bytes)`, which returns a challenge, a
    sample or `malformed`. It never throws;
  - `exchange.ts`: `queryA2s({ createSocket, host, port, now, deadlineMs })`, the socket's life,
    the challenge round, the deadline and the size cap;
  - `reuse.ts`: `createGameQuery({ query, host, createSocket, now })` (the fragment has no imports, so the agent
    hands over its fixed host and socket maker; lead, 2026-12-17), one query in flight, the 10-second reuse and the
    clear on `stopped`;
  - `schema.ts`: `GameQuerySampleSchema` (zod) and its type. Its `protocol` is any name of 1 to 32
    lowercase letters, digits and hyphens, so a reader also accepts an `unsupported` sample naming
    a newer protocol;
  - `main.ts`: the fragment's entry, an IIFE that sets one global, `OpsCrewGameQuery`, with
    `protocols` (`["a2s"]`, the ones it speaks) and `createGameQuery`.
- **Its own list.** `packages/server-agent` doesn't depend on `@opscrew/plan-schema`, and this
  feature adds no dependency. T9006 tests that the fragment's `protocols` equals
  `GAME_QUERY_PROTOCOLS`.
- **The fragment** (`src/generated/game-query.ts`, `GAME_QUERY_SCRIPT`, target `node18`) has no
  imports. The agent passes `dgram.createSocket` and its clock. So the fragment can't open a file
  or reach anything but the socket it is given.
- **zod.** The fragment checks every field by hand. Bundling zod would add about 108,000 characters
  to a native script capped at 262144 (research.md R7). The zod schema is the contract for readers:
  - every test of the codec, the exchange and the agents checks each output against it;
  - `gen:schema` writes it as `schemas/game-query-v1.json` for the dashboard.

### D5. Limits and timing

| Limit | Value | Why |
|---|---|---|
| Datagrams sent per query | 2 at most | one request, one challenge round |
| Deadline for the whole exchange | 1500 ms | LinuxGSM waits 2 s for one packet (research.md R8) |
| Datagram size | 1400 bytes | Valve's packet size (research.md R3) |
| Map | 128 characters, UTF-8, no control character | longer than any known scenario name |
| Reuse window | 10 s | at most 6 queries a minute |
| Queries in flight | 1 | calls during a query share it |

- **Only while running.** Docker: `State.Status === "running"`. Native: the existing `status`
  result is `running`.
- **One fresh connected socket per query** (research.md R6). It is closed on the reply, an error or
  the deadline, whichever comes first.

### D6. The reply, the hello and the audit

- **`unsupported` takes precedence over `stopped`** (lead, 2026-12-17): a protocol the agent
  doesn't speak reads `unsupported` whether the game runs or not, and nothing is sent.
- **The `status` reply** in query mode, with a query in the bounds:

  ```json
  { "ok": true, "requestId": "r1", "status": "running",
    "query": { "v": 1, "protocol": "a2s", "state": "ok", "sampledAt": "2026-12-17T10:00:00.000Z",
               "players": 0, "maxPlayers": 64, "bots": 0, "map": "<the scenario>" } }
  ```

- **States:**
  - `ok`: the game answered. Counts and, when valid, `map` follow;
  - `stopped`: the game isn't running. Nothing was sent;
  - `unavailable`: no answer within the deadline, or the port refused;
  - `malformed`: an answer outside the limits (spec FR-9011);
  - `unsupported`: the bounds name a protocol this agent doesn't speak. Nothing was sent.
- **The existing fields stay.** `ok`, `status` and `image` are computed as today. The query runs
  after them and can only add `query`.
- **The hello** adds `query: { v: 1, protocol: "a2s" }`.
- **The audit.** The `status` entry adds `query: "<state>"`. No count, no map.
- **`v: 1`.** A later change to the sample's meaning bumps it. New optional fields don't.

### D7. Byte identity and compatibility

- **Query mode renders only with a query.** Both agent scripts take the fragment, `node:dgram`, the
  query code and the hello field only then. Without a query, these stay as they are:
  - the native host step's `scriptSha256`, its fingerprint and the host plan's hash;
  - the Docker `game-agent.mjs`;
  - the manifest;
  - Compose;
  - the deploy steps.
- **No `schemaVersion` bump.** Older agents ignore the new field (research.md R9). A query-mode
  script with bounds lacking `query` sends nothing. So every mix of script and bounds is safe, and
  neither stays down.
- **Feature 089's typed mode** is a separate switch in the same renderers. Query mode works with
  both manifest versions.
- **Tests.** A byte-identity test renders every existing game fixture plan and compares it with the
  snapshots feature 089 commits (SC-9001).

### D8. Where the code goes

- **`packages/plan-schema/src/game-server.ts`:** `GAME_QUERY_PROTOCOLS`, `GameQueryProtocolSchema`,
  `GameServerQuerySchema`, the `query` field and its `status` check (T9002).
- **`packages/server-agent/src/game-query/`** (new) and `scripts/gen-bundle.ts`,
  `scripts/gen-schema.ts`, `src/generated/game-query.ts`, `schemas/game-query-v1.json`, the exports
  in `src/index.ts` (T9003 to T9005).
- **`packages/iac-templates/src/runtime/`:**
  - `game-agent.ts`: `query` in `GameAgentBoundsManifest` and `buildGameAgentBounds`,
    `GAME_QUERY_NETWORK`, `gameAgentAppNetworks`, `gameAgentServices`, `gameAgentApprovalNote` and
    `gameServerBoundsDisclosure` (T9006);
  - `game-agent-script.ts`: query mode (T9006);
  - `native-game-agent-script.ts`: query mode (T9007).
- **`packages/connectors/ssh-host/src/native-game-agent.ts`:** `query` in `boundsSchema` (T9007).
- **`docs/guide/game-server-agent.md`:** the guide (T9008).
- **`docs/adr/0043-…`:** the lead, with the founder's confirmation (T9001).
- **No change** to `packages/agents/src/design/run.ts` (the design summary already shows
  `gameServerBoundsDisclosure`), SecOps (the schema refuses every bad value), `packages/contracts`,
  the CLI or the MCP server.

## Security model

- **Who grants:** the owner, by approving the plan's hash. The plan names the protocol and the port.
  The approval note names them too.
- **What the agent enforces on the target:**
  - one protocol it speaks, else nothing is sent;
  - one host fixed in the script and one port from the root-owned bounds;
  - at most two datagrams per query, one query in flight, at most 6 a minute;
  - a deadline, a datagram cap and a bounded parse.
- **What leaves the server:** `players`, `maxPlayers`, `bots`, `map`, `sampledAt`, `state`. Never
  the server's name, its rules, a player's name or the raw reply.
- **The game is untrusted.** It can lie about its counts or stall until the deadline.
- **A leaked token:** nothing new. It could already ask for `status`.
- **A tampered agent:**
  - **Docker:** any port of the game's container on `game-query`, as RCON's network already allows
    for RCON plans. No inbound port and no new proxy route.
  - **Native:** nothing new.
- **Who can exceed every bound:** root, anyone who can change the bounds manifest, the deploy user
  with Docker access, and a deploy runner in the `docker` group (ADR 0043 D7). Unchanged.

## The ADR 0043 amendment (the founder confirmed it on 2026-12-17; recorded in the ADR)

The lead appends it to `docs/adr/0043-game-server-standing-approval.md` once the founder confirms
the wording (T9001):

> ## Amendment (2026-12-17, #385): player counts from the game's local query port
>
> **Context.** Owners want to see how many players are on, the capacity and the map. Most dedicated
> game servers answer a small read-only UDP query for server browsers. Arma Reforger answers
> Valve's A2S_INFO on its configured query port with its counts and scenario, with no password.
>
> **Decision.**
> - **The plan names the query.** `gameServer.agent.query: { protocol, port }`, with `protocol`
>   only `a2s` for now and a port the plan must give. It needs `status`. The bounds manifest
>   carries it only when set, and the plan's hash binds it. The catalog and the dashboard may
>   propose it; neither grants it.
> - **Part of `status`.** While answering `status` for a running game, the agent may send Valve's
>   A2S_INFO request to the game, and answer one challenge. It never sends A2S_PLAYER, A2S_RULES or
>   anything else. Nothing runs on a timer.
> - **Where.** Natively, the loopback address and the approved port, from the agent's own process:
>   no sudo rule, helper or unit change. In Docker, the game's service on the approved port, over a
>   new network, `game-query`, with no way out, that only the game and the agent join. The request
>   never names a host, a port or a protocol.
> - **Bounds on the target.** At most two datagrams per query, one query at a time, a result kept
>   10 seconds, 1.5 seconds for the whole exchange, at most 1400 bytes a datagram, and a fixed,
>   bounded parse. A protocol the agent doesn't speak sends nothing.
> - **What it returns.** Online players, capacity, bots, the map or scenario, the time and a state.
>   Never the server's name, its rules, player names or the raw reply. A failed query never changes
>   the rest of `status`. The audit entry records the state only.
> - **Unchanged.** The actions list, the proxy, the public ports, the firewall, and every plan
>   without a query, byte for byte, with the hashes of their host plans.
>
> **What this widens (D7's disclosure).**
> - **In Docker,** a tampered agent can reach any port of the game's container on `game-query`, not
>   only the query port. Docker can't limit a network to one port. This is the reach RCON's network
>   already gives for RCON plans.
> - **Natively,** nothing: the agent could already send network traffic.
> - The plan, the design summary and the guide say this plainly.

No constitution change: `status` is already in the bullet's list of actions, and the list of bounds
there says "including", so the query's port is one more named bound.

## Lead decisions (2026-12-17)

The lead confirmed every recommendation below as written (2026-12-17). D1 to D8 stand as written. The founder confirmed the
ADR 0043 amendment above on 2026-12-17 (F1).

- **Q1, the channel.** The brief said results flow through "the existing read-only server agent".
  This plan uses the game-server action agent's `status` instead. OpsCrew's read-only agent (ADR
  0036) runs only in Docker, on a network that reaches nothing of the app's, only with its own
  token, and never on native servers (research.md R2). Recommendation: the action agent's `status`.
- **Q2, zod in the agent.** Not bundled, for size (D4). Hand-written checks in the fragment, every
  output tested against the zod schema, and the schema published for readers. Recommendation: as
  written.
- **Q3, the Docker network.** A separate `game-query` (D3), or reusing `game-rcon` when RCON is on.
  Recommendation: separate. One rule, one reason per network, same reach.
- **Q4, order against feature 089.** Wave 3 changes the renderers 089's waves 2 and 3 change.
  Recommendation: wave 3 starts after 089's pull request merges. Waves 1 and 2 don't wait.
- **Q5, the limits** (D5): 1.5 s, 10 s, 1400 bytes, 128 characters. Recommendation: as written.
- **Q6, audit growth.** Each `status` already writes one audit line. A dashboard that polls
  `status` for counts every 15 seconds writes about 5,800 lines a day. Recommendation: keep one
  line per `status` (ADR 0043 D4) and ask the dashboard to poll no faster than every 30 seconds.
  Rotating the audit log is a separate core issue if it's needed.

## Shared files

- **`packages/plan-schema`:** T9002 only, by the lead, in its own pull request.
- **`docs/adr/0043-…` and `AGENTS.md`'s `packages/server-agent` line:** the lead (T9001).
- **No task edits** `packages/contracts`, `packages/providers/registry`, `CLAUDE.md`, root
  configuration or the lockfile.

## Order

1. **Wave 1:**
   - T9001: the lead records the amendment once the founder confirms it.
   - T9002: the schema, by the lead, in its own pull request. It merges only after T9001.
2. **Wave 2:** T9003, then T9004, then T9005. `packages/server-agent` doesn't import
   `@opscrew/plan-schema` (it keeps its own list of protocols it speaks), so wave 2 may start beside
   wave 1.
3. **Wave 3:** T9006 (Docker) and T9007 (native) in parallel, after T9002, T9005 and feature 089's
   pull request.
4. **Wave 4:** T9008 (the guide) after wave 3, then T9009 (the lead's gate and the founder's live
   check).
5. **No release is cut** between the merge of T9002 and the merge of the feature's pull request.
   The feature ships whole in 0.2.18.

## Not settled here

- **The catalog's shape** belongs to templates#44. The plan's `{ protocol, port }` stays as it is;
  the dashboard maps the catalog's spelling onto it. A game whose port the catalog can't name gets
  no `query` until the owner gives one.
- **Which games speak A2S** is the catalog audit's question. LinuxGSM's `querytype` is a hint
  (research.md R5).

## Later

- **More protocols,** each a new `GAME_QUERY_PROTOCOLS` value with its own codec and fixtures:
  Minecraft's query, Quake 3, GameSpy, Unreal 2 and the others LinuxGSM lists.
- **Split A2S replies,** if a game's info reply ever needs them.
- **The server's name and version** in the sample.
- **Pushing samples** to the dashboard instead of polling, with history and graphs there.
- **`opscrew status` and the MCP server** showing counts, once the CLI has a path to the agent.
- **IPv6 loopback** for games that answer only there.
- **Checking the plan's port against the game's config** with feature 089's typed read, to warn when
  they differ.
- **Audit log rotation,** if frequent `status` calls make it grow too fast (Q6).
