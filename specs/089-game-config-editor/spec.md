# Specification: Approved game config reads and edits across runtimes (089)

**Issue:** #392 · **Catalog side:** [opscrew-hub/templates#46](https://github.com/opscrew-hub/templates/issues/46)
· **Roadmap:** "Game server follow-ups", step 1 · **Approval:** the ADR 0043 amendment and the
constitution change to 1.16.0 are confirmed (the founder, 2026-12-16; plan.md, "The ADR 0043
amendment") · **Target:** set by the lead

## Why

The game-server agent's `config-edit` changes only `key=value` files, by key name, and it never
reads. Many games keep their settings in nested JSON (Arma Reforger), INI sections (ARK) or Java
properties (Minecraft). Today an owner of such a game moves files by hand to change the server's
name or its player limit. They also can't see the current value before they change it.

This feature extends `config-edit` to four formats behind one versioned adapter interface. It adds
bounded reads of approved fields and typed patches against a known revision. The approved plan
keeps every grant, as ADR 0043 requires.

## Scope

**In:**
- One format-adapter interface, versioned, with four adapters: `json`, `ini`, `properties`,
  `keyvalue`.
- Field grants in the plan. Each grant is a JSON Pointer to one scalar value, with a type, its
  limits, and whether it is read-only or read-write.
- Bounded reads of granted fields, typed patches against a revision, a one-step rollback.
- Atomic, validated writes with one protected recovery copy per file.
- Both runtimes: native LinuxGSM (the data helper as the game user) and Docker (the agent as the
  deploy user).
- Capability announcement, so callers never send typed requests to older agents.
- SecOps rules, the approval note, the design summary, the guide, and the ADR 0043 amendment with
  the constitution change (the founder, 2026-12-16).

**Out:**
- The hosted dashboard's editor screens. This repository defines the protocol and the grants only.
- The catalog's metadata (templates#46). It proposes fields; this feature consumes its shape through
  the plan and never trusts it for writes.
- **Shapes not covered in v1:**
  - arrays and array elements (Arma Reforger's `mods`, `admins`);
  - whole objects;
  - aggregate values that pack many settings into one string (Palworld's `OptionSettings`);
  - adding keys, except one missing granted leaf.
- **Formats not covered in v1:** YAML, TOML, XML, JSONC, JSON5, Lua, Source `server.cfg`, and
  shell-sourced files.
- Secrets. They stay in a hash-approved plan (ADR 0043 D5).
- Restarting the game after an edit. The reply says when a restart is needed; the owner runs the
  `restart` action.
- `opscrew status` listing typed edits. The audit log on the server records them.

## User Scenarios & Testing

### User Story 1 - Change an Arma Reforger setting without moving files (Priority: P1)

An owner runs Arma Reforger on native LinuxGSM. The plan grants `/game/name`, `/game/maxPlayers`
and `/game/gameProperties/disableThirdPerson` in `armarserver_config.json`. The owner reads the
three values, changes two, and saves.

**Acceptance:**
1. **Given** the granted file, **when** the caller reads it, **then** the reply holds those three
   fields' values and a revision, and nothing else from the file: no `rcon.password`, no
   `game.passwordAdmin`, no ports, no comments.
2. **Given** the revision from that read, **when** the caller sets `/game/maxPlayers` to 48 and
   `/game/gameProperties/disableThirdPerson` to `true`, **then** only those two values' bytes
   change. Every other byte, including `"admins" : []` and the indentation, stays.
3. **Given** the game is running, **then** the reply says a restart is needed. The game is not
   restarted.

### User Story 2 - Stale saves are refused (Priority: P1)

Two people edit the same file. Both read revision A. The first saves; the file is now at revision B.

**Acceptance:**
1. **When** the second saves against A, **then** the agent refuses with `stale-revision` and writes
   nothing.
2. **When** the second reads again and saves against B, **then** the save succeeds.
3. **Given** two saves against A arrive at the same moment, **then** exactly one writes. The other
   is refused, as `busy` or as `stale-revision`.

### User Story 3 - The same editor for INI, properties and key=value (Priority: P1)

An ARK owner edits `MaxPlayers` in `[ServerSettings]` of an INI file. A Minecraft owner edits `motd`
in `server.properties`. A third game uses a plain `key=value` file.

**Acceptance:**
1. Each read returns only the granted fields, typed.
2. Each patch keeps comments, blank lines, key order, spacing, line endings and unknown keys.
3. A properties value with non-ASCII text is written as `\uXXXX` escapes and reads back equal.

### User Story 4 - A failed write leaves the file as it was; one patch can be undone (Priority: P1)

**Acceptance:**
1. **Given** a write fails (the disk is full, the temp file can't be created, or the owner differs),
   **when** a patch runs, **then** the file is byte for byte unchanged, no temp file remains, and
   the reply is an error that says what to do.
2. **Given** a patch succeeded and nothing changed the file since, **when** the owner asks for a
   rollback naming the current revision, **then** the previous bytes come back, the recovery copy
   is removed, and the reply lists the granted fields that changed. A second rollback is refused
   with `no-recovery`.
3. **Given** the game wrote the file right after the agent's rename, **then** the reply says
   `changed-after-write`, the file is left as the game wrote it, and a rollback is refused.

### User Story 5 - Unsafe files, fields and values are refused (Priority: P1)

**Acceptance:**
1. **In the plan:** the plan schema and SecOps refuse each of these:
   - a secret-shaped field (`/game/passwordAdmin`);
   - a read-write grant on a port field (`/bindPort`);
   - a field in LinuxGSM's own config folders.
2. **Wrong content:** a file whose content doesn't fit its declared format (JSON with comments, an
   INI line that is neither a section, a comment nor `key=value`) is refused at read and at patch,
   with the line number and no content.
3. **Paths:** a path that escapes the data root, or passes through a link, is refused.
4. **Secrets in a granted value:**
   - a value holding `AdminPassword="…"` reads as `sensitive`, with no value, and can't be written;
   - a patch whose new value holds a secret-shaped assignment is refused.

### User Story 6 - Existing plans and agents keep working (Priority: P1)

**Acceptance:**
1. **A plan without typed entries** renders the same output as before, byte for byte: the bounds
   manifest, both agent scripts, Compose, the host steps and every hash.
2. **The legacy request** (`path` and `updates`) writes the same bytes as before, on both runtimes.
3. **An older agent** given a typed request refuses it without writing.

### User Story 7 - Files the game rewrites (Priority: P2)

Some games write their settings file back while running or at shutdown. The plan marks such a file
`requireStopped`.

**Acceptance:**
1. **While the game runs,** a patch to that file is refused with `game-running`. A read still works.
2. **While it is stopped,** the patch is written.

### Edge Cases

- **A granted field is missing.**
  - It reads as `missing`.
  - A patch may add it when its parent exists:
    - a JSON object;
    - an INI section, where the key goes at the end of the section's last block;
    - the file itself for flat formats, where the key goes at the end.
  - A missing JSON parent or INI section is refused.
- **The file is missing.** A read is refused with `missing-file`, and so is a patch.
- **A value doesn't match its type** (an integer field that holds `"abc"`): it reads as `invalid`,
  with no value. A patch may overwrite it.
- **Duplicates.**
  - A key repeated in any object along the pointer is `ambiguous`.
  - So is a granted INI key repeated in its section, or found again with other letter case.
  - Other fields in the file still work.
  - INI section names match without regard to case.
- **A path through an array** (`/game/mods/0/name`) reads as `invalid` and can't be patched. The plan can't
  tell it from an object whose members are named `0` and `1` (Soulmask), so it accepts the name (#565).
- **Numbers past 2^53** elsewhere in a JSON file stay exactly as written. A granted integer outside
  the safe range reads as `invalid`.
- **The file's form:**
  - a UTF-8 BOM is kept;
  - CRLF is kept;
  - a missing final newline stays missing;
  - not UTF-8, a NUL, a lone CR or more than 1 MiB is refused;
  - a link, a named pipe, or a file with more than one hard link is refused.
- **The patch's content:**
  - a patch that changes nothing writes nothing and returns the same revision;
  - a patch naming an ungranted or read-only field is refused as a whole;
  - more than 50 fields in one patch is refused.
- **The agent restarts** between a read and a patch: the patch is refused as stale (revisions are
  keyed per agent start), and the caller reads again.
- **The game writes the file:**
  - during the patch: `changed-during-write`, and nothing is written;
  - right after the rename: `changed-after-write`, and the file is left as it is.
- **Request shape.** Refused:
  - a legacy request on a typed entry;
  - a typed request on a legacy entry;
  - `op` together with `path` or `updates`;
  - `file` or `set` without `op`.
- **Overlapping grants.** Two fields where one is a prefix of the other (`/game` and `/game/name`)
  are refused in the plan.
- **Hidden values.** A granted value the redactor would change reads as `redacted`, with no value.
- **Removing typed grants** or the agent leaves the recovery folder where it is. It goes with the
  app's data (research.md R7).

## Requirements

### Grants in the plan (shared: `packages/plan-schema`)

- **FR-8901:** A `writableConfigs` entry is either legacy (`path`, `allowedKeys`) or typed (`path`,
  `format`, `fields`, optional `requireStopped`), never both. A legacy entry parses and renders
  exactly as today.
- **FR-8902:** `format` is `json`, `ini`, `properties` or `keyvalue`. The path's extension must fit
  it:
  - `json`: `.json`;
  - `properties`: `.properties`;
  - `ini`: `.ini`, `.cfg` or `.conf`;
  - `keyvalue`: `.properties`, `.ini`, `.cfg`, `.conf` or `.txt`.
- **FR-8903:** Each field has a `pointer` (an RFC 6901 JSON Pointer to one scalar value), a `type`
  with its limits, and `access` (`read` or `read-write`, default `read-write`).
  - **Types:**
    - `string` needs `maxLength` (1 to 256, counted in UTF-8 bytes) and may list `enum` (at most 32
      values of at most 64 characters);
    - `integer` needs `min` and `max` (safe integers);
    - `number` needs finite `min` and `max`;
    - `boolean` may give `text`, the two spellings in text formats (default `["true", "false"]`).
  - **Stored values outside the limits** (too long, out of range, not in `enum`) read as `invalid`,
    with no value, and can still be overwritten.
- **FR-8904:** Pointer shape by format:
  - **`json`:** object member names, 1 to 8 tokens;
  - **`ini`:** `/<key>` for a key before any section, `/<section>/<key>` otherwise;
  - **`properties` and `keyvalue`:** exactly `/<key>`;
  - **every pointer:** at most 256 characters of printable ASCII, with no `"` or `\`;
  - **INI keys** may not start with `+`, `-`, `.` or `!`;
  - **refused:** duplicate pointers, and two pointers where one is a prefix of the other.
- **FR-8905:** A token with a secret-shaped name (`isSecretGameConfigKey`) is refused in any
  position, read or write.
  - This also refuses some harmless names. ARK's `SessionName` is the server's display name, but
    its `SESSION` token marks it secret-shaped.
  - The catalog audit records such cases. The rule doesn't change for them.
- **FR-8906:** A `read-write` field is refused when its own key (the pointer's last segment, never
  a section or parent name) has one of these name parts, split at punctuation and camelCase, or a
  lowercase part ending in `port`, `host`, `address`, `url`, `path`, `dir`, `command`, `cmd`, `file`,
  `exe`, `dll`, `args`, `filename` or `script`, each in the singular or the plural (so `serverport` is caught,
  `hostname` is not). Such a field may still be granted `read`. ARK's
  `/Script/ShooterGame.ShooterGameMode` section holds editable keys (lead, 2026-12-16).

  | Group | Name parts |
  |---|---|
  | Network endpoints | `PORT`, `IP`, `ADDRESS`, `BIND`, `HOST`, `URL`, `URI`, `ENDPOINT`, `RCON`, `QUERY` |
  | Code | `EXEC`, `CMD`, `COMMAND`, `SCRIPT`, `EXE`, `EXECUTABLE`, `DLL`, `LIBRARY`, `ARG`, `ARGS`, `ARGV`, and `OPTIONS` or `OPTS` right after `LAUNCH`, `JAVA`, `JVM` or `STARTUP` |
  | Locations | `PATH`, `DIR`, `DIRECTORY`, `FOLDER`, `FILE`, `FILENAME`, `FS` |
  | Other services | `PROXY`, `DATABASE`, `CONNECTIONSTRING` |
  | Content loaded | `MOD`, `MODS`, `PLUGIN`, `PLUGINS`, `WORKSHOP`, `ADDON`, `MODULE` |
  | Who the admins and moderators are | `ADMIN` or `MODERATOR` as the last word, before a word for a list (`admin_ids`), or as a collection; not in the middle of a sentence (`only_admins_can_pause`) |

  Ordinary words that only end alike stay editable (`support`, `ghosts`, `profile`, `transcript`); the code holds
  their list.

  This name check backs up the owner's review of the plan. It is not the security boundary: a
  location field such as `level-name` passes it. Ports and addresses stay plan-bound (firewall,
  feature 067).
- **FR-8907:** A typed entry's path may not pass through folders named `lgsm` or `config-lgsm`
  (LinuxGSM's own configs, which bash sources), nor name files named `secrets-*`.
  - Legacy entries already have these refusals from a core change that lands on `main` before this
    feature. That change also checks legacy values in both agents: a string of at most 1024
    characters, with no control characters and none of `` $ ` \ ; | & < > " ' ``.
  - This feature keeps all of them.
- **FR-8908:** At most 8 typed files per plan and 50 fields per file.
  - The JSON of all `writableConfigs` stays under 40 KiB, so the bounds manifest stays under about
    48 KiB, below the 64 KiB limits on the server.
  - The largest read reply (50 fields) is about 31 KiB. At the extreme of values made only of `"`
    or `\`, it is about 43 KiB, still under 48 KiB (research.md R9). The generated JSON schemas carry the new shapes, so
  the catalog can validate its metadata against them.
- **FR-8909:** `game-config-recovery` joins `RESERVED_GAME_DATA_DIRS`.

### The adapters (`packages/server-agent`)

- **FR-8910:** One interface, `GameConfigAdapter`, with `id`, `version`, `parse`, `read` and
  `patch`. `parse` returns a located document, or a refusal with a code and a line number. It never
  echoes content.
- **FR-8911:** `patch` changes only the bytes of the changed values, plus the added member or line
  for a missing leaf. It then parses its own output and checks two things: every granted field
  reads back as set, and every other value is unchanged. Otherwise it refuses.
- **FR-8912:** The adapters are bundled into one generated script fragment for Node 18 and later,
  with no runtime download. A test fails when the committed fragment is stale.
- **FR-8913:** The format rules are those in research.md R3: strict JSON, INI and properties as
  described there, and plain key=value. Every adapter refuses mixed content, scripts, and anything
  it can't place exactly.

### The agent, both runtimes (`packages/iac-templates`, `packages/connectors/ssh-host`)

- **FR-8920:** **Typed mode only with typed entries.**
  - The agent scripts carry the fragment and the typed routes only when the bounds have a typed
    entry, and the manifest then says `schemaVersion: 2`.
  - Without a typed entry, the scripts and the manifest (version 1) render byte for byte as today.
  - A typed-mode script loads only version 2 bounds, and a legacy-mode script only version 1.
  - In Docker the script and the bounds can land at different moments. On a mismatch the agent
    stays down and reports a plain error: apply the newest plan.
- **FR-8921:** **The request.** A typed request is
  `{ action: "config-edit", op: "read" | "patch" | "rollback", file, revision?, set? }`.
  - It names its file in `file`, never `path`, so older agents find no grant and refuse.
  - The shapes are strict: `op` with `path` or `updates` is refused, and so is `file` or `set`
    without `op`.
- **FR-8922:** **Reads.** `read` returns these, for each granted field:
  - `pointer`, `type` and `access`;
  - `state`: `set`, `missing`, `invalid`, `ambiguous`, `sensitive` or `redacted`;
  - `value`, only when the state is `set`.

  It also returns `format`, `adapter` (`<id>@<version>`), `revision`, `requireStopped` and whether
  the game is running.
  - A string holding a secret-shaped `name=` or `name:` assignment, or a known secret, is
    `sensitive`.
  - A string the redactor would change is `redacted`.
  - A missing file is refused with `missing-file`.
- **FR-8923:** **Patches.** `patch` needs `revision` and `set` (pointer to value, 1 to 50 entries).
  It refuses each of these:
  - an ungranted pointer, or a `read` field;
  - a `sensitive` field;
  - a wrong type, a value out of its limits, or a string with a control character or a line break;
  - a new value that would read as `sensitive`;
  - a stale revision;
  - a missing file;
  - a `requireStopped` file while the game runs.
- **FR-8924:** **Revisions** are `r1.` + HMAC-SHA-256 of the file's bytes, with a key the agent
  makes at each start and keeps in memory. The native agent passes the key to the data helper on
  standard input.
- **FR-8925:** **One change at a time.** Patches and rollbacks are changing actions, and a second
  one at the same moment is refused at once with `busy`.
  - **Natively,** this is the agent's existing `mutating` flag, which also refuses a change during
    `game-update` or `world-backup`.
  - **In Docker,** the typed code keeps one flag of the same kind. It also refuses a patch or a
    rollback while `updateInFlight` is set.
  - A typed `read` is not a changing action.
- **FR-8926:** **Writes** follow research.md R6:
  - the temp file goes in the same folder, opened with `O_EXCL | O_NOFOLLOW`;
  - owner and group are checked, and the mode is kept;
  - then `fsync`, the change check, `rename`, the folder `fsync` and the read-back;
  - after each open, `/proc/self/fd/<fd>` must resolve inside the expected root.

  A failure before the rename leaves the file unchanged and removes the temp file. A read-back
  mismatch is `changed-after-write`, and the file is left as it is.
- **FR-8927:** **The recovery copy.** Before each typed patch, the agent keeps the file's previous
  bytes as its single recovery copy, in a folder no grant can name. In Docker the game can't reach
  that folder.
  - The new copy is written under a temporary name.
  - It replaces the old copy only after the file's own rename succeeds.
  - On any refusal or failure, the old copy and its record stay as they were.
- **FR-8928:** **Rollback.** `rollback` restores the copy only while the file is still exactly what
  the agent wrote. It writes no new copy and then removes the copy. Otherwise it is refused with
  `no-recovery`.
- **FR-8929:** **The reply** to a patch or a rollback gives the new revision, the changed pointers
  and `restartRequired`. `restartRequired` is true when the game is running and something changed.
  The agent never restarts the game for an edit.
- **FR-8930:** **The audit.** Every typed operation, accepted or refused, appends one audit entry.
  - It holds the op, the file, the pointers, the adapter, the outcome and its code, and
    `restartRequired`.
  - It never holds a value.
- **FR-8931:** **The hello.** A typed-mode agent's hello carries `config: { protocol: 1, formats: {
  json: 1, ini: 1, properties: 1, keyvalue: 1 } }`.
- **FR-8932:** **Legacy requests.** The legacy request (`path`, `updates`) works only on legacy
  entries and keeps today's code and bytes.
- **FR-8933:** **Docker.**
  - Typed grants add one mount, `./game-config-recovery/<dataDir>`, read-write in
    `opscrew-game-agent` only.
  - The deploy and the restore drill create it as the deploy user with `mkdir -m 0700`.
  - Without typed grants, Compose and the deploy steps are unchanged.
- **FR-8934:** **Native.**
  - The data helper does all reads and writes as `gamesrv-<app>` and checks every request again
    against the root-owned bounds.
  - The recovery folder is `/srv/gamesrv/<app>/.opscrew-config-recovery`.
  - The running state comes from an unprivileged `systemctl is-active`. No sudo rule is added.

### Approval, SecOps, guide

- **FR-8940:** The approval note (`gameAgentApprovalNote`) and a separate line of the design
  summary (`packages/agents/src/design/run.ts`) list every typed file with its read-write fields.
  `gameServerBoundsDisclosure` stays unchanged, so the manifest doesn't grow.
- **FR-8941:** SecOps blocks a plan whose typed grants break FR-8901 to FR-8909. Each block says
  which field to drop or make `read`.
- **FR-8942:** Design keeps a declared app's typed `game.agent.writableConfigs` unchanged when it
  copies them into the plan (`declaredGameAgent`, native runtime only). Docker typed entries come
  only from `opscrew/plan.yaml`.
- **FR-8943:** `docs/guide/game-server-agent.md` documents:
  - the grants and the protocol;
  - the refusal codes;
  - recovery and rollback, and where the recovery folder stays;
  - that a value reading as `sensitive` can only be changed by hand or with a new plan;
  - the disclosure.

### The approval and the order

- **FR-8950:** **The approval comes first.**
  - The founder confirmed the ADR 0043 amendment and the constitution change in plan.md (the
    founder, 2026-12-16).
  - No code of this feature merges to `main` before the lead records them in the repository
    (T8901). T8902 waits for this too.
  - No release is cut between the merge of T8902 and the merge of the feature's pull request.

## Success Criteria

- **SC-8901:** A plan without typed entries renders the same output as before, byte for byte, for
  every existing fixture: the bounds manifest, both agent scripts, Compose, the deploy steps, the
  host steps, and the plan and host-step hashes. Legacy requests write the same bytes.
- **SC-8902:** On the Arma Reforger fixture, a two-field patch changes exactly the bytes of those two
  values. A read returns no secret field and no port value.
- **SC-8903:** For each adapter, a read-and-patch round trip on its fixtures changes only the
  patched values (bytes compared outside them). Each unsupported and mixed fixture is refused with
  its code.
- **SC-8904:** Two concurrent patches against one revision: exactly one writes, on both runtimes.
- **SC-8905:** Each injected write failure leaves the file byte-identical and no temp file:
  - creating the temp file;
  - writing it;
  - fsync;
  - rename;
  - an owner mismatch;
  - the game's change during the write.
- **SC-8906:** An older agent's script (a committed copy from before this feature) given each typed
  request writes nothing.
- **SC-8907:** No reply, audit entry or log line from any test holds a fixture secret (checked with
  `fakeSecret` values in every fixture's secret fields, including one inside an aggregate value).
- **SC-8908:** Size limits hold at their largest:
  - the rendered manifest, at the largest grants the schema allows, stays under 48 KiB;
  - the largest read reply (50 fields at the longest pointers and values) is about 31 KiB;
  - with every value made only of `"` or `\`, the read reply stays under 48 KiB.

## Security & Trust Boundaries

- **The plan grants; nothing else does.** Catalog metadata, the dashboard and the request only
  propose. The agent reads grants only from the root-owned bounds manifest the hash-approved plan
  installed. The approval note and a line of the design summary list every read-write field.
- **The name checks** (FR-8905, FR-8906) back up the owner's review. The boundary is the plan's
  explicit list of files and fields, with their types and limits.
- **A leaked agent token**
  - **can now:** read the granted fields, read-only ones included; set read-write fields within
    their limits; and undo the agent's last write to a file;
  - **compared with today:** today it can set allowlisted keys to any single-line value. Typed
    fields narrow what it can write.
- **A tampered agent:**
  - **Docker:** its reach is unchanged, since it could already write the data folder. The recovery
    folder holds copies of config files and is out of the game's reach.
  - **Native:** the agent can only send requests, and the helper checks each one against the
    root-owned bounds. Racing two helpers costs at most one write inside the granted fields.
- **Root, the deploy user with Docker access, and a deploy runner in the `docker` group** can still
  exceed every bound (ADR 0043 D7). The plan, the design summary and the guide keep saying so.
- **What leaves the server:** only the granted fields' checked values. The file, its comments, other
  fields, sensitive values and the recovery copy never leave it.

## Extension: every catalog game (#565, 0.2.18)

The founder decided on 2026-12-24 that the editor covers every game in the catalog before 0.2.18, as
[#565](https://github.com/opscrew-hub/opscrew/issues/565) records. This section replaces the parts of
"Out" and "Formats not covered in v1" it names. Design: plan.md D9 to D15.

**In:**
- the formats the issue's survey of all 148 LinuxGSM games names: `cvars` (Source and Quake style
  `name value`, 73 games), `xml` (4), `armacfg` (2), `yaml` (2), `sii` (2), `toml` and `lua` (1
  each), and `keyvalue` with `//` comments (3);
- one member of a packed value (Palworld's `OptionSettings=(…)`);
- one exact file in the game user's home outside `serverfiles` (Project Zomboid, Don't Starve
  Together, SCP: Secret Laboratory, both truck simulators), native only;
- a declared grant for every native game, whatever its previous plan's console was.

**Still out:** arrays and list files (Valheim's `adminlist.txt`), whole objects, secrets, files a
shell or LinuxGSM reads, files a Docker game keeps outside its data folder, scripts (Running with
Rifles' `.as`), binary saves (Satisfactory), and settings LinuxGSM passes as start parameters (the
player limit of 66 games): the start parameter wins over the file, so the catalog leaves those
fields out.

- **FR-8960:** `format` also takes these, and `text` for booleans works in all but `toml` and `lua`,
  which have their own true and false:

  | `format` | Extensions |
  |---|---|
  | `cvars` | `.cfg`, `.con` |
  | `xml` | `.xml`, `.conf` |
  | `yaml` | `.yml`, `.yaml`, `.txt` |
  | `armacfg` | `.cfg` |
  | `sii` | `.sii`, `.cfg` (Project CARS) |
  | `toml` | `.toml` |
  | `lua` | `.lua`, `.cfg` (Necesse) |
  | `json`, beside `.json` | `.eco` (Eco), `.config` (Starbound) |

  `keyvalue` also takes `//` comments (Squad, Survive the Nights).
- **FR-8961 (`yaml`):** the pointer names 1 to 8 mapping keys. The adapter reads block mappings and
  single-line scalars, and keeps every other value as it is, ungrantable. It refuses the file for a
  tab in indentation, an anchor, an alias, a tag, a merge key, a directive, a second document, or
  children at uneven indentation.
- **FR-8962 (`xml`):** a pointer goes from the root element to an attribute (`@name`) or to an
  element's text. `element[@attr=value]` picks one element among siblings:
  `/ServerSettings/property[@name=ServerMaxPlayerCount]/@value`. Two elements that match are
  `ambiguous`. The adapter refuses a DOCTYPE, an entity it doesn't know, a processing instruction
  other than the XML declaration, an encoding other than UTF-8, and tags that don't match.
- **FR-8963 (`cvars`):** a pointer is exactly `/<setting>`. The file is data: one setting per line,
  as `name value` or `name "value"`, with an optional `set`, `seta`, `sets` or `setu` before it, blank
  lines, and comments that start with `//` or `#`. A bare value may hold spaces and runs to the end
  of its line. Names match without regard to case. A setting found twice, or anywhere else on a line
  with `;`, is `ambiguous`. A name that is a console command (`exec`, `alias`, `bind`, `map`, `say`,
  `kick` and the others in the code's list) is refused in the plan. A new value may not hold `"`, `;`,
  `//`, `\`, `%`, `$`, a line break or a control character, nor start with `#`.
- **FR-8969 (`armacfg`, `sii`, `lua`, `toml`):** files of assignments in nested blocks. A pointer is
  1 to 8 names, each block's name and then the setting's.
  - **`armacfg`** (Arma 3, DayZ): `name = value;`, `class Name { … };`, `//` and `/* */` comments.
  - **`sii`** (both truck simulators): `name: value` lines inside `class : id { … }` inside
    `SiiNunit { … }`; the pointer is `/<class>/<name>`. Project CARS' `name : value` lines have no
    block, so their pointer is `/<name>`. A file with `@include` still works; the line is kept.
  - **`lua`** (Just Cause 2, Necesse): `Name = { key = value, … }` tables whose values are literals,
    with `--` and `//` comments. Any other statement refuses the file.
  - **`toml`** (Velocity): `[table]` headers and `key = value` lines, with `#` comments.
  - In all four, a value may be a string, a number or a boolean that ends on its line. Arrays, inline
    tables and multi-line strings are kept and can't be granted. A repeated name in one block is
    `ambiguous`.
- **FR-8964 (packed values):** in `ini`, a third token names one member of a value written as
  `(Name=Value,…)`: `/~1Script~1Pal.PalGameWorldSettings/OptionSettings/ServerName`. Members hold
  strings in double quotes, bare words and numbers; a nested `(…)` is kept and can't be granted. A
  member's name passes the same checks as a key, so `AdminPassword` can't be granted. The other
  members' bytes stay, the secret ones included, and none is ever returned.
- **FR-8965 (the game user's home):** a typed native entry may set `root: home` (default `data`). Its
  `path` is then one exact file relative to `/srv/gamesrv/<app>`; its folders may hold single spaces
  (`.local/share/Euro Truck Simulator 2/server_config.sii`). Refused: a path into
  `serverfiles`, `lgsm`, `config-lgsm`, `log`, `backups` or OpsCrew's own folders; any dotted folder
  or file, except below `.config`, `.local/share` and `.klei`; and everything `data` paths refuse. The checks
  on links, owners, sizes, writes and recovery are the same. Legacy entries and Docker have no
  `root`.
- **FR-8966 (names):** the word Session alone no longer makes these exact names secret-shaped:
  `SessionName`, `SessionSettings`, `GameSession` (ARK's server name and player limit). `SessionId`,
  `SessionKey` and every other name stay refused. An INI section whose name ends in `GameSession` after
  the game's own name passes too (`/Script/Mordhau.MordhauGameSession`), since Unreal games name theirs
  so, and so does one that ends in `SaveSession`; the keys in them are checked as everywhere. Ordinary
  words that end in PASS don't count as `PASS` when they are a whole name part: `BYPASS` (Unturned's
  `Bypass_Buildable_Placement`), `COMPASS`, `TRESPASS`, `OVERPASS`, `SURPASS` and a few like them (the
  code holds the list). `gamepass`, `lobbypass` and `Bypass_Password` stay refused, and the parameters of
  dashboard controls keep the old rule.
- **FR-8967 (declarations):** `game.writableConfigs` works for every native game. A plan that comes
  from Docker with `console: rcon` or `attach` becomes a native agent with `console: linuxgsm`; RCON
  stays only where native allows it (controls with a dialect).
- **FR-8968:** the approval note, the design summary, SecOps, the bounds manifest and both agents
  show and check all of the above, and name a `root: home` file with its full path.
- **FR-8970:** a read of a `cvars` file with an `exec` line says `runsOtherFiles: true`, because a file
  run later can override a setting.
- **SC-8909:** for each new format, and for packed values, a round trip on real files' shapes changes
  only the patched values. For `yaml`, a randomized test compares every reading with the `yaml`
  library's.
- **SC-8910:** no reply, audit entry or log line holds a secret member of a packed value.
- **SC-8911:** `root: home` reaches only the granted file: a link, a swapped folder and every refused
  path fail on both the plan's side and the server's.

## Extension: games nobody described (#565)

The founder asked on 2026-12-24 that the editor works for any game, also one without a catalog
description. A description adds labels, limits and help; it is never needed.

- **FR-8979 (`opscrew game settings`, no file named)** lists the files that could hold settings: those with an
  extension the formats know, in the game's data and, natively, its user's home, without following links and
  without the paths the plan refuses. It gives `root`, path and size, at most 500 files, eight folders deep,
  and says when it stopped early.
- **FR-8980 (`opscrew game settings <file>`):** reads one settings file of the app's game from the server,
  once, with the login the command already uses. It finds the format and lists every setting in the file.
  It changes nothing on the server, and the agent gets no new action. `--root home` and `--format` are
  as in a typed entry; `--json` gives the list to programs, and an MCP tool gives the same.
- **FR-8981 (the format)** is found from the extension and by reading the content with the adapters.
  When none reads the whole file, the command says why, with the line. When several do and list different
  settings, it names them and asks for `--format`.
- **FR-8982 (the list)** has, for each setting: its pointer, its type (`string`, `integer`, `number`,
  `boolean`, and a boolean written as text), and `access`: `read-write` or `read`, the most a grant may
  give. The plan's own checks decide this (FR-8904 to FR-8907, FR-8963, FR-8966), so what the list
  offers, the plan accepts.
  - Hidden settings are left out and counted: a name shaped like a secret, or a value that FR-8922 would call `sensitive` or that looks
    like a random token.
  - Lists, blocks and values the format can't place are counted, not listed.
  - A name without a value is only counted, because a stray word, a password too, looks the same. In the
    terminal, `--show-empty` lists such names when the format is certain (something in the file is in a
    block, or `--format` was given); names shaped like a secret stay hidden. The MCP tool gives only the
    number (review of #578). A name followed only by `=` signs counts as one without a value; so does
    `name=` in a file where nothing has a value, since a padded password looks like that.
  - No value is shown, logged or kept, whatever its name. The file is held in memory only.
- **FR-8983 (the grant):** `--allow <pointer>` (repeatable) or `--allow-all` writes the chosen settings by
  name into the app's `game.writableConfigs`, with their types. `--allow-all` takes every listed one,
  ports and paths as `read`, and names without a value only together with `--show-empty`. There is no grant for a whole file: the next plan lists each setting,
  and the user approves it by its hash as before. A setting that a game's update adds needs a new grant.
  `--require-stopped` marks the file so that the agent changes it only while the game is stopped, and
  `--no-require-stopped` takes that away; without either, the mark stays. `--as-text <pointer>`
  (repeatable) grants a setting as text whatever its value looks like, in the formats whose values are
  all text; in the others it is refused for a number or a switch (#603).
- **FR-8984 (limits without a description):** a string up to 256 bytes, a whole number and a number
  within what JavaScript keeps exactly. Whoever has better limits writes them into the entry.
- **FR-8985 (large files):** a typed file may grant 200 settings (was 50). `read` takes an optional
  `pointers` list of at most 50 and answers for those, with the same revision for an unchanged file.
  Without the list, a file with more than 50 answers `too-many-fields` and says to name them. The hello
  announces this. A plan with at most 50 per file keeps its bytes.
- **FR-8986 (`--json`)** has a `version` of its shape. A boolean written as text comes with its two spellings
  (`text`), as in a typed entry. Hidden settings and those the format can't place are counted apart. A
  refusal is JSON too, with a stable code, the message and, for several formats, their names: no such file,
  no format reads it, several formats, no login, not a game server.
- **FR-8987 (a missing INI section):** a patch may set a granted setting whose section isn't in the file. The
  section goes at the end, after one blank line when the file isn't empty, with the settings of that patch.
  A read says `missing`. This replaces the refusal for INI sections above; JSON parents stay refused.
- **FR-8988 (a missing file):** a read of a granted file that isn't there gives each setting as `missing` and
  `fileMissing: true`, with a revision for "no file". A patch against that revision creates the file, with
  only the settings of the patch, in the format's plainest form and the owner and mode the game's own files
  have. The folder must exist, reached without links and owned by the game's user; else `missing-folder`. A
  file that appears meanwhile answers `stale-revision`. `json`, `xml`, `lua` and `sii`, which need a structure
  around a setting, are refused with `missing-file` as before. A rollback removes the created file, while it
  is still what the agent wrote.
- **FR-8989 (`unturned`, extension `.txt`):** `Name Value` lines, and blocks whose `{` stands alone on the line
  right after the name, as the game's own parser reads them. A pointer is 1 to 8 names. A name without a value reads as
  `missing`, and a patch adds the value on its line. Lists in `[ ]` are kept and can't be granted.
  - Names match in any letter case, and one repeated in any case is `ambiguous`.
  - `//` is a comment only at the start of a line or after a value in double quotes. `\n`, `\t` and `\\` are
    escapes in unquoted values too.
  - Refused with the line number: `Name {` on one line, a blank or comment line between a name and its brace, and
    a `\` that joins the next line.
- **FR-8990 (`miniyaml`, extension `.yaml`):** OpenRA's own format: `Name: Value` lines nested by tabs or by
  four spaces, with `#` comments anywhere on a line unless written `\#`; `\ ` guards a space at either end of a value. A
  pointer is 1 to 8 names. A name repeated in its block is `ambiguous`. A blank or comment line that cuts a block off
  from its next lines, as the game reads it, is refused with its number. When the top-level
  block a `read-write` setting stands directly in is missing, or the file is missing or empty, the agent adds
  that block with the setting, under the bounds of a missing INI section (ADR 0043, the founder, 2026-12-24).
  A missing deeper block in a file that exists is refused; a new file holds the blocks of its granted settings.
- The agent's hello announces all four, so older agents are never asked for them.
- **SC-8912:** for one real file's shape of each format, `--allow-all` gives a plan that passes its checks,
  and every granted setting reads and patches through both agents.
- **SC-8913:** no output, log line or file written by the command holds a value from the settings file.
