# Research: Player counts from the game's local query port (090)

**Date:** 2026-12-17 · **Issue:** #385 · **Catalog side:**
[opscrew-hub/templates#44](https://github.com/opscrew-hub/templates/issues/44) · **Sources:** the
OpsCrew code at `origin/main` (1bf44f131), Node.js's documentation, and the official repositories of
LinuxGSM and GameDig. Valve's and Bohemia's wiki pages are cited, but both refused the research
tool's fetch with an anti-bot check (R3, R4), so nothing below rests on them alone.

## R1. What `status` does today

- **The channel.** The game-server action agent (ADR 0043) holds one outbound WebSocket to the
  dashboard on both runtimes. `status` is one of its actions, request and reply.
- **Docker** (`renderGameAgentScript`, `packages/iac-templates/src/runtime/game-agent-script.ts`):
  - `status` reads the game container's inspect through the scoped proxy;
  - it replies `{ ok: true, requestId, status: <State.Status>, image }`;
  - it appends an audit entry with `outcome: "ok"`.
- **Native LinuxGSM** (`renderNativeGameAgentScript`, `native-game-agent-script.ts`):
  - `status` runs `sudo -n systemctl is-active <unit>`, then `systemctl show TasksCurrent`;
  - it replies `{ ok: true, status: "running" | "exited" | … }` and records an audit entry.
  - The agent runs as `deploy` under systemd. Its unit has no `RestrictAddressFamilies`,
    `IPAddressDeny` or `PrivateNetwork` (`agentUnit` in
    `packages/connectors/ssh-host/src/native-game-agent.ts`), so it may already open UDP sockets.
- **The hello** is `{ type: "hello", app, environment, actions }` on both runtimes. Feature 089 adds
  a `config` field in typed mode.
- **Limits.** Both agents refuse more than 60 requests a minute and messages over 64 KiB. The native
  agent runs at most 4 requests at once.
- **The bounds manifest.** Both agents check `schemaVersion === 1` and the fields they use, and
  ignore any other field. An older agent given a manifest with a new optional field loads it and
  never reads that field.
- **Byte identity matters natively.** The `game-agent` host step records the native script's
  SHA-256, so any byte of the script is part of the host plan's hash. In Docker,
  `game-agent/game-agent.mjs` ships with each deploy.

## R2. Is there a local telemetry provider to reuse?

The issue asks to decide this before adding a second poller. There is none that fits.

- **OpsCrew's read-only agent (ADR 0036, `packages/server-agent`).**
  - It runs only in Docker, on its own `agent` network, which "reaches the internet and nothing of
    the app's" (`AGENT_NETWORK` in `packages/iac-templates/src/runtime/agent.ts`). Reaching the
    game's query port would widen that rule.
  - It is optional (only with the agent's token), and its `status` reports containers, not games.
  - Its "telemetry" is a deploy's steps (`session/telemetry.ts`), unrelated to games.
- **LinuxGSM's own query.** LinuxGSM's `monitor` and `details` commands query the game with
  GameDig, or fall back to its own `query_gsquery.py` (`querymode="2"`, "gamedig (gsquery
  fallback)", in each game's `_default.cfg`).
  - `query_gsquery.py` only checks that the game answers. It sends one packet, waits 2 seconds,
    reads at most 1024 bytes and parses no player counts.
  - `query_gamedig.sh` runs GameDig only when the server has it and `jq` installed, and prints
    free-form text.
  - OpsCrew runs the game through its own systemd unit, not LinuxGSM's `monitor` cron, and LinuxGSM
    runs as the game user, which the agent reaches only through fixed `sudo` helpers.
- **So:** no poller. The agent queries the game when `status` asks, and keeps the result for a few
  seconds (R8). Nothing runs on a timer.

Sources:
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/modules/query_gsquery.py>
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/modules/query_gamedig.sh>
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/config-default/config-lgsm/armarserver/_default.cfg>

## R3. Valve's A2S_INFO

The protocol's page is Valve's developer wiki,
<https://developer.valvesoftware.com/wiki/Server_queries>. It refused the research tool with an
anti-bot check, so the facts below come from two implementations in official repositories, which
agree: GameDig's `protocols/valve.js` and LinuxGSM's `query_gsquery.py`.

- **The request.** `FF FF FF FF 54` then `Source Engine Query` and a NUL byte. Both
  implementations send exactly these bytes.
- **The challenge.** A server may answer with `FF FF FF FF 41` and a 4-byte challenge instead of the
  info. The client then sends the same request with those 4 bytes appended. GameDig keeps the bytes
  in little-endian order and gives up after 3 challenge answers in a row.
- **The info reply.** `FF FF FF FF 49`, then in this order:
  - protocol (1 byte);
  - name, map, folder and game (NUL-terminated strings);
  - the Steam app id (2 bytes);
  - players, max players and bots (1 byte each);
  - server type, environment, visibility and VAC (1 byte each);
  - for The Ship only (app id 2400), three more bytes;
  - version (a string), then an extra-data flag byte and the optional fields it announces.
- **Counts are single bytes,** so each is 0 to 255.
- **Split replies.** A reply in several packets starts with `FF FF FF FE` instead, with an id, the
  packet count and number, and on Source a size and an optional bzip2 flag. An info reply normally
  fits one packet.
- **GoldSource.** Old engines answer with `FF FF FF FF 6D` and another field order.
- **Player names** come only from a separate request, A2S_PLAYER. This feature never sends it.
- **The packet size.** Valve's page gives 1400 bytes as the size of one packet. It could not be
  re-read for this research. The cap in R8 uses it, and raising it changes nothing else.

Sources:
- <https://github.com/gamedig/node-gamedig/blob/master/protocols/valve.js>
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/modules/query_gsquery.py>

## R4. Arma Reforger, the first game

- **The issue's live check.** Arma Reforger answered A2S_INFO with 0 of 64 players and a scenario
  on its configured UDP query port (#385). No RCON password was needed.
- **Its port has no reliable default.** The server's JSON config has an `a2s` block. LinuxGSM reads
  the query port from `.a2s.port` (`fn_info_game_armar` in `info_game.sh`), and falls back to `0`
  when the file has none. So the plan must name the port. The catalog proposes it, and the owner
  approves it (templates#44).
- **LinuxGSM's type** for Arma Reforger is `querytype="protocol-valve"`, which is A2S.
- **Binding.** Bohemia's page documents the `a2s` block:
  <https://community.bistudio.com/wiki/Arma_Reforger:Server_Config>. It refused the research tool
  too. If a game binds its query socket to one public address only, a query to the loopback address
  gets no answer. The agent then reports `unavailable`, and the guide says to bind the query to all
  addresses or to loopback.

Sources:
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/modules/info_game.sh>
- <https://github.com/GameServerManagers/LinuxGSM/blob/master/lgsm/config-default/config-lgsm/armarserver/_default.cfg>

## R5. Which games speak A2S

- LinuxGSM's per-game `_default.cfg` files name a `querytype`. `protocol-valve` means A2S.
  Other values name other protocols (`protocol-quake3`, `minecraft`, `protocol-gamespy1`, …).
- That list is a hint for the catalog's audit (templates#44), not proof. A game can name
  `protocol-valve` and still answer only some fields, on a port only its config knows.
- Some A2S games answer on the game port itself, others on a separate port. The plan always names
  the port.
- Games that speak another protocol, or none, get no `query` until a later feature adds their
  protocol.

## R6. Where the query goes

- **Native:** the agent sends to `127.0.0.1:<port>` from its own process, as `deploy`.
  - No sudo rule, no helper and no unit change is needed. The agent can already send network
    traffic (R1).
  - The game listens on the server itself, so the query never leaves the machine.
  - Only IPv4 loopback in v1.
- **Docker:** the agent's only network today is `game-agent` (outbound). It can't reach `app`. Three
  ways were weighed:
  - **A private network** that only `app` and `opscrew-game-agent` join, `internal: true`, with the
    agent sending to `app:<port>`. This is how RCON already works (`GAME_RCON_NETWORK`, ADR 0043's
    2026-12-11 amendment). Chosen.
  - **The published host port** through the bridge's gateway. Rejected: it needs the query port to
    be public, depends on the host firewall and Docker's NAT, and isn't the local port.
  - **A sidecar in the game's network namespace** (`network_mode: service:app`). Rejected: it would
    reach everything the game reaches, the internet included.
- **What the private network widens:** a tampered agent can reach any port of the game's container
  on it, not only the query port. Docker can't limit a network to one port. RCON's amendment
  already discloses this for RCON plans.
- **Several Docker games on one server:** each app is its own Compose project, and Compose prefixes
  network names with the project. So each agent reaches only its own game.
- **A connected socket.** Node's `socket.connect()` "will only receive messages from that remote
  peer" (added in v12). A fresh connected socket per query drops datagrams from anywhere else and
  late replies to an earlier query. A refused port surfaces as `ECONNREFUSED` on a later send or
  receive.

Source: <https://nodejs.org/api/dgram.html>

## R7. Libraries

- **GameDig** (MIT, 5.3.3) speaks A2S and many other protocols. It brings 9 runtime dependencies
  (`got`, `iconv-lite`, `long`, `seek-bzip`, `telnet-client` and others). Bundling it would add a
  large, mostly unused body to a script whose every byte the native host plan hashes. Rejected.
- **Own code.** A2S_INFO without split replies is two request shapes and one reply parser, about
  150 lines. It is written once in TypeScript in `packages/server-agent` and bundled into a small
  fragment, the way feature 089 bundles its config adapters. No new dependency.
- **zod in the agent.** In the ADR 0036 bundle (`AGENT_SCRIPT`), about 108,000 of its 155,000
  characters are `zod/mini`. The `game-agent` host step refuses a native script over 262144
  characters, and feature 089 adds its own fragment to that script. So the fragment checks each
  field by hand, and the zod schema of the sample is the contract for readers. Tests prove that
  every output the fragment can produce passes it (plan D4).

Source: <https://github.com/gamedig/node-gamedig/blob/master/package.json>

## R8. Bounds and timing

- **One exchange:** one request, at most one challenge round, so at most two datagrams sent.
- **Deadline:** 1500 ms for the whole exchange, then the socket closes. LinuxGSM waits 2 seconds
  for one packet. A loopback answer normally takes well under a millisecond, but a busy game may
  answer on its next tick.
- **Datagram cap:** 1400 bytes (R3). A larger datagram is `malformed`.
- **Strings:** name, folder and game are skipped. The map is kept only when it is valid UTF-8, holds
  no control character and has at most 128 characters. Otherwise it is left out, and the counts
  still count.
- **Reuse:** a result is reused for 10 seconds, and at most one query runs at a time. With the
  agent's limit of 60 requests a minute, that is at most 6 queries a minute.
- **Only while running.** When the game is stopped, nothing is sent.

## R9. Compatibility

- **Older agents and new bounds.** Both agents ignore manifest fields they don't use (R1). An older
  agent given bounds with `query` keeps answering `status` as before, without counts. So
  `schemaVersion` stays 1, unlike feature 089.
- **New agents and older bounds.** The query code renders only when the plan names a query. A
  query-mode script given bounds without `query` sends nothing.
- **Docker's order.** The script ships with the deploy and the bounds with the host plan, so they
  can land at different moments. Every mix is safe: the agent queries only when both have it.
- **Readers.** The reply's new `query` field is optional. A reader that doesn't know it keeps
  working.
- **Feature 089** changes the same renderers (typed mode). The query mode is a second, independent
  switch in them. The two never share a field.
