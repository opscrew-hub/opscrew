# Implementation plan: Deploy secrets that stay on the app's own server (122)

**Decided by the lead on 2027-01-01, as recommended** ([tasks.md](tasks.md)). "Decide" below marks what was open.

## One design with 123

122 and 123 share one store and one way to read it. They stay two features with two issues, because each can be
turned on by itself, and only 123 may change the constitution. 122 is built first, since a server that deploys
without a pipeline needs its secrets there. **Decide:** ship 122 before 123 is ready? Recommendation: merge it first, and
release it alone only with the text of "What it stops, and what it doesn't" in front of the user.

## Decisions

- **D1, the store:** `/srv/apps/<app>/.deploy-secrets/`, 0700, one 0600 file per secret, named as the unprefixed secret, and a
  `version` file with the random id, the time and the names. A new set is written beside it and renamed into place.
  Owner `deploy`, like `app.env`: making it root's would look safer than it is (research R2).
- **D2, one source switch:** where a renderer writes `${{ secrets.X }}` into a step or calls `readVar`, it asks one
  function for the value's source. With `server` that is a prelude which checks the store against the names the
  plan needs, then fills the same shell variables. The writes after it stay as they are.
- **D3, the write:** a new host plan step, `deploy-secrets`, run as `deploy`, so it also works on servers OpsCrew created,
  which have no root login.
- **D4, one seam for writers:** `setSecretAt` and both `set…DeploySecrets` get a place of kind `server`. Callers keep calling
  them. The local date record (`secret-dates`) keeps the store's version id for the two-computer guard.
- **D5, encrypted data is refused.** The key may not be on the server's disk. The combination could later mean "only
  `opscrew unlock` opens the data"; nobody has asked for it.
- **D6, secret build values are refused** while the build runs at the host. 123's build on the server lifts this.
  Values that aren't secret stay at the host (research R7).
- **D7, removal waits for proof:** a deploy that read the store writes its version id to a marker. Only then does
  `provision` offer to delete the host's copies. `setDeploySecrets` deletes stale names at once today, which
  would break the old pipeline until the pull request is merged.
- **D8, agent tokens in one new local file** (0600, in the recovery copy), as OpsCrew doesn't keep them today.
- **D9, rotation advice:** after the removal OpsCrew lists what `opscrew rotate` can replace and what the user must replace at
  its own provider. It doesn't rotate by itself.

## Smaller alternative

Write `app.env` and the other files directly and let the job skip them. Rejected: a values change would reach the files before
a deploy, so a container restart would take half of it, and the rollback's kept values would be wrong.

## Order of work

1. Plan schema, refusals, and the store's host plan step.
2. The readers: GitHub, Forgejo and Gitea together, then GitLab.
3. The writers, the two-computer guard and the agent tokens.
4. The move over and back, `status`, `verify`, `drift`, the guide.

## Shared files

`packages/plan-schema`: one new value of `environment.secrets`. No contract change and no dependency.

## Constitution check

- **I:** each write is a host plan approved by its hash. No standing approval. The data key's rule is kept by refusing (D5).
- **IV:** values on standard input only, registered with the redactor, never in a plan. The plan shows no digest of a
  value, since a short value can be guessed from one.
- **X:** no new dependency, no new service.

## Risks

- The list of secrets in research R3 has to be complete. The test for SC-12201 reads the rendered text, not the list.
- A native game's agent step unsets its variables before use (`game-agent.ts`), so its prelude needs its own test.

## Moves (#774)

`retarget` and `cloudflare move` with the secrets on the server. This replaces the last sentence of FR-12207.
Both commands work only for a repository on GitHub, as before, so GitHub is the only Git host here.

### What the code does today (main at `ff35f6496`)

- **The refusals:** `refuseServerSecrets` (`retarget/lost-refusals.ts`, called in `retarget/run.ts`) and
  `requireSecretsOnGitHub` (`cloudflare-move/checks.ts`, called in `session.ts`, so every phase asks it).
  `--lost` also refuses any `runner: server`.
