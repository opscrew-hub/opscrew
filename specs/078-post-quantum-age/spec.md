# Feature Specification: Post-quantum age keys by default

**Feature Branch**: `claude/078-post-quantum-age` (feature directory `specs/078-post-quantum-age`)
**Created**: 2026-12-10
**Status**: Research done; specification, plan and tasks drafted for the lead's review
**Input**: `specs/roadmap.md` ("`078` Post-quantum age keys by default", the founder, 2026-12-09:
next after 074, before 077's later waves, for 0.2.15). Research: [research.md](research.md); the
decisions in [plan.md](plan.md) are binding once the lead approves them.

## Why

OpsCrew makes the recovery copy's age key itself (`generateAgeIdentity` in `@opscrew/core`), and
today it makes only legacy X25519 keys (`AGE-SECRET-KEY-1…`, recipient `age1…`). age 1.4.0
(2026-12-01) made hybrid post-quantum keys its default (`AGE-SECRET-KEY-PQ-1…`, recipient
`age1pq1…`, X-Wing: ML-KEM-768 with X25519) and warns on every use of a legacy key, because a file
sealed to one "could become retroactively decryptable" once X25519 falls (research R4). The
recovery copy is committed to the repository, often a public one, so anyone can keep it and wait.

Two things go wrong today:
1. **New keys are legacy.** Every new app gets a key age itself now warns about.
2. **A user's own post-quantum key is refused.** `age-keygen` 1.4 prints an `age1pq1…` recipient
   by default; `--recipient`, the first-copy prompt, the backup key, `opscrew secrets restore` and
   the off-site snapshot restore all refuse it or can't use it.

sops 3.13.3, already pinned, reads and writes both kinds (research R3), and the servers' pinned age
1.3.2 encrypts to both (`age1pq1…` arrived in age 1.3.0). The work is in OpsCrew's own code.

## Scope

**In:**
- New recovery keys are hybrid when the Node.js running OpsCrew can make one (24.15 or later);
  otherwise legacy, with a line saying to update Node.js.
- Both kinds accepted wherever OpsCrew reads, checks, redacts or restores a key or a recipient:
  `--recipient`, the prompts, `--backup`, MCP's `backup`, `.sops.yaml`, the copy's metadata,
  `secrets restore`, `snapshot list --key-file` and `snapshot restore --from offsite`.
- No copy sealed to both kinds; a copy sealed to a legacy key gets a warning and the way to
  re-encrypt it (`opscrew rotate recovery-key`).
- A hybrid recipient (1,959 characters) shown shortened in every message.
- The guide.

**Out:**
- Raising `engines` above `>=22.9`. Node 22 stays supported (the founder, 2026-12-09).
- A new dependency (`@noble/post-quantum` or any other).
- Encrypting with age on this computer. sops encrypts the copy, and the server's age encrypts the
  off-site snapshot copies; OpsCrew's own code only derives recipients and decrypts.
- Changing the pinned age (1.3.2 on servers) or sops (3.13.3).
- Re-encrypting existing off-site snapshot copies. They keep the key they were made with until
  `snapshots.offsite.days` removes them.
- Retiring an old key automatically, or a migration command of its own: the key change OpsCrew
  already has (`opscrew rotate recovery-key`) is the path.
- Post-quantum keys anywhere else (SSH deploy keys, TLS, the state passphrase).

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A new app's recovery key is post-quantum (Priority: P1)

**Why this priority**: Every key made from now on should be one age doesn't warn about. It needs no
change to an existing app.

**Independent Test**: core tests derive the spec's example recipient from its identity and round
a file through the test encryptor; agents tests run a first provision on a fake sops and read the
key file it wrote.

**Acceptance Scenarios**:

1. **Given** Node.js 24.15 or later, **When** the first `opscrew provision` makes the recovery key
   (`--key-out`, the prompt, or a GitHub Actions run's sealed key), **Then** the key file holds one
   `AGE-SECRET-KEY-PQ-1…` line (77 characters) and its `# public key: age1pq1…` comment, and
   `opscrew/.sops.yaml` names that `age1pq1…` recipient.
2. **Given** Node.js 22, **When** the same runs, **Then** the key is a legacy one, as today, and the
   run's output says once that it is legacy because this Node.js can't make a post-quantum key,
   and that updating Node.js to 24.15 or later and running `opscrew rotate recovery-key` gives one.
3. **Given** Node.js 24.15 or later, **When** the user runs `opscrew rotate recovery-key`, **Then**
   the new key is hybrid, and the message still says that older commits stay readable with the old
   key.

### User Story 2 - The user's own post-quantum key works everywhere (Priority: P1)

**Why this priority**: age 1.4's own default key is refused today.

**Independent Test**: tests with a hybrid recipient through `--recipient`, the prompt validation,
`--backup`, MCP's `backup`, a hand-written `.sops.yaml`; restores with a hybrid key file.

**Acceptance Scenarios**:

1. **Given** an `age1pq1…` recipient from `age-keygen` 1.4, **When** the user passes
   `--recipient age1pq1…` or pastes it into the first-copy prompt, **Then** OpsCrew accepts it and
   seals the copy to it, on Node.js 22 too.
2. **Given** a copy sealed to a hybrid key, **When** the user runs `opscrew secrets restore
   --key-file <file>` with that key's file (or `--from-env`, or the hidden prompt), **Then** the
   restore works, on Node.js 22 too, because sops does the decryption.
3. **Given** off-site snapshot copies made to a hybrid recipient, **When** the user runs `opscrew
   snapshot list --key-file <file>` or `opscrew snapshot restore --from offsite --key-file <file>`
   on Node.js 24.15 or later, **Then** OpsCrew opens them.
4. **Given** the same on Node.js 22, **Then** OpsCrew stops before reading anything and says that
   opening a copy made for a post-quantum key needs Node.js 24.15 or later.
5. **Given** a key file that holds both the old legacy key and the new hybrid key (a user who kept
   both in one password-manager entry), **When** the user restores an old copy or a new one,
   **Then** each opens with that one file.

### User Story 3 - An app with a legacy key is warned and moves to a post-quantum one (Priority: P2)

**Why this priority**: Every app made before this feature has a legacy key. They keep working; the
warning tells them what to do.

**Independent Test**: status and provision tests on a copy sealed to a legacy key; rotate tests on a
legacy main key and a legacy backup key.

**Acceptance Scenarios**:

1. **Given** a copy sealed to a legacy key, **When** the user runs `opscrew secrets status`,
   `opscrew status` or the MCP `opscrew_secrets_status`, **Then** the copy's lines say that it is
   sealed to a legacy age key, why that matters in one sentence, and the command that fixes it.
2. **Given** the same, **When** `opscrew provision` updates the copy, **Then** its output carries
   the same warning once.
3. **Given** a legacy main key and a legacy backup key, **When** the user runs `opscrew rotate
   recovery-key --key-out <path>` on Node.js 24.15 or later, **Then** OpsCrew stops before making
   anything and says to give a post-quantum backup (`--backup age1pq1…`) or drop it
   (`--no-backup`), because a copy sealed to both kinds is only as strong as the legacy key.
4. **Given** `--backup age1pq1…` or `--no-backup`, **Then** the rotation proceeds as today: one
   pull request with the copy and `opscrew/.sops.yaml` naming only hybrid recipients.
5. **Given** an app with several environments, **When** the rotation's pull request is merged and
   the user runs `opscrew provision --env <env>` for another environment, **Then** that
   environment's copy, still sealed to the old key, is encrypted again to the new rule's keys,
   though its files didn't change.

### User Story 4 - Long recipients don't flood the terminal (Priority: P3)

**Acceptance Scenarios**:

1. **Given** a copy sealed to the user's own hybrid key, **When** provision says which key it is,
   **Then** the message shows the recipient shortened (its first 17 characters, `…`, its last 8),
   not all 1,959 characters.
2. **Given** a legacy recipient (62 characters), **Then** it is shown whole, as today.
3. **Given** any file OpsCrew writes (`opscrew/.sops.yaml`, the key file's comment,
   `.opscrew/recovery.json`, the off-site copy's settings), **Then** it holds the full recipient.

### Edge Cases

- **Node.js 22 versus 24.15 or later:** OpsCrew tests whether the running Node.js can make the
  hybrid key (ML-KEM-768 from a raw seed, SHAKE256, X25519 from raw bytes) once per process, and
  doesn't read the version string. On Node.js 22 it makes legacy keys, still accepts hybrid
  recipients and identities by their form, and restores sops copies sealed to either kind (sops
  decrypts). Only deriving a hybrid recipient from a hybrid identity and opening an off-site copy
  made for a hybrid key need Node.js 24.15 or later; each says so plainly.
- **A copy that would mix the kinds:** the first copy's main and backup keys, `--recipient` given
  twice, `--key-out` with one `--recipient`, `rotate recovery-key` with the backup it keeps or the
  one `--backup` gives, and a `.sops.yaml` rule or a copy's metadata that names both kinds. Each is
  refused before anything is encrypted or written. A rule or copy that already names both kinds
  (only a hand edit makes one) is refused like a malformed rule today, with `opscrew rotate
  recovery-key` as the way out.
- **A legacy key on Node.js 22:** the warning says to update Node.js to 24.15 or later first, then
  run `opscrew rotate recovery-key`.
- **The 1,959-character recipient:** shown shortened in every message, including refusals. A
  refusal never repeats what the user pasted (unchanged), so a private key pasted by mistake stays
  unprinted.
- **A key text with several identity lines** (an age key file, `OPSCREW_RECOVERY_KEY`, a paste):
  every `AGE-SECRET-KEY-1…` and `AGE-SECRET-KEY-PQ-1…` line counts; comments and blank lines are
  skipped; a line that looks like a key but isn't valid stops the restore with the usual "not an
  age identity" message, which doesn't repeat it.
- **Restore with either kind:** a sops copy takes every identity line in `SOPS_AGE_KEY`; an off-site
  copy tries each identity against each stanza, `X25519` and `mlkem768x25519` alike.
- **The off-site snapshot copies after a rotation:** new copies are sealed to the new main key from
  the next `opscrew provision` on, as today. Older copies stay sealed to the old key until
  `snapshots.offsite.days` removes them; the guide says to keep the old key until then.
- **Environments:** every copy of an app is sealed to the app's rule. A copy sealed to other keys
  than its rule is encrypted again at its next update (US3 5).
- **GitHub Actions runs (feature 041):** the sealed `OPSCREW_RECOVERY_KEY` holds a 77-character
  hybrid identity when the runner's Node.js is 24.15 or later, else a legacy one with the warning in
  the run's report.
- **A hybrid recipient's size in settings:** the off-site copy's recipient (a deploy secret, a
  Portainer stack variable, or a line in the server's `offsite.env`) is about 2 KB; no limit
  OpsCrew writes to is near it.

---

## Functional Requirements

- **FR-7801 (The hybrid key):** a hybrid identity is 32 random bytes, Bech32 under
  `AGE-SECRET-KEY-PQ-`, upper case, 77 characters. Its recipient is X-Wing's public key (research
  R1): SHAKE256 of the identity to 96 bytes; ML-KEM-768 from the first 64 (`d || z`); X25519 from
  the last 32; the 1,184-byte ML-KEM key then the 32-byte X25519 key, Bech32 under `age1pq`, lower
  case, 1,959 characters.
- **FR-7802 (Which kind is made):** `generateAgeIdentity` makes a hybrid key when the running
  Node.js supports it (FR-7801's three operations, tested once per process), else a legacy one. A
  caller can ask for either kind, so tests cover both paths on any Node.js.
- **FR-7803 (Recipients accepted):** `isAgeRecipient` accepts a legacy recipient (`age`, 32 bytes)
  and a hybrid one (`age1pq`, 1,216 bytes), each lower case with a valid checksum, by its form
  alone, on every supported Node.js.
- **FR-7804 (Identities accepted):** an identity is accepted by its form alone (upper case, valid
  checksum, `age-secret-key-` or `age-secret-key-pq-`, 32 bytes), so a restore checks a hybrid key
  on Node.js 22 too. `ageRecipientOf` derives either kind's recipient; for a hybrid one on a
  Node.js that can't, it stops with a plain message naming Node.js 24.15.
- **FR-7805 (Decrypting an off-site copy):** `ageDecryptStream` opens `mlkem768x25519` stanzas
  (X-Wing decapsulation, then HPKE's base-mode open with HKDF-SHA256 and ChaCha20-Poly1305, `info`
  `age-encryption.org/mlkem768x25519`, empty AAD) beside `X25519` ones. The key text may hold
  several identities of either kind; each is tried. It fails closed with today's codes
  (`SECRETS_KEY_REJECTED`, `ARTIFACT_INVALID`, `INVALID_INPUT`). A key text whose only identities
  are hybrid, on a Node.js that can't decapsulate, stops at once with a plain message naming
  Node.js 24.15.
- **FR-7806 (Restoring the recovery copy):** `secrets restore` passes every identity line of the key
  text, either kind, to sops (`SOPS_AGE_KEY`, one per line), checked by form first (FR-7804).
- **FR-7807 (No copy mixes the kinds):** OpsCrew never seals a copy to a legacy and a hybrid key
  together. The first copy's main and backup keys, `--recipient` twice, `--key-out` with
  `--recipient`, the first-copy prompts, `rotate recovery-key`'s new key with its kept or given
  backup, and MCP's `backup` are each refused before anything is encrypted or written, with a
  message that says which key is which kind and what to give instead. `readCopyRule` refuses a
  rule or copy metadata that names both kinds, as it refuses a malformed one today.
- **FR-7808 (The legacy warning):** a copy sealed to a legacy key gets one warning in `secrets
  status`, `status`, MCP's `opscrew_secrets_status`, and the output of a provision that writes the
  copy. It says that age 1.4 warns about these keys because a recorded copy could be opened once
  quantum computers break X25519, and names the fix: `opscrew rotate recovery-key --key-out
  <path>` (with `--app`/`--env` when needed), or on Node.js older than 24.15, updating Node.js
  first. It ends with today's note that older commits stay readable with the old key.
- **FR-7809 (The status line):** the copy's status line says which kind its keys are
  (`post-quantum` or `legacy`), from the copy's own sops metadata.
- **FR-7810 (Short recipients):** every message that names a recipient shows a hybrid one as its
  first 17 characters, `…`, and its last 8, and a legacy one whole. Files keep the full recipient.
- **FR-7811 (Each environment's copy follows the rule):** a copy whose sealed recipients differ
  from its app's rule is encrypted again at its next update, even when its files didn't change.
- **FR-7812 (Texts):** every prompt, hint and refusal that names a private key's form names both
  (`AGE-SECRET-KEY-PQ-1…` or `AGE-SECRET-KEY-1…`). Texts that say a recipient "starts with `age1`"
  stay, because both kinds do.
- **FR-7813 (Guide):** `docs/guide/secrets-recovery.md` explains the two kinds, the default and its
  Node.js requirement, the warning, the move with `rotate recovery-key`, the mixing rule and the
  environments' copies. `docs/guide/snapshots.md` says that older off-site copies keep the old key
  and that opening hybrid ones needs Node.js 24.15 or later. The README's requirements line says
  that post-quantum keys need Node.js 24.15 or later.

## Success Criteria

- **SC-7801:** the recipient derived from the spec's example identity (kept in the test as its 32
  bytes) has the SHA-256 of the spec's example recipient and is 1,959 characters long.
- **SC-7802:** a file encrypted to a hybrid recipient opens with its identity, at every size the
  X25519 tests use, and every damage case the X25519 tests refuse is refused for a hybrid stanza
  too. If the lead allows the C2SP vectors (plan Q2), the listed `hybrid*` vectors give their
  `expect` result.
- **SC-7803:** with the hybrid kind turned off (the Node.js 22 path), every test of the feature
  passes, and the key is legacy with the update-Node line.
- **SC-7804:** no test path seals a copy to both kinds: one refusal test per case in FR-7807.
- **SC-7805:** no message in the tests contains a hybrid recipient's first 18 characters, except a
  command OpsCrew prints for the user to copy (such as `--plan-only`'s approving command), which
  keeps the full recipient so it still works.
- **SC-7806:** `pnpm check` passes on Node.js 24.15 or later. The hybrid-only tests skip with a
  clear message on older Node.js, as the engine tests skip without `tofu`.
- **SC-7807 (free):** with age 1.4 and the pinned sops on the lead's computer:
  `age-keygen -y` of an OpsCrew key prints the recipient OpsCrew wrote; a sops round trip with a
  hybrid key and with a key file holding both kinds; and the Docker test of the off-site copy,
  with a hybrid key, passes against the servers' pinned age.

## Security & Trust Boundaries

- **No infrastructure applies.** Nothing here changes infrastructure, DNS or a server. A new key
  reaches the repository through `opscrew provision`'s or `rotate recovery-key`'s pull request, as
  today.
- **Constitution IV:** no identity enters a message, log, audit entry, report or fixture. Test
  vectors keep an identity as its bytes and the SHA-256 of its text (as `age.test.ts` does today);
  redaction tests use `fakeSecret("age-pq")`. The redactor already masks both kinds (#275).
- **No weaker copy:** a copy is never sealed to both kinds, so a hybrid copy is post-quantum.
  A legacy copy stays legacy until the user rotates; the warning says so.
- **Fail closed:** a damaged or wrong stanza, a key that doesn't match, or a Node.js that can't
  decapsulate never writes a byte of plaintext.
- **No new dependency:** Node.js's own crypto only (constitution X).
