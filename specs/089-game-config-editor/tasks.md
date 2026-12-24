# Tasks: 089 Approved game config reads and edits across runtimes

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" is the plan's decision n),
[research.md](research.md) ("R<n>" its section n). **Issue:** #392.

**Numbering:** T8901-T8999. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub, a game or a model. The agent scripts are tested the
  way `game-agent-script.test.ts` and `native-game-agent-script.test.ts` load them today: render the
  script into a temp folder, import it, and call it on a fake data root. Only T8912 uses Docker, and
  only with `OPSCREW_DOCKER_TESTS=1`.
- **No secret-shaped literal.** Every secret in a fixture is a `{{FAKE:<kind>}}` marker copied with
  `materializeFixture()`, or a `fakeSecret(kind)` value. Every test that reads or audits checks that
  none of them appears in a reply, an audit entry or a log line.
- **Shared files.** Only T8902 edits `packages/plan-schema`. The `jsonc-parser` dependency and the
  lockfile are the lead's, before T8903. No task edits `packages/contracts` or
  `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`,
  `.specify/memory/constitution.md`, root configuration, a `package.json`'s dependencies or the
  lockfile.
- **Byte identity (D8).** A plan without a typed entry renders byte for byte as before. That covers
  the manifest, both agent scripts, Compose, the deploy steps, the host steps and every hash. Legacy
  requests write the same bytes. A task that changes a rendered output for typed plans bumps its
  revision in `TEMPLATE_REVISIONS`, and says so.
- **Platform checks.** The folder fsync and the `/proc/self/fd` checks sit behind the injected port.
  Tests skip them on Windows with a clear message.
- **Temp files.** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites at once,
  `--maxWorkers=2`.

**Spec coverage:**
- **Grants:** FR-8901 to FR-8909: T8902. FR-8905 to FR-8907 also T8910. FR-8942: T8902.
- **Adapters:** FR-8910, FR-8911 and FR-8913: T8903, T8904, T8905. FR-8912: T8907.
- **Agents:**
  - FR-8920 to FR-8932: T8906, T8908, T8909;
  - FR-8933: T8908;
  - FR-8934: T8909.
- **Approval, SecOps, guide, order:**
  - FR-8940: T8908;
  - FR-8941: T8910;
  - FR-8943: T8911;
  - FR-8950: T8901, and the order.
- **Success criteria:**
  - SC-8901: T8908, T8909;
  - SC-8902: T8903, T8908, T8909, T8912;
  - SC-8903: T8903, T8904, T8905;
  - SC-8904 and SC-8905: T8906, T8908, T8909, T8912;
  - SC-8906: T8908, T8909;
  - SC-8907: every task;
  - SC-8908: T8902, T8908.

## Fixtures

Fixtures live under `packages/server-agent/src/game-config/__fixtures__/`. T8903 to T8906 create
them, and later tasks reuse them.

- **`json/armar-server.json`:** the shape of LinuxGSM's Arma Reforger default (R4).
  - Fake secrets in `rcon.password`, `game.password` and `game.passwordAdmin`.
  - 4-space indents, and the irregular `"admins" : []`.
- **Other JSON:**
  - `json/big-number.json`: a 20-digit integer beside a granted field;
  - `json/duplicate-key.json`: a key repeated in the last object;
  - `json/duplicate-parent.json`: a key repeated in an object along the pointer;
  - `json/comments.jsonc`, `json/trailing-comma.json`: unsupported content.
- **`ini/ark-game-user-settings.ini`:**
  - `[ServerSettings]` and `[/Script/ShooterGame.ShooterGameMode]` sections;
  - the same section a second time, with other letter case;
  - `;` and `#` comments;
  - Unreal `+Key=` lines;
  - a fake `ServerAdminPassword`;
  - CRLF line endings.
- **Other INI:**
  - `ini/mixed.ini`: a line that is neither a section, a comment nor `key=value`;
  - `ini/case-duplicate.ini`: `MaxPlayers` and `maxplayers` in one section;
  - `ini/aggregate.ini`: a Palworld-style `OptionSettings=(…,AdminPassword="<fake>",…)`.
- **`properties/server.properties`:**
  - keys with dots;
  - `:` and whitespace separators;
  - `!` comments;
  - one continued line;
  - a fake `rcon.password`;
  - no final newline.
