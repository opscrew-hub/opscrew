# Tasks: 078 Post-quantum age keys by default

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md). The plan's decisions are binding once the lead approves them, and
so are its corrections to the research.

**Numbering**: T7801-T7899.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches the network, a cloud, a model or a real sops or age. sops is the
  fake in `agents/src/secrets/__fixtures__/fake-sops.ts`; age files come from the test encryptor in
  `@opscrew/core/testing`. T7811 is the only step that runs real binaries.
- **Node.js:** tests that need the hybrid kind use `it.skipIf(!agePostQuantumAvailable())` with a
  message naming Node.js 24.15. Tests of the Node.js 22 path ask for the legacy kind explicitly
  (`postQuantum: false`, or `agePostQuantum: false` in the agents' deps), so they run everywhere.
  Report which Node.js ran your Verify.
- **No key literals:** never commit an identity, or a whole recipient copied from anywhere. Keep a
  vector's identity as its 32 bytes in hex and the SHA-256 of its text; keep a 1,959-character
  recipient as its SHA-256 and length. Redaction tests use `fakeSecret("age-pq")`.
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Shared files:** none in this feature. Never edit `tasks.md`, `specs/**`, root configuration
  (`.nvmrc`, `package.json`'s `engines`), a `package.json`'s dependencies or the lockfile. No new
  dependency is needed; if one seems to be, stop and report.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once.
- **Worktrees:** each task gets its own worktree from its dependency's branch. Commit with the
  Co-Authored-By trailer.

**Parallel lanes:**
- Wave 1: T7801, then T7802.
- Wave 2: after T7801, T7804 and T7807 in parallel; T7803 after T7802; T7805 after T7804, then
  T7806.
- Wave 3: T7808 after every task of waves 1 and 2, with T7809 beside it; then T7810 and T7811.

## Wave 1: the keys in `@opscrew/core`

- [ ] T7801 Hybrid key formats, kinds and derivation (the default stays legacy)
  - **Owns:**
    - in `packages/core/src/crypto/age.ts`, everything above `AGE_VERSION`: the HRPs,
      `agePostQuantumAvailable`, `agePostQuantumDefault`, `generateAgeIdentity`, `identityScalar`
      and its hint, `ageRecipientOf`, `isAgeRecipient`, and the new `isAgeIdentity`,
      `ageKeyKind`, `ageIdentities` and `shortAgeRecipient`;
    - a new `packages/core/src/crypto/xwing.ts` with `xwingPublicKey` only, and
      `packages/core/src/crypto/xwing.test.ts`;
    - `packages/core/src/crypto/age.test.ts` (the key tests, not the decryption ones);
    - the age export block of `packages/core/src/index.ts`.
  - **Reads:** design 1, 2; FR-7801-FR-7804, FR-7810, FR-7812 (the hint); research R1, R2, R5, R6;
    the age spec's MLKEM768-X25519 section (`c2sp.org/age`) for the example pair.
  - **Depends:** nothing (the lead's answers to plan Q1-Q5 are in the plan).
  - **Accept:**
    - **SC-7801:** the spec's example identity, kept as its 32 bytes in hex, derives a recipient of
      1,959 characters whose SHA-256 equals that of the spec's example recipient; the identity
      re-encodes to text whose SHA-256 equals that of the spec's example identity, 77 characters;
    - `generateAgeIdentity(random, { postQuantum: true })` gives an upper-case
      `AGE-SECRET-KEY-PQ-1…` identity (77 characters) and a lower-case `age1pq1…` recipient that
      `ageRecipientOf` derives again; `{ postQuantum: false }` gives today's legacy pair, with
      today's X25519 vector unchanged;
    - the default is `agePostQuantumDefault()`, which returns `false` in this task (design 1); a
      test pins that, and T7808 changes it;
    - `postQuantum: true` on a runtime that can't make the key throws `PHASE_PRECONDITION` naming
      Node.js 24.15 (tested by injecting the probe's result, not by running Node.js 22);
    - `agePostQuantumAvailable()` is true on this computer's Node.js 24.22.1 and caches its answer;
    - `ageKeyKind`, `isAgeRecipient` and `isAgeIdentity`: one table test of both kinds and the
      refusals (wrong case, mixed case, bad checksum, wrong HRP, a hybrid payload of 1,215 and
      1,217 bytes, a legacy one of 31 and 33, a recipient where an identity is expected and the
      reverse, surrounding spaces, empty). They decide by form only: a test runs them with the
      probe forced false;
    - `ageIdentities`: every identity line of a key text, both kinds, comments and blank lines
      skipped, CRLF accepted; a bad line throws "not an age identity" without any part of it in
      the message, and the hint names both forms;
    - `shortAgeRecipient`: a hybrid recipient as its first 17 characters, `…` and its last 8; a
      legacy one whole;
    - `AGE_IDENTITY_LINE`'s and the redactor's tests still pass unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/core && pnpm --filter @opscrew/core exec vitest run src/crypto/age.test.ts src/crypto/xwing.test.ts src/redact.test.ts`.
  - **Effort:** high.

- [ ] T7802 Decrypting a copy made for a hybrid key
  - **Owns:**
    - in `packages/core/src/crypto/age.ts`, `unwrapFileKey`, `ageDecryptStream` and the header
      checks they need;
    - in `packages/core/src/crypto/xwing.ts`, `xwingDecapsulate` and `hpkeOpenBase`, with their
      tests in `xwing.test.ts`;
    - the decryption tests in `packages/core/src/crypto/age.test.ts`;
    - `packages/core/src/testing/age.ts` (the test encryptor);
  - **Reads:** design 3; FR-7805; research R1 (encapsulation, the label), R4 (mixed files), R6;
    RFC 9180 sections 4 and 5.1 and the age spec's `mlkem768x25519` stanza section, read before
    coding (plan, design 3's source note).
  - **Depends:** T7801.
  - **Accept:**
    - `ageEncrypt` writes `mlkem768x25519` stanzas for `age1pq1…` recipients and `X25519` stanzas
      for legacy ones, in any mix;
    - **round trips:** a hybrid-only file, a mixed file, and a file for two hybrid recipients, at
      every size the X25519 tests use and in pieces as they write them, open with the matching
      identity alone and with a key file's text (age-keygen's comment lines, CRLF);
    - **several identities:** a key text holding a legacy and a hybrid identity opens a legacy-only
      file and a hybrid-only file;
    - **refusals, unchanged codes:** a file for another hybrid key gives `SECRETS_KEY_REJECTED`
      without the identity in the message; a hybrid stanza with a wrong argument count, an `enc`
      that is not canonical base64 or not 1,120 bytes, or a body that is not 32 bytes gives
      `ARTIFACT_INVALID`; each damage case the X25519 tests refuse is refused for a hybrid file
      too, and no byte of a chunk whose tag fails is written;
    - **an X25519 share of low order** in the hybrid `enc` counts as not this key's stanza;
    - **Node.js 22 path:** with the probe forced false, a key text whose identities are all hybrid
      throws `PHASE_PRECONDITION` naming Node.js 24.15 at once, and one that also holds a legacy
      identity still opens a legacy file;
    - `xwingDecapsulate` agrees with an encapsulation built in the test from Node.js's
      `crypto.encapsulate` and X25519 (the combiner's inputs in the plan's order).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/core && pnpm --filter @opscrew/core exec vitest run src/crypto/age.test.ts src/crypto/xwing.test.ts`.
  - **Effort:** xhigh.

## Wave 2: the callers

- [ ] T7803 Restore with either kind of key
  - **Owns:**
    - in `packages/agents/src/secrets/restore.ts`, `identityOf`; `restore.test.ts`;
    - `packages/agents/src/secrets/__fixtures__/fake-sops.ts`;
    - one new test in `packages/agents/src/snapshot/restore-offsite.test.ts`.
  - **Reads:** design 4; FR-7804, FR-7806; spec US2 2-5; research R3 (`SOPS_AGE_KEY`).
  - **Depends:** T7801; T7802 for the off-site test.
  - **Accept:**
    - `identityOf` returns every identity line of the key text, checked by form
      (`ageIdentities`), joined by newlines; `restoreRecoveryCopy` registers each with the
      redactor;
    - a copy sealed (by the fake sops) to a hybrid recipient restores with a hybrid key file, with
      `--from-env`'s text, and with a key file holding the old legacy key and the new hybrid one; a
      legacy copy restores with that same two-key file;
    - with `agePostQuantumAvailable` forced false, a hybrid key passes the check and reaches sops
      (the fake records `SOPS_AGE_KEY`'s lines);
    - a wrong key still stops with `SECRETS_KEY_REJECTED` and nothing written;
    - the fake sops opens an entry when any line of `SOPS_AGE_KEY` derives one of its recipients;
    - **the off-site copy:** an object encrypted by the test encryptor to a hybrid recipient
      restores through `bucketDecrypted` with a key file holding both kinds.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/secrets/restore.test.ts src/snapshot/restore-offsite.test.ts`.
  - **Effort:** medium.

- [ ] T7804 One kind per copy
  - **Owns:**
    - in `packages/agents/src/secrets/store.ts`, `checkedRecipients` (and exporting `sealedTo` if
      T7805 needs it);
    - in `packages/agents/src/secrets/copy.ts`, `newKey`, `checkRecipient`,
      `refreshRecoveryCopy`'s first-key block, and `rotateRecoveryKey`'s backup and new key;
    - in `packages/agents/src/context.ts`, the optional `agePostQuantum` field of `PhaseDeps`;
    - `packages/agents/src/secrets/copy.test.ts`, `store.test.ts`, and one test in
      `packages/agents/src/rotate/addons.test.ts`.
  - **Reads:** design 1 (`agePostQuantum`), 5; FR-7802, FR-7807; spec US3 3-4; research R4.
  - **Depends:** T7801.
  - **Accept:**
    - `newKey` asks core for `deps.agePostQuantum` when set, else core's default;
    - **the first copy:** a hybrid main key (new or the user's own) with a legacy backup, and the
      reverse, is refused before sops runs or a key file is written, with a message that names
      which key is which kind (recipients only through `shortAgeRecipient`); same-kind pairs
      pass, as do single keys of either kind;
    - **`rotateRecoveryKey`:** with `agePostQuantum: true`, a kept legacy backup is refused before
      the key file is written or sops runs, and the message names `--backup age1pq1…` and
      `--no-backup`; `--no-backup` and a hybrid `--backup` proceed, and `.sops.yaml` then names
      only hybrid recipients; with `agePostQuantum: false`, the same rule holds the other way
      round; the existing "older commits" note stays;
    - `publishRotatedKey` after that refusal leaves `credentials.yaml`'s record and the generated
      values as they were (one test in `addons.test.ts`);
    - **`readCopyRule`:** a rule, and a copy's metadata, naming a legacy and a hybrid key is
      refused as `ARTIFACT_INVALID`, with `opscrew rotate recovery-key` (and `--app` for a further
      app) in the hint; a rule of two hybrid keys and one of 1,959-character keys is accepted;
    - every existing test in `src/secrets` and `src/rotate` passes.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/secrets src/rotate/addons.test.ts`.
  - **Effort:** high.

- [ ] T7805 The legacy warning and the copy's kind in every status
  - **Owns:**
    - in `packages/agents/src/secrets/copy.ts`, `RecoveryStatus`, `recoveryStatus`,
      `recoveryStatusLines`, a new `legacyKeyWarning`, and the `warning` that
      `refreshRecoveryCopy` returns after writing a copy;
    - in `packages/agents/src/status/certificates.ts`, `copyLines`;
    - their tests in `copy.test.ts` and `status/certificates.test.ts`, and the assertions on these
      lines in `packages/cli/src/commands/{status,secrets}.test.ts` and
      `packages/mcp-server/src/tools/{status,secrets}.test.ts`.
  - **Reads:** design 6; FR-7808, FR-7809; spec US3 1-2; the existing "behind" warning as the
    wording's model.
  - **Depends:** T7804.
  - **Accept:**
    - `recoveryStatus` gives `kind` from the copy's sealed recipients;
    - `secrets status`'s and MCP's lines and `opscrew status`'s copy line name the kind
      ("2 keys can open it (post-quantum)");
    - a legacy copy gets `legacyKeyWarning` in each of the three, once: what age 1.4 warns about in
      one sentence, `opscrew rotate recovery-key --key-out <path>` with `--app`/`--env` when the
      command needs them, and today's "older commits" note; with the probe forced false, it says
      to update Node.js to 24.15 or later first;
    - a hybrid copy and no copy get no warning;
    - `refreshRecoveryCopy`'s `warning` holds the same text when it writes a copy sealed to a
      legacy key (the first copy on the Node.js 22 path, a user's own legacy key, a later update),
      joined with any other warning as today;
    - no line holds an identity or a whole hybrid recipient.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew --filter=@opscrew/mcp-server && pnpm --filter @opscrew/agents exec vitest run src/secrets src/status/certificates.test.ts && pnpm --filter opscrew exec vitest run src/commands/status.test.ts src/commands/secrets.test.ts && pnpm --filter @opscrew/mcp-server exec vitest run src/tools/status.test.ts src/tools/secrets.test.ts`.
  - **Effort:** medium.

- [ ] T7806 Each environment's copy follows its app's rule
  - **Owns:** in `packages/agents/src/secrets/copy.ts`, `refreshRecoveryCopy`'s up-to-date check
    (`:303` today); its tests in `copy.test.ts`.
  - **Reads:** design 7; FR-7811; spec US3 5; `readCopyRule`, `sealedTo`.
  - **Depends:** T7805 (same file).
  - **Accept:**
    - a copy whose files are unchanged but whose sealed recipients differ from its rule's (as sets)
      is encrypted again to the rule's recipients, with the folder copy, the record and the files
      for the pull request, as for a changed file;
    - the case of US3 5: after `rotateRecoveryKey` in prod, refreshing staging re-encrypts
      staging's copy to the new keys;
    - a copy whose recipients equal its rule's, in another order, stays as it is;
    - a copy with no rule of its own (an older repository, `own: false`) behaves as today.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/secrets src/rotate/addons.test.ts`.
  - **Effort:** medium.

- [ ] T7807 The texts: both forms, short recipients, mixing caught early
  - **Owns:**
    - in `packages/cli/src/commands/secrets.ts`, the paste prompt's text;
    - in `packages/cli/src/commands/provision.ts`, `checkRecipients`;
    - in `packages/cli/src/ui/recovery.ts`, `askRecipient`'s validation and `recoveryOptions`'
      backup prompt, and a new `packages/cli/src/ui/recovery.test.ts`;
    - in `packages/agents/src/provision/git-platform.ts` and `publish.ts`, only the "encrypted to
      your own age key" lines;
    - in `packages/mcp-server/src/tools/secrets.ts`, `backup`'s description;
    - the matching assertions in `packages/cli/src/commands/{provision,secrets}.test.ts` and
      `packages/agents/src/provision/{git-platform,publish}.test.ts`.
  - **Reads:** design 5 (the CLI part), 8; FR-7807, FR-7810, FR-7812; spec US4.
  - **Depends:** T7801 (in parallel with T7804).
  - **Accept:**
    - the paste prompt and the `--recipient` hint name `AGE-SECRET-KEY-PQ-1…` and
      `AGE-SECRET-KEY-1…`;
    - `--recipient age1pq1…` is accepted; two `--recipient` values of two kinds are refused before
      anything runs, and so is one `--recipient` of the other kind than the key `--key-out` makes
      (core's default kind); neither refusal repeats a value;
    - the first-copy prompts accept a hybrid key, and refuse a backup of the other kind than the
      main key with a line that says which kind to paste (a prompt test with fake prompts);
    - the two provision messages show `shortAgeRecipient`, and a test checks that the message
      doesn't contain the recipient's first 18 characters (SC-7805);
    - the texts that say a recipient "starts with age1" stay as they are.
  - **Verify:** `pnpm turbo run typecheck --filter=opscrew --filter=@opscrew/agents --filter=@opscrew/mcp-server && pnpm --filter opscrew exec vitest run src/commands/provision.test.ts src/commands/secrets.test.ts src/ui/recovery.test.ts && pnpm --filter @opscrew/agents exec vitest run src/provision/git-platform.test.ts src/provision/publish.test.ts && pnpm --filter @opscrew/mcp-server exec vitest run src/tools/secrets.test.ts`.
  - **Effort:** medium.

## Wave 3: the default, the guide and the gate

- [ ] T7808 Hybrid keys by default
  - **Owns:**
    - in `packages/core/src/crypto/age.ts`, `agePostQuantumDefault` (now
      `agePostQuantumAvailable()`), and its test in `age.test.ts`;
    - the assertions that assume a legacy key: `packages/agents/src/provision/git-platform.test.ts`
      (`:1259`, `:1400`), `packages/agents/src/secrets/actions-state.test.ts:97`,
      `packages/cli/src/commands/provision.test.ts` (`:496`, `:567`), `rotate.test.ts:122`,
      `secrets.test.ts:50`, `packages/mcp-server/src/tools/deploy.test.ts:340` and
      `secrets.test.ts:47`, and any other the Verify run shows.
    - from T7805: `secrets/copy.test.ts`'s `withFirstCopy` and the `recoveryStatus` test still use
      core's default kind and a default (legacy) backup; give them an explicit kind.
  - **Reads:** design 1; FR-7802; spec US1.
  - **Depends:** T7802-T7807 merged.
  - **Accept:**
    - on Node.js 24.15 or later, a first provision with `--key-out`, an Actions run's sealed key,
      `rotate recovery-key` and the MCP deploy tool make hybrid keys; each changed assertion
      checks the kind the runtime makes (`AGE_IDENTITY_LINE` plus `ageKeyKind` against
      `agePostQuantumAvailable()`), so it passes on Node.js 22 too;
    - no other production code changes; every suite below passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core --filter=@opscrew/agents --filter=opscrew --filter=@opscrew/mcp-server`.
  - **Effort:** medium.

- [ ] T7809 The guide
  - **Owns:** `docs/guide/secrets-recovery.md`, `docs/guide/snapshots.md` (its off-site
    copies' key and restore paragraphs only), and the requirements line of `README.md`.
  - **Reads:** FR-7813; spec Scope, US1-US3, Edge Cases; research R4.
  - **Depends:** T7804's and T7805's design (beside T7808).
  - **Accept:**
    - **secrets-recovery.md:**
      - the two kinds: OpsCrew makes a post-quantum key (`AGE-SECRET-KEY-PQ-1…`, public key
        `age1pq1…`, about 2,000 characters) on Node.js 24.15 or later, and a legacy one on
        Node.js 22, which says to update;
      - your own key of either kind (`age-keygen` 1.4 makes post-quantum ones by default);
      - one kind per copy, and why, in one sentence;
      - "Moving to a post-quantum key": the warning, `opscrew rotate recovery-key` with
        `--backup age1pq1…` or `--no-backup` when the backup is legacy, the old key kept for older
        commits and older off-site copies;
      - the environments' copies re-encrypted at their next update;
      - restoring with a key file that holds both keys;
      - "Opening the copy without OpsCrew" works for both kinds with sops 3.12 or later;
    - **snapshots.md:** older off-site copies stay sealed to the old key until
      `snapshots.offsite.days` removes them, so keep it until then; opening a copy made for a
      post-quantum key needs Node.js 24.15 or later;
    - **README.md:** the requirements line adds "(24.15 or later for post-quantum recovery keys)";
    - no key or recipient literal: the forms by prefix only.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

- [ ] T7810 (lead) Review, `/simplify` and the gate
  - **Accept:**
    - an Opus reviewer reviews the feature's pull request against spec and plan, the crypto in
      T7802 with xhigh effort;
    - `/simplify` runs over the feature's diff;
    - `pnpm check` is green on Node.js 24.15 or later, with no hybrid test skipped;
    - optional: the core and agents suites on Node.js 22, with only the hybrid-only tests skipped;
    - the generated bundles' freshness tests (`controllers`, `server-agent`) still pass, since they
      embed the redactor from `@opscrew/core`;
    - `git grep` finds no `AGE-SECRET-KEY-PQ-1` or `age1pq1` followed by key data in the diff.

- [ ] T7811 (lead, free) Real age and sops on the lead's computer
  - **Needs:** no account, no server, no money. age 1.4 (`age`, `age-keygen`) on `PATH` if
    present; sops 3.13.3 as OpsCrew fetches it (`OPSCREW_SOPS_BIN` or OpsCrew's tools folder);
    Docker for step 4. A throwaway folder outside the repository; nothing from it is committed.
    Steps 1-3 are required (the independent check of T7802's decryption, plan Q2): fetch age 1.4
    into `.tools/bin` if it is missing. Step 4 is skipped only without Docker, and says so.
  - **Steps:**
    1. Make a key with OpsCrew (a first `opscrew provision --key-out` on an example app, or a
       one-line script over `generateAgeIdentity`). `age-keygen -y <key file>` prints the same
       recipient as the file's `# public key:` line.
    2. `age -r <that recipient>` encrypts a file; `opscrew snapshot list --key-file` or a script
       over `ageDecryptStream` opens it; `age -d -i <key file>` opens one the test encryptor made.
    3. sops 3.13.3: encrypt with `--age <hybrid recipient>`, decrypt with `SOPS_AGE_KEY_FILE` set to
       the hybrid key file, then to a file holding a legacy key and the hybrid one (research open
       question 2).
    4. `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/snapshot-script.docker.test.ts`:
       after T7808 its key is hybrid, so the servers' pinned age 1.3.2 encrypts to it and
       OpsCrew's Node.js code opens the copy.
  - **Accept:** each step's result in the pull request ("N of 4 steps", with what was skipped and
    why), and any failure as a new task.
