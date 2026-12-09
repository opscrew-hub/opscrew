# 078 research: post-quantum age keys by default

Read 2026-12-09 from official sources only:
- The age specification, `https://c2sp.org/age` (read from `https://raw.githubusercontent.com/C2SP/C2SP/main/age.md`
  so the example strings could be measured).
- `https://age-encryption.org/pq-warning`.
- The age release notes, `https://github.com/FiloSottile/age/releases/tag/v1.3.0` and `.../v1.4.0`, and
  the source of `pq.go` at `https://raw.githubusercontent.com/FiloSottile/age/v1.3.1/pq.go` and
  `.../v1.4.0/pq.go`.
- The HPKE PQ draft, `https://www.ietf.org/archive/id/draft-ietf-hpke-pq-03.txt`, and the X-Wing draft,
  `https://www.ietf.org/archive/id/draft-connolly-cfrg-xwing-kem-10.txt` (the spec names the first;
  the first defers to the second for the key schedule; see R1).
- sops v3.13.3: `https://raw.githubusercontent.com/getsops/sops/v3.13.3/age/keysource.go`,
  `.../age/keysource_test.go`, `.../go.mod`, `.../CHANGELOG.md`.
- Node 24 docs, `https://nodejs.org/docs/latest-v24.x/api/crypto.html` (and its `crypto.json`, which
  carries the `added` and `changes` versions), read at Node v24.22.1.
- The age test vectors, `https://age-encryption.org/testkit`, which redirects to
  `https://github.com/C2SP/CCTV/tree/main/age` (commit `b88c4b20`).

Where a claim says "ran locally", I ran it on Node v24.22.1 with a throwaway script (not committed)
that decodes the spec's example identity, derives the recipient with `node:crypto` alone and
compares it with the spec's example recipient string. Nothing was run against sops: no sops binary
was available, so R3 is read from source, not executed. No secret, address or account appears here.

OpsCrew today (`packages/core/src/crypto/age.ts`): `generateAgeIdentity` writes 32 random bytes as
`AGE-SECRET-KEY-1…`; `ageRecipientOf` derives `age1…` through Node's X25519; `isAgeRecipient` accepts
only that shape; `ageDecryptStream` opens an age file made for such a key (the snapshot off-server
copy). The repository's `engines` says `node >=22.9`.

---

## R1. The hybrid key formats and how the recipient is derived

- **Decision:** treat the hybrid type as the spec's `mlkem768x25519` recipient type, which is X-Wing
  (ML-KEM-768 with X25519, SHA3-256 combiner).
  - **Identity:** Bech32, HRP `AGE-SECRET-KEY-PQ-` (upper case when printed; the Bech32 data decodes
    under lower-case `age-secret-key-pq-`). Payload 32 bytes. Printed length 77 characters.
  - **Recipient:** Bech32, HRP `age1pq` (so the string starts `age1pq1`). Payload 1216 bytes
    (1184-byte ML-KEM-768 encapsulation key followed by the 32-byte X25519 public key).
  - **Derivation:** the recipient is a pure function of the 32-byte identity (below). No extra stored
    state.
- **Spec text** (c2sp.org/age, "The MLKEM768-X25519 (i.e. X-Wing) hybrid post-quantum recipient type"):
  > An MLKEM768-X25519 identity is generated as `identity = read(CSPRNG, 32)` and encoded as Bech32
  > with HRP `AGE-SECRET-KEY-PQ-`. ... The corresponding recipient is computed as
  > `recipient = PrivateKeyToPublicKey(identity)` where PrivateKeyToPublicKey is as specified in
  > [filippo.io/hpke-pq] for the MLKEM768-X25519 hybrid HPKE KEM. The recipient is encoded as Bech32
  > with HRP `age1pq`.
