# Research: Deploy secrets that stay on the app's own server (122)

Read in the code of `main` at `2bd24ac76` on 2027-01-01. Paths are below `packages/`. Official pages were
read the same day; the URL is beside each fact. What was not confirmed is marked **UNVERIFIED**.
Shared with [123](https://github.com/opscrew-hub/opscrew/issues/765): one threat model, one design.

## R1. The threat

Whoever controls the Git host, or can push to the deployed branch, wants (a) the app's secrets and (b) to run
code on the server. Two strengths matter here:

- **A reader** sees what the host stores: a leaked database or backup, a curious administrator.
- **An active attacker** also changes what the host serves: pipelines, branches, job results.

## R2. What a job on the app's server can reach today

- **The user:** the runner is a systemd user service of `deploy`, started through `sg docker`
  (`connectors/ssh-host/src/runner-unit.ts:34`). GitHub's, GitLab's, Forgejo's and Gitea's runners all use
  that unit (102 plan, D6 and D7). Jobs run directly on the server, in no container.
- **The groups:** `deploy` is in `docker` on a server OpsCrew created
  (`iac-templates/shared/cloud-init.yaml.tftpl:122`) and on the user's own (`connectors/ssh-host/src/steps.ts:886`).
- **That is root.** OpsCrew itself becomes root this way: with no sudo, it starts a privileged container that
  enters the host's namespaces (`connectors/ssh-host/src/privilege.ts:21-24`). Docker says the same: only
  trusted users should control the daemon, since a container can change the host's files without
  restriction (<https://docs.docker.com/engine/security/>).
- **The pipeline is the host's.** The job runs the steps the Git host sends. The branch condition, the pause and
  the hold are lines of that same file (`iac-templates/src/workflow/jobs.ts:380-392`), so a changed
  file drops them.
- **The platforms agree.** GitHub: anyone with write access has read access to all of the repository's secrets,
  and a self-hosted runner can be persistently compromised
  (<https://docs.github.com/en/actions/reference/security/secure-use>). GitLab: shell jobs run with the runner
  user's permissions, for trusted builds only (<https://docs.gitlab.com/runner/security/>). Forgejo: `host` jobs
  have no isolation (<https://forgejo.org/docs/latest/admin/actions/security/>).

**Answer to the lead's question: yes.** With 122 alone, a job can read everything 122 puts on the server,
wherever it is put and whoever owns the file. 122 alone stops a reader, never an active attacker.

## R3. The secrets a deploy reads, and who writes them

`deploySecretNamesFor` is the one list of what a pipeline reads (`iac-templates/src/workflow/index.ts:2714`).
`deploySecrets` builds the values (`agents/src/provision/secrets.ts:1279`).

| Secret | Where the job puts it | With `runner: server` |
|---|---|---|
| server address, SSH key, host key, tunnel token | the SSH connection | not stored (`index.ts:2752`) |
| the same for extra servers, and the deploy key | SSH to those servers | **still stored** (`index.ts:2764-2768`) |
| `APP_ENV`, `RELEASE_DB_ENV`, `WORKER_DB_ENV` | `app.env` and its two companions (`env-files.ts:69`) | stored |
| `SERVICE_<NAME>_ENV` | `<name>.env` (`env-files.ts:50`) | stored |
| origin certificate and key, origin token, basic auth, Cloudflare DNS token | `/srv/edge/tls/…` (`index.ts:2641-2643`) | stored |
| off-server snapshot key | `offsite.env` | stored |
| agent token, game agent token | `agent.env`, `game-agent.env` (`agent.ts:174`) | stored by the user, not by OpsCrew |
| RCON password of a native game | its agent's file (`game-agent.ts:80`) | stored |
| data key (081) | standard input of the unlock script (`crypt-unlock.ts:47`) | stored |
| `BUILD_ENV`, `BUILD_SECRETS` | the build job, which never runs on the server (`plan-schema/src/plan.ts:2399`) | stored, outside any environment |
| Forgejo's and Gitea's optional registry token | registry login | stored |

Writers that reach the Git host directly, and so need the new place:

- `setDeploySecrets` (GitHub, `agents/src/provision/secrets.ts:1792`) and `setPlatformDeploySecrets` (the others,
  `agents/src/provision/git-platform.ts:385`).
- `setSecretAt` (`secrets.ts:1442`), called by rotations (`rotate/server.ts:617`, `storage.ts:225`, `infra.ts:651`,
  `edge-origin-token.ts:324`, `tokens.ts:492`, `keys.ts:589`), moves (`move/app-env.ts:348`) and promotion
  (`provision/promotion.ts:567`).
- `changeAppValues` and `changePlatformAppValues` (`agents/src/values/index.ts:543`, `:757`).
- The guard against an older computer compares the Git host's dates (`provision/known-values.ts:855`).

Per Git host: GitHub, GitLab, Forgejo and Gitea can have a runner on the server. Azure Pipelines and Bitbucket
can't (`serverRunner`, `plan-schema/src/cicd-hosts.ts`), so the setting is refused there.

## R4. The values are on the server already

Each deploy leaves `app.env` and the services' files in `/srv/apps/<app>`, 0600, owned by `deploy`
(`iac-templates/src/workflow/switch.ts:391`, `index.ts:872-883`). The guide says that they stay in the clear
on the root disk even with encrypted data (`docs/guide/encryption-at-rest.md:29`). So keeping the source of
those files beside them exposes nothing new on the disk. It only removes the Git host's copy.

The job writes the files from shell variables. `maskFileScript` already fills the same variables
from files on the server (`env-files.ts:172`). The other hosts' pipelines read every value through one
function, `readVar` (`pipeline-shell.ts:107`). Both are small seams for another source.

## R5. Secrets beside the deploy's

- **The recovery copy** (`opscrew/secrets.sops.json`) is committed, sealed to the user's age key. A run of OpsCrew
  inside a pipeline can store that private key as `OPSCREW_RECOVERY_KEY`
  (`agents/src/apps/secret-names.ts:55`, `provision/git-platform.ts:713`). A host with both can open everything,
  the deploy key included.
- **Provider tokens.** The same runs take the cloud's and the DNS provider's tokens from the host's secrets
  (`docs/guide/actions-runs.md`). Whoever has the cloud's token controls the server itself, for example by rebuilding it.
- **The scheduled check** keeps an SSH key and the server's address at the Git host
  (`iac-templates/src/check/index.ts:83-91`). That key runs one fixed read-only command. With encrypted
  data its job also gets the data key (`check/index.ts:686`).
- **What the recovery copy holds:** the generated values, the app's values and the deploy key
  (`agents/src/secrets/files.ts:33-39`). It lacks the two agent tokens, which the user stores by hand today
  (`docs/guide/server-agent.md:155`), and a provider bucket's key (`values/record.ts`, FR-1318).
- **A value that was at the Git host stays known to whoever read it.** Deleting it there changes nothing about that.

## R6. Encrypted data

Principle I and ADR 0044 D2: the data key is never written to the server's disk, and is kept only in the
user's encrypted secrets and that environment's CI secrets. A store on the server can't hold it. A deploy needs it
only while the data is locked, after a restart. Without it at the Git host, the deploy's and the scheduled
unlock both go, and only `opscrew unlock` is left.

## R7. Build values

- `BUILD_ENV` holds values the plan marks as not secret. They end up in the image, which the host's own registry
  stores. Docker: build arguments persist in the image, secret mounts don't
  (<https://docs.docker.com/build/building/secrets/>).
- `BUILD_SECRETS` holds real secrets, and the build runs on the host's machines. No store on the server
  reaches it while the build stays there.
