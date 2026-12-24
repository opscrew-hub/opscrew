# Implementation Plan: Approved game config reads and edits across runtimes (089)

**Issue:** #392 · **Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) ·
**Catalog side:** [opscrew-hub/templates#46](https://github.com/opscrew-hub/templates/issues/46)

## Summary

`config-edit` grows from a key=value line patch into a typed editor for four formats.

- **The plan** grants files and fields.
- **The agent on the server** parses the file, returns only granted fields with a revision, and
  applies typed patches against that revision.
- **Writes** are atomic and checked, and one patch per file can be undone.
- **The adapters** are written once and run in both runtimes: in the Docker agent's process, and in
  the native data helper as the game user.
- **Plans without typed entries** render byte for byte as today, agent scripts included. Legacy
  requests keep their code and their bytes.

Structured edits and reads widen ADR 0043's standing approval. The founder confirmed the amendment
and the constitution change below (the founder, 2026-12-16). The lead records both in the repository
(T8901) before any code of this feature merges, the shared schema included.

## Technical Context

- **Language:** TypeScript (strict ESM) for schemas and adapters. Generated plain JavaScript runs on
  the server.
- **Server runtimes:**
  - Docker runs Node 24 (`node:24-alpine`) as the deploy uid.
  - Native runs Debian's or Ubuntu's `nodejs`, 18.15 or newer. The agent runs as `deploy`; the data
    helper runs as `gamesrv-<app>` through `sudo`.
- **Bundling:** esbuild, already a dev dependency of `packages/server-agent`
  (`scripts/gen-bundle.ts`).
- **New dependency, approved by the lead (2026-12-16):** `jsonc-parser` 3.3.1 in
  `packages/server-agent`.
  - It is MIT, maintained by Microsoft, and has no dependencies.
  - It is bundled into the generated fragment, so nothing is installed on servers.
  - The lead adds it and the lockfile before T8903. Wave 2 doesn't wait on the founder.
- **Testing:** Vitest. The agent scripts are loaded the way `game-agent-script.test.ts` and
  `native-game-agent-script.test.ts` already load them: render the script into a temp folder,
  import it, and call its handlers on a fake data root. One Docker-gated test (T8912) runs both
  runtimes in containers.

## Constitution Check

- **I (Safety gate).**
  - Grants live only in the plan and its root-owned bounds manifest, bound by the plan's hash.
  - The widening goes through an ADR amendment and a constitution MINOR change, both confirmed by
    the founder (the founder, 2026-12-16) and recorded by the lead in wave 1.
  - The approval note lists every read-write field.
- **II (The user owns everything).** The agent script, the fragment and the manifest stay plain
  files on the user's server, and so do the recovery copies.
- **IV (Secrets never leak).**
  - Secret-shaped fields can't be granted.
  - Values that hold secret-shaped assignments, known secrets, or text the redactor would change
    are never returned.
  - Audit entries carry no values.
  - Revisions are keyed HMACs, not bare hashes (research.md R5).
- **V (Deterministic first).** No model touches the files. Parsing is deterministic code.
- **VI (Contracts first).** The shared schema change is its own task (T8902). The adapters are
  reached only through `@opscrew/server-agent`'s root export.
- **VII (Test first).** Every task starts with failing tests on fixtures.
- **X (Lean dependencies).** One bundled MIT library for JSON, justified in research.md R3. The line
  formats use our own code.

## Decisions

### D1. Field paths are JSON Pointers (RFC 6901)

- **What.** Every field is named by a JSON Pointer string, in every format. Examples:
  - `/game/maxPlayers` (JSON);
  - `/ServerSettings/MaxPlayers` (INI);
  - `/~1Script~1ShooterGame.ShooterGameMode/bUseCorpseLocator` (an INI section with slashes);
  - `/motd` (properties).
- **Why not dotted paths.** Keys hold dots in real files: `query.port` and `rcon.port` in
  Minecraft's `server.properties`, and `ShooterGame.ShooterGameMode` in ARK's section names. A
  dotted path would need its own escape rule; a pointer has a standard one (`~0` for `~`, `~1` for
  `/`).
- **Why a pointer.** It is a published standard that JSON Schema and JSON Patch use, so the catalog
  and the dashboard can read it with existing tools. Its tokens map one to one onto
  `jsonc-parser`'s path arrays.
- **Format mapping** (spec FR-8904):
  - INI: one token for a global key, two for a section's key;
  - properties and key=value: one token;
  - JSON: one to eight tokens.
- **One scalar each.** A pointer names one string, number or boolean. It never names an array, an
  object or a whole file, so `/0` never means two things.

### D2. Restarts: reported, never done; one flag per file for games that rewrite their files

- **The reply.** A change takes effect at the game's next start, unless the game reads it live. The
  reply to a patch or rollback says `restartRequired: true` whenever the game is running and
  something changed.
- **No per-field restart flag in v1.** The catalog rarely has a source for which settings a game
  reads live. A wrong "live" would tell an owner no restart is needed when one is.
- **Never restarted for an edit.** The owner uses `restart`, an action the plan grants or not.
  - **Rejected:** an automatic restart after a save. It would turn an edit into an outage the owner
    didn't ask for, and let a config grant restart the game where the plan doesn't grant `restart`.
- **Per file: `requireStopped: true`.** It marks a file the game writes back while running or at
  shutdown. ARK's `GameUserSettings.ini` is the known case. The agent refuses patches to such a
  file while the game runs, since the game would undo them. Reads still work.

### D3. One adapter interface, versioned

```ts
// packages/server-agent/src/game-config/adapter.ts
export type GameConfigFormat = "json" | "ini" | "properties" | "keyvalue";
export interface GameConfigAdapter {
  readonly id: GameConfigFormat;
  readonly version: number; // bumps when parse or write behaviour changes
  parse(bytes: Uint8Array): ParsedConfig | ConfigRefusal;
  read(doc: ParsedConfig, fields: readonly GameConfigField[]): FieldRead[];
  patch(doc: ParsedConfig, set: ReadonlyMap<string, FieldValue>, fields: readonly GameConfigField[]):
    Uint8Array | ConfigRefusal;
}
export interface ConfigRefusal { code: RefusalCode; line?: number } // never content
```

- **Where the version shows:** in the hello, in each reply (`adapter: "json@1"`) and in the audit.
- **The plan doesn't pin it.**
  - **Natively,** the host plan binds the agent script, fragment included, by its SHA-256. So a
    changed adapter arrives only with a new approved host plan.
  - **In Docker,** `game-agent.mjs` ships with each deploy, like the other rendered runtime files.
    So a changed adapter arrives with a new OpsCrew version and the next deploy, under the same
    approved bounds.
- **Mode and manifest version go together.**
  - A typed-mode script loads only `schemaVersion: 2` bounds, and a legacy-mode script only
    version 1.
  - In Docker, the script ships with the deploy while the bounds come from the host plan, so the
    two can land at different moments.
  - On a mismatch the agent stays down and reports a plain error: the bounds and the agent are from
    different plans, so apply the newest plan.
- **Refusal codes:**
  - format and content: `unsupported-format`, `unsupported-content`, `ambiguous`;
  - the request: `not-granted`, `read-only`, `sensitive`, `invalid-value`, `stale-revision`,
    `bad-request`;
  - the file: `missing-file`, `path-escape`, `not-regular-file`, `owner-mismatch`, `too-large`;
  - the moment: `game-running`, `busy` (another change, or a `game-update` or `world-backup`, in
    progress);
  - the write: `changed-during-write`, `changed-after-write`, `write-failed`;
  - rollback: `no-recovery`.

### D4. The protocol

- **Read:**
  - request: `{ requestId, action: "config-edit", op: "read", file }`;
  - reply: `{ ok: true, requestId, op: "read", file, format, adapter, revision, requireStopped,
    running, fields: [{ pointer, type, access, state, value? }] }`;
  - `state` is `set`, `missing`, `invalid`, `ambiguous`, `sensitive` or `redacted`;
  - `value` comes only with `set`;
  - a stored value outside its declared limits (too long, out of range, not in `enum`) is `invalid`,
    so a read never returns more than the limits allow.
- **Patch:**
  - request: `{ requestId, action: "config-edit", op: "patch", file, revision, set: { <pointer>:
    <value> } }`;
  - reply: `{ ok: true, requestId, op: "patch", revision, changed: [<pointer>], restartRequired }`.
- **Rollback:**
  - request: `{ requestId, action: "config-edit", op: "rollback", file, revision }`;
  - reply: the same shape as a patch's.
- **Errors:** `{ ok: false, requestId, op, code, error }`. The error is plain English and names the
  next step.
- **Strict shapes:** `op` with `path` or `updates` is `bad-request`, and so is `file` or `set`
  without `op`.
- **Hello, in typed mode only:** `config: { protocol: 1, formats: { json: 1, ini: 1, properties: 1,
  keyvalue: 1 } }`.
- **Legacy:** `{ action: "config-edit", path, updates }`, unchanged.
- **One action.** `op` keeps all three under `config-edit`, so the action list in
  `GAME_SERVER_ACTIONS` stays as it is.

### D5. The grant's shape (shared: `packages/plan-schema`)

```yaml
gameServer:
  agent:
    allowedActions: [config-edit, restart, status]
    writableConfigs:
      - path: armarserver_config.json        # native data root is serverfiles
        format: json
        fields:
          - { pointer: /game/name, type: string, maxLength: 64 }
          - { pointer: /game/maxPlayers, type: integer, min: 1, max: 128 }
          - { pointer: /game/visible, type: boolean }
          - { pointer: /game/gameProperties/disableThirdPerson, type: boolean }
          - { pointer: /bindPort, type: integer, min: 1, max: 65535, access: read }
      - path: server.properties              # legacy, unchanged
        allowedKeys: [motd, difficulty]
```

- **The entry schema.** `GameServerWritableConfigSchema` becomes a union of two strict objects:
  - the legacy object, as it is today;
  - the typed object.

  The extension check depends on `format`. Legacy paths keep today's extension list.
- **Limits** (research.md R9):
  - at most 8 typed files, and 50 fields per file;
  - each pointer at most 256 characters of printable ASCII, with no `"` or `\`;
  - `string` `maxLength` 1 to 256, counted in UTF-8 bytes;
  - `enum` at most 32 values of at most 64 characters;
  - the JSON of all `writableConfigs` under 40 KiB;
  - so the largest read reply is about 31 KiB (research.md R9).
- **New exports:** `GAME_CONFIG_FORMATS`, `GameConfigFieldSchema`, `parseGameConfigPointer`,
  `formatGameConfigPointer`, `gameConfigPointerIssue`.
- **Reserved names:** `game-config-recovery` joins `RESERVED_GAME_DATA_DIRS`.
- **The declared app's `game.agent`** (native only) reuses the same entry schema.
  `declaredGameAgent` in `packages/agents/src/design/run.ts` already copies it. A test proves that
  typed entries pass through unchanged.
- **A shared file.** T8902 is the only task that edits `packages/plan-schema`.

### D6. Where the code goes

- **`packages/server-agent/src/game-config/`** (new):
  - `adapter.ts` (D3), `pointer.ts`, `json.ts`, `ini.ts`, `properties.ts`, `keyvalue.ts`, and
    `lines.ts` (the shared line scanner);
  - `values.ts`: the `sensitive` and `redacted` checks (research.md R10);
  - `edit.ts`: read, patch and rollback over an injected file-system port. It holds the revision
    HMAC, the write steps, the `/proc` checks and the recovery copy;
  - `main.ts`: the fragment's entry, an IIFE that sets one global, `OpsCrewGameConfig`.
  - `gen:bundle` writes `src/generated/game-config.ts` (`GAME_CONFIG_SCRIPT`, target `node18`).
- **`packages/iac-templates`:**
  - `runtime/game-agent.ts`:
    - `gameAgentManifestVersion` and the manifest's `schemaVersion: 1 | 2`;
    - the recovery mount;
    - the native typed-bounds check beside the `allowedKeys` one at line 269;
    - the typed files and their read-write fields in `gameAgentApprovalNote`.
      `gameServerBoundsDisclosure` stays unchanged, so the manifest doesn't grow.
  - `runtime/game-agent-script.ts`: typed mode, which embeds `GAME_CONFIG_SCRIPT`, routes `op`
    requests and adds the hello field. It renders only when the bounds have a typed entry.
  - `workflow/game-agent.ts`: `gameAgentFolders` creates the recovery folder with `mkdir -m 0700`,
    for the deploy upload and the restore drill. This bumps the `deploy-steps` revision in
    `TEMPLATE_REVISIONS`, and only typed plans' bytes change.
  - `runtime/native-game-agent-script.ts`: typed mode only with typed entries. It does the
    validation, passes the revision key to the helper on standard input, and checks the running
    state with an unprivileged `systemctl is-active`.
  - `runtime/native-game-data.ts`: typed requests in the helper, in typed mode only.
- **`packages/agents/src/design/run.ts`:** a separate line of the design summary, near the
  disclosure line (about line 2242), lists the typed files and their read-write fields. It is
  absent without typed entries.
- **`packages/connectors/ssh-host/src/native-game-agent.ts`:**
  - it accepts typed bounds;
  - it adds no sudo rule;
  - a plan without typed entries renders the same step and hash;
  - the helper creates its recovery folder itself, as the game user.
- **`packages/secops/src/policies/game-server.ts`:** the typed rules (spec FR-8941). It reads the
  plan only and doesn't depend on `@opscrew/server-agent`.
- **`docs/guide/game-server-agent.md`:** the guide section.
- **`docs/adr/0043-…`, `.specify/memory/constitution.md`:** the lead, with the founder's
  confirmation of 2026-12-16.

### D7. One change at a time

- **Native:** typed patches and rollbacks set the agent's existing global `mutating` flag, and a
  second changing action is refused at once with `busy`. A typed `read` doesn't set it.
  The same flag already refuses a change during `game-update` or `world-backup`.
- **Docker:** the typed code keeps one flag of the same kind. It also refuses a typed patch or a
  rollback while `updateInFlight` is set, with `busy`.
- **The helper checks the revision itself** against the bytes it reads, so the flag is not the only
  guard. A tampered native agent could skip its flag and start two helpers. Each still checks the
  revision and the change before the rename, so the worst case is one lost write inside the granted
  fields.

### D8. Byte identity

- **Typed mode renders only with typed entries.** Both agent scripts take the fragment, the typed
  routes, the hello field and the unprivileged `systemctl` call only then. Without a typed entry,
  both render byte for byte as today. So these all stay as they are:
  - the native host step's `scriptSha256`, its fingerprint and the host plan's hash;
  - the Docker `game-agent.mjs`;
  - the manifest (version 1);
  - Compose;
  - the deploy steps.
- **Each mode loads only its own manifest version** (D3): typed mode version 2, legacy mode
  version 1. On a mismatch the agent stays down and says to apply the newest plan.
- **Legacy code stays.** `GAME_CONFIG_PATCH`, `applyConfigEdit`, `editConfig` and `validEdit` keep
  their code for legacy requests.
- **Tests.** A byte-identity test renders every existing game fixture plan before and after, using
  committed snapshots of today's outputs, and compares the bytes and the hashes (SC-8901).

## Security model

- **Who grants:** the owner, by approving the plan's hash.
  - The plan names every file, field, type, limit and access, and each file's `requireStopped`.
  - The approval note and a line of the design summary list every typed file with its read-write
    fields.
  - The catalog's metadata only fills the proposal the owner reviews. The agent never reads it.
- **The name checks** (secret-shaped names; endpoint, code, location and content names for writes)
  back up that review. They are not the boundary: a location field like `level-name` passes them.
  The boundary is the explicit grant.
- **What the agent enforces on the target:**
  - only granted files and fields, with their types and limits;
  - no secret-shaped field, and no value that holds a secret-shaped assignment or a known secret;
  - no path escape, no link, and no parent folder swapped for a link (`/proc/self/fd` checks);
  - only regular files with one link and the expected owner;
  - one change at a time;
  - fresh revisions only;
  - `requireStopped` while the game runs.
- **What leaves the server:**
  - the granted fields' checked values;
  - revisions (keyed HMACs), pointer lists, refusal codes and line numbers.

  Never a file, a comment, another field, a sensitive or redacted value, or the recovery copy.
- **A leaked token can:** read the granted fields; set read-write fields within their limits; undo
  the agent's last write to a file. Nothing else changes from ADR 0043.
- **A tampered agent:**
  - **Docker:** what it could before. It could write the data folder when `config-edit` is allowed,
    and run code as the game's user through the files the game loads (the 2026-12-10 amendment's
    disclosure). It also gets one more writable folder, which the game can't reach.
  - **Native:** it can send requests that the helper checks against the root-owned bounds, and race
    two helpers (D7).
- **Who can exceed every bound:** root, anyone who can change the bounds manifest, the deploy user
  with Docker access, and a deploy runner in the `docker` group (ADR 0043 D7). The guide and the
  design summary say so, as now.
- **What is never parsed as data:** scripts and sourced files, including LinuxGSM's own configs
  (research.md R3). They are never evaluated.

## The ADR 0043 amendment (confirmed: the founder, 2026-12-16)

The reviewer's edited text, adjusted for typed mode only with typed entries and for no per-field
restart flag. The founder confirmed it on 2026-12-16. The lead appends it to
`docs/adr/0043-game-server-standing-approval.md` (T8901):

> ## Amendment (2026-12-16, #392): reading and editing structured game configs
>
> **Context.** `config-edit` changes only `key=value` files, by key name, and never reads them. Many
> games keep their settings in JSON (Arma Reforger), INI sections (ARK) or Java properties
> (Minecraft), and an owner needs to see a setting before changing it.
>
> **Decision (the founder, 2026-12-16).**
> - **The plan still grants everything.** A `writableConfigs` entry may name a `format` (`json`,
>   `ini`, `properties` or `keyvalue`) and `fields` instead of `allowedKeys`. Each field is a JSON
>   Pointer to one scalar value, never an array, an object or a whole file. It has a type
>   (`string`, `integer`, `number` or `boolean`) with its limits, and says whether owners may change
>   it or only read it. A file the game rewrites while it runs may be marked `requireStopped`. The
>   bounds manifest carries all of this and the plan's hash binds it. The approval prompt and the
>   design summary list every typed file with its read-write fields. Catalog metadata, the
>   dashboard and a request may propose fields; none of them grants anything.
> - **Bounded reads.** `config-edit` may return the current values of a granted file's granted
>   fields, with an opaque revision: a keyed hash that changes whenever the agent restarts. It
>   never returns the file, another field, a comment or a recovery copy. A value that holds a
>   secret-shaped assignment or a known secret, or that redaction would change, is reported without
>   its value.
> - **Typed patches against a revision.** A patch names the revision it read and sets granted
>   read-write fields to values within their limits. It may also add a granted field that is
>   missing when its parent object or section exists, and nothing else. The agent refuses a stale
>   revision. It changes only the bytes of the changed values and the one added member or line, so
>   unknown fields, comments, order and formatting stay.
> - **Safe writes.** The write runs as the file's owner: in Docker the deploy user; natively the
>   game user, through the data helper. It writes a temporary file in the same folder, syncs it,
>   checks that the file didn't change meanwhile, renames it into place and syncs the folder.
>   Before each patch the agent keeps the previous bytes as one recovery copy where no grant can
>   name it. In Docker that is a new folder, `./game-config-recovery/<dataDir>`, mounted only in
>   `opscrew-game-agent`, never in the game or its workers. Natively it is a folder in the game
>   user's home, outside the game's data root, which the game user can also change.
> - **Rollback.** The agent may put back its own recovery copy of a config file, only while the file
>   is still exactly what the agent wrote, and it then removes that copy. This is not D5's restore
>   over live data: it covers one config file the agent itself just changed, never world data.
> - **Refusals.** The agent refuses:
>   - unsupported formats and mixed content;
>   - scripts and sourced files, including LinuxGSM's own configs (never parsed as data, never
>     evaluated);
>   - path escapes, links, and files with more than one link;
>   - secret-shaped fields;
>   - a new value that holds a secret-shaped assignment or a known secret;
>   - writes to fields whose names mark ports, addresses, hosts, URLs, commands, mods or file
>     locations (a name check that backs up the owner's review, not a boundary);
>   - stale revisions;
>   - files of another owner;
>   - `requireStopped` files while the game runs.
> - **Restarts.** A change takes effect at the game's next start, unless the game reads it live. An
>   edit never restarts the game. The reply says whether a restart is needed, and the owner uses
>   `restart` if the plan grants it.
> - **Older agents.** A manifest with typed entries has schema version 2, which older agents refuse
>   to load. Agents announce the capability in their hello. A typed request names its file in a
>   field older agents don't read, so they find no grant and refuse it.
> - **Unchanged.** `allowedKeys` entries, their requests, the bytes they write and their bounds
>   manifest; the agent scripts of plans without typed entries, byte for byte, and so the hashes of
>   their host plans; the actions list; the proxy; nothing runs as root; no new sudo rule. Audit
>   entries for typed edits name the file and the fields, never a value.
>
> **What this widens (D7's disclosure).**
> - **A leaked token** can now read the granted fields' values, read-only fields included, not only
>   set allowlisted keys. It can also undo the agent's last write to a file. Values it sets are
>   typed and bounded.
> - **In Docker,** the agent gets one more writable folder. It holds copies of config files, which
>   may contain the game's secrets, and the game can't reach it. A tampered agent's reach is
>   otherwise unchanged: it could already write the data folder.
> - **Natively,** the data helper parses the files as the game user, so a parser fault reaches only
>   what the game user can already change. The helper checks every request against the root-owned
>   bounds.
> - The plan, the design summary and the guide say this plainly.

### The constitution change (MINOR, 1.16.0; confirmed: the founder, 2026-12-16)

Two edits to Principle I's game-server bullet:

- **The actions list:** replace "allowlisted relative `config-edit` keys" with "allowlisted
  relative `config-edit` keys or typed fields, read and changed within their types and limits".
- **The bounds sentence:** replace "including allowlisted relative config paths and non-secret key
  names" with "including allowlisted relative config paths with their non-secret key names or typed
  fields (each with its type, limits and whether it may be changed)".

## Extension: every catalog game (#565)

### D9. `yaml`: our own strict scanner, checked against a library in tests

- **The library is too large for the server.** `yaml` 2.9.1 bundles to 283 KB (115 KB minified);
  today's whole fragment is 91 KB, unminified so a user can read what runs on their server.
- **A line scanner is enough,** because a value's extent follows from indentation: everything deeper
  than its key belongs to it, and so does a `- ` list at the key's own indentation. The scanner
  descends into a block mapping, reads a scalar that ends on its line, and keeps anything else
  (lists, `{…}`, `[…]`, `|`, `>`, folded and multi-line scalars) as an opaque span.
- **What it can't place, it refuses** with a line number (FR-8961).
- **Tests use the library as the oracle:** `yaml` becomes a dev dependency of
  `packages/server-agent` (approved by the lead). A seeded random generator writes documents; the
  scanner either refuses one or reads exactly what the library reads, in YAML 1.1 and 1.2.
- **Writing:** the old value's quote style stays. A plain value is quoted when it would otherwise
  read as another type (`yes`, `1.0`, `null`, a leading `-` or `#`, `: ` inside) in either version.
  In single quotes, `'` is doubled.

### D10. `xml`: our own scanner of tags and attributes

- No maintained library keeps every byte, and the shape is small: elements, attributes, text and
  comments. The scanner checks that tags match and gives the span of each attribute's value and of
  each text-only element.
- **The selector** `[@attr=value]` is needed because 7 Days to Die names every setting in an
  attribute: `<property name="ServerName" value="…"/>`.
- **Name checks** look at every name in the last element step: the element, the selector's value and
  the attribute. So `property[@name=ServerPassword]/@value` is secret-shaped, and `ServerPort` is
  read-only.
- **Writing** keeps the attribute's quote and escapes `&`, `<`, `>` and that quote. A missing
  attribute or element is not added in this version: the patch is refused as `missing`.

### D11. `cvars`: a server.cfg as data (73 games, built first)

- The game runs this file as console commands, so ADR 0043's refusal of scripts covered it. The
  second amendment below opens exactly this format.
- **Why it's safe to edit as data:** the adapter only replaces the value of a setting that stands
  alone on its line, or adds one such line at the end; a new value can't end its quotes, start a
  second command or a comment, or expand a variable. The plan names every setting, and SecOps and
  the schema refuse names that are console commands.
- **Quotes follow the file.** A quoted value stays quoted. A bare one stays bare when the new value
  is one word, or when the file has no quoted value at all (SA-MP and Teeworlds read quotes as part
  of the value); otherwise the new value is quoted.
- **One format for all engines:** Source, GoldSrc, Quake, Battlefield's `.con`, FiveM, SA-MP, Rust
  and Teeworlds differ only in the prefix, the comment mark and the quotes, which the adapter reads
  from the file.
- A file that runs others with `exec` is read alone; the guide says that a later `exec` may override
  a setting.

### D12. Packed values are a third INI token

- No new entry type and no nested format: `ini` finds the value as today, then a small reader splits
  `(Name=Value,…)` into spans. It is the only packed shape in the catalog.
- `values.ts` checks the member's own value, not the whole one, so a member can be read beside a
  password it never returns.
- After a patch, the adapter compares every other member's bytes, and refuses on any difference.

### D15. `armacfg`, `sii`, `lua` and `toml`: one scanner, four dialects

- All four are assignments in nested blocks. One tokenizer takes a dialect: the separator, the
  terminator, the comment marks, the string escapes and how a block opens. Each dialect refuses
  what isn't in its grammar; none evaluates anything.
- `toml` 1.0 and `lua` 5.1 define more string and number forms than these games use. A form outside
  the dialect is kept, and a field on it reads as `invalid`.
- **Two games share a dialect:** Necesse writes `slots = 10, // comment` inside `SERVER = { }`, which
  is `lua`'s shape with `//` comments, so `lua` takes both marks and `.cfg`. Project CARS writes
  `name : "My Server"` at the top level, which is `sii`'s line without its blocks, so `sii` takes
  `.cfg` and pointers of one name.
- **OpenRA** has a format of its own, `miniyaml` (FR-8990), read from the game's source: the survey found no
  default file.

### D16. What the survey says about each file (#565)

- **`requireStopped`** is the catalog's to set: every game except those the survey found never write
  their file (Rust, Source, GoldSrc, id Tech 3, Teeworlds, FiveM, Luanti). An edit the game overwrites
  is lost without a word; a stop costs one restart, which most settings need anyway.
- **A later `exec`** can override a setting. When a `cvars` file has an `exec` line, the read's reply
  says so (`runsOtherFiles: true`), so a caller can tell the owner.
- **Repeated keys** in one INI section (twelve Unreal games' lists) stay as built: that key is
  `ambiguous`, and the others in the file work.

### D13. `root: home`

- **One exact file,** never a folder. `nodeConfigFiles` gets a third root, `home`, with the same
  open-then-verify checks through `/proc/self/fd`.
- **Dotted folders** hold shell and system files (`.bashrc`, `.ssh`, `.config/systemd`), so only
  `.config`, `.local/share` and `.klei` open, and `.config/systemd`, `.config/environment.d`,
  `.config/tmux` and `.config/autostart` stay refused.
- **Recovery** keys its copy by root and path, so two files with one relative path never share it.
- **Built last,** because it touches the paths every other part uses.

### D14. A native agent always has the tmux console

`withDeclaredConfigs` and `declaredGameAgent` keep an existing Docker agent's `console: rcon` when a
game moves to bare metal, and the native plan's schema then refuses it. Design sets
`console: linuxgsm` for every native agent, and drops `rcon` without a dialect.

### Second ADR 0043 amendment (confirmed: the founder, 2026-12-24)

ADR 0043, "Amendment (2026-12-24, #565)", holds the text. The constitution's bullet already covers it:
it names relative config paths and typed fields, not formats or a folder.

### D17. A list to choose from, not a grant for a whole file (#565)

The dashboard asked for a grant that covers a whole file. That would widen the standing approval: a
setting could appear in the file later, a secret with an unusual name included, and the agent's token
would reach it without anyone having seen it. The constitution allows individually granted typed controls
only. A list made once, before the plan, gives the owner the same result: every setting of the file can be
granted in one go, and the approved plan still names each one. The safety model doesn't change.

- **The file is read over the command's own SSH login** and taken apart on the user's computer by the same
  adapters, which get a `list()` beside `read` and `patch`. The agents' scripts don't change for it.
- **The login is the app's deploy login** (checked 2026-12-24). It reads the file in a one-shot container that has
  no network, no capabilities and a read-only mount, and runs as the game's own user, so it reads what that
  user can read and nothing else. `drift` already looks at native servers with a container of the same pinned
  image. No sudo rule and no right of the agent is added. The recovery copy holds the deploy key and the known
  host keys, so the hosted dashboard can run it for servers at a cloud provider. A Docker game without
  `gameServer.agent` is refused. A server behind a tunnel uses the admin's login, as `drift` does.
- **Not as requests to the agent** (`files` and `outline`, the dashboard's second proposal). The agent would
  gain a standing right to look into files no plan names, for a list that is made once per game. The runs
  that make and apply the plan have an SSH login anyway.
- **No values in the list.** An unknown game may keep a secret under a harmless name. The owner sees values
  after granting, where the agent's checks for sensitive values apply.

### D18. Empty and missing files (#565)

The ADR's third amendment of 2026-12-24 allows both. The new file is written as every patch is, to a
temporary name, and put in place with a link that fails when the name exists, so no file is ever replaced.
Which formats can start from nothing is a property of the adapter. The bundled editor has a size limit
(192 KiB, about 178 used). If the two formats don't fit, the builder shrinks what is there first and asks
the lead before raising the limit.

## Shared files

- **`packages/plan-schema`:** T8902 only.
- **`packages/server-agent/package.json`** (`jsonc-parser`) **and `pnpm-lock.yaml`:** the lead,
  before T8903.
- **`docs/adr/0043-…`, the constitution, and `AGENTS.md`'s `packages/server-agent` line:** the lead
  (T8901).
- **No task edits** `packages/contracts` or `packages/providers/registry`.

## Order

1. **Wave 1:** T8901, the lead recording the founder's confirmation of 2026-12-16. T8902, the
   schema, is built beside it but merges only after T8901 lands. T8902 lands in its own pull request, since it changes a shared file
   (AGENTS.md).
2. **Wave 2:** T8903 to T8905 in parallel once the dependency is in, then T8906, then T8907.
3. **Wave 3:** T8908 (Docker) and T8909 (native) in parallel after T8902 and T8907.
4. **Wave 4:**
   - T8910 (SecOps) after T8902;
   - T8911 (the guide) after wave 3;
   - T8912 (the Docker-gated test) after wave 3.
5. **No release is cut** between the merge of T8902 and the merge of the feature's pull request.
   The schema alone would let a plan carry typed grants that no agent can serve.

## Not settled here

- **The catalog metadata's exact shape** belongs to templates#46. The plan's field shape stays close
  to it, so the dashboard can copy it over. If the catalog lands a different spelling (`path`
  instead of `pointer`, say), the dashboard maps it; the plan's shape stays.
- **Which files need `requireStopped`** beyond ARK's `GameUserSettings.ini` is for the catalog
  audit.
- **Harmless names the secret check refuses**, such as ARK's `SessionName`, are recorded by the
  catalog audit (spec FR-8905). The rule doesn't change for them.