- **KEM:** "MLKEM768-X25519 from draft-ietf-hpke-pq-03". That draft's Table 3 gives it HPKE KEM id
  `0x647a`, `Nsecret 32`, `Nenc 1120`, `Npk 1216`, `Nsk 32`, and says "The SerializePublicKey,
  DeserializePublicKey, SerializePrivateKey, and DeserializePrivateKey algorithms are the identity".
  The key schedule it uses is X-Wing's (the spec's own heading calls it "i.e. X-Wing"; X-Wing's sizes
  match: decapsulation key 32 bytes, encapsulation key 1216, ciphertext 1120, shared secret 32).
  The draft-ietf-hpke-pq-03 text I read points to `[CONCRETE]` for `KEM.DeriveKeyPair`; I did not
  fetch that draft, so the claim "hpke-pq's MLKEM768-X25519 is bit-identical to X-Wing" is read from
  the spec's heading and sizes, and confirmed by the local run below (the derived recipient matched).
- **Seed expansion** (X-Wing draft, `expandDecapsulationKey`, quoted):
  ```
  def expandDecapsulationKey(sk):
    expanded = SHAKE256(sk, 96*8) # expand sk to 96 bytes using SHAKE256
    (pk_M, sk_M) = ML-KEM-768.KeyGen_internal(expanded[0:32], expanded[32:64])
    sk_X = expanded[64:96]
    pk_X = X25519(sk_X, X25519_BASE)
    return (sk_M, sk_X, pk_M, pk_X)
  ```
  and `GenerateKeyPair()` returns `sk = random(32)` with the public key `concat(pk_M, pk_X)`.
  So: `d = expanded[0:32]`, `z = expanded[32:64]` (FIPS 203's two seed halves), X25519 secret
  `expanded[64:96]`.
- **Encapsulation** (for later encryption by OpsCrew itself; sops does this part): X-Wing's shared
  secret is `SHA3-256(ss_M || ss_X || ct_X || pk_X || XWingLabel)` with `XWingLabel` the 6 bytes
  `5c2e2f2f5e5c` (X-Wing draft). The age stanza then wraps the file key with HPKE SealBase (RFC 9180
  6.1), HKDF-SHA256, ChaCha20-Poly1305, `info = "age-encryption.org/mlkem768x25519"`, empty AAD; the
  stanza is `-> mlkem768x25519 <base64 enc, 1120 bytes>` with a 32-byte body (c2sp.org/age).
- **Ran locally (Node v24.22.1), against the spec's own example:** the identity
  `AGE-SECRET-KEY-PQ-1XX76JRALNLXDMEW0CRK45QMCCH4X06SE84UN3VPM33W6HWDX0H3SK3ZQFR` decodes to 32 bytes;
  SHAKE256 to 96 bytes; ML-KEM-768 public key from `expanded[0:64]`; X25519 public key from
  `expanded[64:96]`; Bech32 under `age1pq` of the 1216 bytes equals the spec's example recipient
  exactly (1959 characters).
- **Sources:** c2sp.org/age (above); draft-ietf-hpke-pq-03 (section 4 and Table 3);
  draft-connolly-cfrg-xwing-kem-10 (`expandDecapsulationKey`, sizes, label); age `pq.go`
  (v1.4.0): `ParseHybridIdentity` requires HRP `AGE-SECRET-KEY-PQ-`, `ParseHybridRecipient` requires
  `age1pq`, and key bytes go to `hpke.MLKEM768X25519().NewPrivateKey` / `NewPublicKey`
  (`filippo.io/hpke`). `HybridIdentity.String()` upper-cases the Bech32.
- **Unverified:** the X-Wing draft is `-10` as fetched; the spec cites hpke-pq-03 and never names the
  X-Wing draft's number. The recipient match above is the evidence that the two agree for derivation.

## R2. Can Node 24's built-in crypto derive the recipient? Yes, no dependency

- **Decision:** derive the recipient with `node:crypto` only, on Node 24.15 or newer. Keep the existing
  Bech32 code (it already has no 90-character limit; the recipient is about 1959 characters, so check
  that `bech32Decode` and `isAgeRecipient` accept it; ran locally with a separate copy of the same
  algorithm only, not with `age.ts` itself).
- **What worked (ran locally):**
  1. `createHash("shake256", { outputLength: 96 }).update(identityBytes).digest()`.
  2. `createPrivateKey({ key: expanded.subarray(0, 64), format: "raw-seed", asymmetricKeyType: "ml-kem-768" })`
     (the 64-byte seed is `d || z`, the order X-Wing uses).
  3. `createPublicKey(thatKey).export({ format: "raw-public" })` gives the 1184-byte `pk_M`.
  4. `createPrivateKey({ key: expanded.subarray(64), format: "raw-private", asymmetricKeyType: "x25519" })`,
     then `createPublicKey(...).export({ format: "raw-public" })` gives the 32-byte `pk_X`. (The existing
     PKCS#8-prefix route in `age.ts` also works for X25519 and needs no new Node.)
  5. Concatenate `pk_M || pk_X` and Bech32-encode under `age1pq`.
  Note `keyObject.createPublicKey` is not a method; use `crypto.createPublicKey(privateKeyObject)`.
- **Exact versions** (Node docs `crypto.json`, `added`/`changes`):
  - ML-KEM key pairs in `crypto.generateKeyPair` and `generateKeyPairSync`: v24.7.0.
  - `crypto.encapsulate(key)` and `crypto.decapsulate(key, ciphertext)`: v24.7.0. Ran locally: a
    1088-byte ML-KEM-768 ciphertext, 32-byte shared key, decapsulation matches. (This is plain
    ML-KEM, not X-Wing; the X-Wing combiner, X25519 half and HPKE are not built in.)
  - `'raw-seed'` and `'raw-private'` formats in `crypto.createPrivateKey`, and `'raw-public'`,
    `'raw-private'`, `'raw-seed'` in `keyObject.export`: v24.15.0. The docs list `raw-public` and
    `raw-seed` for ML-KEM (not `raw-private`) and `raw-public`, `raw-private` for X25519, each marked
    "Stability: 1.1 - Active development".
  - JWK for ML-KEM: v24.18.0 (not needed).
  - `createHash` with `outputLength` for XOF hashes such as SHAKE256: v12.8.0.
  - `crypto.hash(algorithm, data, { outputLength })`: `outputLength` added v24.4.0.
  - ML-KEM exposes `'ml-kem-512'`, `'ml-kem-768'`, `'ml-kem-1024'`, OIDs in the docs.
- **Consequence for the engine range:** the repo says `node >=22.9`. Nothing above is documented for
  Node 22; I did not check Node 22's docs, so Node 22 support is unverified and presumed absent.
  Either raise `engines` to a Node 24 minimum (24.15.0 for the raw seed formats) or add the fallback
  below. The CLI is the only bundled package; check which Node its users run.
- **Smallest fallback dependency, if Node 22 must stay:** `@noble/post-quantum` (MIT, depends only on
  `@noble/curves` and `@noble/hashes`, `engines node >= 20.19.0`; latest 0.8.0 published 2026-12-08 per
  the npm registry). I did not read its source or verify that it exposes X-Wing or ML-KEM-768 key
  generation from a `d || z` seed, so that is unverified; a lead decision on a dependency is needed
  before any use. Not recommended while `engines` can move to Node 24.
- **Sources:** nodejs.org crypto docs v24 (above), local run.

## R3. sops 3.13.3 and hybrid keys, end to end

- **Decision:** sops 3.13.3 can encrypt to `age1pq1…` recipients and decrypt with hybrid identities
  with no change to OpsCrew's sops calls. Read from source; not executed (no sops binary here; first
  live check is an open question).
- **Library:** `go.mod` at v3.13.3 requires `filippo.io/age v1.3.1` and (indirect) `filippo.io/hpke
  v0.4.0`. age v1.3.1's `pq.go` has the same hybrid code (label `age-encryption.org/mlkem768x25519`,
  HRPs, `hpke.MLKEM768X25519()`) as v1.4.0's, so files are compatible (the `grep` of both files
  matched line for line; the full diff was not read). The CHANGELOG lists "Age: support hybrid
  post-quantum identities (#2033)" under 3.12.0.
- **Encrypt path** (`age/keysource.go`):
  - `MasterKeysFromRecipients` splits on commas, `MasterKeyFromRecipient` -> `parseRecipient`:
    `case strings.HasPrefix(recipient, "age1pq1"): age.ParseHybridRecipient(recipient)`. This case
    comes before the plugin case (`age1` with more than one `1`), so `age1pq1…` does not fall into
    the plugin branch.
  - `MasterKey.Encrypt(dataKey)` calls `age.Encrypt(armorWriter, key.parsedRecipient)`: one age file
    per master key, armored, holding the sops data key.
- **Decrypt path:** `MasterKey.Decrypt()` -> `loadIdentities()` -> `age.Decrypt(armorReader,
  key.parsedIdentities...)`. `parseIdentity` dispatches on prefix: `AGE-PLUGIN-`, then
  `AGE-SECRET-KEY-PQ-1` -> `age.ParseHybridIdentity`, then `AGE-SECRET-KEY-1` -> `age.ParseX25519Identity`.
- **Where an identity is read from:**
  - `SOPS_AGE_KEY`: the value is the key text itself; each non-empty line is split on whitespace and
    every word parsed (`allowMultipleKeysPerLine: true`), so one or several identities, legacy or
    hybrid, separated by spaces or newlines.
  - `SOPS_AGE_KEY_FILE`: a path; one identity per line (`allowMultipleKeysPerLine: false`); blank
    lines and `#` comments are skipped.
  - Also `SOPS_AGE_KEY_CMD` (command output, with `SOPS_AGE_RECIPIENT` passed to it), the SSH
    variables, and the default key file under the user config dir (not read in full; the last is
    unverified here).
- **Mixed legacy and hybrid in one key file or variable: accepted.** `parseIdentity` is per line or
  word, so both kinds parse into one `ParsedIdentities`. The sops test `TestParsedIdentities_Import`
  imports a legacy, another legacy and a hybrid identity (`AGE-SECRET-KEY-PQ-1JPDDEMS…`) and expects
  3 parsed. age then tries each identity against the stanzas. The test covers parsing only, not a
  decrypt with a mixed file.
- **Gap, not blocking:** the sops test file has a hybrid identity but no hybrid recipient, and I did
  not see an encrypt/decrypt round-trip with `age1pq1` in `keysource_test.go` (only grep hits for the
  identity). Treat a real round-trip as unverified until the live check.
- **Sources:** getsops/sops v3.13.3 `age/keysource.go`, `keysource_test.go`, `go.mod`, `CHANGELOG.md`.

## R4. What age says to do about legacy keys, and mixing

- **Decision:** generate hybrid keys by default and re-encrypt `secrets.sops.json` to the new
  recipient; do not keep a legacy recipient beside the hybrid one once a recovery key is replaced.
- **age's position** (age-encryption.org/pq-warning): "we don't believe age's original X25519-based
  keys are up to that job anymore, and you need to take action"; files encrypted with legacy keys
  "could become retroactively decryptable in the future"; "You need to generate new post-quantum
  keys, and you need to re-encrypt files that were encrypted with legacy non-PQ keys." The v1.4.0
  release notes repeat it: "`age-keygen` now defaults to post-quantum keys", "`age` now warns on any
  use of legacy non-PQ keys." v1.3.0 introduced `age-keygen -pq` and the `age1pq1…` /
  `AGE-SECRET-KEY-PQ-1…` strings.
- **Can one age file carry both?** Technically yes at the format level: the CCTV vector
  `hybrid_and_x25519` (header with an `X25519` and an `mlkem768x25519` stanza) is `expect: success`
  for the hybrid identity. But the spec says: "This recipient type is secure against future
  cryptographically-relevant quantum computers, so the same file SHOULD NOT be encrypted to both this
  recipent [sic] type and to other non-quantum-resistant recipient types." And age's `HybridRecipient`
  returns the label `postquantum` from `WrapWithLabels`; its doc comment says bypassing that needs
  wrapping the type to hide `WrapWithLabels`, i.e. age's own `Encrypt` refuses to mix. (I read the
  label and the comment in `pq.go`, not `age.Encrypt`'s code, so the refusal itself is from the
  comment.)
