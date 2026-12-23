# Specification: PuTTY private keys (099)

**Feature:** `099` · **Issue:** [#483](https://github.com/opscrew-hub/opscrew/issues/483) · **Target release:** 0.2.19

## Goal

A PuTTY private key file (`.ppk`) works wherever OpsCrew takes the path of an SSH key file, with no
`puttygen` step. The key stays on the user's computer.

## Functional requirements

- **FR-9901 (detection):** a key file is PuTTY's when its first line starts with
  `PuTTY-User-Key-File-2:` or `PuTTY-User-Key-File-3:`, whatever its extension. Every other file is
  passed to OpenSSH as today, unread beyond its first line.
- **FR-9902 (conversion):** unencrypted version 2 and 3 files holding `ssh-ed25519`, `ssh-rsa`,
  `ecdsa-sha2-nistp256`, `-nistp384` or `-nistp521` keys are converted to the OpenSSH private key
  format with Node's `crypto` alone. The file's MAC is checked first, and a mismatch is refused as a
  damaged file.
- **FR-9903 (encrypted keys):** a file whose `Encryption` isn't `none` is refused in plain English:
  load it into the SSH agent and answer `agent`, or export an OpenSSH key without a passphrase.
  OpsCrew never asks for the passphrase and never derives the key.
- **FR-9904 (the converted file):** it exists only while the `ssh` or `sftp` process that needs it
  runs. It is created empty under OpsCrew's per-user folder, never in the system temp folder, made
  owner-only (mode 0600, or an owner-only ACL on Windows), and only then filled. When it can't be
  made owner-only, it is removed and the command stops. It is removed in `finally`, and a file left
  by a killed run is removed by the next conversion.
- **FR-9905 (secrecy):** the key's private values and the converted text are registered with the
  redactor before anything else happens to them. No message, log, audit entry or report holds them.
- **FR-9906 (one parser):** servers, runner machines, a second app's first-app login and SFTP
  hosting all use the same function.
- **FR-9907 (what is recorded):** the path the user gave, as today; never the converted file's.
- **FR-9908 (the backup copies' SFTP key):** `OPSCREW_OFFSITE_SFTP_KEY` accepts an unencrypted
  `.ppk` too. It is converted in memory, and what goes on the server is the OpenSSH text, handled
  exactly as an OpenSSH key given there is today.
- **FR-9909 (the public key of a created server's login):** when the user's key is a `.ppk` and has
  no `.pub` beside it, OpsCrew takes the public key from the file, once its MAC is verified. An
  encrypted file can't be verified, so it is refused with FR-9903's message.

## Out of scope

Encrypted `.ppk` files, `ssh-dss` keys, and writing `.ppk` files.

## Success criteria

- **SC-9901:** for each key type and both versions, `ssh-keygen -y` reads the converted file and
  prints the public key the `.ppk` file holds.
- **SC-9902:** after success, failure, a timeout and a cancelled command, no converted file is left.