- **key=value:**
  - `keyvalue/plain.txt`: comments and blank lines;
  - `keyvalue/mixed.cfg`: Source-style `hostname "x"` lines.
- **Shared, made at test time:** `bom.json`, `not-utf8.ini`, `nul.properties`, `lone-cr.txt`, and
  `too-large.json` (1 MiB and one byte).

## Wave 1: the approval and the grant

- [X] T8901 (lead) Record the ADR 0043 amendment and the constitution change
  - **Accept:**
    - the founder confirmed both wordings, as plan.md "The ADR 0043 amendment" and "The
      constitution change" give them (the founder, 2026-12-16). The `needs-founder` label comes off
      #392;
    - the lead appends the amendment dated 2026-12-16, with the founder's confirmation;
    - the constitution's bullet changes, and its version becomes 1.16.0 (MINOR), with Last Amended
      set to the day it lands;
    - `AGENTS.md`'s `packages/server-agent` line names the config adapters: the lead edits it
      in the feature's pull request, once the adapters exist;
    - D1 to D8 are confirmed or changed in plan.md.
  - **Depends:** nothing; the founder confirmed on 2026-12-16. Nothing of this feature merges to
    `main` before this lands. Waves 2 to 4 may build meanwhile.

- [x] T8902 (shared: plan-schema) Typed `writableConfigs` entries
  - **Owns:**
    - in `packages/plan-schema`: `src/game-server.ts` (the entry union, the field schema, the
      pointer helpers, the extension-by-format check, the limits and the size budget, and
      `game-config-recovery` in `RESERVED_GAME_DATA_DIRS`), `game-server.test.ts`, the exports in
      `index.ts`, and `schemas/*.schema.json` (generated);
    - a test only in `packages/agents/src/design/declared.test.ts`;
    - in `packages/iac-templates/src/runtime/game-agent.ts`, only the guard that passes typed
      entries through `checkGameServerAgent` and `buildGameAgentBounds` unchanged, so they fail
      closed until T8908 and T8909 (lead, 2026-12-16).
  - **Reads:** D1, D2, D5; spec FR-8901 to FR-8909 and FR-8942; research.md R9.
  - **Depends:** built beside T8901; merges only after T8901 lands, in its own pull request.
    Merged (#407) on 2026-12-17. Feature 089 ships whole in 0.2.18, so no release carries a
    schema no agent can serve (founder, 2026-12-17).
  - **Accept:**
    - every existing fixture plan and declared app parses to the same value. The generated schemas
      change only by the new optional shapes (a test diff);
    - a typed entry parses for each format. `parseGameConfigPointer` and `formatGameConfigPointer`
      round-trip `~0` and `~1`;
    - **refused, one test each, each message naming the field and what to do:**
      - **the entry:**
        - both `allowedKeys` and `fields`;
        - a format whose extension doesn't fit;
        - a typed path through a folder named `lgsm` or `config-lgsm`, or naming a `secrets-*`
          file;
        - the same refusals for legacy entries, already there from the earlier core change, still
          pass their existing tests;
        - more than 8 typed files, or more than 50 fields in one file;
        - `writableConfigs` whose JSON reaches 40 KiB;
      - **the pointer:**
        - the wrong depth for its format;
        - more than 256 characters, a character outside printable ASCII, or a `"` or `\`;
        - an INI key starting with `+`, `-`, `.` or `!`;
        - duplicate pointers, and overlapping pointers;
        - a secret-shaped token in any position;
        - a `read-write` field with any name part from FR-8906, while the same field with
          `access: read` parses;
      - **the limits:**
        - a `string` without `maxLength`, or with `maxLength` over 256 (a TSDoc says it counts
          UTF-8 bytes);
        - `min > max`, or an unsafe integer limit;
        - `enum` with more than 32 values, or a value over 64 characters;
      - **the data folder:** `dataDir: game-config-recovery`;
    - **at the limits:** a plan with the most typed grants the schema accepts serializes its
      `writableConfigs` under 40 KiB (SC-8908 is checked on the manifest in T8908);
    - **design:** a declared app's typed `game.agent.writableConfigs` reach the plan unchanged
      through `declaredGameAgent`, and design adds no field;
    - every TSDoc says what reads the field.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/agents`.
  - **Effort:** high.

## Wave 2: the adapters and the edit core (`packages/server-agent`)

- [x] T8903 [P] The interface, pointers and the JSON adapter
  - **Owns:** `packages/server-agent/src/game-config/{adapter,pointer,json}.ts` and their tests; the
    `json/` and shared fixtures.
  - **Reads:** D1, D3; research.md R3 (JSON), R4.
  - **Depends:** the lead's dependency and lockfile change.
  - **Accept:**
    - **`parse` is strict.** Comments, trailing commas and any parse error are refused as
      `unsupported-content`, with a line number and no content;
    - **`read`** returns `set`, `missing`, `invalid` (a wrong type or an unsafe integer) or
      `ambiguous` per field. `duplicate-key.json` and `duplicate-parent.json` both give `ambiguous`.
      It never returns a field it wasn't asked for;
    - **`patch` on `armar-server.json`:**
      - setting `/game/maxPlayers` and `/game/gameProperties/disableThirdPerson` changes only those
        values' bytes (a byte comparison outside the two spans);
      - `"admins" : []` and the indents stay;
    - **a missing leaf:**
      - added to an existing object, it keeps the object's indent style;
      - a missing parent is refused;
    - **other content:**
      - `big-number.json` keeps its 20-digit integer byte for byte;
      - a path through an array is refused;
      - the BOM is kept;
    - **the self-check:** when it fails (forced through a test double), the result is a refusal,
      never output.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/server-agent`, then `pnpm --filter @opscrew/server-agent exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [x] T8904 [P] The line scanner, INI and key=value
  - **Owns:** `game-config/{lines,ini,keyvalue}.ts` and their tests; the `ini/` and `keyvalue/`
    fixtures.
  - **Reads:** research.md R3 (INI, key=value); `GAME_CONFIG_PATCH` and `editConfig` for today's
    checks.
  - **Accept:**
    - **INI reading:**
      - globals and sections;
      - section names match without regard to case, and a repeated section counts as one;
    - **INI patching:** `/ServerSettings/MaxPlayers` keeps CRLF, the spacing around `=`, comments
      and `+Key=` lines;
    - **INI values:**
      - a quoted old value stays quoted, and `"` in the new value is refused;
      - `;`, `#` and outer whitespace in values are refused;
    - **INI missing keys:**
      - a missing key is added at the end of its section's last block;
      - a missing section is refused;
    - **refused content:**
      - `mixed.ini` and `mixed.cfg` are refused as `unsupported-content`, with the line number;
      - `case-duplicate.ini` gives `ambiguous`;
    - **key=value:**
      - only blank, comment and `key=value` lines are accepted;
      - the final newline is kept, or kept missing;
    - **shared:** not UTF-8, NUL, a lone CR and more than 1 MiB are refused.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/server-agent`, then `pnpm --filter @opscrew/server-agent exec vitest run --maxWorkers=2`.
  - **Effort:** high.

- [x] T8905 [P] The properties adapter
  - **Owns:** `game-config/properties.ts` and its tests; the `properties/` fixtures.
  - **Reads:** research.md R3 (properties).
  - **Accept:**
    - `=`, `:` and whitespace separators are read, and each is kept when patching;
    - a continued line is parsed as one logical line. Patching a key on it is refused; patching
      another key keeps it byte for byte;
    - non-ASCII text is written as `\uXXXX` and reads back equal. `\` and a leading space are
      escaped;
    - `/rcon.password` is never read: a test passes a grant list without it and checks the result;
    - the missing final newline stays missing.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/server-agent`, then `pnpm --filter @opscrew/server-agent exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

- [x] T8906 The edit core: values, revisions, writes, recovery, rollback
  - **Owns:** `game-config/{values,edit}.ts` and their tests, with an in-memory file-system port and
    a real temp-folder port; `ini/aggregate.ini`.
  - **Reads:** D2, D4, D7; research.md R5, R6, R7, R10; `writeAtomic` and `editConfig` today.
  - **Depends:** T8903 to T8905. It may start on stubs.
  - **Accept:**
    - **values (R10):**
      - `aggregate.ini`'s value reads as `sensitive`, with no value, and a patch to it is refused;
      - a string holding a known secret (passed in) is `sensitive`;
      - a string the redactor would change is `redacted`, with no value;
      - a patch whose new value holds `Password="x"` is refused with `sensitive`;
      - **a stored value outside its limits** (longer than `maxLength` in UTF-8 bytes, out of range,
        or not in `enum`) reads as `invalid` with no value, and a patch may overwrite it;
      - **`maxLength` counts UTF-8 bytes:** a 200-character string of 2-byte characters exceeds a
        `maxLength` of 256;
    - **revisions:** they are `r1.` + HMAC-SHA-256 with the given key. Another key gives another
      revision, and the revision is never the plain SHA-256;
    - **concurrency:**
      - a stale revision gives `stale-revision`, and nothing is written;
      - a second changing request while one runs gives `busy` at once;
      - a `read` during a patch is served;
      - two patches against one revision write exactly once;
    - **no-op:** a patch that changes nothing writes nothing and keeps the revision;
    - **a missing file:** `missing-file`, for both read and patch;
    - **write faults.** Each of these leaves the file byte-identical and no temp file:
      - creating the temp file;
      - writing it;
      - fsync;
      - rename;
      - an owner mismatch;
      - a change of inode, size or ctime before the rename;
      - a `/proc/self/fd` path outside the root;
    - **the folder:** it is fsynced after the rename (the port records it);
    - **read-back:** a mismatch after the rename gives `changed-after-write`. The file is left as
      it is, and a following rollback is refused;
    - **the recovery copy:**
      - there is one per file;
      - a patch writes the new copy and its record under a temporary name, and renames them over the
        old ones only after the file's own rename succeeds;
      - on each refusal and each injected fault above, the old copy and its record stay byte for
        byte, and no temporary copy is left;
      - the folder is mode 0700 and the copy 0600;
    - **rollback:**
      - it restores the copy only while the file's SHA-256 equals the record's, then removes the
        copy;
      - it writes no new copy;
      - a second rollback gives `no-recovery`;
      - after another writer's change it gives `no-recovery`;
    - **leftovers:** temp files that match the agent's own pattern, are regular and belong to the
      same uid are removed at the next edit. Others are left;
    - **restarts and running state:**
      - `restartRequired` is true only when the game is running and something changed;
      - `requireStopped` while the game runs gives `game-running`, and a read still works;
    - **refused requests:**
      - an ungranted pointer;
      - a `read` field;
      - a wrong type, or a value out of its limits;
      - a control character;
      - more than 50 fields;
      - `op` with `path` or `updates`, and `file` or `set` without `op` (`bad-request`);
    - **no leaks:** no reply or audit record holds a value or a fixture secret;
    - **size:**
      - the largest read reply the limits allow (50 fields at the longest pointers and values) is
        about 31 KiB;
      - with every value made only of `"` or `\`, it stays under 48 KiB;
      - the test asserts both bounds.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/server-agent`, then `pnpm --filter @opscrew/server-agent exec vitest run --maxWorkers=2`.
  - **Effort:** xhigh.

- [x] T8907 The generated fragment
  - **Owns:** `game-config/main.ts`; `scripts/gen-bundle.ts` (a third output);
    `src/generated/game-config.ts`; `src/game-config-bundle.test.ts`; the exports in `src/index.ts`.
  - **Reads:** `scripts/gen-bundle.ts`, `src/bundle.test.ts`.
  - **Depends:** T8906.
  - **Accept:**
    - `GAME_CONFIG_SCRIPT` is an IIFE that sets only `OpsCrewGameConfig`;
    - it is built for `node18`, imports only Node built-ins, and has no `eval`, `Function` or
      dynamic `import`;
    - the test fails when the committed fragment is stale;
    - the fragment, run under Node in a test, passes T8906's round trip on the Arma Reforger
      fixture.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/server-agent`, then `pnpm --filter @opscrew/server-agent exec vitest run --maxWorkers=2`.
  - **Effort:** medium.

## Wave 3: the agents on the server

- [x] T8908 [P] Docker: typed mode, the manifest, the recovery folder, the approval note
  - **Owns:**
    - in `packages/iac-templates/src/`:
      - `runtime/game-agent-script.ts` and `runtime/game-agent.ts`, with their tests and snapshots;
      - `workflow/game-agent.ts` (`gameAgentFolders`) and its tests;
      - `TEMPLATE_REVISIONS` (`deploy-steps`) and `markers/__snapshots__/revisions.txt`;
    - in `packages/agents/src/design/run.ts`, the design summary's typed-config line only (near the
      disclosure line, about line 2242), with its test;
    - committed byte-identity snapshots of today's outputs for every game fixture plan;
    - `runtime/__fixtures__/game-agent-0.2.17.mjs`, today's rendered script, for the older-agent
      test.
  - **Reads:** D4, D5, D6, D7, D8; spec FR-8920 to FR-8933, FR-8940; research.md R6, R7.
  - Accept also (from the #417 review, 2026-12-17):
    - the host passes `handle` only the request's keys (`requestId`, `action`, `op`, `file`,
      `revision`, `set`), never the raw message, so an envelope field doesn't make it `bad-request`;
    - the host defines `require` with `createRequire(import.meta.url)` before embedding
      `GAME_CONFIG_SCRIPT`, and catches anything `handle` throws, with a plain error reply and an
      audit entry;
    - the bounds manifest carries each typed entry's `access` spelled out (plan-schema's parsed
      output), since the edit core reads a missing `access` as read-only.
    - (from the #417 re-review) a test asserts the `NOT_GAME_FILE` regex in iac-templates' game
      agent equals the one in server-agent's `edit.ts`.
  - **Depends:** T8902, T8907.
  - **Accept:**
    - **byte identity:** without a typed entry, every existing game fixture plan renders as the
      snapshots, byte for byte, with the same hashes. That covers `game-agent.mjs`, the manifest
      (version 1), Compose and the deploy steps;
    - **typed mode:** with a typed entry, the script embeds `GAME_CONFIG_SCRIPT`, routes `op`
      requests with Node's `fs` and the container's running state, and the hello carries `config`;
    - **manifest versions:**
      - the typed-mode script loads only `schemaVersion: 2` bounds, and the legacy-mode script only
        version 1;
      - given the other version, each stays down and reports a plain error saying to apply the
        newest plan (one test each);
    - **game updates:** a typed patch or rollback while `updateInFlight` is set gives `busy` and
      writes nothing. A typed read is still served;
    - **the manifest:** `gameAgentManifestVersion` gives 2 with a typed entry. The manifest at the
      largest grants the schema allows stays under 48 KiB (SC-8908);
    - **the native check at `game-agent.ts:269`:** it handles typed entries (tokens checked by their
      own rule), while legacy entries keep `NATIVE_CONFIG_KEY`;
    - **the recovery folder:**
      - the mount `./game-config-recovery/<dataDir>:/game-config-recovery` appears only with typed
        entries;
      - it is in `opscrew-game-agent` only, never in `app` or its workers;
      - `gameAgentFolders` creates it with `mkdir -m 0700` for the deploy upload and the restore
        drill, only with typed entries;
    - **through `handleAction` on the Arma Reforger fixture:**
      - read, patch, a stale patch, concurrent patches (`busy`) and rollback;
      - each injected fault;
      - the `/proc/self/fd` check against a parent folder swapped for a link;
    - **legacy requests:**
      - a legacy request on a legacy entry writes the same bytes as `game-agent-0.2.17.mjs` does;
      - a legacy request on a typed entry, and a typed request on a legacy entry, are refused;
    - **the older agent:** `game-agent-0.2.17.mjs` given each typed request writes nothing;
    - **an owner mismatch** is refused with the owner named, as today;
    - **the approval note and the design summary:**
      - `gameAgentApprovalNote` and a separate design-summary line in `run.ts` list every typed file
        with its read-write fields, with a test for each;
      - both are unchanged without typed entries;
      - `gameServerBoundsDisclosure` is unchanged in every case, so the manifest doesn't grow;
    - **audit entries:** op, file, pointers, adapter, outcome, code and `restartRequired`, never a
      value.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** xhigh.

- [x] T8909 [P] Native LinuxGSM: typed mode in the agent and the data helper
  - **Owns:**
    - `packages/iac-templates/src/runtime/native-game-agent-script.ts` and `native-game-data.ts`,
      with their tests;
    - in `packages/connectors/ssh-host/src/native-game-agent.ts`, the typed bounds checks only, with
      its tests;
    - a committed copy of today's rendered native script, for the older-agent test.
  - **Reads:** D4, D6, D7, D8; spec FR-8920 to FR-8932, FR-8934; research.md R5, R6, R7.
  - Accept also (from the #417 review, 2026-12-17):
    - the host passes `handle` only the request's keys (`requestId`, `action`, `op`, `file`,
      `revision`, `set`), never the raw message, so an envelope field doesn't make it `bad-request`;
    - the host defines `require` with `createRequire(import.meta.url)` before embedding
      `GAME_CONFIG_SCRIPT`, and catches anything `handle` throws, with a plain error reply and an
      audit entry;
    - the bounds manifest carries each typed entry's `access` spelled out (plan-schema's parsed
      output), since the edit core reads a missing `access` as read-only.
  - **Depends:** T8902, T8907.
  - **Accept:**
    - (from the T8902 review, 2026-12-17) `packages/connectors/ssh-host/src/native-game-agent.ts`'s `boundsSchema` accepts typed entries; until then a native plan with one fails at the host step, closed, and the connector turns the zod error into a plain message;
    - **byte identity:** without a typed entry, the native script, the helper, the host step,
      `scriptSha256`, the installation fingerprint and the host plan's hash are unchanged, byte for
      byte, for every existing fixture;
    - **the agent, in typed mode:**
      - it checks the request's shape and grant;
      - patches and rollbacks set the existing `mutating` flag, and a read doesn't. A patch during
        `game-update` or `world-backup` gives `busy`;
      - the typed-mode script loads only `schemaVersion: 2` bounds, and the legacy-mode script only
        version 1. Given the other version, each stays down with a plain error saying to apply the
        newest plan;
      - it passes the request and the revision key to the helper on standard input, never in an
        argument or the environment. A test records the helper's argv and environment;
      - it returns only typed, validated fields from the helper's output;
    - **the running state:** an unprivileged `/usr/bin/systemctl is-active <unit>`, without sudo.
      No new sudoers line appears in any rendered output;
    - **the helper:**
      - it loads the root-owned bounds again and refuses any request outside them;
      - it runs the edit core under `serverfiles`;
      - it keeps its recovery copy in `/srv/gamesrv/<app>/.opscrew-config-recovery`, outside the
        data root;
    - **on the Arma Reforger fixture** at `armarserver_config.json`:
      - read, patch, stale and concurrent patches, and rollback;
      - each injected fault;
    - **legacy requests:** the legacy `--data` request writes the same bytes as today;
    - **the older agent:** the older native script refuses each typed request without writing;
    - **request size:** the largest patch request and read reply fit the 64 KiB limits (`MAX_BYTES`,
      `maxBuffer`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host`.
  - **Effort:** xhigh.

## Wave 4: SecOps, the guide, the container test

- [x] T8910 [P] SecOps rules for typed grants
  - **Owns:** `packages/secops/src/policies/game-server.ts` and its test.
  - **Reads:** spec FR-8905 to FR-8909, FR-8941.
  - **Depends:** T8902.
  - **Accept:**
    - one block per rule, each naming the field and saying to drop it or make it `read`;
    - a plan with only legacy entries gets the same findings as today (a snapshot);
    - the existing `config-edit` check counts typed entries as named files.
  - **Accept also (review of #427):** the path check (`game-server.ts`, about line 346) passes the
    entry's `format` to `gameServerWritableConfigPathIssue`, so a typed `.json` entry isn't refused;
    one test provisions a typed native plan and one a typed Docker plan through
    `requireValidGameServerPolicies` (today both fail closed).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/secops`.
  - **Effort:** medium.

- [x] T8911 [P] The guide
  - **Owns:** `docs/guide/game-server-agent.md`.
  - **Reads:** plan.md "Security model", D1 to D4; research.md R7.
  - **Depends:** T8908, T8909.
  - **Accept:**
    - **typed grants:** the Arma Reforger and ARK examples, the pointer rules, and the name checks,
      saying they back up the review and are not the boundary;
    - **the protocol:** every refusal code and what to do about it;
    - **values:** `sensitive` and `redacted` values. A value that reads as `sensitive` (a rare
      false positive, such as a message of the day that looks like a key assignment) can only be
      changed by hand or with a new plan;
    - **recovery:**
      - recovery and the one-step rollback;
      - where the recovery folder stays when grants or the agent go;
      - how to delete it by hand;
      - (review of #427) if the agent's helper is stopped between the edit's two renames (its 10 s
        limit), the file may be changed while rollback answers `no-recovery`; the agent replies
        "failed", so read the file again before another change;
    - **restarts** and `requireStopped`;
    - **the disclosure,** as the amendment words it;
    - `pnpm lint` passes.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [x] T8912 Both runtimes in containers (Docker-gated)
  - **Owns:** `packages/iac-templates/src/runtime/game-config.docker.test.ts` and its small runner
    script under `runtime/__fixtures__/`.
  - **Reads:** `runtime/agent.docker.test.ts` and `runtime/crypt.docker.test.ts` for the pattern;
    `pins.ts`.
  - **Depends:** T8908, T8909.
  - **Accept:**
    - **runs** only with `OPSCREW_DOCKER_TESTS=1`, and otherwise skips with a clear message;
    - **Docker:**
      - the rendered typed-mode `game-agent.mjs` runs in `IMAGES.nodeAlpine`
        (`packages/iac-templates/src/pins.ts`, `node:24-alpine` by digest) as uid 1000, with a read-only root;
      - a temp data folder holding `armar-server.json` is bind-mounted at `/game-data`, with the
        recovery folder at `/game-config-recovery`;
      - the runner calls its handler for read, patch, a stale patch, rollback, and a patch onto a
        file owned by another uid;
    - **native:**
      - a `debian:bookworm-slim` container, pinned by digest in the test, gets `nodejs` and `sudo`
        from apt, a `deploy` user and a `gamesrv-test` user;
      - the rendered helper is installed root-owned at
        `/usr/local/libexec/opscrew-linuxgsm-data-test`, with the sudoers line the `game-agent`
        step writes;
      - the root-owned bounds go in `/etc/opscrew/game-agent/test/bounds.json`;
      - the rendered agent's typed route runs as `deploy` on `armar-server.json` in
        `/srv/gamesrv/test/serverfiles`, for the same operations;
    - **on both, it checks:**
      - each file's bytes outside the patched spans;
      - the owner and mode after each write;
      - that no temp file is left;
      - that no fixture secret appears in any reply or audit line;
    - **cleanup:** each container and temp folder is removed after the test, pass or fail;
    - **the result** goes in the feature's pull request. A live run on a real game server is listed
      there as steps for the founder.
  - **Verify:** `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/runtime/game-config.docker.test.ts --maxWorkers=2`.
  - **Effort:** high.

## Wave 5: every catalog game (#565, one pull request, for 0.2.18)

One pull request, `claude/565-config-formats`. The founder confirmed ADR 0043's amendment for it on
2026-12-24. T8918 comes last.

- [x] T8913 The grants: formats, selectors, packed members, session names
  - **Owns:** `packages/plan-schema/src/game-server.ts`, `declared.ts` and their tests, the generated
    JSON schemas; `packages/secops/src/policies/game-server.ts` and its tests.
  - **Reads:** spec.md FR-8960 to FR-8964, FR-8966, FR-8969; plan.md D9 to D12, D15.
  - **Accept:** each new format's extensions and pointer shape; the name checks on XML's last step
    and on packed members; the console-command names of `cvars`; the three session names; every
    refusal says what to change; no plan without the new shapes changes a byte.
  - **Effort:** high.
- [x] T8914 The `cvars` adapter, and `//` comments in `keyvalue`
  - **Owns:** `packages/server-agent/src/game-config/cvars.ts`, `keyvalue.ts` and their tests and
    fixtures.
  - **Accept:** FR-8963, FR-8970, D11; one fixture in the shape of each engine D11 names; an attempt to break
    out of a value is refused; `keyvalue` files without `//` read and write as before.
  - **Effort:** high.
- [x] T8915 The `xml` and `yaml` adapters
  - **Owns:** `packages/server-agent/src/game-config/xml.ts`, `yaml.ts`, their tests and fixtures;
    `yaml` as a dev dependency there (approved).
  - **Accept:** FR-8961, FR-8962, D9, D10; the randomized comparison with the `yaml` library (seeded, at
    least 5,000 documents, under a minute); the shapes of 7 Days to Die, Barotrauma, Stationeers and
    MTA (XML), and of `spigot.yml`, `bukkit.yml`, `config/paper-global.yml` and Waterfall (YAML).
  - **Effort:** high.
- [x] T8916 Packed values, and the assignment formats `armacfg`, `sii`, `lua`, `toml`
  - **Owns:** `packages/server-agent/src/game-config/packed.ts`, `ini.ts`, `assignments.ts` and their
    tests and fixtures.
  - **Accept:** FR-8964, FR-8969, SC-8910, D12, D15; the shapes of `PalWorldSettings.ini` and of each
    game FR-8969 names.
  - **Effort:** high.
- [x] T8917 Both runtimes, the approval and the guide
  - **Owns:** `packages/server-agent/src/game-config/edit.ts`, `adapter.ts`, `values.ts`, `main.ts`, the
    generated fragment; `packages/iac-templates/src/runtime/*game*`; `packages/connectors/ssh-host/src/native-game-agent.ts`;
    `packages/agents/src/design/run.ts`; `docs/guide/game-server-agent.md`; the Docker-gated test
    (`runtime/game-config.docker.test.ts`).
  - **Accept:** FR-8967, FR-8968, D14; the hello lists the new formats; the approval note and the
    design summary name them; the containers test covers one file of each new format on both
    runtimes; the guide replaces its list of unsupported formats, says what a later `exec` does, and
    that a start parameter wins over the file.
  - **Effort:** high.
- [x] T8918 One exact file in the game user's home
  - **Owns:** the files of T8913 and T8917, for `root` alone.
  - **Accept:** FR-8965, SC-8911, D13; the approval shows the full path.
  - **Effort:** high.

## Wave 6: games nobody described (#565)

One pull request, `claude/565-any-game`, after wave 5 is merged. T8919 to T8921 don't change the safety model
(D17). T8922 and T8923 follow the amendment of ADR 0043 that the founder confirmed on 2026-12-24.

- [ ] T8919 `list()` in every adapter, the format's detection, and the read from the server
  - **Owns:** `packages/server-agent/src/game-config/`, a new `packages/agents/src/game-settings/`
  - **Accept:** FR-8979 to FR-8982; SC-8913. The list and the plan's checks agree on every setting of the
    fixtures.
  - **Effort:** high.
- [ ] T8920 200 settings per file, and reads of named ones
  - **Owns:** `packages/plan-schema/src/game-server.ts`, `packages/server-agent/src/game-config/edit.ts`,
    both agents' request checks, SecOps' rule
  - **Accept:** FR-8985; the bounds manifest and the reply stay below their limits at the extreme.
  - **Effort:** high.
- [ ] T8921 The command, the MCP tool, the declaration and the guide
  - **Owns:** `packages/cli/src/commands/game.ts`, `packages/mcp-server/src/tools/`,
    `packages/plan-schema/src/declared.ts`, `docs/guide/game-server-agent.md`
  - **Accept:** FR-8979, FR-8980, FR-8983, FR-8984, FR-8986, SC-8912; the containers test on both runtimes. The JSON's shape goes
    into `contracts/game-settings.md` here, for the hosted dashboard.
  - **Effort:** high.
- [ ] T8922 A missing INI section and a missing file
  - **Owns:** `packages/server-agent/src/game-config/`, both agents' write and rollback paths, the approval note
  - **Accept:** FR-8987, FR-8988, D18; Insurgency: Sandstorm's empty `Game.ini` and The Front's missing file.
    Tests for a folder that is a link, a file that appears between read and write, and the rollback. The
    containers test on both runtimes.
  - **Effort:** high.
- [ ] T8923 The `unturned` and `miniyaml` formats
  - **Owns:** `packages/server-agent/src/game-config/`, the formats' list in `packages/plan-schema`, the guide
  - **Accept:** FR-8989, FR-8990; the shapes of Unturned's `Config.txt` and OpenRA's `settings.yaml` as the games
    write them, round trips that change only the patched values, and the heap test.
  - **Effort:** high.
