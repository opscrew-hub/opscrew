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

## R12. More games: player list, kick, ban and unban (#634)

Read on 2026-12-26: source files and tests of the projects linked below, each at the commit in its link, and
the official pages named. No game, server or binary was run, so nothing here is a live capture. "Measured"
means that project says it ran the command on a real server. Game code is linked only where its authors publish
it or it is a rebuild (ReHLDS).

Verdicts follow D11 and ADR 0043's #634 conditions. `ban` is `players.ban` (timed) and
`players.ban-permanent`; a handler is offered only where its success can be proven by the answer's text or a
second reading.

| Game (LinuxGSM script) | Transport | list | kick | ban | ban list and `bans.remove` | Acts on | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TF2, CS: Source, CS:GO, Garry's Mod, L4D2 | Source RCON | yes | yes | timed, permanent | yes, yes | userid | good; several clients |
| Left 4 Dead (`l4dserver`) | Source RCON | no | no | no | no | - | no source for its `status` |
| Counter-Strike 2 | Source RCON | yes | yes | no | no | userid | good for the list; see below |
| Counter-Strike 1.6 and GoldSrc | GoldSrc RCON | yes | yes | timed, permanent | yes, yes | userid | game rebuild |
| Arma 3, DayZ | BattlEye RCon | yes | yes | timed, permanent | yes, yes | slot, GUID | good; two parsers |
| Rust | WebRCON | yes (#658) | yes | permanent | yes, yes | SteamID64 | one tool for the ban list |
| Insurgency: Sandstorm | Source RCON | yes | yes | permanent | yes (file), yes | SteamID64 | fair |
| Squad | Source RCON | yes | yes | permanent | no, no | EOS or Steam id | good |
| Squad 44 | Source RCON | yes | yes | permanent | no, no | SteamID64 | weak; one client of 2022 |
| ARK: Survival Evolved | Source RCON | yes | yes | permanent | no, no | SteamID64 | good |
| Project Zomboid | Source RCON | yes | yes | no | no | name, quoted | fair |
| Factorio | Source RCON | yes | yes | permanent | yes (file), yes | name, no spaces | good |
| Conan Exiles | Source RCON | yes | yes | no | no | platform id | fair; ban list has one reading |
| Palworld | Source RCON (deprecated) | yes | yes | no | no | SteamID | fair |
| 7 Days to Die | telnet | yes | yes | no | no | entity id | fair |
| Valheim, Terraria | none | no | no | no | no | - | vanilla has no remote console |
| Satisfactory | HTTPS API | no | no | no | no | - | the API has no such function |

Our agent already speaks every transport in the table. REST (Palworld, TShock) is not spoken.

### Source engine: TF2, CS: Source, CS:GO, Garry's Mod, Left 4 Dead 2

- **Commands:** `status`, `kickid <userid> <reason>` ([IW4M-Admin ParserCSGO.cs](https://github.com/RaidMax/IW4M-Admin/blob/6882887ec4f40de53f308828917b1a3a039008c6/Plugins/ScriptPlugins/ParserCSGO.cs)),
  `banid <minutes> <userid> kick` (0 is permanent), `writeid` to keep permanent bans, `listid`,
  `removeid <number in listid or id>`. Only the userid, an integer, the minutes and a fixed reason go on the line.
- **`status`:** `players : N humans, M bots (X max)`, header `# userid name uniqueid connected ping loss state adr`,
  rows `#      2 "Name"  [U:1:123]  01:02  45  0 active 192.0.2.4:27005`; bots have `BOT` for the id
  ([tf2_bot_detector ConsoleLines.cpp](https://github.com/PazerOP/tf2_bot_detector/blob/44f7a803d5dce93ad4f8aa9f1fd83b4ffffae625/tf2_bot_detector/ConsoleLog/ConsoleLines.cpp#L350),
  [SourceBans++ parseRconStatus](https://github.com/sbpp/sourcebans-pp/blob/ffe76e49a19508150a4eb6585d638f38c6825c33/web/includes/system-functions.php#L608)).
  - CS:GO (LinuxGSM installs the legacy build 1.38.8, measured by
    [LANPilot counter-strike.md](https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/counter-strike.md)): `# userid name uniqueid connected ping loss state rate adr`,
    a slot after the userid, ends `#end`
    ([B3 test_csgo.py](https://github.com/BigBrotherBot/big-brother-bot/blob/b7b7eb6b4a19acbc4fe60e15f2f13d68b32e3455/tests/core/parsers/test_csgo.py#L46),
    [B3 csgo.py](https://github.com/BigBrotherBot/big-brother-bot/blob/b7b7eb6b4a19acbc4fe60e15f2f13d68b32e3455/b3/parsers/csgo.py#L855)). It appends `L <date>: rcon from ...` log lines to answers.
  - L4D2: `#  7 1 "name" STEAM_1:1:730687327 00:51 20 0 active 100000 ip:port`, `#end`
    ([l4d2-panel app.py](https://github.com/ZhenyueNeko/l4d2-panel/blob/689c4a81f782f3660923085cc61e451c4be099cf/backend/app.py#L2716), [astrbot_plugin_l4d2_server utils.py](https://github.com/Pleasure199/astrbot_plugin_l4d2_server/blob/190433828c21a90f4a6fca7dbf32daa215980063/core/utils.py)).
  - Garry's Mod ids are `STEAM_0:y:z` ([Paperboard log.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/source/log.ts),
    [Paperboard GAMES.md](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/GAMES.md)). Its RCON drops the connection on a packet whose size byte is 0x16, which every
    12-byte command makes, so the command gets a trailing space (same file, measured).
- **`listid`:** `ID filter list: empty`, or `ID filter list: 2 entries` then `1 [U:1:413970338] : permanent`,
  `2 [U:1:12345] : 30.000 min` ([serveme ai_command_handler_spec.rb](https://github.com/Arie/serveme/blob/2d196ca5a1710a74c96536f4e9e8c1b7df9cac8f/spec/services/ai_command_handler_spec.rb#L909),
  [serveme reservation.rb](https://github.com/Arie/serveme/blob/2d196ca5a1710a74c96536f4e9e8c1b7df9cac8f/app/models/reservation.rb#L453), [Paperboard source-smoke.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/scripts/source-smoke.ts)).
- **Proof:** read `status` again after a kick; `listid` after a ban or unban. A gone userid answers
  `userid "<id>" not found`.
- **Splitting:** CS: Source and TF2 cut long answers into packets of about 4096 bytes with the same id. Our
  Source adapter keeps the first one only, so joining comes first.
- **Unsure:** L4D1 has no source of its own. All of these need a capture on a real server.

### Counter-Strike 2

- **`status`:** `players  : 2 humans, 1 bots (0 max) ...`, `---------players--------`,
  `id time ping loss state rate adr name`, rows `   2    12:41   18    0     active 786432 172.30.0.1:27005 'Alpha_Kilo'`,
  bots `0 BOT 0 0 active 0 'CSTV'`, `65535 [NoChan] ...`, `#end`. The name is last, quoted, and may hold quotes
  ([GG-Core kickall.go](https://github.com/DocR3D/GG-Core/blob/b94f32fc3c66cc531975a043baf673713a3fd88c/agent/cmd/agent/kickall.go), [GG-Core kickall_test.go](https://github.com/DocR3D/GG-Core/blob/b94f32fc3c66cc531975a043baf673713a3fd88c/agent/cmd/agent/kickall_test.go),
  [Paperboard console.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/cs2/console.ts)).
- **Kick:** `kickid <id>`. **No ban:** `banid` and `listid` print nothing ([Paperboard GAMES.md](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/GAMES.md);
  "CS2 dropped the old banid/listid system", [cs2-watch bans.go](https://github.com/arieladasme/cs2-watch/blob/a188dd3d7e078c220d21ac887b7d1fb385ef7e7b/bans.go)). `status_json` has SteamID64s
  ([cs2-rcon-panel](https://github.com/shobhit-pathak/cs2-rcon-panel/blob/56fe1fe39436278b48f96b5c90f76355c5757458/routes/game.js#L237)) but no proven userid to join them.
- **Unsure:** [Paperboard](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/GAMES.md) says CS2's RCON answers nothing (started without
  `-usercon`); [LANPilot](https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/counter-strike.md) measured answers on LinuxGSM's, and that
  packets arriving together carry the last one's id, so one command per connection step. R10 has the same
  `-usercon` note.

### Counter-Strike 1.6 and the other GoldSrc games

LinuxGSM installs Valve's HLDS (build 10211); the source read is the rebuild, and LANPilot measured the same
format strings on 1.6 with an empty server.

- **`status`** ([ReHLDS host_cmd.cpp](https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/host_cmd.cpp#L533)): `players :  %i active (%i max)`, header
  `#      name userid uniqueid frag time ping loss adr`, rows `#%2i %8s %i %s ...` (slot, quoted name, userid,
  `BOT`, `STEAM_x:y:z` or `VALVE_...`).
- **Commands** ([ReHLDS sv_main.cpp](https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/sv_main.cpp#L7027)): `kick #<userid>` (silent for an unknown
  one), `banid <minutes> #<userid> kick` (`Couldn't find #userid N`), `writeid`, `listid`, `removeid #<number>`.
- **`listid`:** `UserID filter list: empty`, `UserID filter list: N entries`, `%i %s : permanent`,
  `%i %s : %.3f min`.
- The tokenizer splits on `:` and `{}()',` ([ReHLDS common.cpp](https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/common.cpp#L1624)), so unban goes by
  the number in a `listid` read right before, never by a `STEAM_` id.

### Arma 3 and DayZ (BattlEye RCon)

- **`players`:** `Players on server:`, `[#] [IP Address]:[Port] [Ping] [GUID] [Name]`, a dash line,
  `0  127.0.0.1:2302 42 <32 hex>(OK) Player Name (Lobby)`, `(1 players in total)`
  ([bercon players.txt](https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/testdata/players.txt), [berconpy parser.py](https://github.com/thegamecracks/berconpy/blob/c369aa49e9dee68de9d85f0732d292e15d83aab5/src/berconpy/ext/arma/parser.py)).
- **`bans`:** `GUID Bans:` with `[#] [GUID] [Minutes left] [Reason]` rows such as `0  <32 hex> 60   reason`, then
  `IP Bans:`; minutes are a number, `-` or `perm` ([bercon bans.txt](https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/testdata/bans.txt),
  [bercon bans.go](https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/bans.go)).
- **Commands** ([berconpy client.py](https://github.com/thegamecracks/berconpy/blob/c369aa49e9dee68de9d85f0732d292e15d83aab5/src/berconpy/ext/arma/client.py)): `kick <#> <reason>`,
  `ban <#> <minutes> <reason>` (0 is permanent), `removeBan <ban #>`, `writeBans`.
- **Proof:** the count line for a whole list; `bans` holding the GUID. The ban's number shifts, so read `bans`
  right before `removeBan` and match the GUID. IP bans and every address are dropped.

### Rust

`playerlist` is JSON (#658). `kick <steamid> <reason>`; `banid <steamid> "<fixed word>" "<fixed reason>"`
answers `Banned User ...`; `unban <steamid>` answers `Unbanned User ...`; a missing player answers `not found`;
`banlistex` rows are `1 76561198000000000 "Name" "reason" -1`; `server.writecfg` keeps them
([Paperboard roster.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/rust/roster.ts), [Paperboard service.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/rust/service.ts),
[Paperboard rust-smoke.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/scripts/rust-smoke.ts), ban and unban measured). A timed ban's argument isn't proven. The name
argument of `banid` is a fixed word, never the player's name.

### Insurgency: Sandstorm (`inssserver`; `insserver` is the 2014 game)

- **`listplayers`:** a header, a separator, then tab-separated cells behind `|`, five a player: ID, Name, NetID,
  IP, Score. NetID is `SteamNWI:<17 digits>`, bots `None:INVALID`; `Invalid gamestate` during a map change
  ([sandstorm-admin-wrapper rcon-client.rb](https://github.com/Joe-Klauza/sandstorm-admin-wrapper/blob/dcac209f1470c10ee653385e7c50fe9c08a3a545/admin-interface/lib/rcon-client.rb), [sandpanel client.go](https://github.com/jocxfin/sandpanel/blob/ee888b07bf3303ae6cba776988ec60706dcc71d5/backend-go/internal/rcon/client.go#L222)).
  Long answers come in several packets.
- **Commands:** `kick <steamid64> "<reason>"`, `permban <steamid64> "<reason>"`, `unban <steamid64>`
  ([ISRT rcon.py](https://github.com/olliedev1/ISRT/blob/e8d603507549e85b5c99fa5b75fbdf9aef93b39c/modules/rcon.py), [sandpanel server.go](https://github.com/jocxfin/sandpanel/blob/ee888b07bf3303ae6cba776988ec60706dcc71d5/backend-go/internal/api/server.go#L1786)). The clients
  disagree on what `banid`'s permanent number is, so use `permban`.
- **Ban list:** the server writes `Insurgency/Config/Server/Bans.json` at once (`playerId`, `banTime`,
  `duration`, `banReason`; [sandstorm-admin-wrapper config-handler.rb](https://github.com/Joe-Klauza/sandstorm-admin-wrapper/blob/dcac209f1470c10ee653385e7c50fe9c08a3a545/admin-interface/lib/config-handler.rb)). `listbans`'s text isn't proven.
- **Unsure:** that `unban` rewrites the file. A UUID still there is `ambiguous`. The official admin guide
  refused the fetch.

### Squad and Squad 44

- **`ListPlayers` (Squad):** `----- Active Players -----`, rows
  `ID: 0 | Online IDs: EOS: <32 hex> steam: <17> | Name: X | Team ID: 1 | ... | Is Leader: True | Role: ...`, then
  `----- Recently Disconnected Players [Max of 15] -----`, which proves the first list is whole
  ([SquadJS rcon-responses.js](https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/tests/fixtures/rcon-responses.js), [SquadJS rcon.js](https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/squad-server/rcon.js)). Long answers are
  split ([SquadJS rcon.js](https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/core/rcon.js)); unsolicited chat packets are another type.
- **`ListPlayers` (Squad 44):** `ID: N | SteamID: <17> | Name: ...` with the same second header
  ([PostScriptum-RCON-PHP PostScriptumServer.php](https://github.com/SquadMS/PostScriptum-RCON-PHP/blob/163c544080afda84bd1cc9920baea110d8cf0eb4/src/PostScriptumServer.php#L69)). The game may have moved to EOS ids since.
- **Commands:** `AdminKickById <id> <reason>` or `AdminKick "<online id>" <reason>`;
  `AdminBan "<online id>" 0 <reason>`; answers begin `Kicked player ` and `Banned player `
  ([Squad-RCON-PHP SquadRconRunner.php](https://github.com/SquadMS/Squad-RCON-PHP/blob/a39b8314ce88fabdb2e899893f10b2e473d11dc6/src/Runners/SquadRconRunner.php), [PostScriptum-RCON-PHP PostScriptumRconRunner.php](https://github.com/SquadMS/PostScriptum-RCON-PHP/blob/163c544080afda84bd1cc9920baea110d8cf0eb4/src/Runners/PostScriptumRconRunner.php)).
  Prefer the online id: the `ID:` number is reused. No ban list and no unban over RCON. Timed bans take days or
  months, so `players.ban`'s seconds can't be sent exactly: permanent only.

### ARK: Survival Evolved

`ListPlayers` answers `0. Name, 76561198000000000` rows or `No Players Connected`
([ArkRcon ListPlayers.cs](https://github.com/Sp1rit/ArkRcon/blob/c3076b5e439db60ad92560268dbd873bf78aa1d2/Rcon/Commands/ListPlayers.cs), [arkmanager](https://github.com/arkmanager/ark-server-tools/blob/b709d0bda5a6662a15242102bd4f711f3d0fe93e/tools/arkmanager)). `KickPlayer`,
`BanPlayer`, `UnbanPlayer <steamid64>` answer `<id> Kicked`, `<id> Banned`, `<id> Unbanned`
([ArkRcon KickPlayer.cs](https://github.com/Sp1rit/ArkRcon/blob/c3076b5e439db60ad92560268dbd873bf78aa1d2/Rcon/Commands/KickPlayer.cs)). No ban list over RCON, so there is nothing to pick an unban from.
Unsolicited packets with id 0 are already skipped. Ids of Epic crossplay differ: such a row is `ambiguous`.

### Factorio (names only)

- **`/players online`:** `Online players (N):` then `  name (online)`
  ([Paperboard service.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/factorio/service.ts), [factorio-admin-rcon parse.test.ts](https://github.com/EdwinAlkins/factorio-admin-rcon/blob/56b6d59aefd18e51b014995bfdc6cb32ea7fb943/tests/rcon/parse.test.ts);
  LANPilot measured 2.1.24, [LANPilot factorio.md](https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/factorio.md)).
- **Commands:** `/kick <name> <reason>`, `/ban <name> <reason>`, `/unban <name>` (wiki.factorio.com/Console). A
  missing player's kick answers with `doesn't exist`. A line without `/` is chat. No Lua is ever sent.
- **Ban list:** `server-banlist.json` in the write-data folder, an array of names or `{username, reason}`,
  written at once, names in lower case ([Paperboard lists.ts](https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/factorio/lists.ts), measured 2.1.25).
  LinuxGSM's start parameters pass no `--server-banlist`.
- **The name:** no quoting or escaping is shown, so **names without spaces only** (a forum report of `/ban`
  splitting a spaced name, forums.factorio.com t=63938; a later fix isn't proven). Allowed
  `^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$`; anything else, `;` and quotes included, is `name-unsafe`. Compared without
  case. No command takes a slot or an id, so a number is only a name. Two players of one name and the longest
  name (60 here is our bound) aren't proven; the shared function refuses a shared one.

### Project Zomboid (names only)

- **`players`:** `Players connected (X): ` then one `-name` line each
  ([zomboid-control-panel rcon.js](https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/services/rcon.js), read by its author from the game's bytecode). A name with a line
  break makes the count differ: `ambiguous`.
- **Commands:** `kickuser "<name>" -r "<reason>"` answers `User <name> kicked.`, `User <name> doesn't exist.` or
  `This user can't be kicked.`; `banuser "<name>"`, `unbanuser "<name>"`
  ([zomboid-control-panel pzRconRejectionStrings.json](https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/__fixtures__/pzRconRejectionStrings.json), [zomboid-control-panel players.js](https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/routes/players.js)).
  `banid` takes a SteamID64, which the list doesn't have.
- **No ban:** there is no ban list over RCON, and ADR 0043 counts a name's ban only when the list shows it.
- **The name:** inside double quotes spaces are kept (the client's "tokenizer keeps spaces inside quotes"). No
  escape for a quote is shown, so `"` and `\` are refused, as are control characters
  (`USERNAME_REGEX` `^[^\x00-\x1F\x7F"\\]{1,64}$`). Leading and trailing spaces are part of the name. A `;`
  inside the quotes is what that client sends; the game's parser isn't shown taking it, so the builder keeps it
  off the list unless a source shows it. Compared without case
  ([zomboid-control-panel init.js](https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/database/init.js#L1928)); matching by part isn't known, so the dialect compares
  by case and part (the widest). A numeric name isn't read as anything else by `kickuser`, as far as shown.
  Shared names and the longest name (64 in the client) aren't proven.

### Conan Exiles

`listplayers`: `Idx | Char name | Player name | User ID | Platform ID | Platform Name`, rows such as
`0 | Brennorr | name | 12345 | 76561198000000000 | Steam`
([conan-exiles-server-manager parsers.rs](https://github.com/brandonrbridges/conan-exiles-server-manager/blob/5ca3488f0441e577cb1020f674190fdf74f4a8c1/packages/rcon-client/src/parsers.rs), [PlaTs-Gaming-CE-Enhanced-RCON-Admin sqlparse.js](https://github.com/PlaTlol/PlaTs-Gaming-CE-Enhanced-RCON-Admin/blob/023372ff2656e7090b737ddc7956492e43c32002/app/src/sqlparse.js)).
`kickplayer platformid <id> <message>`, `banplayer platformid <id> <reason>`, `unbanplayer <id>`, `listbans`
([conan-exiles-server-manager players.rs](https://github.com/brandonrbridges/conan-exiles-server-manager/blob/5ca3488f0441e577cb1020f674190fdf74f4a8c1/apps/desktop/src-tauri/src/commands/players.rs), [PlaTs-Gaming-CE-Enhanced-RCON-Admin actions.js](https://github.com/PlaTlol/PlaTs-Gaming-CE-Enhanced-RCON-Admin/blob/023372ff2656e7090b737ddc7956492e43c32002/app/src/actions.js)). An empty
ban list answers `Successfully executed: listbans`; a filled one's shape rests on one reading (PlaTs takes lines
of digits). A name may hold `|`: such a row is `ambiguous`.

### Palworld

`ShowPlayers` answers CSV under `name,playeruid,steamid`; split from the right, since a name may hold a comma
([PalworldRcon PlayerList.cs](https://github.com/ddakebono/PalworldRcon/blob/5af3deb210b36924724212bc445b934e8f7b91c0/PalworldRcon/Logic/Responses/PlayerList.cs), [palworld-palbot playerlist.py](https://github.com/dkoz/palworld-palbot/blob/6a3fc899226a148b3f56a0313a76bd3a1041ab4d/src/cogs/server/playerlist.py)).
`KickPlayer`, `BanPlayer`, `UnBanPlayer <SteamID>`, with no published answers
(docs.palworldgame.com/settings-and-operation/commands, which also marks RCON deprecated). No ban list over
RCON, so a ban can't be proven. The REST API has list, kick, ban and unban behind `RESTAPIEnabled` and basic
auth; the agent doesn't speak it. Unsure: whether the id carries a `steam_` prefix.

### 7 Days to Die (telnet)

`lp` answers `1. id=176, Name, pos=(...), ..., pltfmid=Steam_..., crossid=EOS_..., ip=..., ping=..` and
`Total of 1 in the game` (7d2d.net's log sample of 2022;
[botman player_info.lua](https://github.com/MatthewDwyer/botman/blob/238212fcd8bd47b90ba37922f2a950964d1f45e6/mudlet/profiles/newbot/scripts/triggers/player_info.lua#L1337),
[Dishorde index.js](https://github.com/LakeYS/Dishorde/blob/c7205b029b47215f3426754faff122957d4df370/index.js#L580)). `kick <entity id> "<reason>"`
([CSMM](https://github.com/CatalysmsServerManager/7-days-to-die-server-manager/blob/056450711eebd0add3ae3ecbe0d6e58dcf08e3cc/api/controllers/Player/kick.js#L40)). `ban add`, `ban remove` and `ban list` exist, but the two tools' formats for
the list disagree, so no ban. Unsure: changes between the alpha builds and 1.x or 2.x.

### No remote console

- **Valheim:** vanilla has none; bans are the file `bannedlist.txt`, and there is no kick without a mod.
- **Terraria:** vanilla reads its own console only. TShock's REST API is a mod LinuxGSM doesn't install.
- **Satisfactory:** the HTTPS API gives `NumConnectedPlayers` and no list, kick or ban
  (satisfactory.wiki.gg/wiki/Dedicated_servers/HTTPS_API).
