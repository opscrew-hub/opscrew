# Plan: 105

The code was read at `6112f1669`, the head of #545, which merges first. Paths without a package are
under `packages/agents/src/`. **[P]** = read in the code. **[A]** = assumed: the task that uses it
proves it before it builds on it.

## 1. What happens today

### 1.1 The app's own server is lost: where each command needs it

| Command | Where it stops | |
|---|---|---|
| `retarget`, server OpsCrew created | First at the look for other apps, `retarget/run.ts:268-276` (`requireNoOtherApps`, SSH). `--skip-other-apps-check` passes that; then "Measuring the app's data", `retarget/start.ts:1203-1204` (`old.volumes`). Nothing changed. | [P] |
| `retarget`, own server or Portainer | `retarget/start.ts:1203-1204` (SSH, or Portainer's API). An environment that only takes promoted images stops a little earlier: `firstDeployInputs` reads the running image on the old server (`start.ts:1194`, `steps.ts:356-410`). | [P] |
| Later in `retarget`, if it got that far | `createStep` refuses any change to `module.server_previous.*` (`steps.ts:251-254`), and a server deleted at the provider would show up as "create it again". The window needs both sides. The switch already copes: stopping the old app only warns (`switch.ts:656-660`). | [P], the re-creation [A] |
| `retarget --finish` | Created server already deleted: works, "is already deleted" (`sides/cloud.ts:126-129`). Own server or Portainer: needs it to answer (`sides/own.ts:233-243`, `sides/portainer.ts:490-501`). | [P] |
| `retarget --abort` | `storeDeploySecrets(session, "old")` pins the old host key, so it needs the server (`abort.ts:384`), then `renameBack`. | [P] |
| `provision`, own server | Connects before planning (`provision/run.ts:981`, `1340`): stops. | [P] |
| `provision`, created server | Still exists but is dead: waits for SSH and stops (`run.ts:2465`). Deleted at the provider: nothing before the plan stops it, and the plan would create a new one. The deploy that follows then starts **every database and folder of the app's server empty, with no warning**. | first [P], rest [A] |
| `db promote` | Works without it, after a second typed name (`replica/promote.ts:531-554`), then sends the user to `retarget`, which stops as above (`promote.ts:823`). | [P] |
| `restore --from offsite` | Reads and decrypts the copy on this computer; the lost server isn't needed for that (`snapshot/restore-offsite.ts`). It needs a working app server to write to, and refuses during a move (`snapshot/run.ts:84-93`). | [P] |
| `cloudflare move --finish` | Reads `app.env` on the app's server (`cloudflare-move/finish-point.ts:175-204`), runs a deploy there, and copies an R2 bucket from there (`buckets.ts:789`). | [P] |
| `cloudflare move --abort` (before the switch) | I found no call to the server in `abort.ts` itself, and the guide sends users here. | [A] for its helpers |
| A deploy | The workflow's SSH to the app's server fails. | [P] |

### 1.2 The six cases

1. **Promoted standby:** the data is safe and the plan allows the move, but `retarget` stops as above. The guide admits it (`docs/guide/databases.md`, "that server must answer over SSH").
2. **No standby, off-server copy:** `docs/guide/snapshots.md:609` says "provision the environment again, then restore the copy". For an own server that is wrong, since provision stops. For a created one it can work only once the server is deleted at the provider, and the app writes to an empty database until the restore.
3. **Neither:** no command goes on, and none says so.
4. **An extra server is lost, the app's own lives:**
   - **Every deploy fails.** Each server in `servers` that has something to run gets its own step, before the app's, under `set -euo pipefail` with `ConnectTimeout=20` (`iac-templates/src/workflow/index.ts:1887-2030`, `306`). The app keeps its old version. A server left with nothing to run is skipped. [P]
   - `provision` stops too: for a listed one it waits for SSH (`provision/servers.ts:115-143`); for an own one taken out of the plan it connects to take the app off (`provision/own.ts:1945`). A created one taken out of the plan and deleted at the provider passes [A].
   - `retarget` stops when the new server joins the private network, since every other server must answer (`retarget/network.ts:343`). [P]
   - The only way out is a hint to edit `.opscrew/server.json` by hand (`move/copies.ts`, `whenGone`), shown only by moves. [P]
5. **Created or own:** a created server can be proven gone, because the provider's API lists it or doesn't. An own server can only be silent, and may come back.
6. **Portainer:** same as an own server, with Portainer's API in place of SSH. Moves between two Portainers are refused (`start.ts:1082`), as are tunnels on either side (`start.ts:1074`).

### 1.3 Other refusals that become dead ends once the server is lost

- **Public SSH closed** (`start.ts:1065-1073`): the hint is `secure --open-public-ssh`, which needs the servers. [P]
- **Same provider** (`start.ts:1082-1093`): most people will want the same provider again. [P]
- **App or worker copies on other servers** (`run.ts:250`): scaling back needs `provision` and a deploy. [P]
- **Encryption at rest** (`run.ts:242`), **a migrated PostgreSQL generation** (`run.ts:222`), a mail server, Docker game agents, home hosting. [P] They stay refused (decision 6).
- **`environment.runner: server`:** nothing in `retarget/` handles it. The runner died with the server, so the move's own deploy would wait for a runner that never comes. [P] that it isn't handled.

## 2. The design

### 2.1 The command

```bash
npx opscrew retarget --to <target> --server-lost app
npx opscrew retarget --to <target> --server-lost app --restore <snapshot id> --key-file <age key>
npx opscrew retarget --to <target> --server-lost app --empty cache
```

- **One flag everywhere,** `--server-lost <name>`, with the plan's own server names (`app` is the app's server), as `db promote --confirm-off app` already does. `retarget` takes `app`; section 4 uses the same flag for extra servers and for the Cloudflare move.
- **Recorded in the plan,** so later runs don't need the flag: a new optional `retarget.lost: { confirmedAt, proof: "deleted" | "silent", restore?: <snapshot id> }` in `RetargetSchema` (`plan-schema/src/plan.ts:2954`, a shared file).
- **Not a new kind of move.** It takes the same steps, with the ones that need the old side left out: `started → created → deployed → migrated → switched → --finish`.
- `--restore`, not `--snapshot`, since `--snapshot` already means the old server's snapshot at `--finish`.

