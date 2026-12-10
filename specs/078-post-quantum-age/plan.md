# Implementation Plan: 078 Post-quantum age keys by default

**Feature**: `specs/078-post-quantum-age/`
**Date**: 2026-12-10
**Related**: [research.md](research.md) R1-R6; feature 024 (the recovery copy, FR-1410-FR-1417,
D10, D11, D16); feature 041 (the sealed `OPSCREW_RECOVERY_KEY`); #275 (the redactor and
`AGE_IDENTITY_LINE` already know both identity forms).

## Summary

Make the recovery copy's new keys hybrid (X-Wing: ML-KEM-768 with X25519) with Node.js's own
crypto, accept both kinds everywhere a key or recipient is read, never seal one copy to both
kinds, warn on a legacy copy with `opscrew rotate recovery-key` as the way out, and show the
1,959-character recipient shortened. On Node.js 22, OpsCrew keeps making legacy keys and says so.

## Technical Context

- **Language/Version:** TypeScript strict ESM on Node.js `>=22.9` (unchanged). The hybrid key needs
  Node.js 24.15 or later: `'raw-seed'` and `'raw-private'` key formats (24.15.0), ML-KEM key objects
  and `crypto.decapsulate` (24.7.0), SHAKE256 with `outputLength` (12.8.0), SHA3-256 (research R2).
- **Primary dependencies:** none new. `node:crypto` only (constitution X). sops 3.13.3 (pinned,
  reads and writes both kinds, research R3). The servers' age 1.3.2 (pinned, encrypts to both).
- **Testing:** Vitest, offline. Hybrid-only tests skip with a clear message on a Node.js that can't
  make the key, as engine tests skip without `tofu`. The Node.js 22 path is tested on every Node.js
  by asking for the legacy kind explicitly.
- **Packages:**
  - `@opscrew/core`: `crypto/age.ts`, a new `crypto/xwing.ts`, the test encryptor
    `testing/age.ts`, `index.ts` exports.
  - `@opscrew/agents`: `secrets/{restore,copy,store}.ts`, `context.ts` (one optional field),
    `status/certificates.ts`, and one line each in `provision/{git-platform,publish}.ts`.
  - `opscrew` (CLI): `commands/{secrets,provision}.ts`, `ui/recovery.ts`.
  - `@opscrew/mcp-server`: one `describe` text in `tools/secrets.ts`.
- **Guide pages:** `docs/guide/secrets-recovery.md`, `docs/guide/snapshots.md`, the README's
  requirements line.
- **Shared files** (AGENTS.md): none. No contract, plan-schema, registry, root configuration or
  lockfile change, so no issue comment is needed before building.

## Constitution Check

- **I (safety gate):** no infrastructure, DNS or host change. New keys and re-encrypted copies reach
  the repository through the existing pull requests of `provision` and `rotate recovery-key`, each
  approved as today. No approval or standing approval changes.
- **II (user owns everything):** the key file, `opscrew/.sops.yaml` and the copy stay plain files in
  age's and sops's own formats; `age-keygen -y`, `age -d` and `sops decrypt` read them without
  OpsCrew.
- **III (dual engine):** no HCL.
- **IV (secrets):** identities stay out of messages, logs and fixtures. Test vectors keep an
  identity as its 32 bytes and the SHA-256 of its text, as `age.test.ts` does today. Redaction is
  already in place (#275). Refusals never repeat the input.
- **V (deterministic):** key derivation, the kind checks and decryption are plain code tested
  against the spec's example and a test encryptor (and, if the lead allows, age's published
  vectors).
- **VI (contracts first):** no contract changes. `PhaseDeps` is `@opscrew/agents`' own type.
- **VII (test first):** every task starts with failing tests; no network; hybrid tests skip on an
  older Node.js with a clear message.
- **X (lean):** no new dependency; Node.js built-ins only. `@noble/post-quantum` is not needed.

## What the code does today (checked 2026-12-10)