- **Mixing defeats the protection.** An attacker who records the file and later breaks X25519 reads
  the file key from the legacy stanza, whatever the hybrid stanza does. The weakest recipient sets
  the strength.
- **sops sidesteps age's refusal, which makes it easier to fall into.** sops calls `age.Encrypt`
  once per master key (R3), so each recipient gets a separate single-recipient age file and age's
  label check never sees two kinds at once. A sops file listing one legacy and one hybrid `age:`
  recipient is allowed and is not post-quantum: the data key is wrapped in an X25519 age file too.
  OpsCrew must therefore make sure `opscrew/.sops.yaml` and the sops file carry no legacy recipient
  after migration (a check, a migration step, or a clear refusal). That sops does not itself warn is
  from the code read (no mixed-type check in `keysource.go`), not from a run.
- **Sources:** age-encryption.org/pq-warning; age v1.4.0 and v1.3.0 release notes; c2sp.org/age;
  `pq.go` v1.3.1/v1.4.0; CCTV `age/testdata/hybrid_and_x25519`; sops `keysource.go`.

## R5. Length of the recipient strings

- **Decision:** a hybrid recipient is 1959 characters; design every place that shows or stores one
  for that, and never print it whole in a message.
- **Rationale:** 1216 bytes = 9728 bits = 1946 Bech32 characters, plus `age1pq` (6), the separator
  `1` (1) and the 6-character checksum = 1959. Measured: the spec's example recipient is 1959
  characters long, and a recipient derived locally matched it. The identity is 77 characters
  (32 bytes -> 52 data characters + `AGE-SECRET-KEY-PQ-` (18) + `1` + 6). For comparison a legacy
  recipient is 62 characters.