### 2.2 Is it really gone?

Checked at the start and again right before the create plan is applied. **Any "yes" refuses**, with nothing changed.

| Question | Asked of | "Yes, it answers" |
|---|---|---|
| Does the provider still have it? | Created servers: `findAppServers` (as `provision/takeover.ts:198`). | It is listed, whatever its power state, unless it is cancelled (`cancelledUntil`). The message says: take a snapshot or backup if you want one, delete it in the console, run again. |
| Does it answer SSH? | All but Portainer, at the recorded address, three tries over about a minute. | Any exit code but 255 or a timeout (the rule of `promote.ts:201-216`), **with the recorded host key**. Another host key means another machine now has that address: say so and go on. "Permission denied" is also exit code 255, so read the host key first (`scanHostKeys`, `shared/wait`). The same host key means it answers, even if the login fails. |
| Does Portainer answer? | Portainer. | Its API answers and lists the environment. |
| Does the app answer? | The app's health path, sent to the old address and not through DNS. | An HTTP answer from the app. A CDN's error page doesn't count. |

- **A provider API that fails is neither yes nor no:** stop and say so. A provider that can't list servers falls back to silence plus the typed name.
- **Deleting it first is the strongest protection there is,** as a deleted server can't come back. That is why a created server that is only dead is refused rather than accepted on a typed name.
- **The plan is a second proof.** It must create a server. If it would delete or replace one, or creates none, the server still exists, and OpsCrew stops.

### 2.3 What the user approves