- **`retarget` writes secrets in one place,** `storeDeploySecrets` (`retarget/steps.ts`): for the new side in the
  deploy step, for the old side in an abort. Both are also the moment when pushes change servers.
- **With `runner: server`, no secret decides where a push deploys; the runner's label does.** The label is
  `opscrew-<app>-<env>` on every server. So a move with the server's runner is broken today, without this setting
  too: a new server at a provider gets no runner, and the old one takes the "new side's" deploy. A new server
  of the user's gets one at step `created`, and then GitHub picks either of the two.
- **The store's writer reaches the old server during a move:** `deployShell` reads `deployment` in
  `.opscrew/server.json`, which changes only when the move ends. The plan names the new one.
- **`cloudflare move` changes secrets for such an app in one place,** the finish's step 1
  (`cloudflare-move/finish-point.ts`): the origin certificate, the app's settings with its bucket's login, and the
  off-server copies' login. The extra `_NEW` credentials are for deploys from outside the server, so there are none.

### Decisions: another server (`retarget`)

- **D10, the label follows the move.** At most one server's runner has it. Before a move points GitHub's secrets at the
  new side, it takes the label off the old server's runner through GitHub's API, and the new one gets it. An abort points
  the secrets back first, then moves the label back.
  *Why:* it changes nothing on the old server, works when that server is gone, and an abort undoes it with one call.
  A second label would need another pipeline, and removing the old runner would need a reinstall on abort. It is one
  `github-settings` approval that names both runners, like the approval that re-points the secrets today. The
  API needs "Administration: write", which registering a runner needs already. Runners are found by their name
  (`<hash of the host>-<app>-<env>`), so nothing is recorded. The old server's may have been installed over a private
  address, so it is then the only other runner named as one of this environment, and the approval says so. With two or
  more of them, the command names them and stops, at the start already, before anything changes.
  *The order (T12210):* GitHub reads a repository secret when a push is queued, and an environment's when its job starts
  (Facts). So while no runner has the label, the secrets still are the old side's: a push that waits then has the values of
  the server it deploys to after an abort. When the move goes on, the new server takes it with the old side's values, held
  by the marker, and the move's own deploy follows it. The approval and the printed steps say so.
  When a runner other than the two sides' still is listed with the label afterwards, the move stops and names it.
- **D11, the new runner is installed in the deploy step,** after the move's marker and the store are there, and after
  the old one lost the label. The new server's first host plan leaves it out. *Why:* a runner there earlier
  could take a push that has no store, or no marker that holds the app for its data. It uses the existing host plans
  (`applyOwnHostPlan`, `applyCloudRunner`), the second with the new server's shell and without the restore drills.
  A script always looks at the host plan first. When it has changes and `--approve` isn't its hash (none given, another
  plan's, or one the store's plan used up), it stops while the old runner still has the label, so no push waits for its
  next run. This is for every app with `runner: server`, wherever its secrets are.
  *A move that OpsCrew 0.2.18 took past its deploy step* left the label on the old runner. So the next run does the same
  step before the maintenance window, and names the command that deploys again. Nothing is asked when the new server's
  runner alone has the label. A move already past its window is not changed here: the old server's runner goes at the
  finish, and the next `opscrew provision` installs a missing one.
- **D12, a store per side.** The writers take the server's shell from the caller; a move gives the new side's
  (`MoveSide.shell`). Before the first write there, the kept version id moves to a second entry of `secret_dates.json`
  for the old server. The finish drops that entry, an abort puts it back. `status` compares the old server with it.
  Until the move ends the two ids stay, also after a `--lost` switch: they tell that the setting was changed meanwhile.
  *Beyond the issue:* turning `secrets: server` on or off is refused during every move, `--server-lost` and
  `cloudflare move` too, as the rest of the move would write the values to the other place. Without kept ids, a setting
  added meanwhile looks the same as another computer than the one that started the move, so the message names both.
