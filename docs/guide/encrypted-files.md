# Repositories with encrypted files

Some teams keep their settings and keys in the repository itself, encrypted, so that a new version
of the app and its settings travel together. OpsCrew recognises these files by what is in them, not
only by their names. It never decrypts one and never asks for your key.

| Tool | What Git holds | What is on your disk |
|---|---|---|
| [SOPS](https://getsops.io/) | Readable names, encrypted values | The same |
| [dotenvx](https://dotenvx.com/) | Readable names, encrypted values | The same |
| [git-crypt](https://github.com/AGWA/git-crypt) | The whole file, encrypted | Plain text, once you ran `git-crypt unlock` |
| [git-secret](https://github.com/sobolevn/git-secret) | `<file>.secret`, encrypted | The plain file too, once you ran `git secret reveal` |
| [age](https://github.com/FiloSottile/age) | The whole file, encrypted | The same |

## What each command does with them

- **`scan`:** an encrypted value is no finding. A plain value in a file that is otherwise encrypted
  is one, and so is a committed age or dotenvx private key.
- **`analyze` and `design`:** the names in a dotenv file (`.env`, `.env.production`, `prod.env`) that
  SOPS or dotenvx encrypted count as your app's variables. An encrypted value is never read as a
  setting. Names in encrypted YAML, JSON and INI files don't count.
- **`provision`:** stops before it changes anything when the file with your app's values is encrypted,
  and says what to do. The file with the test values of previews and restore drills counts too.
- **`drift`:** says that it can't compare the values in an encrypted file, and compares the rest.
- **`values set`:** refuses a value that is still encrypted.
- **`publish`:** sends a `.env` file only when SOPS or dotenvx encrypted every secret value in it, in
  every commit it sends.

## Giving your app its values

**A deploy doesn't decrypt your files yet.** Your app gets its values as any app does: `provision`
asks for them, or reads them from the file `OPSCREW_APP_ENV_FILE` names. When your `.env` is
encrypted, do one of these:

- **In a script:** decrypt it into a file outside the repository, name that file in
  `OPSCREW_APP_ENV_FILE`, and delete it afterwards.
- **In a terminal:** move the encrypted file out of the project while `provision` runs, type the
  values when it asks, then put the file back.
- **With git-crypt:** run `git-crypt unlock` first.

## Plain values in an encrypted file

SOPS and dotenvx let you leave a setting readable on purpose:

- **SOPS, by what stays plain:** `unencrypted_suffix` (such as `LOG_LEVEL_unencrypted`) or
  `unencrypted_regex`.
- **SOPS, by what gets encrypted:** `encrypted_suffix` or `encrypted_regex`. Every name that doesn't
  match, and isn't inside one that does, is plain on purpose.
- **dotenvx:** a name that ends in `_PLAIN`.

OpsCrew accepts such a value while neither its name nor the value looks like a secret, so
`DB_PASSWORD_unencrypted` is still a finding.

Any other plain value is a finding too (`secrets/plain-in-encrypted-file`): it was probably added by
hand and never encrypted. Everyone with the repository can read it, so:

1. Change the secret where it is used.
2. With SOPS, take its line out of the file and add the new value with `sops edit <file>`. With
   dotenvx, write the new value and run `dotenvx encrypt -f <file>`.

A pattern that OpsCrew can't read, or that would take too long, is reported with its file: no value
there counts as plain on purpose. If none of them is a secret, list the file in `opscrew/scan.yaml`.

Such a value can't be left out of the findings. If it is a setting anyone may read, give it a name
that the tool leaves plain on purpose.

A value that is plain on purpose, and still looks like a secret, is only a guess
(`secrets/plain-on-purpose-in-encrypted-file`). If it isn't one, list the file in
[`opscrew/scan.yaml`](security.md#what-the-scan-leaves-out). `publish` follows that list too, except
for `.env` files.

When what the tool writes about its keys is damaged or missing, nothing in the file counts as plain on
purpose, and a committed `.env` with plain values is reported like one that was never encrypted.

## Files that are plain text on your computer

git-crypt and git-secret give you the plain file under its own name, such as `conf/prod.yaml`.
OpsCrew finds these files in `.gitattributes` (`filter=git-crypt`) and in git-secret's list, and keeps
them away from:

- **AI models:** OpsCrew's agents can't read or change such a file, search a folder without leaving it
  out, or have Git show what is in it. They can't change which files are encrypted either.
- **Your app's image:** `design` and `adapt` add these files to `.dockerignore`. When your own
  `.dockerignore` brings one back with a line that starts with `!`, both stop and name the file. Take
  that line out, and give the app what it needs from the file as an environment variable.

`scan` doesn't report the secrets in a file that git-crypt opened here as committed. One finding lists
all the files that are open on this computer. The scan leaves a file's secrets out only when all of
this is true, and reports them otherwise:

- Git holds the file encrypted, both in the last commit and in what is staged for the next one. A file
  committed before git-crypt was set up isn't.
- git-crypt is set up in this copy of the repository, as `git-crypt unlock` does it, so that Git
  encrypts the file again when you commit it.

OpsCrew reads these settings and never runs git-crypt or any other program they name. So it can't tell
whether that program really is git-crypt, or whether the plain file still has what Git holds. In a
folder you got as an archive instead of cloning it, someone else may have written the settings.

To find these files, OpsCrew reads only regular files inside the project (and Git's own
`info/attributes`), up to 256 KB each. When git-secret's list is larger, a link or a pipe, every file
with a `.secret` file beside it counts as opened instead. A `.gitattributes` like that counts as
missing, so its files aren't kept away from models and images.

Buildpacks don't read `.dockerignore`. Your pipeline builds from a fresh copy of the repository, where
these files are encrypted or missing, unless a step of your own opens them there.

`publish` stops before a **first commit** that should go through git-crypt or another Git filter,
because it can't run that filter. Make that commit yourself, then publish. It never sends a `.env` file
that git-crypt encrypts: push such a repository with `git push`.

## What OpsCrew doesn't recognise

- **SOPS values without what SOPS writes about its keys** (the `sops` part), except in a dotenv file:
  each value is still left out of the findings, but the file doesn't count as encrypted.
- **dotenvx values in another form than `encrypted:…`**, such as `DOTENV-CIPHERTEXT-3`.
- **git-crypt set up outside the repository**, in the file that Git's `core.attributesFile` names. Put
  the lines in the repository's `.gitattributes`, so that OpsCrew keeps the opened files away from
  models and images.

## Keep the keys out of the repository

Whoever has the key can read every version of the files, old ones included. Never commit an age key
(it starts with `AGE-SECRET-KEY-`) or dotenvx's `.env.keys`: `scan` reports a key as critical, and
`publish` refuses it. If one was committed, make a new key and change every value the old one opens.