**Approval 1, the loss.** Before anything is created. Kind `remote-exec`, the typed name is `app`, in a script `--approve <hash> --confirm app`. The hash covers everything shown, so a different copy, list or target needs a new approval. Audited with the proof. It says:

- what was asked and what the answers were;
- for each database, folder, cache and monitoring stack of the app's server: **where its data comes from** (2.5), and **what is lost** ("everything after 2026-12-22 03:00 UTC", "all of it");
- which secrets this computer lacks, by name. Any missing one stops here;
- which image starts first;
- that there is **no way back** after the next approval (2.7), and the monthly price of the new server.

A part with no source, or that the user wants empty, must be named with `--empty <name>`. In a terminal each is asked for by its typed name. Without that the move doesn't start, and lists what lacks a source. `--empty` for a database adds "deletes nothing, but starts <db> with no data".

**Approval 2, the create plan** (`iac-apply`, or the host plan or stack plan of an own server or Portainer), bound to its hash as today. A new layout `lost` in `iac-templates/src/infra/layouts.ts`: `{ server: next, live: "server", providers: [old, new] }`. This is today's `finish` layout, used at the start. It:

- creates the new server;
- **points the DNS records at it at once.** The old address serves nothing, so there is nothing to protect. That saves a plan, and no layout has to name the lost server;
- deletes what the lost server left behind (its firewall, SSH key, address), if anything. That needs `allowDestroy` and the app's typed name, as any deletion. A volume or a snapshot among the deletions refuses the plan.

The same provider is allowed: with one server module `rootShape` doesn't refuse it (`infra/index.ts:213` needs two), and the plan re-creates `module.server` in the chosen size and place. [A] that every provider's module does that cleanly.

**Later approvals** are unchanged: the network's host plans, GitHub secrets, the pull request. The restore is covered by approval 1, whose hash holds the snapshot's id and the checksum of its record; its own prompt is not asked again.

### 2.4 The steps

1. **Start.** The refusals, the check (2.2), sources (2.5), approval 1, then the record and the new network key.
2. **Create** (`created`). Approval 2. No `rename`, since the state stays at `module.server`. The check runs again first.
3. **Join the private network,** started **without** `from.member`. Each other server then drops the lost one as a peer in the same host plan that adds the new one; `leaveMoveNetwork` does the same today by leaving that member out (`retarget/network.ts:355-363`).
4. **Deploy** (`deployed`). Marker `waiting` first when there is something to restore (`steps.ts:1069-1071`), so the app doesn't start on an empty database. After a promotion the branch must hold the promoted plan, and the move ends the pause, as today. The deploy writes files and secrets, and starts the services.
5. **Restore** (`migrated`), in place of the window: the copy goes to the new server and back into **only the services and folders that run there**. Then the release command, marker `copied`, app start. Skipped when everything comes from elsewhere or starts empty: `copiesData` is then false already (`window.ts:131`, `switch.ts:422`).
6. **Switch** (`switched`). The records already point there, so this is the DNS check, the check of the app's address, and the end of the old server's cost at `confirmedAt`. With DNS by hand, the new address is shown right after step 2.
7. **`--finish`** (2.7).

Left out: the look for other apps (they are lost as well; approval 1 says so), the check for app copies elsewhere, measuring, the window, stopping the old app, dumps, the lowered TTL and the bucket's move. **The bucket always stays** (`--keep-bucket`), since moving it runs on the old server (`start.ts:1213`). Copies on other servers stay allowed after a promotion or with everything `--empty`. With `--restore` they are refused as `restore` refuses them, because they would write into the restored database.

### 2.5 Where everything comes from