- **D13, the values come from this computer, never from the old server.** They are built as for GitHub, with the
  agents' tokens (D8). Before anything changes, a move of a server that runs needs: a whole store that this computer
  wrote last, with no name this computer has no value for; a deploy that read it; and a deploy branch whose
  pipeline reads it. Else it stops and names `secrets restore` or `provision`. *Why:* a copy between servers would
  need a step that reads values, and the check makes it needless. In practice the names without a value are the agents'.
- **D14, GitHub gets only the build's values that aren't secret,** and the scheduled check's server entry when that is
  on, as `provision` does (`restOnServer`).
- **D15, `--lost` works with `runner: server`.** This computer's values and the recovery copy are the source. Nobody
  can compare versions, so the approval says that the values are this computer's. The lost server's runner loses the
  label, so it takes no job if that server comes back. Its refusal goes for every `runner: server`. An app with its
  secrets at GitHub gets no such line: its values are checked as before.
- **D16, the old runner's registration goes at the finish,** by its name, as `deleteRegistrations` also asks for the
  label today. An abort does the same with the new one, after its server is gone. If GitHub refuses, the command names the
  runner to delete.
- **D17, encrypted files of the repository (features 116 and 127):** the new runner needs a key that opens the values file
  and the files the app reads. What the move does depends on the tool:
  - **SOPS, with age keys:** the new runner has a new age key. The move stops and says which public key to add, on every
    run until each such file on the deploy branch is encrypted to it.
  - **age and git-secret:** the new runner makes a key too, but a file doesn't say which keys open it. The move stops
    once, with the public half and the command that adds it. This computer's record of the move keeps that the stop is
    due, so a run that fails right after the key was made doesn't lose it.
  - **dotenvx and git-crypt:** everyone who reads the file has the same key. The move asks for it, or takes it from the
    environment, checks it against the file and gives it to the new runner. A script without it stops before anything
    changes.

  The old server's key stays among the readers until the finish, which says for each file how to take it out.

### Steps, and what is where

| `retarget` | Old server | New server | Pushes deploy to |
|---|---|---|---|
| start | app, store, runner with the label | nothing | old |
| create | the same | the server, without a runner | old |
| deploy 1: marker, then the store's host plan | the same | the marker and the store | old |
| deploy 2: the label comes off the old runner | app, store, idle runner | the same | nobody: GitHub holds a job up to 24 hours |
| deploy 3: the runner's host plan | the same | store, runner with the label | new |
| deploy 4: GitHub's secrets (with the store, the build's values), the files' pull request if they differ, then the first deploy | the same | app, held by the marker | new |
| window, switch | the app stops; store and idle runner stay | the app serves | new |
| finish | removed, with its store; its runner's registration goes | everything | new |
| abort, before the switch | the label comes back; nothing else changed | GitHub's secrets go back, then its label goes, then the app or the server, then its runner's registration | old |
| lost | not asked; its runner loses the label | as above, from deploy 1 | new |

**When a step fails,** running the command again reads the store, the labels and the runner anew, and does only what
is missing. The old app serves until the window.

- **Deploy 1:** the store is written whole or not at all. Pushes still go to the old server, whose store is as it was.
- **Deploy 2 or 3** (also a refused plan, or a script that stops at its hash): pushes wait at GitHub. The message says so,
  with the 24 hours. Running again or an abort ends it.
- **Deploy 4:** the new server has everything and the deploy can run again.
- **Window and switch:** as today; no secret and no label changes there.
- **Abort:** it asks for the label first, points GitHub's secrets back, takes the label off the new runner, then gives it
  back to the old. A push that waited at GitHub then deploys to the old server. Only one that was queued with repository
  secrets while the new runner was offline or busy has the new side's values. The abort says so, names such a run when GitHub
  lists one, and gives the command that deploys again on the old server. It cancels nothing. A stop between the two leaves
  pushes waiting, and the next abort goes on. The new server is removed only after both.
- **Other jobs with the label:** only the scheduled check's look at the server's disk. It waits as a push does, and looks at
  the server that has the label. Snapshots and restore drills run on the servers themselves. The unlock of encrypted data
  has the label too, and such an app can't move.
- **Finish:** a registration that is left is offline and has no label, so it takes no job. With restore drills in the plan,
  the finish says that the next `opscrew provision` schedules them on the new server.

