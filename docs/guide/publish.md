# Publishing your project to a Git host

OpsCrew deploys from a repository on a Git host. When your project is only a folder on your
computer, or a template you just downloaded, one command puts it in a **private** repository:

```bash
npx opscrew publish --to github
```

`--to` is `github`, `gitlab`, `forgejo` or `gitea`. On Bitbucket and Azure DevOps, create the
repository yourself, add it with `git remote add origin <address>` and push.

| Option | What it sets | Default |
|---|---|---|
| `--host` | Your own GitLab, Forgejo or Gitea, such as `git.example.com`; reached over https only | `GITLAB_HOST`, `FORGEJO_HOST` or `GITEA_HOST`, then `gitlab.com`, `codeberg.org` or `gitea.com` |
| `--owner` | A user, an organisation, or a group such as `group/subgroup` | your token's user |
| `--name` | The repository's name | the folder's name |

## What it does

1. **It looks, and changes nothing.** It reads your files and commits, checks them for secrets, and
   looks at what is already at the destination.
2. **It shows what would leave your computer:** the host, owner, name and branch, the number of
   commits, and every file, grouped by folder. Then it asks once. The approval is bound to a hash of
   exactly that. If a file, the commit or the repository changes before it starts, nothing is
   created.
3. **It creates the repository, pushes your current branch and adds `origin`.** A folder that isn't
   a Git repository yet becomes one, with a first commit of exactly the files shown.

If anything fails on the way, run the same command again: it finishes what is left. Once everything
is published, it says so and changes nothing. After later commits, it pushes those the same way, or
you use `git push`.

In a script, run it with `--plan-only` to see the plan and its hash, then with `--approve <hash>`.
There is no `--yes` for it. An assistant can tell you the command, but you run it in your terminal.

## What never leaves your computer

- files your `.gitignore` leaves out, unless a commit already holds them (see below);
- `.opscrew/`, OpsCrew's own folder;
- `.env` files, `.envrc` and `.env-*` (examples such as `.env.example` are sent, and so is source
  code or a document such as `config.env.ts` or `prod.env.md`), unless SOPS or dotenvx
  [encrypted every secret value](encrypted-files.md) in the file;
- private keys, key stores, `.der` files, age keys and KeePass databases (`.kdbx`);
- `.git-credentials`, where Git can save passwords;
- Terraform state and saved plans (`tfplan`, `*.tfplan`).

OpsCrew's [recovery copy](secrets-recovery.md) of your secrets, `secrets.sops.json`, belongs in the
repository and is sent, but only while every value in it is encrypted. Otherwise publishing stops.

In a folder with no commits yet, these are left out and listed. Add them to `.gitignore`, so your
next commit leaves them out too. When one of them is **already committed**, in any commit that would
be sent, publishing stops and names it.

**An ignored file that is already committed is sent,** also when a later commit deleted it, because
the old commit still holds it. The plan names each of these files with the first commit that has it,
or counts them per folder when there are many. If one is private, don't approve: take it out of the
history first.

OpsCrew's secret rules also run over every file and over **every commit** that would be sent, since a
key you deleted later is still in the old commit. A finding stops the run and names the file, the
commit and the kind of secret, never its value. Replace that key where it is used, then either
clean the history with [git filter-repo](https://github.com/newren/git-filter-repo), or copy the
folder without its `.git` folder and publish the copy.

The check covers up to 20,000 versions of files and 500 MB. More than that stops too. The rules
recognise known kinds of keys and guess at others by their names; they can't find every secret, so
look through the list of files before you approve. They can't read binary files, such as images and
archives; the plan says how many there are.

## What it never does

- **It never makes a repository public,** and it doesn't publish to one that is public or internal.
- **It never overwrites anything.** An existing repository is used only when it is empty, or when its
  branch holds commits your folder has too. Nothing is force-pushed.
- **It never changes an `origin` you have.** One that leads elsewhere, or uses `http://`, stops the
  run. To publish here instead, run `git remote rename origin old-origin` first.

## Moving from GitHub to another host

A new plan takes the host `origin` is on by itself. A plan you already have keeps its own, so once
`origin` is on the new host, run `npx opscrew design --set cicd.provider=<provider>`, with
`gitlab-ci`, `forgejo-actions`, `gitea-actions`, `azure-pipelines` or `bitbucket-pipelines`, then
`npx opscrew provision`. Do it for each app and environment. Design names the exact command, and
says what else that host needs or can't do ([GitLab](gitlab.md), [Forgejo](forgejo.md),
[Gitea](gitea.md), [Azure DevOps](azure-devops.md), [Bitbucket](bitbucket.md)).

- **The order.** On GitLab, move the first app's prod first: its pipeline runs the others. On Forgejo
  and Gitea, move an environment before the ones promoted from it, which run its image. OpsCrew stops
  and names the step when the order is wrong.
- **The old workflow goes.** The change that provision opens also removes that environment's own
  `.github/workflows/opscrew-deploy….yml` (or its preview workflow), if OpsCrew wrote it. Otherwise
  a copy of the repository on GitHub would run it too, and deploy with older settings.
- **The old repository on GitHub stays as it is,** with its workflow and its deploy secrets, so it
  can still deploy. Delete the secrets there (**Settings > Secrets and variables > Actions**, and
  **Settings > Environments**), or turn Actions off (**Settings > Actions**).
- **The scheduled check** runs only on GitHub or in your Cloudflare account. Its files go in the
  same change. [In your Cloudflare account](alerts.md#moves-and-planned-work) it goes on under the
  repository's new name.

## The token

OpsCrew reads the token from the environment, or from
[its credentials file](tokens.md): `npx opscrew credentials set GITLAB_TOKEN`. On GitHub and GitLab a
`gh` or `glab` login works too.

| Host | Variable | Permissions |
|---|---|---|
| GitHub | `GITHUB_TOKEN` | A classic token: `repo`, and `workflow` when the project has files in `.github/workflows`. A fine-grained token, for all repositories: Administration, Contents and, for those files, Workflows, each Read and write |
| GitLab | `GITLAB_TOKEN` | A personal access token with `api` |
| Forgejo | `FORGEJO_TOKEN` | `write:user` and `write:repository`; for an organisation `write:organization` as well |
| Gitea | `GITEA_TOKEN` | `write:user` and `write:repository`; for an organisation `write:organization` as well |

The token goes to Git only in the environment of the commands that reach that one repository. It is
never in a command's arguments, in `origin`'s address, in `.git/config` or in a log. For those
commands, redirects, hooks and credential helpers are off. Later pushes with `git push` use your own
Git login.

## Good to know

- It needs Git 2.31 or newer, and your name and e-mail set in Git for a first commit.
- Changes you haven't committed stay on your computer; the plan says how many files have some.
- Before the first commit, OpsCrew stops when Git is set to send a file through a filter other than Git
  LFS, such as git-crypt's. It can't run that filter, so the file would be sent unencrypted. Make the
  commit yourself, check that the file is encrypted in it, then publish.
- Files in Git LFS are sent as pointers. Send their contents with `git lfs push origin <branch>`.
- Of a submodule, only the link is sent.
- A folder inside a larger repository isn't published on its own: copy it out first.

Next, run `npx opscrew scan` and go on with the
[Quickstart](../../README.md#quickstart-deploy-from-git-to-production).