| What | Source | Without it |
|---|---|---|
| Database, promoted | It already runs on another server. **Never restored:** the restore leaves out other servers' parts. | – |
| Database on the lost server | The off-server copy: `--restore <id>`; without the flag the newest complete one is proposed. | `--empty`, or no move |
| App files, SQLite | The same copy. After a promotion the files are older than the database: approval 1 gives both times. | `--empty app` |
| Redis, search, other services | The same copy when it holds them, else empty after `--empty`. | `--empty` |
| Monitoring history | Lost. | `--empty monitoring` |
| Bucket at a provider | Untouched, with its key on this computer. | refuse |
| Secrets, database passwords | This computer (`buildAppEnvironment`, generated values), or `opscrew secrets restore`. A restored database gets today's passwords (`restoreRelogins`, `snapshot/restore.ts:273`). | refuse, naming each |
| Private key that decrypts the copy | The user's age key file. It stays on this computer. | that copy can't be used |
| Encryption at rest | Refused as today (decision 6). | |
| Origin certificate | This computer's origin TLS values. Public certificates: the new server asks for its own. | provision's record |
| Deploy key | This computer. The lost server only had its public half. | refuse |
| Host key | The new server's; the old one is forgotten. | |
| Tunnel | Refused as today (decision 3). | |
| DNS | The create plan, or by hand. | |
| Firewall, database access | The new server's from its module or host plan. The database accepts the new member of the private network and no longer the old one. | |
| Image, environment that follows a branch | The deploy builds it. | |
| Image, environment that only takes promotions | `promotion.json` on this computer (`promote/record.ts:122`), else the version in the copy's record; both checked at GitHub (`imageInputs`). Shown in approval 1, since a later rollback may differ. | refuse |
| Runner on the lost server | Refused: "set `runner: github`, run `design`, start again; turn it back on after the move". | |

**Neither standby nor copy:** the refusal names each database and folder, and three ways on: a backup or snapshot of the server at its provider, restored in its console (then nothing is lost, and this move isn't needed); another computer that has a dump; or `--empty` for each.

### 2.6 A second run after a failure

| Stopped at | Changed so far | Running it again |
|---|---|---|
| Start | Nothing (`restoreOldConnection`, `start.ts:1244`) | starts over |
| Create plan refused | The plan's record | shows the plan again; the check runs again |
| Apply failed part way | Some new resources | a new plan for the rest, with its own hash |
| Network | Some servers joined | host plans are repeatable; the ones that changed nothing pass |
| Pull request not merged | Secrets, branch | says to merge it |
| Deploy failed | The app is held or not healthy | deploys again (`deployedFile` marker) |
| Restore failed | The services hold part of the data; the app is still held by `waiting` | the same copy again, from the start. The app **never** starts on half a restore. A hold left by this same restore is taken over [A] |
| Release command failed | The data is back, the app is held | the release command again |
| Address check failed | The app runs | checks again |

A run without the copy's key file stops at the restore, and says which option is missing.

### 2.7 `--abort` and `--finish` without an old side

- **`--abort` works until the new server exists** (in the state; for an own server or Portainer, until its first plan is applied). It puts the plan, the connection and the network key back. So when the provider refuses the size, the user aborts and picks another; resources that were already made are cleared by the next create plan. **After that it refuses,** because there is nothing to go back to: "Your old server is gone. Finish this move; then move again if you want another place." No state is left in which DNS points at a server the abort deleted.
- **`--finish`:** runs the check of 2.2 once more.
  - **Silent or deleted:** no teardown and no snapshot. It forgets the old host key, connection and network key, writes the final files, and prints section 3's text if the server can come back.
  - **It answers** (own server or Portainer): today's teardown, with its plan, hash and typed name (`sides/own.ts:210`). That also takes its data away, so first it says that the server's data, newer than what was restored, can still be copied.

## 3. If the old server comes back

**A deleted created server can't.** An own server or a Portainer host can:

| Can it… | Answer |
|---|---|
| serve users? | No. DNS points to the new server. A home server's address updater could change that, but home hosting is refused. |
| write to the promoted database? | No. Its private network key is no longer a peer on the database's server (step 3). It still knows the password, but the port isn't reachable from outside [A]. |
| get a deploy? | No. The secrets name the new host and its host key. |
| **run its own copy of the app?** | **Yes.** The app, workers, cron and old database start on the old data. Users and the new database aren't touched, but it can send mail, take jobs from an outside queue, and call payment services twice. After a promotion nothing fenced it (`promote.ts:704` only audits the user's word). |
| **change the off-server copies?** | **Yes.** Its schedule uploads old data under the same `app` name and expires older copies. |
| take jobs as a GitHub runner? | Yes, if it had one, until the runner is removed in GitHub. |

