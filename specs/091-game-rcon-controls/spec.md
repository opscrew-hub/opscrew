# Specification: Game RCON protocols and individually approved game controls (091)

**Issues:** #383 (RCON protocols), #391 (approved controls) · **Catalog side:**
[opscrew-hub/templates#42](https://github.com/opscrew-hub/templates/issues/42),
[opscrew-hub/templates#45](https://github.com/opscrew-hub/templates/issues/45) · **Roadmap:** "Game
server follow-ups", step 4 · **Target:** 0.2.18 (the founder, 2026-12-17) · **Approval:** the ADR
0043 changes in "Needs the founder" wait for the founder's confirmation; nothing that depends on
them merges before it (FR-9190).

## Why

The game-server agent speaks one RCON: Valve's Source framing over TCP, in Docker only. Arma
Reforger, the first game most owners run natively, has its own RCON over UDP, and the native agent
has no RCON at all. A generic "RCON on" switch can't say which of these a game speaks.

Owners also want to remove a griefer without typing console commands. Today the only way is
`console-command`: free-form text, granted whole or not at all, with a reply that can't tell "never
sent" from "sent, no answer".

This feature adds:
- RCON adapters picked by an explicit protocol and dialect in the plan, starting with Arma Reforger
  beside the existing Source client;
- typed controls with stable ids and versioned parameters, each granted one by one in the plan;
- player moderation for Arma Reforger (roster, kick, temporary and permanent ban, ban list, unban),
  built once for its dialect, never by interpolating names into console lines.

## Scope

**In (0.2.18):**
- **Protocols:** `source` (TCP, today's client, with receipts) and `bercon` (UDP, BattlEye's
  framing, research.md R4). Picked by explicit, validated fields; incompatible settings fail closed.
- **Dialect:** `arma-reforger`, with roster, kick, temporary ban, permanent ban, ban list and unban.
  It declares announce unsupported.
- **Runtimes:**
  - Docker: both protocols, for `console-command` and for controls.
  - Native LinuxGSM: `bercon` for Arma Reforger (`armarserver`) only, for controls only, over the
    loopback address. Console commands stay on tmux.
- **Credentials:** generated, delivered without touching a log or an argument, rotated with
  `opscrew rotate`, redacted everywhere, and turned off when RCON leaves the plan.
- **Receipts:** every RCON reply says whether the command was not sent, may have run, was
  acknowledged or was answered. Nothing is sent twice.
- **Controls (#391):** the `controls` list in the plan, the `control` request, the hello field, the
  audit entry. Handlers: the existing bounded actions, a synthetic `test.ping`, and the moderation
  handlers above.
- **SecOps rules, the approval note, the design summary, the guide** with a compatibility matrix,
  and a repeatable check of LinuxGSM's catalog.

**Added on 2026-12-25 (#600, ADR 0043's amendment of that day):** `console: rcon` natively for the games in
`LINUXGSM_RCON_GAMES`, both protocols, for console commands and without a dialect. See plan.md D9. #601 adds seven protocols that only
games on bare metal speak, and consoles on the players' port for the games the founder approved: plan.md D10.

**Out:**
- The hosted dashboard's screens. This repository defines the plan, the protocol and the agent.
- The catalog's per-game audit and descriptors (templates#42, templates#45). The catalog proposes;
  the plan grants.
- Aggregate player counts (090). See "The boundary with 090".
- BattlEye's own RCon service (`BEServer_x64.cfg`) for Arma Reforger. OpsCrew uses the game's own RCON.
  (#600 uses BattlEye's for Arma 3 and DayZ, which have no other.)
- Game-specific controls other than moderation (#391: "No game-specific controls in this
  proposal").

### Later

Each needs its own decision or a source that 0.2.18 doesn't have.

- **Announce.** No Arma Reforger RCON command for it is documented (research.md R4). Source's `say`
  takes free text that players see; it needs a typed text parameter with a strict pattern, and the
  founder's say, since it is text shown to the public.
- **Ban reasons.** `#ban create` takes a free-text reason. A fixed list from the plan could carry it
  later.
- **Source dialects:** Source engine games (`status`, `kickid`, `banid`, `removeid`, `listid`) and
  Minecraft (`list`, `kick`, `ban`, `pardon`, `banlist`). Minecraft identifies players only by name,
  so it needs a name pattern and a check against the roster's UUIDs first.
- **Other protocol families** (research.md R5): Quake-style UDP `rcon` (the password is in every
  packet), Rust's WebRCON, econ consoles.
- **Native Source RCON** (Minecraft through LinuxGSM's `server.properties`, for example).
- **Checking a result:** reading the roster again after a kick to report it confirmed.
- **The game enforcing the command list,** through Reforger's `whitelist`, if a source shows it
  lists commands (research.md R4).
- **Long-lived RCON sessions** with keep-alives, for live chat or join events.

## User Scenarios & Testing

### User Story 1 - Kick a griefer on a native Arma Reforger server (Priority: P1)

The plan grants `players.list` and `players.kick`. The owner opens the roster, picks the player and
kicks them.

**Acceptance:**
1. **Given** the game runs, **when** the caller runs `players.list`, **then** the reply lists each
   player's `playerId` and name, with `receipt: "answered"`.
2. **When** the caller runs `players.kick` with that `playerId` and name, **then** the agent reads
   the roster again, finds exactly that player, and sends `#kick <playerId>`. The reply says
   `acknowledged` or `answered`.
3. **Given** the plan grants no `players.ban`, **when** a ban request arrives, **then** the agent
   refuses it with `not-granted` and sends nothing.

### User Story 2 - Temporary and permanent bans, and unbans (Priority: P1)

**Acceptance:**
1. **Given** the plan grants `players.ban` with `durationSeconds` from 300 to 604800, **when** the
   caller bans for 3600 seconds, **then** the agent sends `#ban create <playerId> 3600`.
2. **When** the caller asks for 0 or for 999999 seconds, **then** it is refused with
   `invalid-args`. A permanent ban needs the separate `players.ban-permanent` grant.
3. **When** the caller runs `bans.remove` with an `identityId` and the ban list page it read it on,
   **then** the agent reads that page and its neighbours again, finds the id, and sends
   `#ban remove <identityId>`. An id no longer listed gets `ban-gone`, and nothing is sent.

### User Story 3 - An uncertain result is never repeated (Priority: P1)

**Acceptance:**
1. **Given** the game takes the kick but its acknowledgement is lost, **then** the reply says
   `receipt: "unknown"` and tells the owner to read the roster before trying again. The agent sends
   no second command datagram, and no command through tmux.
2. **Given** the login is refused, **then** the reply says `receipt: "none"`, and the agent tries no
   other password and no other transport.

### User Story 4 - Existing Source plans keep working (Priority: P1)

**Acceptance:**
1. **A plan without the new fields** renders the same bounds manifest, agent scripts, Compose,
   deploy steps and hashes as before, byte for byte.
2. **Its `console-command`** replies with `delivery: "rcon"` exactly as today.

### User Story 5 - A control runs only as approved (Priority: P1)

A catalog template offers `gamesrv.restart-now` (handler `restart`) and `players.kick` at version 1.

**Acceptance:**
1. **Given** the plan grants `gamesrv.restart-now` version 1, **when** a request names version 2,
   **then** it is refused with `stale-version`.
2. **Given** the plan doesn't grant `restart` in `allowedActions`, **then** the plan schema refuses
   a control whose handler is `restart`: a control never widens the actions.
3. **Given** a control the plan doesn't list, **then** the agent refuses it with `not-granted`.
4. **Given** a control whose handler this agent or dialect lacks, **then** the hello leaves it out
   and a request gets `no-handler`.

### User Story 6 - Least privilege inside the game (Priority: P2)

**Acceptance:**
1. **Given** a native plan granting only `players.list`, **then** the game's RCON permission is set
   to `monitor`, so the game itself refuses a kick even if the password leaks.
2. **Given** any moderation handler that changes state, **then** it is set to `admin`, and the
   approval note says what `admin` lets the password do.

### User Story 7 - Rotate the RCON password (Priority: P2)

**Acceptance:**
1. **When** the owner runs `opscrew rotate app:RCON_PASSWORD` and the deploy runs, **then**
   natively the agent writes the new password into the game's config and reports `restart-needed`
   until the game starts again. In Docker the deploy recreates the game container.
2. **Until then,** RCON controls are refused with `restart-needed`, and the agent makes no failing
   logins.

### User Story 8 - Arma Reforger in a container (Priority: P2)

**Acceptance:**
1. **Given** a Docker plan with `console: rcon` and `rcon.protocol: bercon`, **when** the owner
   sends a console command, **then** it goes over UDP on the private network and the reply carries
   a receipt.

### Edge Cases

- **Players:**
  - two players with the same name: the id decides, never the name;
  - the id now belongs to another name (reused): `player-changed`, nothing sent;
  - the player left: `player-gone`, nothing sent;
  - the id twice in the roster, or a roster the dialect can't parse: `ambiguous`, nothing sent;
  - the player leaves between the check and the command: the receipt is what the game said, and the
    owner reads the roster again.
- **The game:**
  - stopped: `game-stopped`, nothing sent;
  - RCON not started (no answer to the login): `receipt: "none"`, with the next step;
  - a full `maxClients`: the login fails, `receipt: "none"`.
- **Packets:**
  - a bad CRC, a wrong header, an oversized or truncated packet, an answer for another sequence
    number: ignored or refused, never read as the answer;
  - a split answer missing a part at the deadline: `receipt: "acknowledged"`, no answer text;
  - server messages arriving meanwhile: acknowledged as the protocol requires, and used as the
    answer only when the dialect matches their shape.
- **Credentials:**
  - missing, shorter than 24 characters, or with characters outside letters and digits: refused
    before any packet;
  - refused by the game: no second login until the game restarts or the credential changes.
- **Requests:**
  - an unknown argument, a missing one, or a string over its `maxLength` or against its
    `pattern`: `invalid-args`;
  - a second control while one runs: `busy`;
  - over 60 requests a minute: refused, as today.
- **Removal:**
  - RCON leaves the plan but the agent stays: natively the agent blanks the game's RCON password,
    which keeps RCON off at the next start (research.md R4);
  - the agent is removed: the game's files stay as they are (the 2026-12-16 #398 amendment), with
    RCON on loopback and the last generated password.
- **Older agents:** a `control` request to a 0.2.17 agent is refused as an unknown action; a
  manifest of version 3 keeps it down with a plain error.

## Requirements

### Protocols and dialects in the plan (shared: `packages/plan-schema`)

- **FR-9101:** `rcon` gains two optional fields:
  - `protocol`: `source` (TCP) or `bercon` (UDP). Absent means `source`, today's behaviour, and the
    manifest then carries no `protocol`.
  - `dialect`: `arma-reforger` in 0.2.18. Each dialect names its protocol; `arma-reforger` needs
    `bercon`, and a mismatch is refused.
- **FR-9102:** **Which runtime takes what** (anything else fails closed, with a message that says
  what to change):
  - **Docker:** `rcon` is required with `console: rcon`, as today. With another console it is
    allowed only with a `dialect`, for controls.
  - **Native LinuxGSM:** `rcon` is allowed only with `dialect: arma-reforger` and
    `linuxgsm.serverScript: armarserver`. The console stays `linuxgsm`; `console: rcon` stays
    refused natively.
- **FR-9103:** The port is TCP for `source` and UDP for `bercon`. The plan never sets the address:
  Docker uses the private network, native uses loopback.
- **FR-9104:** The declared app's `game.agent` (native) and `game.rcon` (Docker) take the same new
  fields. Design copies them into the plan unchanged.

### Credentials

- **FR-9110:** RCON's password is a generated secret in `app.env` named by `passwordVar`, for every
  plan with `rcon`, native included. It is 32 letters and digits (no spaces, as Arma Reforger
  requires), at least 24 characters, and a template that declares it is refused, as today.
- **FR-9111:** **Docker delivery is unchanged:** the game reads it from its environment, the agent
  from the game container's inspect. The image's template puts it in the game's config.
- **FR-9112:** **Native delivery:**
  - the deploy's credentials step (`nativeGameAgentStep`) adds `OPSCREW_GAME_RCON_PASSWORD` to
    `game-agent.env`, over SSH on standard input with `umask 077`, beside the agent's token;
  - it checks the value against `^[A-Za-z0-9]{24,128}$` first and stops with a plain error
    otherwise;
  - the value is never in an argument, a log line or another tool's environment.
- **FR-9113:** **Native sync into the game's config.** The data helper
  (`opscrew-linuxgsm-data-<app>`) gains one fixed operation, `rcon-config`. The agent runs it at
  start and whenever its credentials file changes, with the password on standard input.
  - It sets exactly four fields of `<serverScript>_config.json` in `serverfiles`: `/rcon/address`
    to the loopback address, `/rcon/port` to the approved port, `/rcon/password` to the password,
    `/rcon/permission` as FR-9156 says.
  - It writes through 089's JSON adapter, so every other byte stays.
  - It runs as the game user, checks the root-owned bounds again, and takes no path, field or
    address from the request.
  - With `rcon` gone from the bounds but the agent still there, it sets `/rcon/password` to an
    empty string, which keeps RCON off at the next start.
  - With `rcon` and `controls` removed together, the agent goes back to the form without RCON, which
    has no such operation. The install step then drops the password's line from the agent's
    credentials file, so the agent stays online, and the game's config keeps the password. The
    guide and provision's output say so, and how to remove it (lead, 2026-12-23: #523's review).
- **FR-9114:** **Restarts.** The game reads its config only at start. When the sync changes the
  file while the game runs, the agent reports `rcon.state: "restart-needed"` in its hello and in
  `status`, and refuses RCON controls with `restart-needed` until the game has started after the
  sync. The agent never restarts the game for this.
- **FR-9115:** **Refused logins.** After a refused login the agent stops using RCON (`rcon.state:
  "refused"`) until the game restarts or the credential changes. It never tries another password.
- **FR-9116:** **Never shown.** The password joins the redaction set when read. It never appears in
  a reply, the hello, the audit log, a log line, the plan, the bounds manifest, an argument or the
  environment of a helper.

### Private reach

- **FR-9120:** **Docker:** the agent reaches the game on the `game-rcon` network (`internal: true`),
  TCP or UDP. No port is published and the scoped proxy is unchanged.
- **FR-9121:** **Native:** RCON listens on loopback only. The firewall never opens its port.
- **FR-9122:** An RCON port that is also a public port with the same transport is refused (SecOps,
  extending today's TCP check to UDP).

### Receipts

- **FR-9130:** In the new mode (FR-9160), every reply that used RCON carries `receipt`:
  - `none`: nothing reached the game; it is safe to send again;
  - `unknown`: sent, no answer in time; it may have run;
  - `acknowledged`: the game took it and gave no answer to read;
  - `answered`: the game answered and, for a control, the dialect parsed the answer.

  research.md R7 maps each protocol event to a receipt.
- **FR-9131:** **No resend.** Once a command packet or datagram has left, the agent never sends it
  again, through RCON or any other transport. On UDP a login may be resent at most twice within the
  window, since it runs nothing; on TCP it is never repeated (Source bans failing clients).
- **FR-9132:** **Bounds per session:** a new socket for each request; at most four commands in it
  (the reads that resolve a player, then the one command that acts); 5 seconds per command; at most
  8 KiB of answer text (16 KiB for `bercon`, so a full server of 128 players fits; amended 2026-12-23) and 16 parts per command; a window of at most 2 seconds after an
  acknowledgement for server messages; then `@logout` (`bercon`) and close.
- **FR-9133:** **Legacy replies.** Without the new mode, `console-command` over RCON keeps today's
  reply and audit entry (`delivery: "rcon"`), byte for byte.

### Controls (#391)

- **FR-9140:** `gameServer.agent.controls`: at most 32 entries, unique by `id`. Each is a strict
  object:
  - `id`: `^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9-]{1,31}$`, such as `players.kick` or
    `gamesrv.restart-now`;
  - `version`: an integer from 1 to 999;
  - `handler`: one of FR-9141's;
  - `requires`: optional `{ runtime?, console?, dialect? }`, which must match the plan;
  - `params`: optional, FR-9142.
- **FR-9141:** **Handlers** are a closed list built into the agent. No template supplies code, a
  command string or a shell fragment.
  - **Existing actions:** `start`, `stop`, `restart`, `status`, `console-stream`, `world-backup`,
    `game-update`. The action must also be in `allowedActions`, so a control never widens what the
    plan grants. `console-command` and `config-edit` are never handlers.
  - **`test.ping`:** touches nothing; it echoes its validated arguments.
  - **Moderation** (needs the founder): `players.list`, `players.kick`, `players.ban`,
    `players.ban-permanent`, `bans.list`, `bans.remove`. Each needs `rcon.dialect`, and the dialect
    must support it.
- **FR-9142:** **Parameters.** `params` maps a name (`^[a-z][a-zA-Z0-9]{0,31}$`) to a type:
  - `string`: needs `pattern` (anchored with `^` and `$`) and `maxLength` (1 to 128);
  - `integer`: needs `min` and `max`, safe integers;
  - `boolean`;
  - `enum`: at most 32 values of at most 64 characters.

  Names are checked against the redactor's secret-name rules (`isSecretGameConfigKey`) at plan time.
  Each handler fixes which names it takes; the plan may only narrow their limits. `test.ping` takes
  any names. A value never reaches a shell, and reaches a console line only as an integer or an id
  the dialect checked.
- **FR-9143:** **The request:** `{ action: "control", requestId, controlId, controlVersion, args }`.
  `control` is not added to `allowedActions`: the `controls` list is the grant. The agent refuses,
  sending nothing:
  - an id not in the bounds: `not-granted`;
  - another version: `stale-version`;
  - a handler this agent, runtime or dialect lacks: `no-handler`;
  - unknown, missing or invalid arguments: `invalid-args`;
  - a control while another runs: `busy`.
- **FR-9144:** **The hello** adds, in the new mode only, `controls: [{ id, version }]` for the
  granted controls this agent can run, and `rcon: { protocol, dialect, state }`.
- **FR-9145:** **The audit entry** records the control's id, version and handler, the outcome, its
  code and the receipt. Argument values are recorded only for `integer`, `boolean` and `enum`
  parameters and for `playerId`; strings, names and `identityId`s are recorded by length. Never an
  answer's text, only its length.
- **FR-9146:** **Rate and concurrency.** Controls share the 60-a-minute limit and run one at a time.
  Natively a changing handler also sets the existing `mutating` flag; in Docker it checks
  `updateInFlight`.

### Moderation for the `arma-reforger` dialect

- **FR-9150:** **What the dialect runs** (research.md R4):

  | Handler | Command | Game permission |
  |---|---|---|
  | `players.list` | `#players` | `monitor` |
  | `players.kick` | `#kick <playerId>` | `admin` |
  | `players.ban` | `#ban create <playerId> <durationSeconds>` | `admin` |
  | `players.ban-permanent` | `#ban create <playerId> 0` | `admin` |
  | `bans.list` | `#ban list <page>` | `admin` |
  | `bans.remove` | `#ban remove <identityId>` | `admin` |
  | announce | unsupported | |

- **FR-9151:** **Fixed arguments:**
  - `players.kick`, `players.ban` and `players.ban-permanent` take `playerId` (an integer from 0 to
    2^31 - 1) and `playerName` (at most 64 characters, printable);
  - `players.ban` also takes `durationSeconds`, whose limits the plan narrows within 60 to 31536000;
  - `bans.list` takes `page`, from 1 to 40 (25 bans a page);
  - `bans.remove` takes `identityId`, matching the dialect's pattern (T9110 settles it), and the
    `page` it was listed on.
- **FR-9152:** **Resolving the player** (research.md R8). Before a kick or a ban the agent reads the
  roster and needs exactly one entry with the `playerId`, under the same name. Before an unban it
  reads the given ban list page and its two neighbours and needs the `identityId` on exactly one
  of them. Otherwise: `player-gone`, `player-changed`, `ban-gone` or `ambiguous`, and nothing is
  sent.
- **FR-9153:** **The console line** is built only from the fixed words of FR-9150, the validated
  integers and the checked `identityId`, separated by single spaces. No name, reason or other text
  goes into it, with the two exceptions of ADR 0043's #634 amendment: Minecraft's unban, and a game
  that acts only on names, whose name the agent takes from its own fresh list and checks in full.
- **FR-9154:** **Parsing.** The roster parser returns `{ playerId, name }` entries; the ban list
  parser returns `{ identityId, name?, remaining? }` entries and the page. At most 256 entries. A
  shape the parser doesn't know is `ambiguous`, never a guess. Names pass through the redactor.
- **FR-9155:** **Each session ends** with `@logout`, a fixed line of the dialect, so idle sessions
  don't fill `maxClients`.
- **FR-9156:** **The game's permission** is derived from the controls: `monitor` when the only
  moderation handler granted is `players.list`, `admin` otherwise. Natively the sync writes it
  (FR-9113). In Docker the image sets it, and the approval note says OpsCrew doesn't set it there.

### The agents (`packages/server-agent`, `packages/iac-templates`, `packages/connectors/ssh-host`)

- **FR-9160:** **The new mode only when used.** The agents render the RCON fragment, the control
  routes and the new hello fields only when the bounds have `rcon.protocol`, `rcon.dialect` or
  `controls`. The manifest is then `schemaVersion: 3`; it may also carry 089's typed config entries.
  Without them the manifest stays version 1 (or 2 with typed entries), and both scripts render byte
  for byte as before. Each mode loads only its own version; on a mismatch the agent stays down and
  says to apply the newest plan.
- **FR-9161:** **Docker:** `console-command` over RCON picks the adapter by `rcon.protocol`, with
  receipts. Controls reach RCON the same way.
- **FR-9162:** **Native:** RCON serves controls only. `console-command` stays on tmux, and no
  command falls back from one to the other.
- **FR-9163:** No new sudo rule, no new open port, no new Docker API route. The helper's
  `rcon-config` operation takes no path or field from the request.

### SecOps (`packages/secops`)

- **FR-9170:** SecOps blocks, each with a message naming the field and what to do:
  - an RCON port that is also a public port with the same transport;
  - a protocol, dialect and runtime combination outside FR-9101 and FR-9102;
  - `passwordVar` not a generated secret in `app.env`, now for every plan with `rcon`;
  - a control whose action handler isn't in `allowedActions`;
  - `console-command` or `config-edit` as a handler;
  - a secret-shaped parameter name;
  - a `string` parameter without an anchored `pattern` or `maxLength`, or a `maxLength` over 128;
  - a moderation handler without a dialect that supports it.

### Approval, design, guide

- **FR-9180:** The approval note (`gameAgentApprovalNote`) and a separate line of the design summary
  list:
  - each control with its id, version, handler and parameter limits;
  - the RCON protocol, dialect and port, and where it is reachable (the private network, or
    loopback);
  - the game permission OpsCrew sets, and what `admin` lets the password do;
  - the disclosure of the amendment (plan.md).
- **FR-9181:** Design generates `passwordVar` for every plan with `rcon`, not only `console: rcon`.
- **FR-9182:** **The console default.** OpsCrew never picks RCON by itself: a template or the owner
  declares it. An existing plan keeps its console until a new plan the owner approves changes it.
- **FR-9183:** `docs/guide/game-server-agent.md` documents the protocols, the compatibility matrix
  (protocol families by runtime, each dialect's handlers, what is unsupported and why), controls,
  receipts, credentials, rotation, removal and the disclosure.
- **FR-9184:** `scripts/linuxgsm-rcon-audit.mjs` lists the parsers in LinuxGSM's pinned
  `info_game.sh` that read RCON settings, and fails when one is missing from the guide's table
  (research.md R5).

### The approval and the order

- **FR-9190:**
  - Controls over existing actions and `test.ping`, and receipts on Docker's Source client, change
    no approval: the lead records them (T9101).
  - The moderation handlers, native RCON and UDP in Docker change the standing approval. No code
    that needs them merges before the founder confirms the amendment and the lead records it
    (T9102).
  - No release is cut between the merge of a schema task (T9103, T9104) and the merge of the
    feature's pull request.

## Success Criteria

- **SC-9101:** Every existing fixture plan renders the same bounds manifest, both agent scripts,
  Compose, deploy steps, host steps and hashes, byte for byte. Legacy RCON replies and audit entries
  are unchanged.
- **SC-9102:** Against fake Source and BERCon servers, each fault gives its receipt (R7's table),
  and the fake counts exactly one command packet or datagram in every case.
- **SC-9103:** A wrong password gives one login on TCP and at most three login datagrams on UDP,
  then no more logins until the game restarts or the credential changes.
- **SC-9104:** Duplicate names, a reused id, a stale roster, a player who left and an ambiguous
  roster each give their code, and the fake records no command.
- **SC-9105:** No fixture password or agent token appears in any reply, hello, audit entry, log
  line, argument or helper environment (checked with `fakeSecret` values).
- **SC-9106:** Natively, after the sync, the game's config holds the loopback address, the port, the
  password and the derived permission, and every other byte is unchanged. The sync runs as the game
  user, and no rendered output gains a sudoers line.
- **SC-9107:** No rendered firewall rule, Compose `ports:` entry or public port opens an RCON port.
- **SC-9108:** In containers (Docker-gated), both runtimes run `players.list`, `players.kick` and a
  refused login against a synthetic BERCon server, and Docker runs `console-command` against a
  synthetic Source server.
- **SC-9109:** A committed copy of a 0.2.17 agent refuses `control` requests and version 3
  manifests without acting.

## Security & Trust Boundaries

- **The plan grants; nothing else does.** Each control, its version, handler and parameter limits,
  and the RCON protocol, dialect and port, are in the root-owned bounds the hash-approved plan
  installed. Catalog descriptors and the dashboard propose; the agent never reads them.
- **The agent checks every request on the target:** the grant, the version, the handler, the
  arguments, the player against a fresh roster. It refuses anything else and sends nothing.
- **The game checks too, natively:** with only the roster granted, RCON runs at `monitor`, so the
  game refuses changes even to someone holding the password.
- **A leaked agent token can:** run the granted controls within their limits, and read the roster
  and ban list when granted. It can't send free text, pick a player the roster doesn't show, or ban
  for longer than the plan allows.
- **The password, natively,** is in the game's config (the game user can read it) and in
  `game-agent.env` (the deploy user can read it). Anyone holding it on the server can use RCON at
  its permission, including what the plan doesn't grant (with `admin`: any kick, ban, restart or
  shutdown). Any local process can reach the loopback port. The disclosure says so.
- **Root, the deploy user with Docker access, and a deploy runner in the `docker` group** can still
  exceed every bound (ADR 0043 D7).
- **What leaves the server:** player names and game ids in roster and ban list replies, redacted.
  The agent stores none of them; the audit records ids as integers and strings by length.

## Needs the founder

These change ADR 0043's standing approval or the constitution, so they are the founder's to
confirm, not the lead's. plan.md "Amendment B" gives the proposed wording.

1. **Moderation in the standing approval.** Six new handler kinds, each granted control by control
   by the plan's hash: read the roster, kick, ban for a bounded time, ban permanently, read the ban
   list, unban.
2. **Permanent bans.** Whether a standing approval may ban permanently at all, or only up to the
   plan's longest duration. This spec proposes a separate grant, `players.ban-permanent`.
3. **Players' details leaving the server.** Roster and ban list replies carry other people's names
   and game ids to the dashboard. That is personal data of third parties, and the dashboard's
   privacy notice may need to say so.
4. **RCON on native LinuxGSM for Arma Reforger.** It reverses the 2026-12-16 (#398) decision that
   bare metal takes only the tmux console and generates no RCON password. It adds a generated
   password natively, written by the data helper into the game's config. It widens D7: local
   processes reach the loopback port, and the password at `admin` can do more than the grants.
5. **UDP in Docker.** The 2026-12-11 amendment describes RCON as TCP. This adds UDP on the same
   private network. The reach is the same.
6. **The constitution's game-server bullet** names the actions the agent may run. Controls and the
   moderation handlers need it to change (plan.md "The constitution change").

## Open questions for the lead

1. **One issue for the feature.** #383 and #391 both cover 091. Retitle one `[091] …`, close the
   other with a pointer, and add a `feature/091` label?
2. **The protocol's name.** `bercon` assumes Reforger's own RCON uses BattlEye's framing. If T9110's
   transcripts show otherwise, rename it before T9103 merges.
3. **The manifest version.** 091 proposes 3, after 089's 2. Agree the numbering with 089's lead
   decisions.
4. **Audit of bans.** The #391 rule records strings by length, so the audit can't tell which
   `identityId` was banned. Keep it, or record a keyed hash per server?
5. **Ship order if the founder confirms late.** Should controls over existing actions, `test.ping`
   and Docker Source receipts ship alone in 0.2.18 (plan.md "Order")?
6. **Transcripts.** T9110 needs a real Arma Reforger server: the founder's existing test server,
   with one client connected for a non-empty roster. The lead turns them into synthetic fixtures.
7. **Docker Reforger images.** The image must copy `passwordVar` into its config and set the
   permission. That is the template's job (templates#42). Confirm.

## The boundary with 090

- 090 (#385) reads aggregate player counts from the query port, with no credentials and no player
  identities. 091 reads its own roster over RCON; A2S names can't pick a player (research.md R9).
- **The only shared surface is the hello.** Each feature adds its own field, and neither reads the
  other's. 091 builds, tests and ships without 090.
