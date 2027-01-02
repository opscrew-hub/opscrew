# Deploy secrets that stay on your server

An app's deploy secrets are usually at your Git host: GitHub's secrets, or GitLab's CI/CD variables. An
environment whose deploy job runs [on its own server](runners.md#the-servers-runner) can keep them on
that server instead. OpsCrew writes them there, and the pipeline names none of them.

## What it stops, and what it doesn't

- **It stops** anyone from reading the app's secrets in the Git host's storage, backups or settings.
- **It doesn't stop** whoever can change what the server's runner runs, such as anyone who can push to the
  deployed branch. Their job can read the same secrets on the server. To stop that too,
  [release from your own computer](releases-from-your-computer.md), without a pipeline.
- **It doesn't stop another app on the same server.** Every app there deploys with the login `deploy`, which
  reads these files. So whoever has another app's deploy key, or can change what that app's runner runs, can read
  them. Give an app whose secrets must stay apart a server of its own.
- **It doesn't undo** what was at the Git host before. Whoever read a secret there still knows it until you
  [replace it](#replace-the-values-that-were-there).

`npx opscrew design` and each approval of these secrets say the same.

## What you need

- **No pipeline** (`runner: none`, [releases from your own computer](releases-from-your-computer.md)), or **the
  server's runner** (`runner: server`), on [GitHub](https://github.com/), [GitLab](gitlab.md),
  [Forgejo](forgejo.md) or [Gitea](gitea.md). OpsCrew installs no runner of Azure Pipelines or Bitbucket on a
  server.
- **One server:** a server OpsCrew creates or [one you already have](own-server.md), with Docker Compose or
  LinuxGSM.

OpsCrew refuses the setting, and says what to do instead, for an environment with:

- [extra servers](split-placement.md) or [copies on servers OpsCrew creates](scaling.md): the deploy key that
  reaches them would stay at the Git host;
- [encrypted data](encryption-at-rest.md): its key would be on the disk it encrypts;
- a secret that the image's build reads: the Git host's machines build the image;
- [previews](previews.md), or an image promoted from another environment;
- the recovery copy's key stored at the Git host (`OPSCREW_RECOVERY_KEY`). It opens the copy in your
  repository, which holds the same secrets. So OpsCrew [can't run in a pipeline](actions-runs.md) for such an
  app: run it on your own computer.

OpsCrew looks for that key among the repository's secrets and those of the environment this app deploys with. It
can't see an organisation's or a group's secrets, or another environment's. Check those yourself.

When the Git host has a cloud's or Cloudflare's token, OpsCrew warns of it by name: whoever reads that token
can change your server or your domain's records.

## Turn it on

```bash
npx opscrew env set prod --runner server --secrets server
npx opscrew provision
```

`provision` shows a plan for the server with the secrets' names, which are new, changed or removed, and a
random version id. It holds no value and nothing computed from one. In a script, approve it with `--approve`
and the hash it shows.

For an app that already deploys, the move has three steps. The deploys work at each of them.

1. **`npx opscrew provision`** writes the secrets on the server. The Git host's copies stay, since the
   pipeline in use still reads them.
2. **Merge the pull request and let the deploy pass.** It reads the server's set, and notes there which
   version it read.
3. **`npx opscrew provision` once more** lists the Git host's copies by name, asks, and deletes them. From then
   on, running a pipeline run from before the move again fails: it looks for them there.

Between steps 1 and 3, `values set` and `rotate` wait for that deploy, since the old pipeline would bring the old
value back. A secret that another app or environment still reads at the Git host stays there, and OpsCrew names
it.

### Replace the values that were there

After step 3, OpsCrew names what was at the Git host and who can replace it. It replaces nothing by itself.

- [`npx opscrew rotate <name>`](credential-rotation.md) replaces what OpsCrew made, such as a database's
  password.
- **Only you can replace** what comes from someone else, such as a payment provider's key. Make a new one there,
  then run `npx opscrew values set <NAME>`.

## What stays at the Git host

- the build values that aren't secret, such as `NEXT_PUBLIC_…`: everyone who opens the app sees them;
- on Forgejo and Gitea, the registry's token, when you gave OpsCrew one;
- with a [check that runs in the Git host's pipeline](alerts.md), its read-only key and the server's address.

## Where they are on the server

In `/srv/apps/<app>/.deploy-secrets`, in files that only the `deploy` user can read. OpsCrew writes a new set
beside the old one and then switches to it, so a deploy never reads half of one. When the set is missing or
damaged, the deploy stops before it changes anything and says to run `npx opscrew provision`.

Writing a damaged set again brings back every secret this computer has. One that only the damaged set had is lost,
such as a [dashboard agent's token](#every-day) set from another computer. The plan lists the names it can't keep,
so set those again afterwards.

On GitLab, a job's log no longer hides the values GitLab masked while they were its variables. OpsCrew's own steps
never print one, but a command you add to the job could.

The values go to the server over SSH, on standard input. Your computer and the
[recovery copy](secrets-recovery.md) have them too.

## Every day

- **Changing a value:** `values set`, `values unset` and `rotate` work as before, and write to the server.
  Changed values reach the app at its next deploy.
- **Rolling back** works as before.
- **Two computers:** a computer that didn't write the server's current set stops before it changes anything.
  Bring the values there first: `git pull`, then `npx opscrew secrets restore`.
- **The dashboard's agents:** give OpsCrew the address and the token of the
  [server's agent](server-agent.md) or the [game server's agent](game-server-agent.md). It asks for each
  without showing it:

  ```bash
  npx opscrew values set OPSCREW_AGENT_URL OPSCREW_AGENT_TOKEN
  npx opscrew values set OPSCREW_GAME_AGENT_URL OPSCREW_GAME_AGENT_TOKEN
  ```

  Then run `npx opscrew provision`. A variable `OPSCREW_AGENT_URL` at the Git host stays there, since every app
  in the repository shares it.

These say where the secrets are. None of them reads a value:

| Command | What it says |
|---|---|
| `npx opscrew status` | That they are on your server, since when, and whether a deploy has read them |
| `npx opscrew values list` | That the values are on your server |
| `npx opscrew verify` | A warning while the Git host still has one of them, by its name |
| `npx opscrew drift` | That the set is missing, readable by others, or not the one this computer wrote; or that a write that was cut off left another set's folder there, which `provision` removes |

`npx opscrew destroy` removes them with the app's folder, and any copies the Git host still had.

## Move back to the Git host

1. In `opscrew/plan.yaml`, take `secrets: server` out under `environment`. Keep `runner: server` for now.
2. Run `npx opscrew provision`. It stores the secrets at the Git host first, and the server keeps its set.
3. Merge the pull request and let the deploy pass.
4. Run `npx opscrew provision` once more. It asks, then removes the server's set.

Until step 4, commands that change one secret stop and say what is left to do.

If one of the dashboard's agents is connected, OpsCrew stops before step 2 until the Git host has its token
again, and says under which name. OpsCrew never stores that token there itself.

## Move to another server

[`npx opscrew retarget`](retarget.md) writes the secrets on the new server, from this computer's values and a plan
you approve by its hash. GitHub gets none of them. Like every move, it works only for a repository on GitHub.

- **Before it starts,** this computer must have written the old server's current set, and a deploy must have read
  it. Otherwise the move stops and says what to run. It never copies values from one server to the other.
- **During the move** each server has its own set. Pushes go to the server whose
  [runner has the label](runners.md#moving-to-another-server), and may wait for a short time.
- **The finish** removes the old set with the app's folder. On a server that `--finish` deletes, it goes with it.
- **An abort** leaves the old server's set as it was, and the new one goes with the app there.
- **Don't change the setting** during a move. OpsCrew stops until you put it back.

Your Portainer, AWS, Azure and Google Cloud have no place for this set. Before a move there,
[move back to the Git host](#move-back-to-the-git-host), then switch to
[GitHub's machines](runners.md#moving-to-another-server).

[A move to another Cloudflare account](cloudflare-move.md) writes the new account's values into the server's set
at its finish, also by a plan you approve, and keeps the other secrets.

## When the server is lost

The set on the server is a copy. This computer has the values, and so has the
[recovery copy](secrets-recovery.md). On a new computer, bring them back first:

```bash
npx opscrew secrets restore --key-file ~/opscrew-shop-age-key.txt
```

Your own tokens, such as the cloud's, aren't in the copy. Set them again as environment variables.

- **To go on with a new server and the app's data:** use
  [`npx opscrew retarget --server-lost app`](retarget.md#when-the-old-server-is-lost). It writes this computer's
  values on the new server. Nobody can compare them with the lost ones any more: if another computer changed one
  since, bring it here first. When a dashboard agent's token is missing here, the move names it before it changes
  anything. Into your Portainer, AWS, Azure or Google Cloud, first take `secrets: server` out of
  `opscrew/plan.yaml`, set `runner: github` and run `npx opscrew design`.
- **To start with an empty server:** run `npx opscrew provision`. It writes the whole set on the new server.

When only the set is gone and the server still runs, `npx opscrew provision` writes it again.