**What OpsCrew does at once:**
- Every `retarget` run and `status` during the move asks again (one short try). If it answers before the create plan: stop, and point to `--abort`. If later: warn, and offer to stop the app and all its services there and turn off its schedules, as a plan approved by its hash.
- At `--finish`, the teardown above.
- **It does not rotate by itself,** as every rotation is a change with its own approval. Approval 1 and `--finish` list what to run: `opscrew rotate` for the database logins, the key of the off-server copies (the most urgent one), and by name the outside services whose keys the app holds.

**What the user is told** (own server; at approval 1 and at `--finish`):

> OpsCrew could not reach your old server, so nothing was stopped or deleted there. If it is ever switched on again, it starts its old copy of shop: no visitor sees it, but it can send mail and run scheduled jobs with old data. Keep it off, or wipe it. To clear it by hand, run these commands on it before it gets network access: …

## 4. The other cases

### 4.1 No standby
Sections 2.3 to 2.5. The guide's "provision again, then restore" goes away; one command does both, and the app never runs on an empty database in between. `provision` also gets a guard: when the plan would create the app's server again although the app was deployed before, and that server holds data, it stops and names `retarget --server-lost app`.

### 4.2 A Cloudflare move, server lost after the switch
Today this is a real deadlock: `retarget` waits for the move (`run.ts:229`), the finish needs the server, and an abort is refused after the switch (`abort.ts:104`). **Way through:** `opscrew cloudflare move --finish --server-lost app`, then `retarget --server-lost app`.

- The same check and typed name, with one difference: silence is enough, also for a created server. Its deletion can wait until `retarget`.
- `app.env` comes from this computer's record. That path exists, for a server that was never deployed to: `recordedAppEnvForSide` and `serverMissingAppEnv` (`finish-point.ts:228`, `395-460`) store the secrets and skip the deploy. Values only the server had are named first.
- No maintenance window, since nothing writes. **An R2 bucket still needs its last copy,** which today runs on the app's server; it runs on this computer instead, with the rclone that `restore --from offsite` uses.
- The check plan after the state swap accepts "create the server" if it was deleted, and applies nothing of it. [A]
- With a tunnel on the lost server: refused, with the reason (decision 3).
- Before the switch, nothing new: `--abort`, then `retarget`.

### 4.3 A lost extra server still in `servers`
Deploys do fail because of it (1.2). **Fix:** `opscrew provision --server-lost <name>`.

1. The user takes the server out of `opscrew/plan.yaml` (servers, the `servers` lists, scaling, network members), and runs `design`. The command lists the exact places if any is left.
2. The check of 2.2 and the typed name. Then OpsCrew drops its record and skips the teardown. That replaces the hint to edit `server.json` by hand, in `move/copies.ts` too.
3. The normal plan: the other servers drop it as a peer, the workflow loses its step, and deploys work again.

- **It held a database with a standby elsewhere:** `db promote` first. Afterwards the plan still names the lost server as `replica.server`, and `placedReplica` doesn't look at `fencedAt` (`iac-templates/src/runtime/move.ts:58-67`), so deploys keep failing there [P]. The user removes `replica` along with the server; the command says so.
- **It held data without a standby:** taking it out is refused while a service with data runs there in the plan. The way is a new machine under the same name (created: delete it in the console, then `provision`; own: `interview` with the new address), then `restore <id> --from offsite`.
- **The app's server is lost as well:** `retarget --server-lost app --server-lost worker1` does both in approval 1.

