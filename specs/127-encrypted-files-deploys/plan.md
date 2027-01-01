# Implementation plan: More kinds of encrypted repository files in deploys (127)

## Decisions (lead, 2027-01-01)

- **D1, OpsCrew's own reader for dotenvx, git-crypt and age.** One generated Node script decrypts on the runner. The
  formats are small: secp256k1 ECIES with AES-256-GCM (dotenvx), AES-256-CTR with an HMAC of the content as its nonce
  (git-crypt), and age, which `packages/core/src/crypto/age.ts` already reads.
  - *Why not the tools:* dotenvx's program runs commands it finds in values, with no switch to turn it off. git-crypt has
    no arm64 binary, passes a plain file through with exit code 0, and opens files only in the working tree.
  - *The proof:* container tests make the files with the real, pinned tools and read them with the script.
- **D2, where the script runs:** in the Node image OpsCrew already pins for its server agent, started by the deploy job with
  no network, a read-only root, no capabilities, and the key file mounted read-only. The ciphertext comes on standard
  input and the plain text leaves on standard output. Nothing is installed on the runner.
- **D3, git-secret keeps `gpg`:** an OpenPGP reader of our own isn't worth its risk. The runner gets a GnuPG home of its own
  with one key without an expiry date. The output is checked, since `gpg` may exit 0 without having decrypted.
- **D4, SOPS stays with `sops`,** for dotenv files and, in wave 2, for YAML, JSON, INI and binary ones.
- **D5, shared keys go to the runner by a host plan,** as 122 sends deploy secrets: over standard input, with the plan
  holding only the tool, the public key or a fingerprint of the file's key, and the path. 116's promise about the Git host holds. It
  isn't the safety model that changes: the runner is the user's machine, and each write is approved by its hash.
- **D6, git-crypt by key file only.** With GPG users the runner would still open every file with the one repository key, so a
  key pair of its own protects nothing more, and it needs an undocumented way to unwrap the key.
- **D7, dotenvx values that dotenvx would change stop the deploy.** Passing `$NAME` on as text would give the app another
  value in production than on the developer's computer.
- **D8, files for the app are single read-only bind mounts** (wave 2). The file has mode 0444 inside a folder with mode 0700,
  so any user in the container can read it and no other login on the host can. Compose's `file:` secrets are the same
  mount, and its `environment:` secrets fail on a read-only root.
- **D9, the build's cache key is the encrypted file's Git blob id** (wave 3), which is public to everyone who can read the
  repository already. A hash of the values would let somebody guess short ones.
- **D10, one table row for each tool:** what it is called, how it is recognised, whose key it needs, how it decrypts and
  what the user runs to add or replace a key. Shared code reads the row and never compares a tool's name.

## Shared files

`packages/plan-schema`: one optional list for the files (wave 2). `packages/connectors/ssh-host`: the host plan step for the
runner's keys gets a kind for each row. No dependency is added, unless T12702 finds that Node's own crypto lacks a part.

## With the features around it

- **122:** the setting works beside `environment.secrets: server`; the joined values go to the same place.
- **123:** a release made without the Git host decrypts where it is built. 123's plan names this feature's script as the
  reader, so neither builds a second one.

## Constitution check

- **I:** each key on a runner is written by a host plan approved by hash. No standing approval is added.
- **IV:** keys and values go through pipes and standard input, are masked in logs, and stay out of prompts, plans, the audit
  log, generated files and the Git host.
- **X:** no new dependency; the Node image and `sops` are already pinned.
