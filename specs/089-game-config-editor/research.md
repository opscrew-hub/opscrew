# Research: Approved game config reads and edits across runtimes (089)

**Date:** 2026-12-16 · **Issue:** #392 · **Catalog side:**
[opscrew-hub/templates#46](https://github.com/opscrew-hub/templates/issues/46) · **Sources:** the
OpsCrew code at `origin/main` (360d7a381), npm's registry, each library's own repository, and
LinuxGSM's own repositories. Nothing else.

## R1. What `config-edit` does today

- **The grant.** `plan.gameServer.agent.writableConfigs` lists files by relative path, each with
  `allowedKeys` (`packages/plan-schema/src/game-server.ts`).
  - The path must end in `.properties`, `.ini`, `.cfg`, `.conf` or `.txt`
    (`ALLOWED_GAME_CONFIG_EXTENSIONS`), "so config-edit never corrupts structured files like JSON or
    YAML".
  - Key names that look like secrets are refused (`isSecretGameConfigKey`).
  - SecOps repeats the checks (`packages/secops/src/policies/game-server.ts`).
- **The request.** `{ action: "config-edit", path, updates: { <key>: <value> } }`. The reply is
  `{ ok, requestId }`. There is no read: the caller never learns the current values.
- **The edit.** One shared line patch, `GAME_CONFIG_PATCH`
  (`packages/iac-templates/src/runtime/game-agent-script.ts`). It replaces the first `key=value`
  line for each key and appends the keys it didn't find. Both runtimes use it.
- **Docker.** The agent (`renderGameAgentScript`) runs on Node 24 (`node:24-alpine`) as the deploy
  uid, with a read-only root, and edits in process.
  - `/game-data` is mounted read-write only when `config-edit` is allowed.
  - It opens with `O_NOFOLLOW | O_NONBLOCK`, refuses anything but a regular file, keeps the mode,
    and refuses an owner or group change.
  - It writes a temp file in the same folder, fsyncs and renames. It does not fsync the folder.
  - The script, `game-agent/game-agent.mjs`, ships with each deploy from the repository's workflow.
    No plan binds it by hash.
- **Native LinuxGSM.** The agent (`renderNativeGameAgentScript`) runs as `deploy` under Debian's or
  Ubuntu's `nodejs`. The `game-agent` host step checks for Node 18.15 or newer
  (`packages/connectors/ssh-host/src/native-game-agent.ts`).
  - The host step records the script's `scriptSha256` and an installation fingerprint (lines 308 to
    321). So any byte of the script is part of the host plan's hash.
  - The agent only validates the request. It then runs the root-owned helper
    `opscrew-linuxgsm-data-<app>` through `sudo` as `gamesrv-<app>`, with the request on standard
    input (`NATIVE_GAME_DATA` in `native-game-data.ts`).
  - The helper reads the root-owned bounds again and checks every path segment is a real folder. It
    reads at most 1 MiB. It refuses non-UTF-8, NUL, a lone CR and continued lines, and values with
    control characters or a trailing backslash. It checks inode, device and ctime before the rename.
  - Its data root is `/srv/gamesrv/<app>/serverfiles`.
  - One global `mutating` flag refuses a second changing action at once ("Another game action is in
    progress").
  - The running state comes from `sudo -n systemctl is-active <unit>`.
- **Size limits.**
  - The native agent caps its bounds file, its requests and the helper's output (`maxBuffer`) at
    64 KiB.
  - `ssh-host` caps `boundsJson` at 65536 characters.
  - The Docker agent caps an inbound WebSocket message at 64 KiB.
- **The manifest.** `schemaVersion: 1` in both runtimes. Both agents refuse any other version.
- **The hello.** `{ type: "hello", app, environment, actions }`. No capability field.

Both runtimes already run JavaScript on the server, under Node. Parsing can run on the server, in
the agent (Docker) or the helper (native), with no shell parsing and no new runtime.

## R2. Where parsing runs

- **On the server, not on the operator's side.** Reads must return only granted fields, so the file
  must be parsed where it lives. Sending the whole file to the operator's side to parse would break
  "never return entire private files". The revision check and the atomic write also need the bytes
  on the server.
- **One source, two hosts.**
  - The adapters are written once in TypeScript and bundled with esbuild into one generated script
    fragment.
  - `packages/server-agent/scripts/gen-bundle.ts` already does this for the server agent and the
    storage link verifier. Its bundles are unminified, use Node built-ins only and are committed,
    and a test fails when one is stale.
  - A third output carries the adapters. Both game agent renderers embed it, the way they embed
    `GAME_REDACTOR` today.
- **Only when the plan has typed entries.** The native host plan hashes the agent script (R1).
  Embedding the fragment always would change every native host plan's hash and every Docker agent
  file. So the renderers embed the fragment and the typed routes only when the bounds have a typed
  entry. Without one, both scripts render byte for byte as today.
- **Target.** Node 18 (the native floor), so the bundle uses nothing newer. Docker's Node 24 runs it
  too.
- **No install on the server.** A library the adapters use is bundled into the fragment. Nothing is
  downloaded on the server.
- **How a changed adapter arrives.**
  - **Natively,** the host plan binds the agent script by its SHA-256, so a changed adapter comes
    only with a new approved host plan.
  - **In Docker,** `game-agent.mjs` ships with each deploy, like the rest of the rendered runtime
    files. A changed adapter comes with a new OpsCrew version and the next deploy. The bounds, which
    the plan binds, are unchanged.

## R3. Formats and libraries

Checked on npm's registry and each project's repository on 2026-12-16.

| Library | License | Latest | Repo last push | What it keeps |
|---|---|---|---|---|
| `jsonc-parser` (Microsoft) | MIT | 3.3.1 (2024-06-24); 4.0.0-next.2 (2026-06-16) | 2026-12-14 | Everything. `parseTree` gives offsets; `modify` + `applyEdits` change one value and leave every other byte. No dependencies. |
| `ini` (npm) | ISC | 7.0.0 (2026-05-08) | 2026-12-11 | Not comments: its readme says comments are ignored, and `stringify` writes a new file. |
| `dot-properties` | MIT | 1.1.2 (2026-08-31) | 2026-12-05 | Comments through `parseLines`, but `stringify` escapes every line again, so untouched lines can change. |
| `properties-file` | MIT | 5.0.8 (2026-12-10) | 2026-12-12 | Everything: a lossless model and an editor that keeps formatting. ESM only. |
| `js-ini` | MIT | 1.6.0 (2023-02-15) | — | Not maintained. |

### JSON

- **Keep every other byte.** `JSON.parse` followed by `JSON.stringify` is not enough. It:
  - reorders integer-like keys;
  - loses precision past 2^53 (Steam ids);
  - rewrites `1.0` as `1`;
  - drops duplicate keys;
  - reformats the whole file.

  The editor must replace only the byte span of each changed value.
- **Choice: `jsonc-parser`, bundled** (approved by the lead, 2026-12-16).
  - It is the parser VS Code uses for its settings. It gives value offsets, its edit API changes
    only the edited span, and it has no dependencies.
  - It runs strict: `disallowComments: true`, `allowTrailingComma: false`, and any parse error is a
    refusal. A file with comments or trailing commas is refused as unsupported (JSONC and JSON5 are
    not in v1).
- **Our own checks on top.**
  - **Duplicates:** a key repeated in any object along the pointer, not only the last one, makes the
    field `ambiguous`.
  - **Arrays:** a path that passes through an array is refused.
  - **Writing:** the new value is written with `JSON.stringify`. Then the whole result is parsed
    again and compared with the original tree: every value but the changed ones must be the same.

### INI, properties and key=value

- **Choice: our own line adapters.** These formats are line-oriented, and the change is one value on
  one line.
  - No maintained INI library on npm keeps comments.
  - `properties-file` would do for properties, but one small line scanner serves all three formats
    and shares its checks with today's key=value patch.
  - So no dependency is needed.
- **INI.**
  - Each line is one of: blank, a comment (`;` or `#` first), a section header `[name]`, or
    `key=value` (spaces around `=` kept as they are). Any other line makes the file mixed, and it is
    refused.
  - Keys before the first section are global. Section names match without regard to case. A section
    that appears more than once counts as one.
  - A granted key found twice in its section, or found again with other letter case, is ambiguous
    and refused.
  - Unreal's array lines (`+Key=`, `-Key=`, `.Key=`, `!Key=`) are kept but can't be granted.
  - Writing keeps the key, the spacing and the line ending. When the old value was in double quotes,
    the new one is too, and `"` in the new value is refused. A value may not start or end with
    whitespace or hold `;` or `#`, because some readers cut inline comments there.
- **Properties** (Java's `Properties.load` rules).
  - **Reading:**
    - the separators are `=`, `:` or whitespace;
    - comments start with `#` or `!`;
    - a line ending in an odd number of backslashes continues on the next line, and the two are
      parsed as one logical line;
    - a granted key on a continued line is refused; other continued lines are kept as they are.
  - **Writing:** `\`, a leading space and every non-ASCII character are escaped, the last as
    `\uXXXX`. Java's ISO-8859-1 reader and a UTF-8 reader both read that the same way.
- **key=value.**
  - Lines are blank, a comment (`#` or `;` first), or `key=value`. Anything else makes the file
    mixed, and it is refused.
  - No escapes. The value is written as it is, after the same single-line checks as today.
  - The typed adapter is new. The legacy `updates` request keeps `GAME_CONFIG_PATCH` unchanged.
- **Common to all three.**
  - UTF-8 only, and a BOM is kept.
  - At most 1 MiB. No NUL, and a lone CR is refused.
  - The file's own line ending (LF or CRLF) is kept, and an added line uses it.
  - The final newline is kept, or kept missing.

### Formats that stay unsupported

These are refused. The catalog records them as `unsupported`, with a reason:

- YAML, TOML and XML (no adapter yet);
- JSONC and JSON5 (comments, trailing commas);
- Lua (Project Zomboid's `SandboxVars`);
- Source `server.cfg` (a script of console commands);
- shell-sourced files, such as LinuxGSM's own instance configs in `lgsm` and `config-lgsm`, which
  bash sources, and its `secrets-*` files;
- anything binary.

A script or a sourced file is never parsed as data, because the game or LinuxGSM runs it. Typed
entries refuse folders named `lgsm` or `config-lgsm` and files named `secrets-*` by path.

Legacy entries already have these refusals from a core change that lands on `main` before this
feature, and this feature keeps them. That change also makes both agents check legacy values: a
string of at most 1024 characters, with no control characters and none of
`` $ ` \ ; | & < > " ' ``.

An aggregate value, one string that packs many settings, is also unsupported. Palworld's
`OptionSettings=(…,AdminPassword="…",…)` is the example. It can't be granted field by field, and it
may hold secrets (R10).

## R4. Arma Reforger, the regression fixture

- **Where LinuxGSM puts it.** LinuxGSM `v26.6.0`,
  `lgsm/config-default/config-lgsm/armarserver/_default.cfg`:
  - `servercfgdir="${serverfiles}"`;
  - `servercfg="${selfname}_config.json"`;
  - `servercfgdefault="server.json"`;
  - it starts the game with `-config ${servercfgfullpath}`.
- **The path differs by runtime.**
  - **Natively,** the data root is `serverfiles`, so the file is `armarserver_config.json`.
  - **In the LinuxGSM Docker image** (`LGSM_SERVERFILES=/data/serverfiles`, per the templates repo's
    overlays), it is `serverfiles/armarserver_config.json` under the data folder.
  - The catalog records both (templates#46).
- **The default** is `GameServerManagers/Game-Server-Configs`, `armar/server.json` at
  `ab4b0d0989d8e7446906b19349545d3cdba369b4`.
  - **Format:** strict JSON, 4-space indents, and one irregular `"admins" : []`.
  - **Depth:** it nests to three levels, as in `game.gameProperties.serverMaxViewDistance`.
  - **Secrets:** `rcon.password`, `game.passwordAdmin` and `game.password`.
  - **Ports:** `bindPort`, `publicPort`, `a2s.port`, `rcon.port`.
  - **Arrays:** `admins`, `mods`, `rcon.blacklist`.
- **The fixture** copies its shape with fake values. A test proves three things:
  - patching `/game/maxPlayers` and `/game/gameProperties/disableThirdPerson` changes only those
    bytes;
  - `"admins" : []` stays as it is;
  - `/rcon/password` and `/game/passwordAdmin` are never returned.

## R5. The revision

- **Not a bare hash.** A plain SHA-256 of a file that holds a password lets anyone with the revision
  test guesses offline when the rest of the file is known. So the revision is an HMAC.
- **What it is.** `r1.` + hex(HMAC-SHA-256(key, file bytes)). The key is 32 random bytes the agent
  makes when it starts and keeps in memory.
  - **Docker:** the agent computes it in process.
  - **Native:** the agent passes the key to the helper on standard input with each request, never
    in an argument or the environment.
- **When the agent restarts,** every revision changes. A patch with an old revision is refused as
  stale, and the caller reads again. That is the safe outcome.
- **The recovery record** (R7) stores plain SHA-256 values. It stays on the server, readable only by
  the file's owner.

## R6. Atomic writes

The same steps in both runtimes, under the file owner's uid. The file-system calls go through an
injected port, so tests can fake each fault.

1. **One change at a time.** Patches and rollbacks are changing actions:
   - natively, the agent's existing global `mutating` flag refuses a second one at once (`busy`);
   - the native flag also covers `game-update` and `world-backup`;
   - in Docker, the typed code keeps one flag of the same kind, and also refuses while
     `updateInFlight` is set;
   - a typed `read` doesn't change anything and isn't blocked.
2. **Open and read.** Open the file with `O_NOFOLLOW | O_NONBLOCK` and refuse anything but a regular
   file with one link. Read it, at most 1 MiB. Note inode, device, size, mode, uid, gid and ctime.
3. **Check the revision.** Then parse, patch and validate (R3) in memory.
4. **The temp file.** Create `<file>.tmp-<random>` in the same folder with
   `O_CREAT | O_EXCL | O_NOFOLLOW`, mode 0600. Refuse if its uid or gid differs from the file's.
   Write it, `fchmod` it to the file's mode, and `fsync` it.
5. **The new recovery copy** (R7). Write the old bytes and their record under a temporary name in
   the recovery folder, and `fsync` them. The previous copy stays in place for now.
6. **Has the file changed?** `lstat` the file again. If inode, device, size or ctime changed, the
   game wrote it meanwhile: remove the temp file and refuse with `changed-during-write`.
7. **Swap.** `rename` the temp file over the file. Then `fsync` the folder: open it read-only and
   fsync it. Only after the file's rename succeeds, rename the new recovery copy and its record over
   the old ones, and `fsync` the recovery folder.
8. **Read back.** The file must hash to the bytes written. If it doesn't, the game wrote it right
   after the rename. Leave the file as it is and report `changed-after-write`. Restoring the copy
   would erase both writes.

**After every open** (the file, the temp file, the folder), check that `/proc/self/fd/<fd>`
resolves inside the expected root. With `console: linuxgsm` in Docker, the game runs as the deploy
uid and could swap a parent folder for a link between the checks. The check is behind the port and
skipped in tests on Windows.

**When something fails:**
- **Before the rename,** the temp file and the new recovery copy are removed. The file is
  unchanged, and so are the old recovery copy and its record. The same holds for every refusal.
- **A crash** can leave a temp file. The next edit of that file removes temp files that match the
  agent's own pattern, are regular files and belong to the same uid.

**Who writes:**
- **Docker:** the agent, as the deploy user. The game's files belong to the deploy user with
  `console: linuxgsm`. Otherwise the edit is refused with the owner named, as today.
- **Native:** the helper, as `gamesrv-<app>`, the files' owner. The agent never touches the files.

**What is left open:**
- **The game.** Between step 6 and step 7 the game could still write the file, and Linux has no lock
  the game would honour. A file the game rewrites while it runs is declared `requireStopped`, and
  the agent then refuses patches while the game runs.
- **A tampered native agent** could skip its own flag and start two helpers at once. Each helper
  still checks the revision and step 6, so the worst case is one lost write inside the granted
  fields.

**The running state:**
- **Natively,** typed requests read it with an unprivileged `systemctl is-active <unit>` (or
  `systemctl show`), which needs no root, so no sudo rule is added.
- **In Docker,** the container's inspect gives it.

## R7. Recovery and rollback

- **One copy per file.** Before each typed patch, the agent keeps the file's old bytes as the file's
  single recovery copy. With it goes a small record: the old and new SHA-256, the time, the request
  id and the changed field paths.
  - The new copy is written under a temporary name first.
  - It replaces the previous copy only after the file's own rename succeeds (R6 steps 5 and 7).
  - A refused or failed patch leaves the previous copy and its record as they were.
- **Where. Docker:** `./game-config-recovery/<dataDir>/` in the app's folder.
  - It is mounted read-write in `opscrew-game-agent` only, never in `app` or its workers, so the
    game can't read it or change it.
  - The deploy creates it with `mkdir -m 0700`. Its files are 0600, owned by the deploy user.
- **Where. Native:** `/srv/gamesrv/<app>/.opscrew-config-recovery/`, mode 0700, files 0600, owned by
  `gamesrv-<app>`.
  - It is outside `serverfiles`, so no grant can name it.
  - The game runs as the same user, so it could change the copy. That is no new reach: it can
    already change the file itself.
- **Rollback** is a typed operation, and the caller names the current revision.
  - It restores the copy only while the file is still exactly what the agent wrote: its SHA-256
    equals the record's new SHA-256.
  - It uses steps 2 to 8 of R6, without step 5: a rollback writes no new copy.
  - Once the copy is in place, it removes the copy and its record.
  - So a rollback undoes one patch, once. Another rollback finds no copy and is refused with
    `no-recovery`.
  - It reports which granted fields changed.
- **What it never does.** It never restores a copy over a file someone else changed since, never
  rolls back automatically, and never returns a copy's bytes to the caller.
- **When typed grants or the agent are removed,** the folder stays where it is.
  - Its copies are bytes of the same files, with the same owner, on the same disk, so they add no
    exposure.
  - The folder goes when the app's folder goes: with a cloud server when it is deleted; in Docker
    on a server the user owns, with the app's folder at any `opscrew destroy` today (bug #433 keeps
    the game's folders without `--delete-data`); on bare-metal LinuxGSM, with the game's folder
    under `opscrew destroy --delete-data`.
  - The guide says how to delete it by hand.

## R8. Older agents and byte identity

- **An older agent never writes for a typed request.**
  - **Today's Docker agent** finds the grant by `request.path`. A typed request names its file in
    `file`, not `path`, so the old agent finds no grant and refuses ("Config file not
    allowlisted").
  - **Today's native agent** refuses any request without an `updates` object.
- **The manifest.** With a typed entry it says `schemaVersion: 2`, and both old agents refuse to
  load it. Without one it stays at version 1, byte for byte.
- **The agent scripts.** Without a typed entry they render byte for byte as today (R2), so existing
  plans keep their hashes and their files.
- **The hello.** A typed-mode agent's hello gains `config: { protocol: 1, formats: { json: 1, ini:
  1, properties: 1, keyvalue: 1 } }`. A caller sends typed requests only to an agent that announces
  them.

## R9. Sizes

The typed grants must fit the 64 KiB limits in R1, with room to spare:

- **Per item:**
  - at most 8 typed files per plan, and 50 fields per file;
  - each pointer at most 256 characters of printable ASCII, with no `"` or `\`, so it needs no
    escape in JSON;
  - `enum` at most 32 values of at most 64 characters each;
  - `string` `maxLength` at most 256, counted in UTF-8 bytes.
- **Stored values outside the limits.** A value that is too long, out of range or not in `enum`
  reads as `invalid`, with no value. It can still be overwritten. So no read returns more than the
  limits allow.
- **In total:** the JSON of all `writableConfigs` stays under 40 KiB. The schema checks it, so the
  rendered manifest stays under about 48 KiB.
- **A read reply at its largest** (50 fields):
  - **each field:** at most 80 bytes of names and fixed values (`pointer`, `type`, `access`,
    `state`, `value`), plus a pointer of at most 256 bytes and a value of at most 256 bytes. That is
    about 592 bytes;
  - **50 fields:** about 28.9 KiB;
  - **the envelope:** the request id, file, format, adapter, revision and flags add under 1 KiB;
  - **total:** about 30 to 31 KiB.
  - **The one extreme:** a value made only of `"` or `\` counts once against `maxLength` but is
    written as two bytes. At 50 such values the reply is about 43 KiB, still under 48 KiB.
- **A patch request** (at most 50 entries of a pointer and a value, sized the same way) is about
  26 KiB, or about 38 KiB at the same escape extreme. Either way it is under the 64 KiB inbound
  limit of both agents.

## R10. Secrets inside a granted value

- **The redactors don't catch everything.**
  - The native redactor knows only the agent's token.
  - The Docker redactor knows the game container's environment values, but its `name=value` pattern
    misses quoted values.
  - Both rewrite innocent text that looks like a token.
- **So a value is checked before it is returned:**
  - **`sensitive`:** a string holding a secret-shaped `name=` or `name:` assignment (any name that
    `isSecretGameConfigKey` matches, quoted or not), or a known secret value. It reads with no
    value. It can't be written, and a patch whose new value would read as sensitive is refused too.
  - **`redacted`:** a string the redactor would change. It reads with no value. A read-write field
    may still be overwritten.
- **The catalog's part.** It classifies aggregate fields as unsupported (R3), so they are not
  proposed at all.