- **Consequences for OpsCrew** (design work for the spec, not decided here):
  - Messages and status lines should show a short form (for example the first and last characters,
    or a fingerprint such as a hash of the recipient) with the full string kept only in
    `opscrew/.sops.yaml` and files. A fingerprint is a design choice for the spec, not an age format.
  - `isAgeRecipient` and any length limits, regexes, table columns, YAML line widths and Bech32's
    90-character limit (already lifted in `bech32Encode`) need a check; `bech32Decode` has no cap.
  - The Alloy and dashboard code that treat recipients as short strings (not searched here).
- **Sources:** c2sp.org/age example; local measurement.

## R6. Test vectors OpsCrew's tests can use

- **Decision:** use the spec's example pair as the derivation vector and the C2SP CCTV `age`
  vectors for decrypt tests; neither contains a secret-shaped literal that trips push protection to
  our knowledge, but check the file before committing: they are `AGE-SECRET-KEY-PQ-1…` strings,
  and `AGENTS.md` says to keep secret-shaped literals out (use `{{FAKE:<kind>}}` markers or generate
  values). Whether the repository's `fakeSecret` / `materializeFixture` helpers need a new kind for
  `AGE-SECRET-KEY-PQ-` is unverified; the lead decides.
- **Derivation vector (c2sp.org/age):**
  identity `AGE-SECRET-KEY-PQ-1XX76JRALNLXDMEW0CRK45QMCCH4X06SE84UN3VPM33W6HWDX0H3SK3ZQFR` and the
  recipient `age1pq1x34nzsvr0rxjsgdn8zgyhfe8j7ceq5r9rdelkjuh3y235jzxshfg87pzf5zrqtzdxz95paef6caq5aapd…`
  (1959 characters, in the spec section "mlkem768x25519 recipient stanza"'s preceding text; copy from
  the spec file rather than retyping). It is the vector the local run matched. The spec also has an
  example stanza and does not label it a vector.
