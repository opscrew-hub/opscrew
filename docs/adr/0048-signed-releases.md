# ADR 0048: Signed releases that the app's server picks up

**Status**: Accepted (2027-01-02, feature 123, issue #765, for 0.2.19). The founder chose a signed tag for each
release on 2027-01-01 and approved Principle I's bullet as written on 2027-01-02 (constitution 1.20.0). Follows
ADR 0043 and ADR 0044, the other standing approvals whose bounds a program on the server keeps.

## Context

With `runner: none` no job of the Git host runs on the server, and a release goes over the user's own SSH login (wave 1
of feature 123). Two things stay out of reach: a release by a person or computer without that login, which is as good as
root there, and one while the server is off.

Whoever runs the Git host, breaks into it, or can push to the repository must not be able to start anything on the server.
So nothing that the host says counts: not the branch, not the tag's name, not who pushed. Only a signature made with a key
that the host never had does (research R1, R2, R5).

## Decision

### D1. The trust boundary

- **Trusted:** the keys in the approved plan, and root on the server.
- **Not trusted:** everything the Git host sends, its SSH server included.
- **Trusted after the check, and no more than the signer:** the commit that a signed tag names. Its scripts and Dockerfile run with
  the rights of `deploy`, which is root in practice (ADR 0022). Before the check, none of its files are even fetched.

### D2. A tag for each release

An annotated Git tag `opscrew/<app>/<environment>/<number>` on the commit, signed with an SSH key as Git does it, whose message is
one line:

```
opscrew-release deployment=<id> number=<number> action=<deploy|rollback> expires=<YYYY-MM-DDThh:mm:ssZ>
```

`git tag -s` makes it, so it works without OpsCrew. The signature covers the commit, the tag's name and the line.

### D3. One program, root's, with no listening port

`/usr/local/sbin/opscrew-signed-release <app>`, started each minute by a systemd timer. Its text is the same for every app and has
no value of the user's in it. What it goes by:

| Place | What | Who |
|---|---|---|
| `/etc/opscrew/releases/<app>/` | the keys, the repository, its host key, the read key, the deployment's id, the build's limits, the last number tried | root alone (0700) |
| `/var/lib/opscrew/releases/<app>/` | the record of releases and refusals, and its scratch folder | root writes, others read the record only |
| `/srv/apps/<app>/.opscrew-release/` | the commits and runs of every release, wave 1's too | `deploy` |

- **Root fetches and checks. `deploy` builds and releases.** Root opens no file in a folder that `deploy` can write, and hands over only
  the objects of the signed commit, on standard input.
- **The tag first, the commit later.** A tag is fetched alone (a partial clone without trees or files), into a new, empty repository.
  The commit's files come only after the check, into another one. Both are thrown away.
- **The commit brings its own run,** `release-signed.sh` beside `release.sh`, rendered by OpsCrew and covered by the signature. So the
  program doesn't change with an app's plan, and an older commit is built the way it was then.

### D4. Each bound of Principle I's bullet, and where the server enforces it

| Bound | Enforced by |
|---|---|
| Installed by a plan approved by its hash, which names the keys, the repository, the program's hash and the build's limits | the plan writes `/etc/opscrew/releases/<app>/`; the program writes nothing there but the number |
| No listening port | a timer starts it; it only connects out |
| A tag signed by a key in the plan | `git verify-tag` with that list alone, `gpg.minTrustLevel=fully`; the programs for GPG and X.509 are `false` |
| It names the commit | the tag's own text, line by line; the host's refs are never asked again |
| This deployment | the random id, made anew by each plan that installs it, so no tag of an earlier period counts |
| A number higher than every one tried | the number file, written and flushed to the disk before the attempt; a missing or broken file stops everything |
| Not expired | the server's clock, which must also be past the moment the tag was made |
| It doesn't undo a newer release | the tag's own time is compared with when the newest release from the user's computer began, before the number is used and again under the lock (D5) |
| Checked before anything of the commit runs | the order in D3 |
| The running version stays when a check or the deploy fails | a check changes nothing; a deploy is wave 1's, with its own rollback |
| Each release and each refusal is recorded with its reason | `releases` and `refusals` in `/var/lib/opscrew/releases/<app>/` |
| The build's limits | the program passes the approved memory and time to the build, whatever the commit's plan says |
| Access to the host is read-only and for that repository alone | a deploy key made on the server, added read-only; the adapter refuses one that can write (`addReadKey`) |
| No private signing key on the server or at the host | the plan takes public keys only and refuses a private one |
| Refused while a runner, or a login of the host's, is on the server | the plan that installs it |
| Servers, firewalls, DNS, deleting data and restores stay outside | the program can only start a release |

### D5. What a hostile host can still do