### Decisions: another Cloudflare account (`cloudflare move`)

- **D18, the finish's step 1 writes the store** by the existing host plan. Its hash takes the place of the
  `github-secrets` hash, and is asked before the window, as now. It changes those secrets alone and keeps the rest. GitHub
  gets nothing. Prepare, switch and abort need no secret, and change none.
- **D19, the app's settings come from this computer's record,** not from the server's `app.env`. *Why:* a value set after
  the last deploy is in the store and not in `app.env`, so it would be lost. The server is still read to see
  which account's bucket the app uses.
- **D20, in the bucket's window the store's write is the turning point.** The bucket's last changes are copied before it,
  and the write is whole or not made. So no plan to go back is needed: a run that finds the old values in the store
  starts the app on the current account, and one that finds the new values goes forward. *Why:* a second
  approval in a recovery would keep the app offline until someone answers.
  *How:* the version id of the write is kept beside the move right before it, and compared with the server's. So a write
  whose connection broke, but that is on the server, goes forward with a warning.
- **D21, `--finish --server-lost` writes no store,** as there is none. The values for the new account go into
  this computer's record, and `retarget --server-lost` then writes them on the new server.
- **D22, asked at the start and again at the finish:** D13's checks, for each environment the move covers. A name this
  computer has no value for doesn't stop it: the write keeps it as it is on the server.

**When a step fails:** before the store's write, the app runs on the current account and its store is unchanged. After
the write, the move only goes forward: the finish deploys again, and the app is down until that deploy works when it
has a window, as today. An abort is possible only before the switch, when the store was never touched.

### Which cases work

| Case | |
|---|---|
| To a provider's server or the user's own public one, from either | supported |
| To or from a server shared with other apps | supported: each app has its own runner, label and store. The existing refusals about other apps stay |
| To Portainer or a managed cloud | refused: there is no store there. The message says how to move the secrets to GitHub first, then the deploys (`runner: github`). The server's runner alone is refused too: no plan can have it there |
| From Portainer or a managed cloud | nothing to do: such a plan can't have the setting. It can be turned on after the move |
| Extra servers, copy servers, encrypted data, previews, a promoted environment, Docker Swarm | the plan schema refuses them beside the setting |
| A server behind a Cloudflare Tunnel, or this computer (localhost) | `retarget` refuses them for every app. `cloudflare move` works with a tunnel |
| A repository on another Git host | `retarget` and `cloudflare move` refuse it for every app |
| A move to or from the store that isn't finished | refused until `provision` ended it (`requireMovedOver`, `requireMovedBack`) |
| The setting turned on or off during a move | refused, seen by the kept version id: put it back, then finish or abort the move |

### Found on the way

`storeDeploySecrets` didn't pass the off-server copies' login (`OPSCREW_OFFSITE_ENV`), and `setDeploySecrets` deletes a
recorded secret it isn't given. So a `retarget` took it from GitHub until the next `provision`, for any app with such
copies. `offsite-login.test.ts` failed on the code before T12211 and passes now. The start needs this computer to have the
login, and the checkout to name the recovery copy's age key; a key this computer doesn't know is asked about, as in
`provision`. An abort on a computer without it leaves GitHub's in place.

### Constitution check

- **I:** every change on a server is a host plan approved by its hash. The label is a setting at GitHub, with its
  own approval. No standing approval, and no new kind of one.
- **IV:** the plans name secrets and a random version id. No value leaves this computer but on standard input to the
  new server, and the build's public values to GitHub.

### Facts

"Organization and repository secrets are read when a workflow run is queued, and environment secrets are read when a job
referencing the environment starts." (<https://docs.github.com/en/actions/reference/security/secrets>)
GitHub's API adds and removes a runner's labels with "Administration: write"
(<https://docs.github.com/en/rest/actions/self-hosted-runners>,
<https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>). A job waits
at most 24 hours for a runner (<https://docs.github.com/en/actions/reference/limits>). **UNVERIFIED** until T12215: that
a label removed this way stays off when the runner's service restarts.