- **`packages/core/src/crypto/age.ts`:**
  - `IDENTITY_HRP = "age-secret-key-"`, `RECIPIENT_HRP = "age"` (`:29-30`).
  - `generateAgeIdentity(random)` (`:110`) writes 32 bytes as a legacy identity and derives the
    recipient through `recipientOfScalar` (PKCS#8 prefix, `:96`).
  - `identityScalar` (`:123`) accepts only the legacy HRP; its hint says "starts with
    AGE-SECRET-KEY-1" (`:133`). `ageRecipientOf` (`:140`) goes through it.
  - `isAgeRecipient` (`:145`) accepts only `age` with 32 bytes.
  - `bech32Encode` has no 90-character cap; `bech32Decode` finds the separator with
    `lastIndexOf("1")`, which is right for `age1pq1…` because the data alphabet has no `1`.
  - `ageDecryptStream` (`:297`) takes the first line that starts `AGE-SECRET-KEY-1` (`:301`) and
    `unwrapFileKey` (`:255`) skips every stanza but `X25519`. The header parser takes an argument
    line of any length, so a 1,494-character `enc` argument parses; `MAX_HEADER_BYTES` (64 KiB) is
    far above a hybrid header (about 1.6 KB per stanza).
  - `AGE_IDENTITY_LINE` (`:27`) already matches both forms (#275).
- **`packages/core/src/testing/age.ts`:** `ageEncrypt(plain, recipients)` writes `X25519` stanzas
  only and refuses other recipients.
- **The redactor:** `redact.ts:105` masks both identity forms (#275); `fakeSecret("age-pq")`
  exists. Recipients are public and never redacted.
- **`packages/agents/src/secrets/restore.ts`:** `identityOf` (`:39`) takes the first
  `AGE-SECRET-KEY-1` line and checks it by deriving its recipient, which for a hybrid key would
  need Node.js 24.15.
- **`packages/agents/src/secrets/copy.ts`:**
  - `newKey` (`:162`) calls `generateAgeIdentity()`; `checkRecipient` (`:169`) checks one
    recipient at a time, so a legacy main and a hybrid backup pass today.
  - `refreshRecoveryCopy` (`:291`) returns early when the files' hashes match (`:303`), even when
    the app's rule names other keys than the copy is sealed to: after `rotate recovery-key` in one
    environment, the other environments' copies stay sealed to the old key until their files change.
  - `rotateRecoveryKey` (`:400`) keeps the backup from the rule (`:423`) whatever its kind.
  - `recoveryStatus` (`:487`) counts `sops.age` entries; `recoveryStatusLines` (`:529`) prints the
    count.
- **`packages/agents/src/secrets/store.ts`:** `checkedRecipients` (`:228`) refuses a rule or copy
  without one or two recipients; `sealedTo` (`:212`) reads `sops.age[].recipient`;
  `writeKeyFile` writes age-keygen's format with the full recipient in `# public key:`.
- **Full recipients in messages:** `provision/git-platform.ts:556` and `provision/publish.ts:963`
  ("encrypted to your own age key ${result.recipient}"). No other message prints a recipient.
- **Identity texts:** the paste prompt (`cli/src/commands/secrets.ts:85`), the `--recipient`
  hint (`cli/src/commands/provision.ts:182`), and `age.ts:133`. Texts that say a recipient "starts
  with age1" (`copy.ts:173`, `store.ts:244`, `ui/recovery.ts:41`, `provision.ts:180`) stay true
  for both kinds.
- **The off-site snapshot copies:** the server's pinned age 1.3.2 runs `age -r
  "$OPSCREW_OFFSITE_RECIPIENT"` (`iac-templates/src/workflow/snapshot-script.ts:178`,
  `portainer-target/snapshots.ts`); the recipient is the recovery copy's first one, read at each
  provision (`provision/storage.ts:1214`). age 1.3.0 introduced `age1pq1…`, so no template or pin
  changes. `snapshot-script.docker.test.ts` (with `OPSCREW_DOCKER_TESTS=1`) already encrypts with
  the real pinned age to `generateAgeIdentity()`'s recipient and decrypts with
  `ageDecryptStream`; after T7808 it does so with a hybrid key.
- **Tests that assume a legacy key** (they break when the default flips): `git-platform.test.ts`
  (`:1259`, `:1400`), `secrets/actions-state.test.ts:97`, `cli` `provision.test.ts` (`:496`,
  `:567`), `rotate.test.ts:122`, `secrets.test.ts:50`, `mcp-server` `deploy.test.ts:340` and
  `secrets.test.ts:47`, and `age.test.ts`'s format regexes.
- **Node.js versions:** `engines` is `>=22.9` at the root and in the CLI; `.nvmrc` says `22`; this
  computer runs 24.22.1. No code checks the Node.js version at run time today.
- **No Alloy or dashboard code in this repository reads a recipient** (research R5 asked).

## Key Design Decisions

### 1. Which kind, and how OpsCrew knows (FR-7802)

- `agePostQuantumAvailable(): boolean` in `age.ts` tries, once per process, the three operations
  FR-7801 needs (an ML-KEM-768 key from a 64-byte zero seed with `'raw-seed'`, an X25519 key from
  32 bytes with `'raw-private'`, SHAKE256 with `outputLength: 96`) and checks that
  `crypto.decapsulate` exists. Any throw means false.
- **Why a probe and not `process.versions.node`:** what matters is what the runtime can do. A
  backport to Node.js 22, or a build without ML-KEM, then does the right thing, and tests don't
  depend on parsing versions. Messages still name "Node.js 24.15 or later", the documented minimum.
- `generateAgeIdentity(random?, options?: { postQuantum?: boolean })` makes the kind asked for.
  Its default is `agePostQuantumDefault()`, which returns `false` until T7808 changes it to
  `agePostQuantumAvailable()`. **Why staged:** every caller must accept hybrid keys (restore, the
  copy's checks) before any code path makes one, so each merge before T7808 keeps today's behaviour,
  and the flip is one small, reviewable task with the tests it changes.
- Asking for `postQuantum: true` on a Node.js that can't make it throws a plain `OpsCrewError`
  (`PHASE_PRECONDITION`) naming Node.js 24.15.
- `@opscrew/agents`' `PhaseDeps` gets `agePostQuantum?: boolean` ("whether this run makes
  post-quantum keys; unset: core's default"). **Why:** `copy.ts` needs both paths under test on any
  Node.js, and AGENTS.md asks for injected side effects rather than module mocks.

### 2. Formats and checks (FR-7801, FR-7803, FR-7804)

- `age.ts` gets `PQ_IDENTITY_HRP = "age-secret-key-pq-"` and `PQ_RECIPIENT_HRP = "age1pq"`.
- `ageKeyKind(text): "post-quantum" | "legacy" | undefined` classifies a recipient or an identity
  by its form (HRP, case, checksum, payload length: 32 for identities and legacy recipients, 1,216
  for hybrid recipients). `isAgeRecipient` becomes "a recipient of either kind";
  `isAgeIdentity(text)` is new and does the same for identities.
- **Why by form only:** a structural check runs on Node.js 22, so restores and `--recipient` work
  there. It does not check that the ML-KEM half is a valid encapsulation key; sops (through age)
  checks that when it encrypts, and its error is already shown plainly by `sopsEncrypt`.
- `ageRecipientOf(identity)` derives either kind. Hybrid derivation lives in `crypto/xwing.ts`:
  `xwingPublicKey(seed)` returns `pk_M || pk_X` (1,216 bytes) per research R1/R2:
  `shake256(seed, 96)`, `createPrivateKey({ key: expanded[0:64], format: "raw-seed",
  asymmetricKeyType: "ml-kem-768" })`, `createPublicKey(...).export({ format: "raw-public" })`,
  then X25519 from `expanded[64:96]` with `'raw-private'`.
- `ageIdentities(text): string[]` returns every identity line of a key text (trimmed;
  `AGE_IDENTITY_LINE` picks them; comments and blank lines skipped), each checked with
  `isAgeIdentity`; a text with no line that matches is checked whole, as today. A bad one throws
  today's "not an age identity" error, whose hint now names both forms and never repeats the input.
- `shortAgeRecipient(r)`: a hybrid recipient as `r.slice(0, 17) + "…" + r.slice(-8)`; anything else
  as it is. **Why these lengths:** 17 characters is `age1pq1` and 10 data characters, enough to
  tell keys apart at a glance; the last 8 hold the checksum, which a user can compare with the end
  of the key file's `# public key:` line. A fingerprint (a hash) would be a new format nobody else
  prints.

### 3. Decrypting hybrid stanzas (FR-7805)

- `xwing.ts` adds `xwingDecapsulate(seed, enc)`: `enc` is 1,120 bytes, `ct_M` (1,088) then `ct_X`
  (32). `ss_M = crypto.decapsulate(sk_M, ct_M)`; `ss_X = X25519(sk_X, ct_X)`;
  `ss = SHA3-256(ss_M || ss_X || ct_X || pk_X || XWingLabel)` with the 6-byte label `5c2e2f2f5e5c`
  (X-Wing draft, research R1). An X25519 share of low order (Node.js throws) counts as "this stanza
  isn't ours", as in `unwrapFileKey` today.
- `xwing.ts` adds `hpkeOpenBase(sharedSecret, info, sealed)`: RFC 9180's base mode, single shot
  (sequence 0), for the suite KEM `0x647a` (draft-ietf-hpke-pq-03, Table 3), KDF HKDF-SHA256
  (`0x0001`), AEAD ChaCha20-Poly1305 (`0x0003`):
  - `suite_id = "HPKE" || I2OSP(0x647a, 2) || I2OSP(0x0001, 2) || I2OSP(0x0003, 2)`;
  - `LabeledExtract(salt, label, ikm) = HKDF-Extract(salt, "HPKE-v1" || suite_id || label || ikm)`;
  - `LabeledExpand(prk, label, info, L) = HKDF-Expand(prk, I2OSP(L, 2) || "HPKE-v1" || suite_id ||
    label || info, L)`;
  - `context = 0x00 || LabeledExtract("", "psk_id_hash", "") || LabeledExtract("", "info_hash",
    info)`; `secret = LabeledExtract(ss, "secret", "")`; `key = LabeledExpand(secret, "key",
    context, 32)`; `nonce = LabeledExpand(secret, "base_nonce", context, 12)`;
  - open the 32-byte body with `key`, `nonce`, empty AAD; a 16-byte file key or nothing.
  - HKDF-Extract and -Expand are written with `createHmac("sha256")`, because Node.js's `hkdfSync`
    does both in one call with a raw `info`.
  - **Source note for the implementer:** research cites draft-ietf-hpke-pq-03 and the X-Wing draft
    but did not quote RFC 9180's key schedule; the lines above are RFC 9180 sections 4 and 5.1.
    T7802 reads them and the age spec's stanza section before coding, and the round trip with an
    independent encryptor (the test encryptor below, the optional Docker test, and the vectors if
    allowed) is what proves them.
- `age.ts`'s `unwrapFileKey` becomes "for each identity, for each stanza of its kind": `X25519`
  stanzas as today; `mlkem768x25519` stanzas with exactly one argument that is canonical base64 of
  1,120 bytes and a 32-byte body, else `damaged`. Other stanza types are skipped as today.
- `ageDecryptStream(keyText)` takes every identity from `ageIdentities`. When all of them are
  hybrid and `agePostQuantumAvailable()` is false, it throws at once (`PHASE_PRECONDITION`, "opening
  a copy made for a post-quantum age key needs Node.js 24.15 or later"). Legacy identities beside
  them still work on Node.js 22. Error codes are unchanged otherwise.
- **The test encryptor** (`testing/age.ts`): `ageEncrypt` also writes `mlkem768x25519` stanzas for
  `age1pq1…` recipients: `crypto.encapsulate` to `pk_M`, an ephemeral X25519 share to `pk_X`, the
  combiner, and HPKE's base-mode seal of the file key. It accepts a mix of kinds, so the decryptor
  is tested on a mixed file as age's `hybrid_and_x25519` vector does. It stays test-only; production
  never encrypts with age on this computer.
- **Why not the age binary on this computer:** that would be a new pinned tool to fetch and check on
  every platform for one decrypt path, and `ageDecryptStream` streams any size in memory today.
  The added code is about 120 lines over Node.js's built-ins.

### 4. Restoring the recovery copy (FR-7806)

- `restore.ts`'s `identityOf` becomes `ageIdentities(text).join("\n")`. sops reads `SOPS_AGE_KEY`
  line by line and word by word (research R3), so every identity is tried. The check is by form,
  so a hybrid key restores on Node.js 22.
- `secrets/__fixtures__/fake-sops.ts` opens a sealed entry when any line of `SOPS_AGE_KEY` derives
  one of its recipients.

### 5. One kind per copy (FR-7807)

- `store.ts`'s `checkedRecipients` also refuses a list whose recipients are of two kinds:
  "`<where>` names a post-quantum age key and a legacy one. A copy sealed to both is only as strong
  as the legacy key." The hint names `opscrew rotate recovery-key` (with `--app` when needed).
- `copy.ts`:
  - **The first copy:** after the main key is known (the user's own recipient, or the new key's
    kind), a backup of the other kind is refused with what to give instead. The same check runs
    before `refreshRecoveryCopy` encrypts anything.
  - **`rotateRecoveryKey`:** the new key's kind (`deps.agePostQuantum`, else core's default) and the
    backup's (kept from the rule, or `input.backup`) must match. Otherwise it stops before the key
    file is written or anything is encrypted: "your backup key is a legacy age key and the new key
    is post-quantum: give a post-quantum backup with `--backup age1pq1…` or drop it with
    `--no-backup`" (and the reverse wording on Node.js 22). `publishRotatedKey` already puts the
    record back when the rotation throws.
- **The CLI, before anything runs:** `checkRecipients` (`provision.ts:175`) refuses two
  `--recipient` values of two kinds, and one `--recipient` of the other kind than the new key that
  `--key-out` makes. The first-copy prompts (`ui/recovery.ts`) validate the backup against the main
  key's kind. MCP's `backup` goes through `rotateRecoveryKey`'s check.
- **Why refuse rather than drop or convert the other key:** the backup is the user's offline key;
  dropping it silently could leave them with one key. A refusal before anything changes, with both
  ways out named, is the smaller and safer change.

### 6. The legacy warning and the status line (FR-7808, FR-7809)

- `RecoveryStatus` gains `kind?: "post-quantum" | "legacy"`, from the copy's sealed recipients
  (`sealedTo`; a mixed copy can't reach here, `readCopyRule` refuses it).
- `copy.ts` exports `legacyKeyWarning(app?, env?)`. It reads `agePostQuantumAvailable()` to choose
  between "run `opscrew rotate recovery-key --key-out <path>`" and "update Node.js to 24.15 or
  later, then run …". One text, used by:
  - `recoveryStatusLines` (`secrets status`, MCP `opscrew_secrets_status`);
  - `status/certificates.ts`'s `copyLines` (`opscrew status`), indented like its "behind" warning;
  - `refreshRecoveryCopy`'s `warning` when it writes a copy sealed to a legacy key (every caller
    already shows `warning`), including the first copy on Node.js 22.
- The status line gets the kind: "2 keys can open it (post-quantum)".
- **Why not warn on every command:** the copy is read only by these commands; a warning elsewhere
  would repeat on unrelated runs.

### 7. Each environment's copy follows the rule (FR-7811)

- `refreshRecoveryCopy`'s early return (`:303`) also requires that the copy's sealed recipients
  equal the rule's (`readCopyRule`), as sets. Otherwise it encrypts the same files again to the
  rule's recipients, with the usual folder copy, record and pull request.
- **Why it belongs here:** `rotate recovery-key` changes the app's rule for every environment but
  re-encrypts only the environment it runs in, so without this the other environments' copies
  stay sealed to the old, legacy key, and the warning would keep pointing at a rotation that has
  already happened. It is listed as its own task (T7806) so the lead can move it out if preferred.

### 8. Messages (FR-7810, FR-7812)

- `git-platform.ts:556` and `publish.ts:963` show `shortAgeRecipient(result.recipient)`.
- `secrets.ts:85`: "Paste your age key (AGE-SECRET-KEY-PQ-1… or AGE-SECRET-KEY-1…)."
- `provision.ts:182` and `age.ts:133`: the identity's two forms.
- MCP `backup`'s description: "Backup public key (age1… or age1pq1…)".
- Every refusal in sections 5 and 6 shows recipients only through `shortAgeRecipient`, and never
  shows what the user typed.

## Risks

- **Node.js's raw key formats are "Stability: 1.1 - Active development"** (research R2). A change
  in a later 24.x would show as a failing derivation test against the spec's example, not as a
  silent change. The probe turns the hybrid kind off when the API is missing.
- **HPKE details:** a wrong label or order fails closed (the AEAD tag doesn't check), but would
  refuse real copies. The test encryptor follows the same reading of the RFC, so it can't catch
  that. Only the real age can, so T7811 (required, the lead's answer to Q2) runs age 1.4, sops and
  the Docker test against OpsCrew's keys and copies.
- **Tests on Node.js 22:** `.nvmrc` says 22, so a contributor on it sees the hybrid tests skipped,
  not failed. The lead's gate runs on 24.22.1, where none skip.
- **sops end to end:** sops 3.13.3's hybrid round trip is read from its source, not run (research
  R3). T7811 runs it, optional and free.
- **The off-site copy's old files:** a user who rotates and deletes the old key loses the older
  off-site copies. The guide says to keep the old key until `snapshots.offsite.days` has passed.

## Test Strategy

- **Core:** the spec's example identity, kept as its 32 bytes, derives a recipient whose SHA-256
  equals the spec recipient's (both hashes computed once by the implementer from the spec file,
  `c2sp.org/age`); generation, kinds, form checks, short form; decryption round trips at the X25519
  tests' sizes with hybrid, legacy and mixed files; every damage case; several identities in one
  key text; the Node.js 22 path forced with `postQuantum: false`; hybrid-only tests use
  `it.skipIf(!agePostQuantumAvailable())` with a message naming Node.js 24.15.
- **Agents, CLI, MCP:** fake sops, injected `agePostQuantum`, one test per refusal, status lines,
  warnings, environments' copies, and message tests that no hybrid recipient's first 18 characters
  appear.
- **No network, no real model, no cloud.** The Docker test and the age 1.4/sops checks are optional
  and local (T7811).

## Delivery Waves

- **Wave 1, core:** T7801 (formats, kinds, derivation; default still legacy), then T7802
  (decryption and the test encryptor).
- **Wave 2, the callers** (after T7801; T7803 also after T7802 for its off-site test): T7803
  (restore), T7804 (one kind per copy), then T7805 (warning and status), then T7806 (environments'
  copies); T7807 (CLI, MCP and provision texts) beside them.
- **Wave 3:** T7808 (hybrid by default, with the tests that assumed legacy), T7809 (guide) beside
  it, T7810 (the lead: review, `/simplify`, gate), T7811 (optional, free live check).
- **One pull request** for the feature (AGENTS.md): no wave changes a shared file.

## The lead's answers (2026-12-10)

- **Q1, staging the default:** staged. Core's default stays legacy until T7808 flips it.
- **Q2, age's published vectors:** not used. Each holds a secret-shaped identity and their license
  is unread. The independent check of the HPKE code is T7811, which becomes required: real
  `age`/`age-keygen` 1.4 and sops 3.13.3 against OpsCrew's keys on the lead's computer, at no cost.
  T7802 owns no `__fixtures__/cctv/`.
- **Q3, `PhaseDeps.agePostQuantum`:** yes, the optional field (AGENTS.md: inject side effects
  through parameters).
- **Q4, T7806:** kept in 078. Without it, the other environments' copies stay sealed to the old
  legacy key after a move to a post-quantum one, which is the feature's own case.
- **Q5, `.nvmrc`:** stays `22` (Node.js 22 is supported). CI runs Node.js 24, so no hybrid test
  skips there, and T7810's gate runs on Node.js 24.15 or later.