It can read the code, delete it, and hold releases back. It can't make one of its own, repeat one, send staging's to production, or
fill the disk: every answer has a limit of size, memory and time. Until a signature is good, Git gets 256 MB, enough for the list of a
repository with 200,000 tags (measured in the program's container test), and the kernel ends it before the app when memory runs out.
At most ten tags are looked at in a minute, the highest numbers first, and a refused one isn't looked at again. So a flood of tags
delays a release, and ends when the tags are deleted.

**It chooses when a release runs.** It can show a signed tag only later, until the tag expires. Two rules keep that from undoing
anything newer: a lower number than the last one tried never counts, and neither does a tag made before the newest release from the
user's computer began. What remains:

- The tag's time comes from the signer's clock, the release's from the server's. The plan that installs the program refuses clocks
  more than two minutes apart, but they can drift later, and then the order of two releases made that close together can be wrong.
- A tag made after the newest release runs whenever the host shows it, or never.

**It chooses what the program reads.** The program records only its own words. It refuses a tag for good only when its own Git found
the tag broken or too large, so a host can have a tag signed again by serving a broken one under its id, and no more than that.

### D6. Who can get past the check anyway

- Whoever holds a listed key, together with push access or the host: any code on that server.
- Root on the server, and whatever becomes root there: `deploy`, the app's own container if it breaks out.

The plan, design's summary and the guide say so plainly.

### D7. Which Git hosts

Those that give a server a key for one repository that only reads, added through OpsCrew: GitHub, GitLab, Forgejo and Gitea
(`noReadKey` in `cicd-hosts.ts` says why another isn't there). An SSH key on Azure DevOps belongs to a user's profile.

### D8. Setting it up, changing it and ending it

- **Two ways in, one plan.** `opscrew provision` sets the signed releases up as its last step, and `opscrew release keys` changes who
  may sign. Both end in one host plan with one step, approved by its hash, that holds every text it writes.
- **The server must show that nobody gets past the signatures.** The plan that starts a deployment is refused while the look finds a
  runner (of any Git host, by its service, program, container or folder), the deploy key that a Git host had, any other key
  that opens the login `deploy` and isn't OpsCrew's, or a clock more than two minutes off this computer's. The apply compares who can log in
  with what the plan saw. A clock that nobody keeps right, a key that can only run one command, and where sshd takes keys that OpsCrew
  can't see are named in the plan.
- **A change of the keys is never refused for that,** and asks the Git host nothing: the repository's address and the host's SSH key
  are the approved ones in the plan. A stolen key has to go at once, also when the host is off or is the thief's. The plan then says what
  isn't in order.
- **A test signature first.** Git itself signs a tag on this computer, in a throwaway repository with the project's own settings, and it
  is checked with the settings that the server uses. An installation needs one by a key of the plan. A key of another person's
  can't be tried here, so the approval names it.
- **The plan records the deployment** (`deployment.signedReleases`: its id, the repository's address and the host's SSH keys) before the
  server has anything. So another computer can sign for it, `drift` and `secure` see when the server's files aren't what was approved, and
  a setting that somebody deleted from the plan is still taken off the server. Every installation has a new
  id and starts at number 0: a second period on the same server, and a server that was built anew, too.
- **The number comes last.** An installation that stops anywhere leaves a program that releases nothing, and the next run goes on.
- **The Git host's half is found by its title.** The read key is added once the server has made it, and the key of a server before it
  goes. When the host can't remove a key, its private half is gone already, and the next run tries again.
- **Ending it comes first in a provision** whose plan has the setting no more, before a runner could come back, and first when the app
  is removed.

### D9. Signing one, and following it

- **The same list and approval as `opscrew release`,** also bound to the number, the deployment's id and the keys. Then the user's own
  Git signs the tag. The command checks it with the server's settings before it pushes it, and the audit log has it before the push.
- **The next number** is above the last one the server tried and every number at the Git host and here. A tag more than 1,000 above the
  others counts for nothing there: whoever can push one could otherwise use up the numbers.
- **It is followed by its number and its commit.** The tag's id isn't one of a kind: text after the signature gives the same signed release
  another id.
- **A push that failed keeps the tag** on the computer, and the same command pushes it again without a new signature while it is good.
- **Without a way to the server** the command lists what changed since the last signed release it has, signs, pushes, and says where to look.
- **A rollback** names a commit like any release. The server starts the image it still has of it, or builds it again, and the database stays
  as it is: a tag that could restore a snapshot would make a stolen key able to throw data away without a login.

## Consequences

- A release needs one command and a signature. A push no longer deploys.
- A clock that is behind the tag's own date holds the release back. One that is behind, but past that date, can't be told from a
  right one: an expired tag then counts once more, if its number was never tried.
- Whoever writes to the app's repository on the server holds the lock of the app's releases, a push from the user's computer
  included. So what a killed Git left there can be removed safely.
- The commits of signed releases have a ref of their own, hidden from a push, since their history often isn't there. Those that no
  ref names any more go with the next signed release, an hour after they came, so a rollback's list shows an older one without its
  first line.
- A release that hangs is ended an hour after its build's limit. What runs then can be either version: `opscrew status` says which.
- A tag is tried once. When the fetch of its commit fails, or the server goes off in the middle, the user signs again.
- A rollback by a signed tag takes the deployment files of the commit it names, as the signature says; wave 1's takes those that
  run now. Both use the kept image when it is there.
- The public build values that the user keeps on their computer must be on the server, since it builds alone.
- A key's touch (`ed25519-sk`) is the key's own doing; the server doesn't ask for it.
- A user who deletes OpsCrew still has the program, `git tag -s`, and the files above.

## Alternatives considered

- **The newest signed commit deploys:** an unfinished commit or staging's could be sent to production by the host (research R5).
- **A manifest format of our own:** a parser more, and nothing gained over Git's tags.
- **An expiry date on the key:** Git checks it against the date in the tag, which the signer picks.
- **Checking as `deploy`:** whatever runs as `deploy` could then change the keys and the number.
- **The release's script installed by the host plan:** each change of the app's plan would need a new approval on the server.