- **age's published test vectors:** `https://age-encryption.org/testkit` redirects to
  `https://github.com/C2SP/CCTV/tree/main/age` (its README describes the format: a header of
  `expect`, `payload`, `file key`, `identity`, `armored`, `comment`, a blank line, then the age file).
  At commit `b88c4b20` the folder has 147 files; the hybrid ones are `hybrid`, `hybrid_identity`,
  `hybrid_and_x25519`, `hybrid_multiple_recipients`, `hybrid_no_match`, `hybrid_uppercase`,
  `hybrid_x25519_arg`, `hybrid_extra_argument`, `hybrid_bad_tag`, `hybrid_grease`, `hybrid_long_file_key`,
  `hybrid_long_share`, `hybrid_short_share`, `hybrid_not_canonical_body`, `hybrid_not_canonical_enc`,
  `hybrid_currupted_enc_mlkem`, `hybrid_currupted_enc_x25519`, `hybrid_low_order` and `armor_hybrid`.
  Each gives the Bech32 `identity` to unwrap with, the `file key`, and a SHA-256 `payload`; `expect` is
  `success` (for example `hybrid`, `hybrid_and_x25519`, `hybrid_multiple_recipients`) or a failure kind
  (`hybrid_identity` is `header failure`: the X25519 part of `enc` is the identity point).
  The vectors do not list the recipient, so `hybrid`'s recipient is derivable only from the identity
  (R1).
  These test decryption (what `ageDecryptStream` would need), not key generation. An OpsCrew test
  of the derivation uses the spec pair above.
