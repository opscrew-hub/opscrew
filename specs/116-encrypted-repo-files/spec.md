# Specification: Repositories that keep their sensitive files encrypted (116)

**Feature:** `116` · **Target release:** 0.2.18 · **Origin:** the open part of
[#384](https://github.com/opscrew-hub/opscrew/issues/384) · **Facts and threat model:** [research.md](research.md)

## Goal

A user who encrypts files in their repository can use `scan`, `design`, `publish` and deploys. The Git host never
gets the key or a decrypted value from those files, and OpsCrew never treats a file as encrypted, or as plain
text, without saying so.

## Threat model

R1 of the research, accepted by the lead on 2026-12-27. In short: the Git host carries ciphertext only. A hosted
runner belongs to the Git host, so it never decrypts. The key exists on the user's computer and on their own
runner. Whoever can run a job on that runner can read its key, so the repository must be private. No trust
grants for further devices are needed: SOPS with age already takes one public key for each device.

## Functional requirements

### Wave 1: nothing goes wrong unseen

- **FR-11601 (recognised):** files encrypted with SOPS, dotenvx, git-crypt, git-secret and age are recognised from
  their content, not only from their name.
- **FR-11602 (`scan`):** an encrypted value is no finding. A plain value in a file that is otherwise encrypted is one,
  and so is a committed age or dotenvx private key.
- **FR-11603 (`analyze`, `design`):** the names of variables in SOPS and dotenvx files count; ciphertext never counts as
  a value, and the tools' own fields never count as variables.
- **FR-11604 (`provision`):** ciphertext is never deployed as a value. Until wave 2 covers the file, the command stops and
  says what to do.
- **FR-11605 (`publish`):** a SOPS or dotenvx file whose every secret value is encrypted may be sent. One with a plain
  value is refused by name. The refusal of other Git filters stays (#696).
- **FR-11606 (AI and images):** a file that git-crypt or git-secret has opened on this computer never goes to a model
  and never into a container image, whatever its name.

### Wave 2: deploys with SOPS and age

- **FR-11607 (the setting):** the plan names the encrypted dotenv file of an environment. It needs a private
  repository and a runner of the user's own (`server` or `host`). Any other runner is refused, with the reason.
- **FR-11608 (the runner's key):** a host plan approved by hash makes an age key on the runner, readable by the
  runner's user alone. It never leaves that machine. OpsCrew prints its public half for the user to add to `.sops.yaml`.
- **FR-11609 (the deploy):** the job decrypts through a pipe and joins the values with those OpsCrew made. A missing key,
  a file it can't open, a plain value, or a variable that both sides have stops the deploy before anything
  changes. Decrypted values are never uploaded to the Git host, and never logged.
- **FR-11610 (one source):** `opscrew values` and `provision` don't ask for a variable the encrypted file has. They say to
  change it there with `sops`.
- **FR-11611 (said plainly):** the design summary and the guide say what the Git host still holds: the values OpsCrew
  made itself, such as a database's password.

## Out of scope in this version

- Deploys that decrypt dotenvx, git-crypt or git-secret files. Wave 1 recognises them and refuses with the next step.
- Encrypted files other than dotenv, and values needed while the image is being made.
- Keys in a cloud's key service.

## Success criteria

- **SC-11601:** a repository with a SOPS `.env` passes `scan` and `publish`; with one value in plain text, both name it.
- **SC-11602:** after a deploy, no secret of the Git host and no line of the job's log holds a value from the encrypted file.
- **SC-11603:** a project without encrypted files renders the same files, except for one command in its start script and
  one in its rollback script: they take away the names file a deploy with the setting left, and bring it back.
  On GitLab, Azure Pipelines and Bitbucket the deploy and the manual rollback also get one command that removes what
  the last deploy kept, a fix that has nothing to do with the setting.
