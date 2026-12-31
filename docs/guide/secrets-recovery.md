# The recovery copy of your app's secrets

OpsCrew generates secrets for your app (database passwords, service keys, the deploy key) and keeps
them, with the infrastructure state, on the computer that ran `npx opscrew provision`. [GitHub](https://github.com/) only
holds them as write-only deploy secrets. If that computer is lost, so are they, and a new computer
could not manage the deployment without resetting every database.

The recovery copy fixes that. OpsCrew keeps an encrypted copy of these files in your repository, as
`opscrew/secrets.sops.json`, and optionally in a folder you choose. Only your own key opens it. On a
new computer you restore everything with that key, and the next provision reuses it all: nothing is
generated again, and your data stays as it is.

## What is in the copy

Everything OpsCrew keeps on your computer for the app and cannot rebuild:

- the generated values (service passwords and keys, route-job secrets) and the deploy key;
- on a server, the app's values as provision last stored them in GitHub, your own among them,
  which [`opscrew values`](environments.md#changing-one-value) changes one at a time;
- a native game's [Steam login](game-server-agent.md#games-whose-files-need-a-steam-login);
- the infrastructure state and its passphrase;
- OpsCrew's records of the server and of the app's [Cloudflare](https://www.cloudflare.com/) settings;
- in your [Portainer](https://www.portainer.io/), the stack's key, webhook and Portainer password files;
- in your [Kubernetes cluster](kubernetes.md), OpsCrew's records of the cluster and of what it
  deployed there, and the key it tells a changed secret by. Your kubeconfig and tokens are not in it.

Your provider tokens and your bucket's storage key are not in it: they are already yours. Neither is history, such as approvals,
costs and saved plans.

The copy is made with [SOPS](https://github.com/getsops/sops) and [age](https://age-encryption.org):
each value is encrypted with AES-256-GCM, and the data key is sealed to your age key and, if you add
one, a backup key. You can open it without OpsCrew (see below).

## Two kinds of key

age has two kinds of key:

- **Post-quantum** (hybrid ML-KEM-768 with X25519): the key starts with `AGE-SECRET-KEY-PQ-1`,
  and its public key with `age1pq1` and is about 2,000 characters long.
- **Legacy** (X25519): the key starts with `AGE-SECRET-KEY-1`, and its public key with `age1`.

age 1.4 warns about legacy keys, because a copy recorded today could be opened once quantum
computers can break X25519. That matters here: the copy is in your repository, often a public one,
where anyone can keep it.

OpsCrew makes a post-quantum key when it runs on Node.js 24.15 or later. On Node.js 22 it makes a
legacy key and says to update Node.js. Your own key can be of either kind: `age-keygen` 1.4 makes
post-quantum keys by default (`age-keygen -pq` on 1.3). OpsCrew shows a post-quantum public key
shortened in its messages; the files it writes hold it whole.

**One kind per copy.** A copy's keys (the main key and its backup) are all post-quantum or all
legacy, because a copy sealed to both kinds is only as strong as the legacy key. OpsCrew refuses
a mix before it encrypts or writes anything.

## The first time

The first `npx opscrew provision` that has secrets to keep asks:

1. whether you already have an age key: paste its public key (`age1pq1…` or `age1…`), or leave
   it empty;
2. otherwise, where to write your new key: a full path outside the repository and outside
   `~/.opscrew`, for example `~/opscrew-shop-age-key.txt`. OpsCrew writes the key there once,
   readable only by you, and never prints it;
3. whether to add a second, offline backup key (its public key, of the main key's kind).

Then move the key file into your password manager and delete the file. OpsCrew keeps no copy of the
key, so without it (or the backup key) nobody, including you, can open the copy.

In a script, name the key file with `--key-out <path>`:

```bash
npx opscrew provision --approve <hash> --yes --key-out ~/opscrew-shop-age-key.txt
```

Or give your own age key's public key with `--recipient <age1…>`. OpsCrew then makes no new key
and writes no key file, which suits a script whose computer keeps nothing, such as a GitHub
Actions runner. The pull request carries `opscrew/secrets.sops.json` as it does with `--key-out`.

```bash
npx opscrew provision --approve <hash> --yes --recipient age1…
```

Give `--recipient` twice to add a backup key: the first is your main key, the second the backup
key. With `--key-out` too, the new key is the main key and the recipient its backup. The copy is
encrypted to every key you give, two at most, of one kind: two `--recipient` keys of different
kinds, or a `--recipient` backup of the other kind than the key `--key-out` makes, stop the
command before anything changes. So does a value that isn't an age public key (one line that
starts with `age1`, which `age-keygen -y <key file>` prints). Never pass the key itself.

Without either, a script makes no copy yet and says how to make one.

**A public repository.** Before the copy is first committed to a public repository, OpsCrew warns
you: anyone can keep the encrypted file and try to open it later, and the names of the files it
holds are readable, though not their contents. A terminal asks once and remembers your answer. A
script writes only the folder copy (when you set a folder) and says how to commit it.

**Keys that are in the repository already.** `opscrew/.sops.yaml` names the public keys the copy is
encrypted to. OpsCrew asks once, before it changes anything, about each key there that your computer
doesn't know:

- **A computer that never wrote or restored a copy of the app** knows none of them. If you don't
  know them either, delete `opscrew/.sops.yaml`: OpsCrew then encrypts to your own key.
- **A key added later**, on a computer that knows the others: only the new one is asked about. If
  you don't know it, put the file back as it was; `git log -p -- opscrew/.sops.yaml` shows who
  added it.

`--yes` never answers this. A script stops, unless `npx opscrew provision` names each key it doesn't
know with `--recipient`: a key it knows already needs none. A CI runner that starts empty and
restores the copy first has nothing to compare it with, so review changes to `opscrew/.sops.yaml`
and to the copy in pull requests.

## Keeping it current

Whenever one of these files changes, the next pull request from `npx opscrew provision` (or from
[`npx opscrew retarget --finish`](retarget.md#finishing-the-move)) carries the updated copy. When
you set a folder, OpsCrew writes the folder copy at once.

```bash
npx opscrew secrets status          # last update, how many keys open it, whether it is behind
npx opscrew secrets folder ~/Backups/opscrew   # also write the copy there, as <app>.sops.json
npx opscrew secrets folder --none   # stop writing the folder copy
```

`npx opscrew status` shows the same: when the copy was last updated, how many keys open it and of
which kind (`(post-quantum)` or `(legacy)`), and whether it is behind the files on your computer.
For a copy sealed to a legacy key, both add a warning with the command that moves it to a
post-quantum key (see [Moving to a post-quantum key](#moving-to-a-post-quantum-key)).

OpsCrew fetches the pinned sops version itself and checks its checksum, so you install nothing (set
`OPSCREW_SOPS_BIN` to use your own sops). If it cannot fetch sops, it says so, leaves your files as
they are, and the copy shows as behind until the next run.

## Restoring on a new computer

```bash
git clone https://github.com/<you>/<app>.git && cd <app>
npx opscrew secrets restore --key-file ~/opscrew-shop-age-key.txt
npx opscrew provision
```

Without `--key-file`, `restore` asks you to paste the key, without showing it. `--from <file>`
restores from another copy, such as the folder copy. The key can be of either kind, on any
supported Node.js, since sops opens the copy. A key file may hold several keys, one per line, such
as your old legacy key and your new post-quantum one in one password-manager entry: OpsCrew gives
every key in it to sops, so the one file opens older copies and newer ones.

- **A wrong key** stops the restore: nothing is written.
- **Files that differ.** When a file on this computer already exists and differs from the copy,
  for example after a restore from an older commit, OpsCrew writes nothing. It lists the files, and
  for the generated values the names that differ (never the values). Run the command again with
  `--use-copy` to take the copy's version, or `--keep-local` to keep this computer's and restore
  the rest.
- **The copy changed on another computer.** When the copy in the repository is not the one this
  computer last wrote, provision stops before changing anything and says to run
  `npx opscrew secrets restore` first.
- **Without a restore,** on a computer that has none of the app's generated values, provision,
  `retarget` and the like stop before anything is asked or changed instead of giving the running
  app new passwords. The message names the values and, when this checkout has a copy, the restore.
- **An older record.** Another computer, a run in GitHub Actions or somebody by hand may have
  stored one of the app's secrets in GitHub since this computer last did. OpsCrew keeps GitHub's
  date of each secret it stores, in the copy too, and stops when the date there is another one,
  since it would put older values back. Run `npx opscrew provision` on the other computer, merge
  its pull request, then `git pull` and restore here. If this computer's values are the right ones
  (an earlier run was cut right after it stored them), run the command in a terminal and type the
  app's name. OpsCrew doesn't store a secret again that GitHub still has with the same value.
- **Values left on a computer that never stored them** (from an earlier OpsCrew, or copied there)
  may be older than the app's too, so OpsCrew asks for the app's name in a terminal before it uses
  them, and stops in a script.
- **Where OpsCrew can look at the app's values themselves,** in your Portainer, on your Docker
  Swarm and on a hosting account, it compares them and stops the same way.

### When nobody has the values any more

Run the command in a terminal. OpsCrew names the values and what new ones break, and goes on once
you type the app's name: people are logged out, tokens the app issued stop working, and what the
app encrypted with the old value can't be read any more. A script, `--plan-only` and an AI agent's
MCP client stop instead.

OpsCrew never does that to a service whose data keeps its password: PostgreSQL, MySQL, MariaDB,
MongoDB, RabbitMQ, Redpanda with a login, Garage, OpenSearch, Elasticsearch and Neo4j. A new
password would lock the app out of its own data. The running app still has the old one, so the
message says where to read it and how to bring it to this computer. On a server of yours, for
example, read `POSTGRES_PASSWORD` in `/srv/apps/<app>/db.env` (the file has the service's name) and
the app's own secrets, such as `SESSION_SECRET`, in `/srv/apps/<app>/app.env`. Write them all into
the `generated_values.json` that the message names, as
`{"dbPassword":"<the password>","env":{"SESSION_SECRET":"<its value>"}}`: a secret you leave out
gets a new value, which OpsCrew says before you confirm. Then run the command again.

The dates work with GitHub only. [Forgejo](https://forgejo.org/), [Gitea](https://about.gitea.com/)
and the other Git hosts don't say when a secret was last changed, so there OpsCrew stops a computer
without the app's values, or with values that it never stored there itself. It can't tell that a
computer which did store them has older ones by now. The same goes for a secret this computer stored
with an OpsCrew from before it kept the dates, or before the repository was renamed: provision names
it once and goes on.

A second computer sees nothing at all where neither the app nor its secrets are left: a Docker Swarm
stack you removed whose volumes remain, or a repository you moved to a place without the secrets.
The same goes for a database you took out of the plan. Its data stays on the server, and only the
computer that took it out keeps its password. Put it back from that computer, or restore the
recovery copy first: another one would make a new password, which the old data doesn't take.

**When the server is lost too,** restore the copy as above, but run
`npx opscrew retarget --to <target> --server-lost app` in place of `provision`: it needs the app's
values, which the lost server can't give any more, and sets the app up on a new server (see
[When the old server is lost](retarget.md#when-the-old-server-is-lost)). The same age key opens the
copies of your data off the server.

## A new key

```bash
npx opscrew rotate recovery-key --key-out ~/opscrew-shop-age-key-2.txt
```

OpsCrew writes the new key to that file (a terminal asks for the path when you leave out
`--key-out`), encrypts the copy to it and proposes `opscrew/secrets.sops.json`,
`opscrew/.sops.yaml` and the rotation's date in `opscrew/credentials.yaml` in a pull request. The
new key is post-quantum on Node.js 24.15 or later, legacy on Node.js 22. The backup key stays;
`--backup <key>` replaces it (its public key, of the new key's kind) and `--no-backup` drops it.

Older commits of the copy can still be opened with the old key. If the old key may have leaked,
change the secrets themselves too: the generated passwords, the deploy key and the state
passphrase, each with `npx opscrew rotate` (see [Rotating your app's credentials](credential-rotation.md)).

If `OPSCREW_RECOVERY_KEY` on your Git host holds the old key, leave it until the pull or merge
request is merged, then replace it with the new key by hand: OpsCrew never replaces a stored key, and
runs can't open the new copy without it. The command says where it is on your host.

After every rotation the copy is refreshed in the same pull request.

## Moving to a post-quantum key

A copy sealed to a legacy key gets a warning in `npx opscrew secrets status`, `npx opscrew status`
and the output of `npx opscrew provision` when it updates the copy: the copy is sealed to a legacy
age key, which age 1.4 warns about, with the command that fixes it. On Node.js 24.15 or later
that command is a new key:

```bash
npx opscrew rotate recovery-key --key-out ~/opscrew-shop-age-key-2.txt
```

On Node.js 22 the warning says to update Node.js to 24.15 or later first.

When the copy also has a legacy backup key, the rotation stops before it makes anything, since
the new key is post-quantum. Give a post-quantum backup key with `--backup age1pq1…` (its full
public key), or drop the backup with `--no-backup`. The pull request then names only post-quantum
keys.

Keep the old key. Older commits of the copy still open only with it, and so do the
[copies of your snapshots off the server](snapshots.md#the-key) made before the rotation, until
they expire. Putting the old key and the new one in one key file (or one password-manager entry)
lets that one file restore either.

## Opening the copy without OpsCrew

The copy is a standard SOPS file, which sops 3.12 or later opens with a key of either kind:

```bash
SOPS_AGE_KEY_FILE=~/opscrew-shop-age-key.txt sops decrypt opscrew/secrets.sops.json
```

It prints a JSON object whose `files` hold each file's content by its path: `home/<name>` for the
files in `~/.opscrew/projects/<project>/`, and `state/<path>` for those in `.opscrew/`.

## Each environment's copy

Each of an app's [environments](environments.md) has its own copy beside its plan:
`opscrew/environments/<env>/secrets.sops.json`, with that environment's generated values, deploy key,
state and records (prod's stays `opscrew/secrets.sops.json`). Every copy of an app is sealed to the
same age keys, from the app's rule in `opscrew/.sops.yaml`, so one key restores them all. After a
new key's pull request is merged, each other environment's copy is still sealed to the old key
until its next update: `npx opscrew provision --env <env>` encrypts it again to the new rule's
keys, even when none of its files changed. The commands take `--env`:

```bash
npx opscrew secrets status --env staging
npx opscrew secrets restore --env staging --key-file ~/opscrew-shop-age-key.txt
```

A folder copy is named after the environment's app name, such as `shop-staging.sops.json`.

## Each app's copy

A [further app](several-apps.md) keeps its copies in its own folder, `opscrew/apps/<key>/`, and has
its own rule in `opscrew/.sops.yaml`, listed before the first app's. Its first copy is sealed to the
first app's keys when the first app has a copy; otherwise it gets a key of its own.
`npx opscrew rotate recovery-key --app <key>` gives it a new key and changes only its rule: every
other app's copies stay sealed to the keys they had.

**A repository from OpsCrew 0.2.9 or earlier** had one rule for every app, and rotating one app's
key changed it for all of them, so a later update could seal another app's copy to the rotated
app's key. Check each app's copy: `npx opscrew secrets status --app <key>` (`--app .` for the first
app) says how many keys open it, and the copy itself names them under `sops.age`
(`recipient: age1…`), which you compare with the `# public key:` line of each key file. Then run
`npx opscrew rotate recovery-key --app <key>` for each app whose copy is sealed to another app's
key.

## From your AI app

The [OpsCrew plugin](index.md#using-opscrew) has the same tools. A new key goes only to the file you
name (`keyOut`), and a restore reads only a key file you name (`keyFile`). The agent never sees,
prints or asks for the key itself.

## Known limits

- **Losing both keys** means the copy cannot be opened. The secrets can still be reset through the
  normal flows, at the cost of resetting the services that use them.
- **The folder setting is per computer.** Set it again with `npx opscrew secrets folder` on a new
  computer.
