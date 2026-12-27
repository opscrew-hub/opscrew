# Implementation Plan: Game RCON protocols and individually approved game controls (091)

**Issues:** #383, #391 · **Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) ·
**Catalog side:** [opscrew-hub/templates#42](https://github.com/opscrew-hub/templates/issues/42),
[opscrew-hub/templates#45](https://github.com/opscrew-hub/templates/issues/45)

## Summary

- **Protocols.** The agent gets RCON adapters behind one interface: `source` (TCP, today's client)
  and `bercon` (UDP, for Arma Reforger). The plan names the protocol and the dialect; nothing is
  guessed.
- **Receipts.** Every RCON reply says whether the command was not sent, may have run, was
  acknowledged or was answered. Once a command has left, nothing sends it again.
- **Controls.** The plan lists typed controls, each a stable id at a version, run by a handler
  built into the agent, with typed and bounded parameters. A control never widens the actions the
  plan grants.
- **Moderation.** The `arma-reforger` dialect reads the roster and the ban list, kicks, bans for a
  bounded time or permanently, and unbans. It resolves the player against a fresh roster and never
  puts a name into a console line.
- **Both runtimes.** Docker reaches RCON on its private network. Natively, Arma Reforger's RCON is
  set to loopback and a generated password by the data helper.
- **Existing plans** render byte for byte as today.

Controls over existing actions, `test.ping` and receipts change no approval; the lead records
them (Amendment A). Moderation, native RCON and UDP in Docker widen ADR 0043's standing approval;
they wait for the founder (Amendment B, spec "Needs the founder").

## Technical Context

- **Language:** TypeScript (strict ESM) for schemas, adapters and dialects. Generated plain
  JavaScript runs on the server.
- **Server runtimes:** Docker runs Node 24 (`node:24-alpine`) as the deploy uid. Native runs
  Debian's or Ubuntu's `nodejs`, 18.15 or newer, as `deploy`; the data helper runs as
  `gamesrv-<app>` through the existing sudo rule.
- **Bundling:** esbuild in `packages/server-agent/scripts/gen-bundle.ts`, a new output
  `GAME_CONTROLS_SCRIPT` (target `node18`), as 089 does for `GAME_CONFIG_SCRIPT`.
- **Dependencies:** none. `node:net`, `node:dgram` and our own CRC32 (research.md R6).
- **Testing:** Vitest. Fake Source and BERCon servers run in process over injected transports; the
  agent scripts are rendered into a temp folder and imported, as `game-agent-script.test.ts` and
  `native-game-agent-script.test.ts` do today. One Docker-gated test (T9116) runs both runtimes in
  containers against a synthetic BERCon server.
- **Builds on 089.** The native sync writes the game's config through 089's JSON adapter (T8903) in
  the data helper's typed mode (T8909). The manifest version follows 089's (D7).

## Constitution Check

- **I (Safety gate).**
  - Every control, its version, handler and parameter limits, and the RCON protocol, dialect and
    port are in the root-owned bounds, bound by the plan's hash.
  - The agent enforces them on the target; natively the game's own RCON permission backs them up.
  - The widening goes through an ADR amendment and a constitution MINOR change, confirmed by the
    founder before any code that needs it merges (T9102).
- **II (The user owns everything).** The agent script, the fragment and the bounds stay plain files
  on the user's server.
- **IV (Secrets never leak).** The RCON password is generated, delivered on standard input, kept out
  of arguments, plans, manifests, logs and replies, and redacted wherever text leaves the agent.
- **V (Deterministic first).** No model is involved. Parsing and command building are deterministic.
- **VI (Contracts first).** The shared schema changes are their own lead tasks (T9103, T9104). The
  adapters are reached only through `@opscrew/server-agent`'s root export. No `packages/contracts`
  change.
- **VII (Test first).** Every task starts with failing tests on synthetic fixtures.
- **X (Lean dependencies).** No new dependency.

## Lead decisions

From the issues (recorded here so implementers read them from the repository):

- **#391, the lead's answer (2026-12-16).** The proposed `controls` shape is approved with these
  conditions:
  - `handler` is a closed list of handlers built into the agent. For #391 it holds only the existing
    bounded actions and a synthetic `test.ping`. Each new handler kind that does something the agent
    can't do today is a change to the standing approval: its own ADR 0043 amendment, whose wording
    the founder confirms, before any template can name it.
  - Parameters never reach a shell or a console line by interpolation. Handlers take typed
    arguments. A `string` parameter needs `pattern` and `maxLength` (at most 128). Parameter names
    are checked against the redactor's secret-name rules at plan time.
  - The audit records the control's id, version and outcome. Argument values only for `integer`,
    `boolean` and `enum`; strings by length.
  - `controls` lives only in the root-owned bounds a hash-approved plan wrote. A new version or new
    parameters need a new plan. The agent refuses another `controlVersion`.
  - Controls share the agent's per-action rate limit and its concurrency of one.
  - Synthetic fixtures only, both runtimes, and a test that a plan without `controls` renders byte
    for byte as before.
- **#383, the lead's comment (2026-12-15).** One typed roster and moderation API across the
  catalog, with adapters shared by protocol and dialect. Roster, kick, temporary and permanent ban,
  ban list, unban and announce are built once per dialect. No automatic raw console fallback, no
  name interpolation, no scripts. A dialect declares its capabilities and opts out of unknown ones.
  The player is resolved against the current session right before the command. Tests cover
  duplicate names, reused ids, stale sessions, disconnects and ambiguous results, with no automatic
  retries.
- **Order and release.** The founder set the game-server order on 2026-12-15 (`specs/roadmap.md`);
  the lead numbered 091 on 2026-12-17; the founder put 089 to 093 in 0.2.18 on 2026-12-17.

The lead's answers to the spec's open questions (2026-12-17):

- **The issue.** #383 becomes `[091] …`, labelled `feature/091`; #391 closes with a pointer to it.
- **`bercon`.** The name stands unless T9110's transcripts show another framing; rename before
  T9104 merges if they do.
- **Manifest version 3** comes after 089's version 2, as D7 says.
- **The audit of strings** stays by length, with no keyed hash: the audit holds no player data.
- **If the founder confirms Amendment B late,** Amendment A's part ships alone, as "Order" says.
- **T9110** is a live step for the founder, listed in the pull request.
- **Docker Reforger images** copying `passwordVar` into their config is the catalog's
  (templates#42).

Decided in this draft and confirmed by the lead (2026-12-17):

- **Names:** protocols `source` and `bercon`, dialect `arma-reforger`, handler ids as in spec
  FR-9141.
- **Manifest version 3** for the new mode (D7).
- **`control` is not an action** in `allowedActions`; the `controls` list is the grant.
- **Later:** announce, ban reasons, Source and Minecraft dialects, native Source RCON.

## Decisions

### D1. Protocol, dialect and runtime are explicit

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm: { serverScript: armarserver }
  agent:
    enabled: true
    console: linuxgsm                 # console-command stays on tmux natively
    rcon:
      protocol: bercon                # new; absent means source (today)
      dialect: arma-reforger          # new; needed for moderation handlers
      port: 19999                     # UDP for bercon
      passwordVar: RCON_PASSWORD      # generated by design
    allowedActions: [status, restart, config-edit] # natively, RCON needs config-edit or world-backup
    controls:
      - { id: gamesrv.restart-now, version: 1, handler: restart }
      - { id: players.list, version: 1, handler: players.list }
      - { id: players.kick, version: 1, handler: players.kick }
      - id: players.ban-temporary
        version: 1
        handler: players.ban
        params:
          durationSeconds: { type: integer, min: 300, max: 604800 }
      - { id: bans.list, version: 1, handler: bans.list }
      - { id: bans.remove, version: 1, handler: bans.remove }
```

- **The selection table** (spec FR-9101, FR-9102), in `packages/plan-schema`:

  | Runtime | Console | `rcon.protocol` | `rcon.dialect` | Used for |
  |---|---|---|---|---|
  | docker | `rcon` | absent or `source` | none | `console-command` (today) |
  | docker | `rcon` | `bercon` | `arma-reforger` or none | `console-command`, controls |
  | docker | `attach` or `linuxgsm` | as the dialect says | required | controls only |
  | linuxgsm | `linuxgsm` | `bercon` | `arma-reforger`, with `serverScript: armarserver` | controls only |

  Every other row fails closed at plan time, in SecOps, and again in the agent at start.
- **Dialects** are a table in `packages/plan-schema` (`GAME_RCON_DIALECTS`): each names its
  protocol, its handlers with their fixed arguments, and the game permission each handler needs. The agent
  fragment carries its own copy; a parity test in `packages/iac-templates` (which reads both
  packages) fails when they differ.
- **Rejected:** a generic `rcon: true` flag, and guessing the protocol from the game. #383 and
  templates#42 both say a flag can't establish compatibility.

### D2. One adapter interface, two protocols

```ts
// packages/server-agent/src/game-rcon/adapter.ts
export type Receipt = "none" | "unknown" | "acknowledged" | "answered";
export interface RconAdapter {
  readonly protocol: "source" | "bercon";
  readonly version: number;
  /**
   * One session: log in, then for each step send its command once and collect its answer; a step
   * may stop the session before the next (a dialect's check). Then log out and close. Never
   * resends a command.
   */
  runSession(steps: readonly RconStep[], options: RconRunOptions): Promise<RconResult[]>;
}
export interface RconStep {
  command: string;                                   // built by a dialect from validated values
  /** `bercon`: whether a server message in the window answers this step (else it is ignored). */
  match?(message: string): boolean;
  /** After this step's answer: continue to the next step, or stop with a code. */
  check?(result: RconResult): { stop: false } | { stop: true; code: string };
}
export interface RconResult {
  receipt: Receipt;
  answer?: string;          // capped, never logged; redacted before it leaves
  code?: RconRefusalCode;   // with receipt "none" or "unknown"
}
```

- **`source`:** today's client, moved behind the interface: login (type 3), the command (type 2),
  the first type 0 answer. The receipt is `none` until the command packet is written, `unknown`
  after it on a timeout or a close, `acknowledged` for an empty answer, `answered` otherwise. A
  login is never repeated (Source bans failing clients, research.md R2).
- **`bercon`:** the header with its CRC32, a login (resent at most twice within the window), one
  command with sequence number 0, the acknowledgement, split answers (at most 16 parts), server
  messages acknowledged as the protocol requires, then `@logout` and close. Packets with a bad
  header, a bad CRC or another sequence number are dropped, never read as the answer.
- **Bounds** (spec FR-9132): a new socket per request; at most four commands in a session, only
  the last of which acts; 5 seconds per command; at most 8 KiB of answer per command (16 KiB for `bercon`); at most 2
  seconds of server messages after an acknowledgement.
- **A session** (`runSession(steps)`) lets a dialect read, check, then act, over one login. A read
  that fails ends the session with `receipt: "none"` for the acting command.
- **Transports are injected:** `connectTcp(host, port)` and `openUdp(host, port)` ports and a
  clock, so tests run fake servers in process and count every packet.
- **Codes:** `unreachable`, `login-refused`, `login-timeout`, `malformed`, `oversized`,
  `timeout-after-send`, `closed-after-send`.
- **The legacy client stays.** `rconPacket` and `rconCommand` in `game-agent-script.ts` keep their
  code for plans without the new fields (D7).

### D3. Credentials

- **Generation:** design adds `passwordVar` to `app.env` as a generated secret for every plan with
  `rcon` (today only with `console: rcon`). 32 letters and digits: Arma Reforger takes no spaces.
- **Docker:** unchanged. The game reads it from its environment; the agent from the inspect. The
  image's template copies it into the game's config (templates#42).
- **Native delivery:** `nativeGameAgentStep` adds one line, `OPSCREW_GAME_RCON_PASSWORD=<value>`,
  to what it already writes into `game-agent.env` on standard input with `umask 077`. It checks the
  value's shape first. The agent reads it with its token and adds it to the redaction set.
- **Native sync:** the data helper's fixed `rcon-config` operation (spec FR-9113). The agent sends
  `{ op: "rcon-config", password }` on standard input at each start and after the credentials file
  changes. The helper:
  - loads the root-owned bounds and refuses unless they name `rcon.dialect: arma-reforger`;
  - opens `<serverScript>_config.json` in `serverfiles` (a name the renderer derives from
    `linuxgsm.serverScript` into the bounds, never from the request);
  - sets `/rcon/address` (loopback), `/rcon/port`, `/rcon/password` and `/rcon/permission` with
    089's JSON adapter and its atomic write, as the game user;
  - answers `{ changed }`, never the file or the password.
- **Restarts and refusals** (spec FR-9114, FR-9115): `rcon.state` is `ready`, `restart-needed`
  (the config changed after the game started; the game's `ActiveEnterTimestamp` comes from an
  unprivileged `systemctl show`), `refused` (a refused login, until the game restarts or the
  credential changes) or `off`.
- **Rotation:** `opscrew rotate app:<passwordVar>`, then the deploy. In Docker the generated value
  already rotates (research.md R1). A native game has no container to give it to, so its password is
  a deploy secret of its own, `OPSCREW_GAME_RCON_PASSWORD`, which rotate changes too, with
  `--undo` (amended 2026-12-23).
- **Which plans** (lead, 2026-12-23): the helper that writes the game's config, and its one sudoers
  line, are installed only with `config-edit` or `world-backup` allowed. Native `rcon` without
  either is refused with a plain message, so RCON alone never widens what the agent may do as another
  user.
- **Removal:** with `rcon` gone and the agent kept, the sync writes an empty password, which keeps
  RCON off at the next start. With the agent gone, the game's files stay (the #398 amendment): RCON
  on loopback with the last password. The guide says how to turn it off by hand.

### D4. Controls

- **The bounds** carry `controls` exactly as the plan lists them.
- **The request:** `{ action: "control", requestId, controlId, controlVersion, args }`.
- **The checks, in order,** each a refusal that sends nothing:
  1. the rate limit and `busy`;
  2. `controlId` in the bounds (`not-granted`);
  3. `controlVersion` equal to the bound version (`stale-version`);
  4. the handler built in, for this runtime and dialect (`no-handler`);
  5. `args` against the handler's fixed arguments and the plan's narrowed limits; unknown keys are
     refused (`invalid-args`);
  6. for RCON handlers, `rcon.state` is `ready` (`restart-needed`, `rcon-refused`, `rcon-off`) and
     the game runs (`game-stopped`).
- **Action handlers** call the same code the action runs today, with the control's arguments (for
  example `console-stream` with `tail`). The reply is the action's reply, with `controlId` and
  `controlVersion` added.
- **`test.ping`** echoes the validated arguments. It reads and writes nothing.
- **The hello** (new mode): `controls: [{ id, version }]` for the controls this agent can run, and
  `rcon: { protocol, dialect, state }`.
- **The audit entry:** `{ action: "control", controlId, controlVersion, handler, outcome, code?,
  receipt?, args }`, where `args` holds values for integers, booleans, enums and `playerId`, and
  lengths for strings. Never an answer's text.
- **Code:** `packages/server-agent/src/game-controls/`: `handlers.ts` (the table), `args.ts` (the
  argument checks), `dispatch.ts` (the checks above over injected action and RCON ports), `audit.ts`
  (the entry). Both agents call it through the fragment.

### D5. Moderation in the `arma-reforger` dialect

- **The table** in spec FR-9150. Arguments in FR-9151.
- **Resolving** (research.md R8): `players.kick`, `players.ban` and `players.ban-permanent` read the
  roster in the same RCON session first, then send the command only when exactly one entry has the
  `playerId` and the same name. `bans.remove` reads the page the caller saw the `identityId` on and
  its two neighbours (a page shifts when earlier bans expire), then sends only when the id is on one
  of them, once.
- **The line:** fixed words and validated values joined by single spaces (`#kick 17`,
  `#ban create 17 3600`, `#ban remove <identityId>`). `playerName` is only compared, never sent.
- **Parsers** for `#players` and `#ban list`. The shapes come from T9110's transcripts, made
  synthetic. Anything else is `ambiguous`.
- **The permission** OpsCrew writes natively: `monitor` when `players.list` is the only moderation
  handler granted, `admin` otherwise.
- **Code:** `packages/server-agent/src/game-rcon/dialects/arma-reforger.ts`.

### D6. Where the code goes

- **`packages/server-agent`:**
  - `src/game-rcon/`: `adapter.ts`, `transport.ts`, `receipt.ts`, `crc32.ts`, `source.ts`,
    `bercon.ts`, `dialects/arma-reforger.ts`;
  - `src/game-controls/`: D4's files;
  - `src/game-controls/main.ts`: the fragment's entry, an IIFE that sets one global,
    `OpsCrewGameControls`;
  - `gen:bundle` writes `src/generated/game-controls.ts` (`GAME_CONTROLS_SCRIPT`).
- **`packages/plan-schema`** (T9103, T9104): the `rcon` fields, `controls`, the handler and dialect
  tables, the runtime checks, the declared app's fields, the generated schemas.
- **`packages/iac-templates`:**
  - `runtime/game-agent.ts`: the manifest (version 3, the derived `configFile` and `permission`
    natively), `checkGameServerAgent`, the approval note;
  - `runtime/game-agent-script.ts`: the new mode, which embeds the fragment, routes `control`,
    picks the adapter for `console-command` and adds the hello fields;
  - `runtime/native-game-agent-script.ts`, `runtime/native-game-data.ts`: the native mode and the
    helper's `rcon-config`;
  - `workflow/game-agent.ts`: the password line in `nativeGameAgentStep`.
- **`packages/connectors/ssh-host/src/native-game-agent.ts`:** its `boundsSchema` takes version 3.
  No new sudo rule, path or package.
- **`packages/agents/src/design/run.ts`:** `passwordVar` for every plan with `rcon`, the declared
  fields passed through, the design summary line.
- **`packages/secops/src/policies/game-server.ts`:** spec FR-9170.
- **`docs/guide/game-server-agent.md`, `scripts/linuxgsm-rcon-audit.mjs`:** spec FR-9183, FR-9184.
- **`docs/adr/0043-…`, `.specify/memory/constitution.md`:** the lead (T9101, T9102).

### D7. Byte identity and the manifest's version

- **The new mode renders only when used:** with `rcon.protocol`, `rcon.dialect` or `controls` in
  the bounds. Without them both agent scripts, the manifest, Compose, the deploy steps, the native
  host steps and every hash are unchanged.
- **Versions:** 1 (legacy), 2 (089's typed config entries), 3 (091's new mode, with or without
  typed entries). A script loads only the version it was rendered for, and otherwise stays down
  with a plain error: apply the newest plan.
- **Tests:** committed snapshots of today's outputs for every game fixture plan, compared byte for
  byte, and the 0.2.17 agent copies 089 commits for its older-agent tests.

### D8. The boundary with 090

091 reads nothing of 090. The hello is the only shared message, and each feature adds its own field.
If 090 lands first, 091 keeps 090's hello field as it is; if 091 lands first, 090 does the same.

### D9. The LinuxGSM games' own RCON on bare metal (#600, 2026-12-25)

- **One table,** `LINUXGSM_RCON_GAMES` in `packages/plan-schema/src/linuxgsm-rcon.ts`, keyed by server
  script: protocol, whose port, the files and settings, and flags (`whenStopped`, `emptyIsOff`,
  `adminPassword`, `startParameter`, `deprecated`), `evidence` and `checkedLive`. The errors for games left
  out are beside it. A further protocol adds a value to `protocol` and an adapter.
- **Separate code for these games** (`native-game-rcon.ts`, `server-agent/src/game-rcon-native`), rendered
  only for them, so that every other plan's script stays the same.
- **`rcon.game` and `rconOff` in the bounds:** the game's entry with RCON, and without RCON in a plan that
  keeps `controls`, the files where the agent turns off what an earlier plan turned on.
- **The marker** `.opscrew-rcon` beside `serverfiles` holds SHA-256 hashes of the password OpsCrew wrote
  last, never the password. That is how a later agent knows its own from a user's.
- **`whenStopped`:** the agent looks at the game's start and stop about every 10 seconds, writes while it is
  stopped, and looks again 2 minutes after a start, because some games write their config soon after it.
  Until the game has started with the settings, the state is `restart-needed`.
- **cs2's address** comes from `/proc/net/tcp`, since the game may listen on LinuxGSM's `-ip` address alone.
  Whether the game needs `-usercon` is open: the error for a port nobody listens on names it, and OpsCrew
  changes no start parameters.
- **BattlEye's folder** (Arma 3, DayZ) is `serverfiles/battleye`. BattlEye documents the file's name and
  "your BE working directory" only, so the folder is inferred from where the games ship it. A wrong folder
  shows as `rcon-not-listening`, never as ready to use.

### D10. Consoles on the players' port, WebSocket, Telnet and HTTPS (#601, 2026-12-25)

- **`port: public` in the table** is the founder's exception, by game. `checkLinuxGsmRconPort` then wants the
  game's own public port instead of refusing it, and SecOps names the exception. No plan setting reaches it.
- **Seven protocols for bare metal alone** (`LINUXGSM_RCON_PROTOCOLS`), refused in Docker and for any game
  whose entry doesn't have them. One UDP client serves the four datagram ones.
- **The end of an answer is a pause** of 600 ms, not an `echo` marker: these servers send an answer in one
  go, and a second command would count against the game's limit, or arrive inside it and be dropped. Commands
  run one after another for the same reason.
- **`refused-or-limited`** (QuakeWorld, Xonotic) is `unknown` and sets no lock, because outsiders can cause it. Rust
  closing the connection after the command does set the lock, because a wrong password looks the same.
- **The lock outlasts the agent:** `game-agent.rcon-refused` beside `game-agent.env` holds a salt, the
  password's salted hash and the game's start. Arma Reforger's own path uses the same file and code (FR-9115).
- **`keepPassword`** is the reason `password-in-use`. **`logsPassword`** has the data helper read the configs a
  GoldSrc game runs before each command and after each start: `remote-log` when one sends the log away,
  `log-unchecked` when one can't be read (a link, a path outside the game's folder, over 1 MiB, over 32 files). The marker's
  time then moves on, so that RCON waits for the game's next start: the running game still follows the line.
- **`command-failed`** has the receipt `answered` and `ok: false`: Satisfactory says when a command failed.
- **Satisfactory's token** uses `passwordVar` as a user's optional secret, and the same deploy secret and line
  in `game-agent.env`. The bounds say `writes: []` with `token: true`, and the data helper is never called.
- **`rconweb` and `TelnetEnabled`** have the same text on and off: the console stays on, and without RCON its
  password becomes a random one.

### D11. More dialects: Minecraft Java, id's games, CoD4x and Rust's roster (#634, 2026-12-26)

The commands and the answers, with their sources, are in #634, sections 2 and 3.

- **The program that runs decides** (review of #658, 2026-12-26). A dialect follows the source of the server
  program LinuxGSM installs, not id's original, where #634 quotes the latter: iortcw for `rtcwserver`,
  ET: Legacy for `etlserver`, MVDSV for `qwserver`, and `hl2rcon.c`'s `status` for CoD4x over RCON. Fixtures
  name the program, its version and a pinned commit. A script whose format can't be proven isn't offered.
- **A kick's echo:** a dedicated server echoes its broadcasts into RCON's answer. They count only for the
  matched name, and the second roster decides: the slot is gone, `ZMBI`, or under another name.
- **A roster counts only when it is whole.** Answers in several packets are joined; Minecraft's own count or
  CoD4x's `#end` proves the end, otherwise `ambiguous`.
- **Each dialect sets its ids.** `playerId` is an integer or a string with an anchored pattern and at most 64
  characters, and so is `bans.remove`'s id; `players.list` and `bans.list` answer with the same type. An id
  that doesn't fit a JSON number is a string. Arma Reforger keeps its bounds and its bytes.
- **No name on a console line** (FR-9153 stays). Where a game acts on names, use a form that takes the checked
  id: in Minecraft `kick <uuid>`, and `execute as <uuid> run ban @s` where `ban` refuses a UUID. The builder
  reads in Mojang's `server.jar` which forms the supported versions take. A handler that works only with a
  name is left out of T9119 to T9121, and the issue gets the finding.
- **Games that act only on names** (the founder, 2026-12-26): later dialects may send one under ADR 0043's
  #634 conditions. One shared function checks and places the name for every dialect; a dialect gives only its
  allowed characters, its quoting and how the game compares names. Its tests feed it quotes, `;`, line breaks,
  selectors, numbers, names that are part of another, and two players of one name: nothing is sent.
- **Which handlers a dialect has** is only what #634 confirms. No `players.ban` in Minecraft, no bans in id's
  games, no kick in Enemy Territory.
- **`nativeServerScript` becomes a list**, `nativeServerScripts`; the plan, SecOps and the config file's name
  read it. A dialect also names the transport it speaks, among those the agent has for the game (D9, D10).
- **A slot is not a person.** In id's games and CoD4x's kick the number goes to the next player who joins, so
  the roster is read right before the command in the same session, and must show the number under the same
  name. A name cut by the game counts only together with an id that isn't reused; otherwise `ambiguous`.
- **Addresses never leave the server:** parsers drop them before anything is returned, logged or quoted in an
  error.
- **Success is what the game says, or a second reading.** `clientkick` answers nothing, so the roster is read
  once more; that isn't a second attempt.
- **Players choose their names.** A row is anchored at both ends, and a name that imitates a row, a separator
  or a colour code makes the answer `ambiguous`, never a false entry. The tests try it for each parser.
- **Minecraft's ban list** comes from `banned-players.json` (at most 1 MiB), read as the agent already reads a
  granted config file, since `banlist` over RCON runs its entries together. Without the file: not offered.
- **Minecraft's unban** sends the name that this file has under the chosen UUID, within the founder's one
  exception of 2026-12-26 (ADR 0043's #634 amendment has its conditions). The game may resolve a name to
  another UUID after a rename, so the file is read again, and only the UUID being gone counts as a success.
- **Rust** gets `players.list` alone, from `SteamID` and `DisplayName`.
- **Waiting for a real answer,** so not built: Rust's other handlers, Factorio, the Source games, BattlEye's
  (Arma 3, DayZ), Insurgency: Sandstorm and Squad. `docs/e2e-coverage.md` lists the capture for each.
- **Per-dialect fragments (T9138, 2026-12-27).** `GAME_CONTROLS_SCRIPT` (`src/generated/game-controls.ts`)
  carries only the control core and RCON adapters (no dialects) and exposes
  `OpsCrewGameControls.registerDialect(id, entry)`. `gen:bundle` builds one IIFE per dialect from
  `DIALECT_BUNDLES` into `GAME_RCON_DIALECT_SCRIPTS` (`src/generated/game-rcon-dialects.ts`). Adding a new
  dialect requires its module under `src/game-rcon/dialects/`, its `plan-schema` entry, and one line in
  `DIALECT_BUNDLES`; every other game's rendered script stays byte-identical. Each Docker and native agent
  embeds `GAME_CONTROLS_SCRIPT` plus at most its own dialect's fragment (none when the plan has no dialect,
  except native `armarserver` with controls and no `rcon`, which keeps its own `arma-reforger` fragment so
  `syncRcon` can turn off a previously written RCON config).
  - **Measured sizes (T9138):**
    - `GAME_CONTROLS_SCRIPT` (dialect-free): ~31.1 KiB (limit: 48 KiB, down from 160 KiB);
    - per-dialect fragments: 9.5–23.4 KiB (`rust` 9.5 KiB, `enemy-territory` 13.1 KiB, `quake2` 16.4 KiB,
      `rtcw`/`quakeworld` 17.2 KiB, `quake3` 17.4 KiB, `cod4x` 20.2 KiB, `minecraft-java` 23.4 KiB; limit:
      40 KiB), and `arma-reforger` 61.5 KiB with `jsonc-parser` (limit: 80 KiB);
    - largest Docker agent (typed configs + query + controls + `rcon.commands`): ~286.2 KiB without a
      dialect, ~347.8 KiB with `arma-reforger`, ~309.6 KiB with `minecraft-java`;
    - largest native agent (typed configs + query + controls + `startScript` + LinuxGSM RCON): ~300.0 KiB
      (`vhserver`, no RCON), ~361.6 KiB (`armarserver`, `arma-reforger`), ~453.9 KiB (`cs2server`, no
      dialect), ~480.2 KiB (`mcserver`, `minecraft-java`).
    - `@opscrew/connector-ssh-host` `MAX_SCRIPT_CHARACTERS` is restored from 768 KiB (786,432 bytes) back
      to **512 KiB (524,288 bytes)**, fitting comfortably with the 64 KiB bounds inside the update helper's
      1 MiB runtime folder.

## Security model

- **Who grants:** the owner, by approving the plan's hash. The approval note and a line of the
  design summary list each control, the RCON protocol, dialect and port, where it is reachable, and
  the game permission OpsCrew sets.
- **What the agent enforces on the target:** the grant, the version, the handler, typed arguments
  within the plan's limits, a fresh roster before any kick or ban, one control at a time, the rate
  limit, no resend after a command left.
- **What the game enforces, natively:** `monitor` when only the roster is granted; loopback only.
- **What leaves the server:** receipts, codes, roster and ban list entries (names redacted, ids),
  answer lengths in the audit. Never the password, the file, or an answer's text in the audit.
- **A leaked agent token can:** run the granted controls within their limits; read the roster and
  ban list when granted; send `console-command` only where the plan already grants it.
- **The password:**
  - in Docker it is in the game container's environment, as today;
  - natively it is in the game's config and in `game-agent.env`, so the game user and the deploy
    user can read it;
  - anyone holding it on the server reaches RCON at its permission, beyond the grants: with
    `admin`, any kick, ban, restart or shutdown;
  - natively any local process can reach the loopback port.
- **Who can exceed every bound:** root, anyone who can change the bounds manifest, the deploy user
  with Docker access, and a deploy runner in the `docker` group (ADR 0043 D7).

## Amendment A: typed controls over the approved actions (the lead's to record)

Text the lead appends to `docs/adr/0043-game-server-standing-approval.md` in T9101, dated the day
it lands:

> ## Amendment (#391): typed controls over the approved actions
>
> Decided by the core's lead (2026-12-16, #391). It changes no approval: every control runs an
> action the plan already grants, or nothing at all.
>
> - **The plan lists controls.** `gameServer.agent.controls` holds up to 32 entries, each a stable
>   namespaced id, a version, a handler and optional typed parameters. The bounds manifest carries
>   them and the plan's hash binds them. A new version or new parameters need a new plan.
> - **Handlers are built into the agent.** For this amendment they are `start`, `stop`, `restart`,
>   `status`, `console-stream`, `world-backup`, `game-update` (each also in `allowedActions`) and
>   `test.ping`, which reads and writes nothing. `console-command` and `config-edit` are never
>   handlers. A template supplies no code, command string or shell fragment.
> - **Parameters** are `string` (an anchored pattern and at most 128 characters), `integer`,
>   `boolean` or `enum`. Their names are checked against the redactor's secret-name rules when the
>   plan is made. Values never reach a shell or a console line by interpolation.
> - **The agent refuses** an id it wasn't granted, another version, a handler it doesn't have, and
>   invalid arguments. Controls share the per-action rate limit and run one at a time.
> - **Receipts.** A reply that used RCON says whether the command was not sent, may have run, was
>   acknowledged or was answered. Once a command has left, the agent never sends it again, through
>   RCON or another transport.
> - **The audit entry** names the control's id, version and outcome; argument values only for
>   integers, booleans and enums, strings by length.
> - **Older agents.** A manifest with controls has schema version 3, which older agents refuse.
> - **Unchanged.** The actions list; plans without controls, byte for byte, and their hashes; the
>   proxy; no new sudo rule.
> - **New handler kinds.** A handler that does something on the server the agent can't do today
>   changes this approval: it needs its own amendment, confirmed by the founder, before a plan can
>   name it.

## Amendment B: RCON protocols, Arma Reforger natively, and player moderation (needs the founder)

Proposed wording. The founder confirms or changes it; the lead records it in T9102. Nothing that
depends on it merges before that.

> ## Amendment (#383 and #391): RCON protocols, Arma Reforger's RCON on bare metal, and player moderation
>
> **Context.** The agent spoke only Source RCON over TCP, in Docker. Arma Reforger's RCON runs over
> UDP, and the native agent had no RCON. Owners need to remove disruptive players without free-form
> console commands.
>
> **Decision (the founder, <date>).**
> - **Protocols by name.** `rcon.protocol` is `source` (TCP, the default) or `bercon` (UDP), and
>   `rcon.dialect` names the game's command set (`arma-reforger`). The agent picks its adapter only
>   from these; an incompatible combination fails closed. In Docker both protocols use the private
>   `game-rcon` network.
> - **Arma Reforger on bare metal.** With `dialect: arma-reforger` and the `armarserver` script, the
>   plan may name `rcon` with `runtime: "linuxgsm"`; the console stays `linuxgsm`. OpsCrew generates
>   the password. The deploy passes it to the agent on standard input. The data helper writes four
>   fields of the game's config as the game user: the loopback address, the approved port, the
>   password, and the permission (`monitor` when only the roster is granted, `admin` otherwise). The
>   agent never restarts the game for it. With RCON removed from the plan, the helper blanks the
>   password, which keeps RCON off.
> - **Moderation controls.** These handlers may be granted, each through its own control: reading
>   the roster, kicking, banning for a duration within the plan's limits, banning permanently,
>   reading the ban list, unbanning. Before a kick or a ban the agent reads the roster and needs
>   exactly one player with the given id and name; before an unban it needs the id on the ban list.
>   The console line holds only fixed words, integers and checked ids, never a name or free text.
> - **Audit.** Player ids as integers; names and identity ids by length.
>
> **What this widens (D7's disclosure).**
> - **A leaked token** can kick and ban within the granted controls and limits, and read players'
>   names and ids when the roster or the ban list is granted.
> - **Players' names and game ids** leave the server in replies to the dashboard. The agent keeps
>   none of them.
> - **Natively,** the RCON password is in the game's config and in the deploy user's
>   `game-agent.env`. Whoever holds it on the server reaches RCON at its permission, beyond the
>   grants: with `admin`, any kick, ban, restart or shutdown. Any local process can reach the
>   loopback port.
> - **In Docker,** UDP adds no reach: the agent already reached every port of the game's container
>   on that network.
> - The plan, the design summary and the guide say this plainly.

## The constitution change (proposed; MINOR; needs the founder)

Two edits to Principle I's game-server bullet, with Amendments A and B:

- **The actions list:** after "`world-backup`)" add "and individually granted typed controls, each
  a stable id at an approved version with typed, bounded parameters, run by a handler built into
  the agent: the actions above, or, through the game's RCON, reading the roster and the ban list,
  kicking, banning for a bounded time or permanently, and unbanning".
- **The bounds sentence:** after "and update limits" add "and each granted control with its
  version, handler and parameter limits, and the game's RCON protocol, port and the permission
  OpsCrew sets".

## Shared files

- **`packages/plan-schema`:** T9103 and T9104 only, each in its own pull request, both the lead's.
- **`docs/adr/0043-…`, the constitution, `AGENTS.md`'s `packages/server-agent` line:** the lead
  (T9101, T9102).
- **No task edits** `packages/contracts`, `packages/providers/registry`, a `package.json`'s
  dependencies or the lockfile.

## Order

1. **Wave 1, the approvals and the schema.**
   - T9101 (the lead) records Amendment A. It needs no founder.
   - T9102 (the lead) records Amendment B and the constitution change once the founder confirms.
   - T9103 (the lead, shared) merges after T9101, in its own pull request.
   - T9104 (the lead, shared) merges after T9102 and T9103, in its own pull request.
2. **Wave 2, the adapters and the control core,** in `packages/server-agent`: T9105 to T9108 in
   parallel, then T9109. T9107 merges only after T9110's transcripts.
3. **T9110, the transcripts:** the founder's live capture, made synthetic by the lead, beside
   wave 2.
4. **Wave 3, the agents:** T9111 (Docker and the manifest), then T9112 (native) once the manifest
   builder is in; T9113 (design) beside them.
5. **Wave 4:** T9114 (SecOps), T9115 (the guide and the audit script), T9116 (the containers).
6. **No release** between the merge of T9103 or T9104 and the merge of the feature's pull request.

### If the founder's confirmation comes after the 0.2.18 cut

Pending the lead's answer (spec open question 5): ship Amendment A's part alone. That is T9101,
T9103, T9105, T9108, T9109, and the parts of T9111 to T9115 that need no bercon, dialect or
moderation handler. The lead then splits those tasks' Accept lines by part. The rest waits for the
next release.

## Not settled here

- **Reforger's wire format and answers.** Whether its own RCON uses BattlEye's framing exactly, and
  whether `#players` answers in the acknowledgement or in server messages (research.md R4). T9110
  settles it; T9106 and T9107 follow the transcripts.
- **`identityId`'s exact pattern** and the `#players` and `#ban list` shapes: T9110.
- **Reforger's `whitelist` and `blacklist`:** if they list commands, a later change could set the
  whitelist to the granted commands (spec "Later").
- **The exact rights of `#restart` and `#shutdown` over RCON:** the disclosure assumes `admin` can
  run them.
- **The catalog's descriptor shape** belongs to templates#45. If it spells fields differently, the
  dashboard maps them; the plan's shape stays.
