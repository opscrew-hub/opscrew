# Research: Game RCON protocols and individually approved game controls (091)

**Date:** 2026-12-17 · **Issues:** #383 (RCON protocols), #391 (approved controls) · **Catalog
side:** [opscrew-hub/templates#42](https://github.com/opscrew-hub/templates/issues/42) (RCON
protocols per template), [opscrew-hub/templates#45](https://github.com/opscrew-hub/templates/issues/45)
(control descriptors) · **Boundary:** #385 (feature 090, player counts).

**Sources:** the OpsCrew code at `origin/main` (1bf44f131), and these official pages only:

- Bohemia Interactive, [Arma Reforger: Server Config](https://community.bistudio.com/wiki/Arma_Reforger:Server_Config)
  and [Arma Reforger: Server Management](https://community.bistudio.com/wiki/Arma_Reforger:Server_Management).
- BattlEye, [BERCon protocol](https://www.battleye.com/downloads/BERConProtocol.txt).
- Valve, [Source RCON Protocol](https://developer.valvesoftware.com/wiki/Source_RCON_Protocol) and
  [Console Command List](https://developer.valvesoftware.com/wiki/Console_Command_List).
- Minecraft Wiki, [RCON](https://minecraft.wiki/w/RCON).
- LinuxGSM, `lgsm/modules/info_game.sh` at the commit OpsCrew pins
  ([9ca2e95, lines 920 to 940](https://github.com/GameServerManagers/LinuxGSM/blob/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/lgsm/modules/info_game.sh#L920-L940)),
  and LinuxGSM's default Arma Reforger config
  ([Game-Server-Configs `armar/server.json` at ab4b0d0](https://github.com/GameServerManagers/Game-Server-Configs/blob/ab4b0d0989d8e7446906b19349545d3cdba369b4/armar/server.json)).

**How the pages were read.** Bohemia's and Valve's wikis refused automated fetches on 2026-12-17
(HTTP 403 behind a browser check). Their facts below come from the pages' indexed text, returned by
a web search limited to each official domain, and for Source from OpsCrew's own working
implementation. Each such fact is marked **(indexed)**. The lead re-reads those pages in a browser
before T9107 merges (tasks.md). BattlEye's, the Minecraft Wiki's and LinuxGSM's sources were read
directly.

## R1. What the agent does with RCON today

- **Only in Docker, only Source framing.** `console: "rcon"` with `rcon: { port, passwordVar }`
  (ADR 0043, 2026-12-11 amendment). `renderGameAgentScript` in
  `packages/iac-templates/src/runtime/game-agent-script.ts` holds the whole client (`rconPacket`,
  `rconCommand`).
- **Per command:** one TCP connection to `app:<port>` on the private `game-rcon` network (Compose,
  `internal: true`), log in (type 3), send the command (type 2), take the first type 0 packet with
  the command's id, close. Timeout 5 seconds; at most 4 KiB of answer text.
- **The password** is the game container's `passwordVar`, read from its inspect, at least 24
  characters (`GAME_RCON_PASSWORD_MIN_LENGTH`). Design adds it to `app.env` as a generated secret
  (`withRconPassword` in `packages/agents/src/design/run.ts`); a template that declares it is
  refused. OpsCrew generates 32 characters from letters and digits (`randomPassword`).
- **The reply.** `ok: true` means the game answered; the reply says `delivery: "rcon"` and carries
  the redacted answer. The audit entry keeps the redacted command and the answer's length.
- **The gap #383 names.** A timeout says "the command may not have reached the game", but the
  reply is one plain error either way. The caller can't tell "nothing was sent" (a refused login,
  no connection) from "sent, no answer" (the command may have run). Nothing retries, which is right.
- **Native LinuxGSM has no RCON.** The 2026-12-16 amendment (#398) made the plan schema and SecOps
  refuse `console: "rcon"` with `runtime: "linuxgsm"` (`checkGameRuntime`), so no RCON password is
  generated for a native game. Console commands go through the game's tmux session.
- **The hello** is `{ type: "hello", app, environment, actions }` in both agents. No capability
  field yet (089 adds `config` in typed mode).
- **Rotation exists for the password in Docker.** `opscrew rotate app:<NAME>` rotates the app's
  generated values (`packages/agents/src/rotate/app-values.ts`); the next deploy recreates the game
  container with the new value, and the agent reads it from the inspect. Natively nothing delivers
  it yet.

## R2. Source RCON (Valve)

- **Transport:** TCP. **(indexed)**
- **Packet:** little-endian `size`, `id`, `type`, a NUL-terminated body and an empty NUL-terminated
  string. Types: `SERVERDATA_AUTH` 3, `SERVERDATA_AUTH_RESPONSE` 2, `SERVERDATA_EXECCOMMAND` 2,
  `SERVERDATA_RESPONSE_VALUE` 0. After a login the server first sends an empty type 0 packet, then
  the login's answer; a refused login answers with id -1. OpsCrew's client already relies on each of
  these. **(indexed, and OpsCrew's working code)**
- **Long answers** are split into several packets with no end marker. The C and C++ samples Valve
  points to return only the first packet. **(indexed)** OpsCrew reads only the first one and caps
  it.
- **Failed logins ban the address.** `sv_rcon_maxfailures` (default 10) and `sv_rcon_minfailures`
  (default 5 within `sv_rcon_minfailuretime`, 30 seconds) ban the client for `sv_rcon_banpenalty`
  minutes. **(indexed)** So the agent must never retry a refused login, or it can lock itself out.

## R3. Minecraft's RCON

From the [Minecraft Wiki](https://minecraft.wiki/w/RCON), read directly:

- Java Edition only. It implements Source RCON over TCP, with the same packet layout.
- **Limits:** 1446 bytes of payload from client to server (the page marks it "outdated?"); 4096 from
  server to client.
- **No end marker** for split answers. The page suggests a second command as a boundary.
- **Many commands answer nothing,** and an unknown command can't be told from a known one by its
  answer. So for Source-framed games "the game answered" often means only "the game took it".
- **Settings:** `enable-rcon`, `rcon.port` (default 25575), `rcon.password`, in
  `server.properties`.
- **Security:** RCON isn't encrypted, and exposing its port to the internet is dangerous.

## R4. Arma Reforger's RCON

**The settings** (Server Config page, the `rcon` block) **(indexed)**:

- `address`, `port`, `password`, `permission`, `blacklist`, `whitelist`, `maxClients`.
- "A UDP-based communication protocol that allows console commands to be issued to the server via
  a Remote CONsole."
- `password` is required for RCON to start, has no spaces and at least 3 characters.
- `permission` applies to every RCON client: `admin` runs any command; `monitor` runs only commands
  that don't change the server's state.
- `maxClients`: 1 to 16, default 16. RCON has no disconnect, so a client that leaves keeps its slot
  until a timeout (30 seconds on this page; the Server Management page says 45).
- `blacklist` and `whitelist`: present in the example, their meaning not in the indexed text. If
  `whitelist` lists the commands RCON may run, OpsCrew could set it to exactly the granted
  commands, and the game itself would enforce the bound. Unverified (plan.md "Not settled here").
- This is the game's own RCON. BattlEye's RCon is a separate service with its own settings in
  `BEServer_x64.cfg` (`RConPort`, `RConPassword`). **(indexed)** OpsCrew uses the game's own.

**The commands and rights** (Server Management page) **(indexed)**:

| Command | Logged admin | RCON admin | RCON monitor |
|---|---|---|---|
| `#players`: the session's players with their `playerId` | yes | yes | yes |
| `#kick <playerId>`: the player can rejoin | yes | yes | no |
| `#ban create <playerId or identityId> <durationInSeconds> [reason]` | yes | yes | no |
| `#ban remove <identityId>` | yes | yes | no |
| `#ban list <page>`: 25 bans a page over RCON | yes | yes | no |
| `@logout`: frees the RCON slot (a Bohemia command, since 1.2.1) | no | yes | yes |

- `#ban create` with a `playerId` needs the player connected; otherwise it takes an `identityId`.
  A duration of 0 is a permanent ban. Since 1.2.0 it also takes a player's name; OpsCrew never
  uses that form (#383: no name interpolation).
- **No announce command** appears in the RCON rights table. The dialect declares announce
  unsupported until a source shows one.
- `#restart` and `#shutdown` exist for RCON admins (the page's text); their exact rights are not in
  the indexed table. With `permission: admin`, anyone holding the password can likely stop the
  game. The disclosure says so (plan.md "Security model").

**The wire format.** The pages call it UDP and give no framing. BattlEye's published BERCon protocol
is the UDP RCON format of Bohemia's games, read directly:

- **Header** on every packet: `'B'`, `'E'`, a 4-byte CRC32 of the bytes that follow, then `0xFF`.
- **Login:** `0x00` and the password; the answer is `0x00` then `0x01` (accepted) or `0x00`
  (refused). No answer means RCON isn't on.
- **Command:** `0x01`, a one-byte sequence number from 0, the command. The server answers `0x01`,
  the same sequence number, and an optional answer, which may be split into parts, each headed
  `0x00`, the number of parts and the part's index.
- **Server messages:** `0x02`, a sequence number and a console message. The client must answer
  `0x02` and the sequence number; the server sends it 5 times over 10 seconds, then drops a client
  that doesn't answer.
- **Keep-alive:** an empty command at least every 45 seconds, or the server drops the client.
- **Not in the document:** a size limit, and what a repeated sequence number does. So a command is
  never sent twice: a repeat could run it twice.

Whether Reforger's own RCON uses exactly this framing, and whether its answers come in the command's
acknowledgement or later as server messages, isn't on an official page. A representative server
settles both before the dialect merges (tasks.md T9110). Until then the adapter treats the framing
above as the hypothesis and fails closed on anything else.

**LinuxGSM's side:**

- `fn_info_game_armar` (pinned `info_game.sh`, lines 920 to 940) reads `.rcon.password` and
  `.rcon.port` from `armarserver_config.json` for `details`. LinuxGSM never writes them.
- LinuxGSM's default config turns RCON on: `address` on all interfaces, `port` 19999, a 13-character
  placeholder `password` shared by every install, and `permission: "monitor"`. OpsCrew's host
  firewall denies inbound traffic except the plan's public ports (`ufw default deny incoming`,
  `packages/connectors/ssh-host/src/steps.ts`), so the port isn't reachable from outside today. A
  native install with 091's RCON replaces all four values (spec FR-9131).
- The game reads its config only at start, so a changed RCON password takes effect at the next
  start.

## R5. RCON across the LinuxGSM catalog

- **Which parsers read RCON settings.** At the pinned commit, 43 of the 107 `fn_info_game_*`
  functions read an RCON port, password or switch: `ark armar av cd cmw cod cod2 cod4 coduo codwaw
  col eco etl fctr fivem hz inss jk2 jk3 mc mh mohaa ohd ps pz q2 q3 q4 ql qw rtcw rust rw samp sb
  sof2 source squad ti tw wet wf xnt`. One function can serve many games: `source` serves every
  game whose engine is `source` or `goldsrc`.
- **What that proves.** Only that LinuxGSM knows where the setting lives. It says nothing about the
  wire format, the commands or the answers. Families by engine are likely but unverified: Quake and
  id Tech descendants (`q2`, `q3`, `cod*`, `jk*`, `etl`, `wet`, `rtcw`, `mohaa`, `sof2`, `xnt`,
  `wf`, `qw`) usually use the out-of-band UDP `rcon <password> <command>` line, which puts the
  password in every packet; `rust` uses WebRCON over WebSocket; `tw` an econ console over TCP.
- **The catalog does the per-game audit** (templates#42). Core supplies the protocol families it can
  speak, the dialects it can parse, and a repeatable check (T9115): a script that lists the parsers
  reading RCON settings at the pinned LinuxGSM commit and fails when one is missing from the
  guide's compatibility table. It runs whenever `LINUXGSM_RELEASE` is bumped, beside the apt
  allowlist check (ADR 0043, 2026-12-14 amendment).

## R6. Running the adapters on the server

- **One source, both agents.** As 089 does for config formats (089 research.md R2), the protocol
  adapters and dialects are written once in TypeScript in `packages/server-agent` and bundled with
  esbuild into a generated fragment both agent scripts embed.
- **Node 18 is the floor** natively. `zlib.crc32` arrived in later Node lines, so the UDP adapter
  carries its own CRC32 table (a few lines, tested against BERCon's published header layout).
- **Only Node built-ins:** `node:net` for TCP and `node:dgram` for UDP. No library is needed: the
  packets are small, and the npm RCON clients either target BattlEye's own RCon or don't separate a
  sent command from a confirmed one.
- **Only when the plan uses it.** Native host plans hash the agent script, and Docker plans ship it
  with each deploy. The fragment renders only when the bounds name a protocol, a dialect or a
  control, so every existing plan keeps its bytes and hashes (spec FR-9160).

## R7. Telling "sent" from "confirmed"

The state of one command, from what each protocol lets the agent observe:

| State | Source (TCP) | BERCon-framed (UDP) | Safe to send again? |
|---|---|---|---|
| `none`: nothing reached the game | no connection; login refused, timed out or malformed; the command packet not yet written | no login answer; login refused; the command datagram not yet sent | yes |
| `unknown`: sent, no answer in time | the command packet written, then a timeout or a closed connection | the datagram sent, no acknowledgement in time | no: it may have run |
| `acknowledged`: the game took it, with no answer to read | an empty type 0 answer | the acknowledgement with no body, and no matching message within the window | no |
| `answered`: the game answered, and the dialect parsed it | a type 0 answer with a body | a body in the acknowledgement, or a matching server message within the window | no |

- **One rule for both:** after the command leaves the agent, nothing sends it again, through RCON
  or any other transport. The reply says what the owner can check first (the roster, the ban list).
- **A login can be repeated safely** on UDP, since it runs nothing: at most two resends within the
  5-second window. On TCP it is never repeated, because Source bans failing clients (R2).
- **Server messages** are acknowledged as the protocol requires. That is not a resend.

## R8. Picking a player safely

#383 asks to resolve the selected player against the current session right before the command, and
to test duplicate names, reused ids, stale sessions, disconnects and ambiguous results.

- **What the caller sends:** the `playerId` and the name the roster showed it.
- **What the agent does first:** it reads the roster again (`#players`, a read the `monitor` right
  allows) and needs exactly one entry with that `playerId`, and that entry's name must equal the
  sent one byte for byte.
- **Refused without sending anything:** no such id (`player-gone`), the id now has another name
  (`player-changed`: the id was reused), two entries with the id, or a roster the dialect can't
  parse (`ambiguous`).
- **Duplicate names never matter:** the command names the id, never the name.
- **A player who leaves** between the check and the command: the kick or ban then misses, or hits
  nobody. It can't hit someone else unless the game reuses the id within that fraction of a second.
  The reply's `receipt` is what the game said; the owner reads the roster again.
- **Unban:** the caller sends the `identityId` and the ban list page it read it on. The agent reads
  that page and its two neighbours again (a page shifts when earlier bans expire) and needs the id
  on exactly one of them before it sends `#ban remove`.
- **Formats checked before use:** `playerId` an integer from 0 to 2^31 - 1; `identityId` a strict
  pattern settled from the representative transcripts (T9110). Anything else is refused, so a value
  never adds words to the console line.

## R9. The boundary with 090 (player counts)

- 090 reads aggregate counts from the game's query port (A2S), with no credentials and no player
  identities (#385).
- A2S's player list, if 090 reads it, gives names without the game's `playerId`, so it can't pick a
  player for a kick. 091 reads its own roster over RCON.
- **The only shared surface:** the hello message. 090 and 091 each add their own field
  (090's name is 090's; 091 adds `rcon` and `controls`), and neither reads the other's. 091 builds,
  tests and ships without 090.

## R10. LinuxGSM's games on bare metal (#600)

Read on 2026-12-25: LinuxGSM v26.6.0 (`_default.cfg` start parameters, `info_game.sh`, `install_config.sh`),
its Game-Server-Configs at 0908d34, Valve's Source RCON page, CoD4x's source, BattlEye's RCon documents and
the games' own wikis. Each entry of `LINUXGSM_RCON_GAMES` says in `evidence` what it rests on.

- **Start parameters win.** LinuxGSM passes `rconport` and `rconpassword` to Factorio and Insurgency:
  Sandstorm, over any setting in Sandstorm's `Game.ini`, and `rconport` to Operation: Harsh Doorstop. Their
  settings go into LinuxGSM's `secrets-<script>.cfg`, which it reads after its other configs.
- **Files not in LinuxGSM's configs:** Conan Exiles' `Game.ini` (the game's wiki), HumanitZ's settings
  (hosting companies' guides only), BattlEye's `beserver_x64.cfg`. Avorion's `server.ini` is in LinuxGSM's
  configs, with `rconIp`, `rconPassword` and `rconPort`.
- **Second-hand protocol evidence:** cs2, ark, pw, pz, mh, squad44, sb, av, hz and ohd rest on clients made
  for each game. The lead accepted that on 2026-12-25, with `checkedLive: false` on every entry.
- **ARK** sends packets nobody asked for with id 0, and answers a command that says nothing with "Server
  received, But no response!!". The client skips the first and reports the second as `acknowledged`.
- **Packet ids in answers** (checked on 2026-12-25 for #608, and again in every client named here for #601). gorcon/rcon sends every command with
  one fixed id, so on its own it shows nothing. **Palworld** answers every command with id 0 (CoreRCON's
  pull request 57, pal_rcon). **HumanitZ** does too, its login included, and takes about 3 seconds for each
  (humanitz-bot; humanitz-server-docker-compose expects the login's own id, so the client takes both).
  **Conan Exiles** Enhanced, which LinuxGSM installs, answers the login with id 0 and a command with the login's
  id (conan-exiles-server) and type 2 (PlaTs-Gaming-CE-Enhanced-RCON-Admin). hyborian-relay expects the
  command's id, but only its own fakes test it. These three entries have `zeroId`, which accepts id 0, the
  login's and the command's, with type 0 or 2. Shown to return the command's id: **Starbound** (OpenStarbound's
  server source, `StarServerRconClient.cpp`), **MORDHAU** (mh-gobot drops an answer with another id),
  **Insurgency: Sandstorm** (sandstorm-rcon-client does the same), **Squad** (SquadJS matches answers by
  id), **Factorio** (factorio-rcon-py), **CoD4x** (its source), **ARK** (ark_rcon), **Project Zomboid**
  (zomboid_rcon, zomboid-control-panel), **Squad 44** (Archon), **Counter-Strike 2** (cs2-rcon-console) and
  **Operation: Harsh Doorstop** (OHD-RCON). Not settled: **Avorion** (AvorionTUI waits for its own id, but its
  README says that it never ran against a real server) and **Eco** (its client never compares ids). If one
  of these answers with another id, its commands end as `unknown`; the live check shows it.
- **Commands without an answer** end as `unknown`. Operation: Harsh Doorstop gives none to `AddBluforBots` and
  `AddOpforBots` (ohd-admin-wrapper). HumanitZ gives none to an unknown command, as measured on a server
  (humanitz-server-docker-compose), nor to an empty one (humanitz-bot). Conan Exiles may leave a `con`
  command without one (PlaTs-Gaming-CE-Enhanced-RCON-Admin).
- **Conan Exiles** leaves a setting at its default out of `Game.ini`, and RCON's default port is 25575
  (conanexiles-server-flux's own check), so a missing port with that number counts as set.
- **Eco** has `RconIPAddress` (the game's wiki), default `Any`. Whether it takes `127.0.0.1` isn't documented.
- **Counter-Strike 2:** a run on a Linux server answered Source RCON with `-usercon` (odin, pull request 163), and
  the client guides start it that way. No source shows it without.

## R11. GoldSrc, Quake's family, Rust, 7 Days to Die and Satisfactory (#601)

Read on 2026-12-25: LinuxGSM v26.6.0 and its Game-Server-Configs at 0908d34 for the files and start
parameters; ReHLDS; the released or rebuilt sources of Quake 2, Quake 3, ET: Legacy, Enemy Territory, iortcw,
JK2MV, OpenJK, Warsow, MVDSV and DarkPlaces; clients made for Soldier of Fortune 2, Call of Duty, Rust and
7 Days to Die; and Satisfactory's wiki. Each entry says in `evidence` what it rests on.

- **GoldSrc:** `challenge rcon`, then `rcon <challenge> "<password>" <command>`. A failed login always starts
  with `Bad rcon_password.`. Five failures in 30 seconds ban the address until the server restarts. The
  server logs the whole command line, the password included, and `logaddress` sends that log elsewhere.
  LinuxGSM's configs of `nsserver` and `vsserver` have no `rcon_password` line. No source covers the two WON2 servers.
- **Quake's family:** `rcon <password> <command>`, one or more `print` answers and no end marker. The words
  for a refusal differ by game (`Bad rconpassword.`, `Bad rcon_password.`, `Invalid password.`,
  `No rconpassword set`, `The server must set 'rcon_password'`). Several drop a command that comes within
  500 ms of another, or past a limit, without an answer. Call of Duty 2 and World at War read
  `rcon_password`, although LinuxGSM's config sets `rconpassword`.
- **QuakeWorld (MVDSV):** SHA-1 over the password, a time and the command's words, valid for about 60 seconds
  either way. Over its limit it answers `Bad rcon_password.` too.
- **DarkPlaces:** `srcon HMAC-MD4 CHALLENGE`, one challenge for one command. It keeps a fixed number of
  challenges, so a flood of `getchallenge` pushes the agent's out, and the answer is the one for a wrong password.
- **One answer for a wrong password and for an outsider's doing** (read again for the review of #612): only
  MVDSV and DarkPlaces have it. ReHLDS adds `Bad challenge.` to a lost challenge, so GoldSrc tells the two
  apart. At their limits Quake 3, Enemy Territory, ET: Legacy, iortcw and CoD4x drop the command without a word;
  JK2MV, OpenJK, Warfork and Quake 2 have no limit there. No source for Soldier of Fortune 2, Call of Duty,
  United Offensive, Call of Duty 2 and World at War.
- **GoldSrc's configs** (ReHLDS, `cmd.cpp`): `exec` takes a `.cfg` or `.rc` name from the game's folder, then
  from the server's own folder, then from `valve`, never a name with a backslash. The game runs `valve.rc` by
  itself at its start. It takes control characters as spaces, and a semicolon ends a comment in the original server. A packet over 1400 bytes comes in pieces:
  `-2`, the packet's number, then a byte with the piece's index and their count.
- **Rust:** JSON over a WebSocket whose path is the password; answers carry the command's number. Five wrong
  passwords ban an address for five minutes.
- **7 Days to Die:** lines of text with the game's log between them and no end marker. With a password the
  console listens on every address. LinuxGSM's stop logs in with the password from the config.
- **Satisfactory:** `POST /api/v1` with `RunCommand` and a bearer token, a self-signed certificate.