## 5. Texts to change

- **`db promote`** (`replica/promote.ts:823-827`, also `415-416`, `452-453`, `463-464`): name `npx opscrew retarget --to <target> --server-lost app` when the server is down. `cloudflareMoveNote` (`149-158`): after the switch, name 4.2's command in place of "wait for each other".
- **databases.md,** "When the app's own server held the primary": drop "that server must answer over SSH…" and "If you want its last writes, copy the folder"; add the command, what comes from where, and "delete it in the provider's console first".
- **snapshots.md:609:** replace "provision the environment again, then restore the copy" with the command. Say that copies exist only with `snapshot offsite on`.
- **retarget.md:** a new section "When the old server is lost", the exceptions in "What can't move yet", the abort rule, and "If the old server comes back".
- **cloudflare-move.md:** the server lost before and after the switch.
- **scaling.md:610, split-placement.md, workers-and-cron.md:** a lost extra server and `provision --server-lost <name>`.
- **secrets-recovery.md:** the recovery copy is what makes this move possible from a new computer.
- **The plugin** (`plugin/skills`, snapshots and deploy) and the MCP server's list of terminal-only commands: name the flag.

## 6. Decisions

1. **A server that OpsCrew created and the provider still lists is refused,** also when it is switched
   off or dead. The user deletes it first, since nothing else proves that it can't come back. The
   message says to take a backup or a snapshot at the provider before that, and to check that
   deleting the server doesn't delete those. Only a provider that can't list servers falls back to
   silence and the typed name.
2. **Public SSH closed:** during the move only the new app server allows SSH from
   `sshAllowedCidrs`. The others are reached over the private network, as `provision` does. If the
   deploy workflow can't mix the two, the move is refused with the reason, and the guide says so.
3. **A tunnel on the lost side is refused** in 0.2.18: the plan would delete the tunnel and turn its
   DNS records into address records.
4. **DNS already points to the new server in the create plan,** and `--abort` ends there. The old
   address serves nothing, and one more plan and approval would protect nothing.
5. **A closed or blocked provider account stops the move** with a clear message.
6. **Encryption at rest and a migrated PostgreSQL generation stay refused.** The message says that the
   data is still in the copy and how to restore it by hand.
7. **The safety model doesn't change:** each change has a plan, its hash and an approval; deletions
   keep `allowDestroy` and a typed name; no standing approval is added. Other apps on the lost server
   are lost with it, and the first approval says so.
8. **A deploy doesn't skip a server that doesn't answer.** A lost extra server is taken out by a
   command the user approves (4.3). A deploy that skips it by itself could leave old code running on
   a server that comes back.

From T10501's report (2026-12-24):

9. **A refused connection or an unknown web answer is "can't tell",** and refuses. Someone else's
   machine may have the old address by now, so the refusal names `--confirm-off app`, the flag
   `db promote` has. With it, approval 1 says what answered and that the user says it isn't the old
   server. It never helps when the recorded host key or the app itself answers.
10. **An own server set up anew at the same address** is the usual end of a broken disk. Another host
    key there means that the old one is gone, so the same address may be the target. If the move's
    layouts can't take that, T10502 says why, and the refusal names a way that works.
11. **The guard in `provision` (4.1) never sends the user in a circle.** For an app that `retarget`
    refuses (encryption, a migrated PostgreSQL generation, a tunnel), `provision` goes on after the
    typed name, says that its databases start empty, and names the restore.
12. **An ordinary move whose old server dies** takes the same flag: `retarget --finish --server-lost
    app` after the switch, `retarget --abort --server-lost app` before the data's copy. After the
    copy the move goes on, since the new side has everything.
13. **Leftovers of an earlier command** (a rotation, a rollback or a PostgreSQL maintenance that never
    finished) must not need the lost server for ever. Each is either let go in approval 1, by name, or
    refused with a way on that works without that server.