- **sops's own test identity:** `AGE-SECRET-KEY-PQ-1JPDDEMSK6G9MG0VNJRSA0QKZ05CF4H6TK50YZGDKZKTRGC5Z7KEQUDUPG6`
  in `age/keysource_test.go` (a mock; its recipient is not given there).
- **Sources:** c2sp.org/age; `https://github.com/C2SP/CCTV/tree/main/age` and its `README.md` and
  `testdata/*`; sops `keysource_test.go`.

---

## Open questions

1. **Node floor.** Can `engines` move from `>=22.9` to Node 24.15.0 (the raw seed formats), or must
   Node 22 keep working (then `@noble/post-quantum`, a dependency the lead adds)? Node 22 support for
   ML-KEM is unverified.
2. **A live sops round trip.** Run sops 3.13.3 with `age1pq1…` in `.sops.yaml`, encrypt, decrypt with
   `SOPS_AGE_KEY` holding the hybrid identity, and a mixed legacy-plus-hybrid key file. Not run here.
3. **`ageDecryptStream`.** It opens only legacy files today. For snapshot off-server copies made to a
   hybrid key it needs X-Wing decapsulation (Node's `decapsulate` is plain ML-KEM; X25519, the
   SHA3-256 combiner, HPKE open and the stanza checks are on OpsCrew) or a switch to the age binary.
   Its size and test plan belong to the spec.
4. **Migration.** How an existing app moves from a legacy recipient to a hybrid one (re-encrypt
   `secrets.sops.json`, replace the recipient in `opscrew/.sops.yaml`, retire the old identity, and
   what the user must keep) and whether a mixed file is refused outright (R4).
5. **Display of a 1959-character recipient** in messages and `.sops.yaml` (R5).
6. **Fixtures.** Whether `fakeSecret` needs an `age-pq` kind, and whether the CCTV vector files may
   be copied into the repository (license not read here).
7. **X-Wing draft number.** The spec cites hpke-pq-03; X-Wing was read at `-10`. Derivation matched the
   spec's own example, so low risk.

## Still legacy-only after #275 (for 078's tasks)

#275 masks post-quantum identities and registers them with the redactor wherever an identity is
read. Accepting one is 078's work, and its tasks must cover each of these places:
- **Restore:** `agents/src/secrets/restore.ts` `identityOf`.
- **Recipient:** `core/src/crypto/age.ts` `identityScalar`, through `ageRecipientOf`.
- **Decryption:** `ageDecryptStream`, which finds only `AGE-SECRET-KEY-1`.
- **Key generation:** `generateAgeIdentity`, with the tests that assert the generated key's legacy
  prefix (git-platform, actions-state, provision, rotate, secrets, the MCP deploy and secrets
  tools, age.test).
- **Text the user sees:**
  - the paste prompt in `cli/src/commands/secrets.ts`, "Paste your age key (AGE-SECRET-KEY-1…)";
  - the hint in `age.ts`, "starts with AGE-SECRET-KEY-1";
  - provision's never-paste hint in `cli/src/commands/provision.ts`.

  Each names both forms once post-quantum keys are accepted.
