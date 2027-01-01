# Repositories with encrypted files

Some teams keep their settings and keys in the repository itself, encrypted, so that a new version
of the app and its settings travel together. OpsCrew recognises these files by what is in them, not
only by their names. On your computer OpsCrew never decrypts one. Your own runner can, in a
deploy: see [Deploying from encrypted files](#deploying-from-encrypted-files).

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
  unless `environment.encryptedEnvFile` names it for a runner of your own. Then `provision` gives the
  runner what opens the file (in a host plan you approve), doesn't ask for the variables that are in
  it, and says how to change them there. The file with the test values of previews and restore drills
  must still be plain text.
- **`values`:** `values list` says which values come from the encrypted file and how you change them
  there. `values set` and `unset` refuse those, and any encrypted value passed by hand. Of a file that
  is [encrypted as a whole](#files-whose-names-cant-be-read) they say that they don't know its
  variables.
- **`status`:** shows each file the runner decrypts, what encrypted it, and the public half of the key
  the runner made, with the command that opens the file to it.
- **`secure`:** reports a repository that isn't private as a high finding, because anyone who can run a
  job on that runner could read its key.
- **`drift`:** checks that the runner still has what opens the files. It can't compare the values in an
  encrypted file, says so, and compares the rest.
- **`publish`:** sends a `.env` file only when SOPS or dotenvx encrypted every secret value in it, in
  every commit it sends.

## Deploying from encrypted files

Your own self-hosted runner can decrypt files of the repository while it deploys, so their secrets
never touch the Git host's secrets store. There are two settings, and you can use both:

- **`environment.encryptedEnvFile`:** a dotenv file (such as `.env.production`), whose variables become
  the app's environment variables.
- **`environment.encryptedFiles`:** files of any other kind, such as a service account's JSON or a
  certificate, which [the app reads as files](#files-the-app-reads).

OpsCrew tells from a file's content what encrypted it, so neither setting names the tool.

### Requirements

- **A private repository.** Public and internal repositories are refused, even with fork pull-request
  approval turned on, because anyone who can run a job on the runner could read its key.
- **A runner of your own** (`environment.runner: server` on the app's server, or `environment.runner:
  host` on a runner machine). Hosted runners and the local runner are refused, as are previews, a mail
  server and your own Docker Swarm.
  - **Write access, with either runner:** anyone with write access to the repository can push a
    workflow on any branch that targets the runner (the app's server with `runner: server`, the
    runner machine with `runner: host`) and read its key, regardless of the environment's branch
    protection rules. Only give write access to people you trust with the values in these files.
- **Encrypted files, committed.** A plain value in a SOPS or dotenvx file stops `provision` and the
  deploy.

### The runner's own key, or a copy of yours

Your files need one key on the runner. Whose key that is depends on the tool:

| Tool | The runner's key | What you do once |
|---|---|---|
| SOPS | An age key it makes for itself | Add its public key to `.sops.yaml` and run `sops updatekeys <file>` |
| age | An age key it makes for itself | Encrypt the file again, with its public key as one more `-r` |
| git-secret | A GnuPG key it makes for itself | `gpg --import`, `git secret tell <its email>`, `git secret hide` |
| dotenvx | A copy of the file's private key | Give `provision` the key |
| git-crypt | A copy of the repository's key file | Give `provision` the key file |

- **With a key of its own**, the private half is made on the runner and never leaves it. You can take
  that one reader away later without changing anyone else's key. What it could read by then still
  needs replacing.
- **A shared key** is the same one that everyone who reads the files has. OpsCrew sends your copy to
  the runner over SSH and keeps it nowhere else. To take it away from one reader you need a new key,
  which means encrypting the files again and giving the new key to everybody.

An environment's runner has one key, so all its files have to be of one tool. SOPS and age together
are fine: the runner's age key opens both.

With SOPS the runner also gets OpsCrew's pinned `sops` program, checked by its SHA-256, and with
git-secret the package `gnupg`. For the others nothing is installed: OpsCrew reads those files
itself, on x86-64 and ARM64 alike. git-crypt and dotenvx don't have to be on the runner.

### Setting it up

1. Point the environment at your files and at a runner of your own. For a dotenv file:

   ```bash
   opscrew env set --runner server --encrypted-env-file .env.production
   ```

2. Run `opscrew provision` and approve the host plan. Nothing changes before your approval.

   - **SOPS, age and git-secret:** the runner makes its key, and OpsCrew prints the public half and the
     command that opens your file to it. A later `provision` keeps the same key, and `opscrew status`
     shows both again.
   - **dotenvx and git-crypt:** OpsCrew asks for the key, or takes it from the environment as below.

3. With SOPS, age or git-secret, open the file to the runner's key and commit it:

   - **SOPS:** add the public key (`age1…`) to `.sops.yaml`, then

     ```bash
     sops updatekeys .env.production
     git add .sops.yaml .env.production
     ```

   - **age:** encrypt the file again from the plain one, for everyone who reads it and the runner:

     ```bash
     age -r <your public key> -r <the runner's public key> -o .env.production.age <plain file>
     git add .env.production.age
     ```

   - **git-secret:** save the public key that OpsCrew printed, from `-----BEGIN` to `-----END`, as
     `runner.asc`, then

     ```bash
     gpg --import runner.asc
     git secret tell <the email OpsCrew printed>
     git secret hide
     git add .gitsecret .env.production.secret
     ```

     The setting names the encrypted file: `.env.production.secret`.

4. Commit and push. The deploy opens the file on your runner.

### The key file in a script

`provision` takes a shared key from the first of these that is there:

1. **dotenvx alone:** the variable dotenvx itself reads, such as `DOTENV_PRIVATE_KEY_PRODUCTION` for a
   file with `DOTENV_PUBLIC_KEY_PRODUCTION`, or `DOTENV_PRIVATE_KEY`.
2. **`OPSCREW_APP_ENV_KEY_FILE`:** the path of the key file, absolute or from the project's folder:

   | Tool | The file it names |
   |---|---|
   | dotenvx | `.env.keys`, which dotenvx wrote, or a file with the private key alone |
   | git-crypt | What `git-crypt export-key <file>` writes. Write it outside the repository |
   | SOPS, age, git-secret | Nothing: the runner makes its own key, so the variable isn't used |

3. **The key the runner has from an earlier run**, when it opens the file.
4. **A question in the terminal.** What you type isn't shown.

```bash
git-crypt export-key ../shop.key
OPSCREW_APP_ENV_KEY_FILE=../shop.key opscrew provision
```

Before it asks for your approval, `provision` checks that the key opens the file as your last commit
has it. A wrong key, or a file you changed and didn't commit, stops it there. The plan you approve
names the key by its public half or a fingerprint, never the key itself. Delete an exported key file
when you no longer need it.

### How each deploy and rollback works

- **Pipe only, never on disk:** the deploy job opens the dotenv file through a pipe and checks that no
  variable is both in it and among OpsCrew's own secrets. Then it joins them in memory, writes
  `app.env` on the server from standard input, and puts the decrypted values into Grafana Alloy's log
  mask.
- **Nothing in a file runs.** A value is data. dotenvx's own program runs a `$(command)` and replaces a
  `$NAME` in a value. OpsCrew does neither: such a value stops the deploy and names the variable. If
  you mean it as text, write the value in single quotes, which dotenvx takes as it is.
- **No decrypted values in logs or Git host secrets:** neither the key nor any decrypted value from
  your encrypted file is stored in the Git host's secrets or printed in the job's log. On GitHub,
  Forgejo and Gitea, the deploy job immediately emits `::add-mask::` for the decrypted lines so the
  runner masks them if any later command echoes one. It leaves out `true`, `false`, lines under 4
  characters and parts of the image's own name: a mask on such a common text would make GitHub drop
  the job's results. A variable named like a secret (`…_TOKEN`, `…_PASSWORD`) with a value that short
  gets a warning, so give it a longer one. GitLab CI cannot add log masks while a job runs: there the
  step decrypts with `set +x` through pipes and prints variable names at most, and the output of the
  release command and of failed containers stays on the server. Grafana Alloy still masks all
  decrypted values in server logs.
- **Changing a value:** `opscrew provision` and `opscrew values` do not ask for or overwrite variables
  that live in the file. Change them there and push:

  | Tool | How |
  |---|---|
  | SOPS | `sops edit <file>` |
  | dotenvx | `dotenvx set <name> <value> -f <file>` |
  | git-crypt | Edit the file once `git-crypt unlock` has opened it |
  | git-secret | `git secret reveal`, edit the plain file, `git secret hide` |
  | age | Change the plain file and encrypt it again |

- **Rollbacks:** a rollback reads `<file>` from the commit that built the version you are going back
  to, so the app gets the values of that version. A version from before `<file>` was in the repository
  has none, so OpsCrew refuses that rollback and changes nothing. Roll back to a version built after
  the file was added, or put the older code back in a new commit that keeps the file (`git revert`),
  and deploy that. The runner's key has to open the older file too: with a new shared key, the runner
  keeps the earlier one for that.
- **Variables you remove from the file, or move into it from OpsCrew:** push the file and let the
  deploy finish (or run `opscrew promote` where the environment takes promotions) before `opscrew
  rotate` or a move of a service. Both stop until then. A variable that is only new doesn't stop them.

### Files whose names can't be read

git-crypt, git-secret and age encrypt a dotenv file as a whole, names included. OpsCrew never guesses
what is in it:

- `provision` and `values` say that they don't know its variables. `provision` names the variables that
  your app needs and OpsCrew has no value for: those have to be in the file.
- The deploy, which opens the file, decides. A variable that is in the file and that OpsCrew sets too
  stops it before anything changes, and the message names it.

### Files the app reads

`environment.encryptedFiles` gives the app's containers decrypted files. It takes what SOPS encrypted
as YAML, JSON, INI or binary, and any file of git-crypt, git-secret or age. dotenvx encrypts only
dotenv files, so its files go in `environment.encryptedEnvFile`.

```bash
opscrew env set --encrypted-file config/service.enc.json=/app/config/service.json
```

It adds to the files already there, or replaces the one at the same path in the container.
`--no-encrypted-files` takes them all out. In `opscrew/plan.yaml` it looks like this:

```yaml
environment:
  runner: server
  encryptedFiles:
    - file: config/service.enc.json
      mountPath: /app/config/service.json
```

- **Where they are:** every container that runs the app's image, on every server, has the file at that
  path and can only read it: the app, its workers, its scheduled jobs and the release command. That
  also works with a read-only root.
- **The plain file is on the server's disk,** as your app's values are today. It is in the app's folder,
  under `.files/`, in a folder that only the deploy login can enter. It isn't in the image, in a
  Compose file, in `docker inspect` or in a log. Inside the container, any user of the container can
  read it.
- **All files change together with the app's version.** Each version has its own set. A deploy that
  stops halfway leaves the running version's files as they were, and a failed deploy or a rollback
  brings back the files of the version it goes back to. A version's files go when its image goes from
  the server.
- **In a promotion** (`opscrew promote`), these files come from the commit the image was built from, and the
  values of `environment.encryptedEnvFile` from the commit that the promotion runs on.
- **A changed file alone is a new version:** push it, and the app restarts with it.
- **A path that would hide something is refused:** one in a folder that keeps the app's data, before
  anything changes, and one where your image already has a file, in the deploy.
- **Limits:** 20 files of at most 1 MiB each, regular files of the repository. A link is refused.
- **Taking a file off the list:** if the next deploy fails, the version that comes back starts without
  that file too, because the list is the newest one.
- **After `--no-encrypted-files`:** the plain files of earlier deploys stay in `.files/` on each server.
  OpsCrew names the folder. Delete it once a deploy without them runs. If you take the setting out of
  `opscrew/plan.yaml` yourself, `provision` names the folder when it removes the runner's key. While
  `environment.encryptedEnvFile` stays, the key stays too and nothing names the folder: delete
  `/srv/apps/<app>/.files` yourself.

### Secrets the image's build needs

A variable that the plan marks with `buildSecret: true` (see
[A secret the build reads](builders.md#a-secret-the-build-reads)) can be in the encrypted dotenv file
too, when your own runner machine builds the image:

```bash
opscrew env set --runner host --runner-host builder --build runner --encrypted-env-file .env.production
```

- **Only your own machine gets it.** An image that is built on the Git host's machines can't read the
  file, because those never get the key. `provision` refuses a marked variable that is in the file
  there and says why. On GitLab a runner machine always builds the image. With `--runner server` the
  Git host's machines build, so there too the value has to be with the Git host's secrets.
- **It reaches the build as a BuildKit secret.** It isn't in the image's layers, its history, the build
  cache or the provenance, and the running app doesn't get it. OpsCrew can't stop your own Dockerfile
  from writing the secret into a file it keeps, so don't do that.
- **A changed file builds again.** Docker leaves a secret's value out of its cache key, so OpsCrew uses
  the encrypted file's Git id instead. Every `RUN` step runs again after any change of the file. That
  id says nothing about a value, and it isn't in the image or its history.
- **The build cache stays on the machine,** on GitHub, Forgejo and Gitea, instead of in the Git host's
  cache or a registry.
- **In one place only:** a value that is in the file and with the Git host's secrets stops the build. The
  message has the `opscrew values unset` command.
- **Names that reach the browser are no secrets.** What starts with `NEXT_PUBLIC_`, `VITE_` and the
  like ends up in the files that every visitor downloads, whatever it was encrypted with. A plan that
  marks such a name as a build secret is refused.

### Moving the app to another server

With `runner: server`, [`opscrew retarget`](retarget.md) gives the new server a runner of its own:

- **SOPS, age and git-secret:** that runner makes a key too. The move prints the public half, and stops
  before the first deploy there until your files are open to it. Keep the old server's key among the
  readers until the move is finished. The app runs on the old server meanwhile.
  - For a SOPS file, each run checks the file on the deploy branch and goes on once the new key is in it.
  - Files of age and git-secret don't say which keys open them, so the move stops once. If you go on
    without the new key in the file, the deploy on the new server fails and the app stays where it is.
- **dotenvx and git-crypt:** OpsCrew asks for the key again, or takes it from
  [the environment](#the-key-file-in-a-script). A script without it stops before anything changes.

When the move is finished, OpsCrew says how to take the old server's key out of each file.

### Taking it away

- **The setting:** after `opscrew env set --no-encrypted-env-file`, give OpsCrew the values (`opscrew
  provision` asks for them) and deploy. Until that deploy is done, `opscrew rotate` and a move of a
  service stop: the app's server still runs on decrypted values. When the environment decrypts nothing
  any more, `provision` removes the key from the runner.
- **The runner:** removing it deletes its keys too (`/srv/runners/<app>/.sops/`).

Either way OpsCrew then says which key to take out of your files and how:

| Tool | Closing the files to that key |
|---|---|
| SOPS | Take the public key out of `.sops.yaml`, run `sops updatekeys <file>`, then `sops rotate -i <file>` |
| age | Encrypt the file again from the plain file, without that key |
| git-secret | `git secret removeperson <its email>`, then `git secret hide` |
| dotenvx, git-crypt | Everyone has the same key, so make a new one and encrypt the files again |

In each case **replace every secret that the runner could read**: whoever has the key can still open
the old commits.

### What the Git host still holds

Even with these settings, **the Git host's secrets still hold the values OpsCrew made itself**, such as
a database's password, cache or queue credentials, OpsCrew-generated app secrets, and the server's
deploy key. Your app's own values in the encrypted files stay encrypted on the Git host and are
decrypted only on your runner. The others can stay on your own server instead: see
[Deploy secrets that stay on your server](server-secrets.md).

## Giving your app its values without runner decryption

If you do not use `environment.encryptedEnvFile` (for example, on a hosted runner), your app gets its values as any app does: `provision` asks for them, or
reads them from the file `OPSCREW_APP_ENV_FILE` names. When your `.env` is encrypted, do one of
these:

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
