# Security: what OpsCrew sets up and checks

OpsCrew hardens what it deploys and keeps checking it. Nothing here needs a model or costs money.
Every change goes through a plan you approve by its hash, and no secret ever goes into a plan, a
log, a report, a pull request or your repository (only the encrypted
[recovery copy](secrets-recovery.md) does).

## What OpsCrew sets up

**On the server** (one OpsCrew creates, or [one you already have](own-server.md) through the host
plan):

- a `deploy` user with key-only SSH, no password logins, and SSH limited to modern algorithms;
- a firewall that lets in only SSH and web traffic, [fail2ban](https://github.com/fail2ban/fail2ban), and automatic security updates;
- [Docker](https://www.docker.com/) with log limits, and every container port kept on the server except the proxy's 80 and
  443.

**In front of the app:**

- HTTPS only, with TLS 1.2 and 1.3, the same security headers on [Caddy and nginx](reverse-proxy.md),
  and a refusal for hostnames the server does not serve;
- behind [Cloudflare](https://www.cloudflare.com/)'s proxy: [origin protection](origin-protection.md), so only Cloudflare acting
  for your zone reaches the server, plus OpsCrew's [Cloudflare rules](cloudflare.md) (the probe
  block for paths like `/.env`, and Full (strict) TLS);
- [CAA records and the zone's minimum TLS version](tls-and-caa.md);
- your own [proxy rules](reverse-proxy.md#your-own-rules), checked before they go live.

**For the app's services:** every database and cache OpsCrew runs gets a generated password,
[Valkey](https://valkey.io/) included, and every service is reachable only from the app's own containers. A service on a
[server of its own](split-placement.md) answers only the app's servers, over the app's private
[WireGuard](https://www.wireguard.com/) network.

**Your own access:** your devices can join that [private network](private-network.md) to reach SSH
and the dashboards privately, after which you can [close public SSH](public-ssh.md). A device can
get its own [read-only login to a database](database-access.md), off by default.

## What OpsCrew checks

| Command | What it checks |
|---|---|
| `npx opscrew scan` | the repository: leaked secrets, exposed [Supabase](https://supabase.com/) or [Firebase](https://firebase.google.com/) data, risky configuration |
| `npx opscrew secure` | the server's hardening over SSH, the ports that answer from outside, the plan's policies, the certificates, the Cloudflare settings and the recovery copy; writes `opscrew/SECURITY_REPORT.md` |
| `npx opscrew secure --deep` | also [Lynis](https://cisofy.com/lynis/), [ssh-audit](https://github.com/jtesta/ssh-audit) and [testssl.sh](https://testssl.sh/): see [deeper checks](deeper-checks.md) |
| `npx opscrew verify` | the live site: DNS, HTTPS, the health endpoint, the headers, that `.env` and `.git` are not served, and that the server cannot be reached around Cloudflare |
| `npx opscrew drift` | changes made outside OpsCrew, on the server, at the provider and at Cloudflare |
| `npx opscrew status` | each certificate's expiry, the proxy and the recovery copy's state |

For example, `npx opscrew scan` on a test app shaped like a [Lovable](https://lovable.dev/) export, with
its "Not run" and "Next" lines left out:

```text
OpsCrew scan of habit-tracker: 2 critical, 2 high, 1 medium, 0 low, 0 info
  CRITICAL  Committed .env file with 3 values  .env:1
  CRITICAL  Supabase service-role key in client code  src/lib/admin.ts:4
  HIGH      Row-level security is not enabled on table "profiles"  supabase/migrations/20260101000000_init.sql:3
  HIGH      Policy "Anyone can update profiles" lets anyone update "public.profiles"  supabase/migrations/20260101000000_init.sql:9
  MEDIUM    .env files are not in .gitignore  .gitignore
Full report: opscrew/SECURITY_SCAN.md
```

To check someone else's code, clone it: an unpacked archive can carry its own `.git/config`, which
Git reads, so run OpsCrew on a clone, not on an archive from someone you don't trust.

`secure` also warns about:

- a certificate with fewer than 30 days left;
- a Cloudflare token without the permissions for origin protection;
- a CAA record that is not OpsCrew's at one of the app's names, or a minimum TLS version it could
  not raise;
- a repository that became public with the recovery copy in it;
- Valkey answering without its password;
- a [self-hosted runner](runners.md#status-and-updates) that is offline or more than 21 days behind
  [GitHub](https://github.com/)'s runner release, and, as high, a public repository with a self-hosted runner whose outside
  contributors' workflow runs need no approval.
- **Email authentication DNS (SPF and DMARC, read-only).** When your local recorded app values
  (`app_values.json` on the machine that provisioned the app) configure a transactional sender
  address on the app's own domain (such as `MAIL_FROM_ADDRESS` or `EMAIL_FROM`), `secure` queries
  public DNS TXT records for an SPF record (`v=spf1`) and a DMARC record (`_dmarc.<domain>`). It
  warns if either is missing, duplicated, overly permissive (`+all`), or neutral (`?all`), and
  advises tightening monitoring-only DMARC (`p=none`) to `p=quarantine` or `p=reject` once live
  delivery is verified. Because the sender is read from your local `app_values.json`, this check
  runs locally rather than in CI or the scheduled check, is skipped in `--offline` mode, and never
  writes email local-parts or `rua=` addresses to reports.

For a stack [on your computer](localhost.md#what-secure-checks-here), `secure` checks only what
applies there.

### An app that streams

A radio stream is an answer that never ends. A proxy or CDN in front of the app can cut it or hold it
back, and every listener's traffic counts there. Say that your app streams in
[`opscrew/declared.yaml`](declared-app.md) and run `opscrew design`, or set it in `opscrew/plan.yaml`:

```yaml
app:
  streaming: true
```

OpsCrew then checks the plan before you approve it, and `secure` checks it again:

| Rule | When it fails | What to change |
|---|---|---|
| `streaming-no-edge` (high, stops `provision`) | `app.streaming` is `true` and `dns.proxied` is on, or `dns.edge`, a tunnel or a managed cloud's own edge (Amazon CloudFront, Azure Front Door, Google Cloud CDN) is in front of the app | See the next table. The message says it too, with your plan's file and flags. |

| Where the app runs | How to take the edge away |
|---|---|
| A server OpsCrew creates | In the plan, set `dns.proxied: false` and `security.httpAllowedFrom: any`, and remove `dns.edge`. |
| [Your own server](own-server.md) | Answer `server.serve` with `dns-only` in `opscrew interview`, then run `opscrew design`. The internet must be able to reach the server. |
| [Your Portainer](portainer-target.md) | Answer `portainer.web` with `caddy` in `opscrew interview`, then run `opscrew design`. |
| AWS | `opscrew design --set pins.cloudFront=false` |
| Azure | `opscrew design --set edge.service=built-in-tls` |
| Google Cloud | `opscrew design --set compute=compute-engine`: one server, which serves your domain itself. Cloud Run without the load balancer answers only on its `run.app` address. |

A site host ([Cloudflare hosting](cloudflare-hosting.md) or [GitHub Pages](github-pages.md)) can't run
such an app: a plan with `app.streaming` there is refused.

Without an edge, visitors see the server's address and its web ports are open to everyone. Removing the
app is never stopped by this rule.

`opscrew scan` also checks the streaming server each Dockerfile is built `FROM`, and the images of the
plan's [companions](companions.md):

| Rule | When it fails | What to change |
|---|---|---|
| `config/dockerfile-shoutcast-arm64` (medium) | the image is SHOUTcast, and a plan in `opscrew/` runs it on an ARM64 server. SHOUTcast publishes [its Linux server](https://download.nullsoft.com/shoutcast/tools/) for 32-bit and 64-bit PCs, and for ARM only a 32-bit version for the Raspberry Pi | Choose a server with an x86 processor, or stream with Icecast 2.5. |
| `config/dockerfile-icecast-2-4` (medium) | the image is Icecast with a 2.4 tag. [Its support ends on 2026-12-31](https://icecast.org/news/end-of-support-2_4_4/) | Move to Icecast 2.5, which reads a 2.4 configuration file. |

Both go by the image's name and tag, such as `icecast:2.4.4`. They don't see the images in a Compose file
of your own, a server that a `RUN` line installs, or a tag that comes from a build argument.
Icecast-KH, which AzuraCast uses, is another project and isn't reported.

### Trivy, Gitleaks and OSV-Scanner

`opscrew scan` has its own checks and needs nothing else. When one of these tools is installed on your computer,
the scan runs it too and puts its findings in the same report:

- [Gitleaks](https://gitleaks.io/) knows more kinds of leaked keys and tokens;
- [Trivy](https://trivy.dev/) checks Dockerfiles and infrastructure code against more rules (not with
  `--offline`);
- [OSV-Scanner](https://google.github.io/osv-scanner/) checks dependencies, in place of the scan's own lookup.

For each one that is missing, the scan says so and how to install it.

Apart from that, the generated deploy pipeline scans every image it builds with Trivy, whatever your Git host
(GitHub, Forgejo, Gitea, GitLab, Bitbucket or Azure DevOps), and lists the HIGH and CRITICAL vulnerabilities in the
run's log. It never stops a deploy: a scan that can't run only leaves a warning. `security.imageScan: false` in
`opscrew/plan.yaml` turns it off. On Bitbucket the scan gets at most 768 MB of the Docker service's memory, so a very
large image may end with that warning instead of a report.

### Which folders are the app's

`opscrew scan`, `analyze`, `design` and `adapt` read the same files: those in the project's folder that
`.gitignore` doesn't name, without installed packages and build output. Two more kinds of folders
aren't the app's:

- **Another Git checkout inside the project.** A folder with a `.git` of its own, such as a
  [worktree](https://git-scm.com/docs/git-worktree) that a coding agent made in `.claude/worktrees/`, or a clone
  you keep for reference, is left out, as Git leaves it out. The scan names each one outside an
  editor's or agent's folder; to check it, run the scan in that folder. These are read as before:
  a [submodule](https://git-scm.com/docs/gitsubmodules) that `.gitmodules` lists, a folder whose files
  the project's own Git tracks, and every folder when the project is in no Git repository.
- **The folders of editors and coding agents**, at any depth: `.amazonq`, `.augment`, `.claude`, `.cline`,
  `.codex`, `.continue`, `.cursor`, `.fleet`, `.gemini`, `.idea`, `.junie`, `.kiro`, `.opencode`, `.qwen`, `.roo`,
  `.trae`, `.vs`, `.vscode`, `.windsurf` and `.zed`. No variable, framework, Dockerfile finding or code
  change comes from them. The scan still looks for secrets in the files there that Git tracks, because
  tokens end up in files such as `.claude/settings.local.json`. When Git can't tell which files
  it tracks (no repository, or no `git` on this computer), it looks in every file there that
  `.gitignore` doesn't name.

Gitleaks, Trivy and OSV-Scanner walk the project by themselves; what they find in such folders is
left out of the report in the same way.

### What the scan leaves out

`opscrew scan` leaves out findings in test code, which never ships: files under `test/`, `tests/`,
`__tests__/`, `spec/`, `__mocks__/`, `mocks/`, `__fixtures__/` and `testdata/`, and `*.test.*`,
`*.spec.*`, `*.mock.*`, `*_test.*`, `test_*.py` and `*Test.php` files. A `fixtures/` folder counts
only inside a test folder, because an app's own fixtures (Django's, for example) can be loaded
into a real database.

To leave out more, commit an `opscrew/scan.yaml`. Each entry needs `paths` (patterns written as in
`.gitignore`) and a `reason`. With `rules`, it leaves out only those rules; the rule of each finding
is in `opscrew/SECURITY_SCAN.md`. The scan refuses the file when an entry has no reason or names a
rule it does not know.

```yaml
ignore:
  - paths: [examples/]
    reason: Example apps, never deployed
  - paths: [legacy/Dockerfile]
    rules: [config/dockerfile-root]
    reason: Retired image, kept for reference
```

Nothing is left out silently: the summary, `opscrew/SECURITY_SCAN.md` and `--json` count what was
left out, per rule and per entry. For example:

```text
Ignored: 3 (config/dockerfile-root: 1, config/flask-debug: 2): 1 in test code, 2 by opscrew/scan.yaml
  1  examples/: Example apps, never deployed
  1  legacy/Dockerfile (config/dockerfile-root): Retired image, kept for reference
```

A secret the scan recognises is never left out: a token in a provider's own format, a private key,
a committed `.env` with values, or a gitleaks hit keeps its severity wherever it sits. Use a fake
value in a test fixture, or remove the secret and rotate it. A guess, a random-looking value under
a name like `password` (`secrets/generic-high-entropy`), is left out there like any other finding,
and counted. So is a value that an encrypted file leaves plain on purpose
(`secrets/plain-on-purpose-in-encrypted-file`), but not one that was never encrypted
(`secrets/plain-in-encrypted-file`).

An encrypted value is no finding: see [Repositories with encrypted files](encrypted-files.md) for
SOPS, dotenvx, git-crypt, git-secret and age.

`secure`, the MCP server and the plugin run the same scan, so the same file applies there.

## Rebooting a server after security updates

Automatic security updates (`unattended-upgrades`) sometimes need a reboot to finish, which
`opscrew secure` reports as a low-severity warning. The `deploy` login on a server OpsCrew created
has no `sudo`, so OpsCrew reboots it through the cloud provider's API instead:

```bash
npx opscrew reboot
```

OpsCrew checks that no deploy, move or restore is running and that no restore was left unfinished, reads the server's boot ID and looks for other
apps on the server (read-only over SSH), and shows the reboot plan with its SHA-256 hash for your
approval. It then shuts the server down gracefully, as its power button would, waits until the
provider reports it off (up to 5 minutes) and starts it again. It never forces the power off. Once
the server is on, OpsCrew waits up to 5 minutes for the app's health endpoint to answer. If
[encryption at rest](encryption-at-rest.md) is enabled for the environment, the reboot plan notes
that the data locks across the reboot and OpsCrew automatically unlocks it with your key from the
recovery copy once the server comes back before waiting for health. When a step fails, it says what
state the server is in and points at the provider's console.

- Pass `--server-name <name>` to reboot one of the app's extra servers instead of the app's server.
- Pass `--plan-only` to see the reboot plan and its hash without rebooting.
- In a script or CI, pass `--approve <hash>` with that hash. It works once: the hash covers the
  server's boot ID and the other apps on it, so after the reboot, or once another app joins the
  server, it no longer matches. When OpsCrew can't read the boot ID or the apps over SSH, only the
  terminal can approve the reboot, and the plan says so.
- Pass `--no-wait` to return once the server is on again, without checking the app.
- On a server you already own, reboot with `sudo reboot` from your own login (containers start
  again on their own).

## The Cloudflare token

Give `CLOUDFLARE_API_TOKEN` these zone permissions (`npx opscrew init` lists them):

- Zone → Zone → Read
- Zone → DNS → Edit
- Zone → Zone WAF → Edit
- Zone → Config Rules → Edit
- Zone → SSL and Certificates → Edit
- Zone → Zone Settings → Edit

For [Cloudflare's hosting](cloudflare-hosting.md#the-tokens), also add:

- Account → Workers Scripts → Edit (the Worker and its custom domains)
- Zone → Single Redirect → Edit (OpsCrew's redirects: plain HTTP to HTTPS, and `www` to the domain)
- Account → Workers Observability → Read, only for a server-rendered site's past requests in
  [`opscrew logs`](logs-and-status.md#cloudflares-hosting)

Cloudflare's hosting also needs a second token for the deploy workflow,
`OPSCREW_CLOUDFLARE_DEPLOY_TOKEN`, with only Account → Workers Scripts → Edit.
`npx opscrew provision` stores it as a GitHub secret; it never stores `CLOUDFLARE_API_TOKEN` there.

For the [uptime check in your Cloudflare account](alerts.md#in-your-cloudflare-account-instead-of-github-actions)
(`observability.check.runner: cloudflare`), also add:

- Account → Workers Scripts → Edit (the uptime Worker, its schedule and its secrets)
- Account → Workers KV Storage → Edit, only for this check (the Worker's storage)

[Tunnels](https://www.cloudflare.com/products/tunnel/), [Cloudflare Access](https://www.cloudflare.com/zero-trust/products/access/) and [R2](https://developers.cloudflare.com/r2/) need a few more; see
[Cloudflare token permissions](cloudflare.md#cloudflare-token-permissions).

## The GitHub token

Give `GITHUB_TOKEN` (or `GH_TOKEN`) a fine-grained token for your app's repository only, created at
<https://github.com/settings/personal-access-tokens/new>, with these repository permissions
(`npx opscrew init` lists them). A logged-in [GitHub CLI](https://cli.github.com/) (`gh auth login`) works too.

- Contents: Read and write
- Pull requests: Read and write
- Secrets: Read and write
- Actions: Read and write (this also lets OpsCrew read GitHub environments, re-run a
  [GitHub Pages](github-pages.md#rolling-back) run for `opscrew rollback`, and read the scheduled
  check's state)
- Workflows: Read and write
- Metadata: Read
- Administration: Read and write, only for an app with
  [several environments](environments.md#where-each-environments-secrets-live) (OpsCrew creates
  their GitHub environments), for [self-hosted runners](runners.md) (runner registration and the
  fork pull request policy), for [GitHub Pages](github-pages.md) (GitHub accepts nothing
  narrower for changing a Pages site) and for a [hosting account](hosting-accounts.md) (the
  read-only deploy key its agent fetches releases with)
- Environments: Read and write, only for an app with several environments (the secrets in their
  GitHub environments)
- Pages: Read and write, only for GitHub Pages (turning the site on and off, its custom domain and
  HTTPS, and its certificate's state)
- Plan: Read, optional, for GitHub Pages on a private repository: without it GitHub hides the
  owner's plan, so OpsCrew cannot tell before any change whether GitHub allows Pages there. It is
  an account permission, or an organization permission when an organization owns the repository.
- Issues: Read, only with the [scheduled check](alerts.md#the-github-token) (`opscrew status`
  reads its open alerts)
- Variables: Read and write, for the scheduled check (OpsCrew pauses it while it moves or removes
  an app), for moving an app to another target or to
  [another Cloudflare account](cloudflare-move.md), and for [`opscrew rollback`](rollback.md) (it
  pauses an environment's deploys after a rollback)
- [Dependabot](https://docs.github.com/en/code-security/dependabot) alerts: Read (optional, for [`opscrew advise`](advise.md#the-permissions-it-uses))
- Checks: Read (optional, for test-gated [`opscrew promote`](previews.md#gating-opscrew-promote-on-passing-checks))

GitHub's container registry may not accept a fine-grained token. Where OpsCrew reads it
([`opscrew promote`](environments.md#the-registry-token-for-promote) and
[`opscrew rollback`](rollback.md#when-opscrew-refuses), a private image
[on your computer](localhost.md#your-computers-processor-and-the-image) or in
[your Portainer](portainer-target.md#the-tokens-and-what-they-may-do)), set
`OPSCREW_GHCR_READ_TOKEN` to a classic token with only the `read:packages` scope:
<https://github.com/settings/tokens/new?scopes=read:packages>.
