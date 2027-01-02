---
name: opscrew-rotate
description: See which passwords, keys and tokens OpsCrew made for an app and how old each is (read-only), and guide the user through rotating one in their own terminal with `npx opscrew rotate`, after a leak or when a credential is old, and through cutting off a lost or stolen device first. Use when the user asks "rotate my database password", "a secret leaked", "I lost my laptop", "my laptop (or phone) was stolen and it had access", "a teammate left", "change the deploy key", "how old are my credentials?", "my token expires", "advise says a credential is old", "replace my Hetzner (or Cloudflare, GitHub) token", or about the recovery copy's key.
---

# Rotating credentials with OpsCrew

OpsCrew makes the credentials an app runs on (each service's password, the app's own secrets, the
SSH keys, the private network's keys, Cloudflare's tokens, the state passphrase, the add-ons'
passwords, the recovery copy's key) and copies them where they are needed. `npx opscrew rotate`
replaces one everywhere, in the right order, without showing the old or the new value.

Only looking happens through a tool. **Rotating stays in the user's terminal**, because each
rotation is a plan the user approves by its hash. Never run it through a tool, never pass
`--approve`, `--confirm` or `--undo` on the user's behalf, and never ask for a value, a key or a
token in the chat.

## A lost or stolen computer or phone

Cut the device off first, then replace what it held. Rotating alone leaves its way in open. The user
runs these from another computer they trust, with `--env <name>` for each environment.

1. **If the lost one is the computer OpsCrew ran on,** the user first deletes, at each provider's own site,
   every token that computer had: the cloud provider's, Cloudflare's, GitHub's (and GitHub's sessions and
   SSH keys), a registrar's, Portainer's. Then they set OpsCrew up on another computer: make new tokens
   and set them there (`npx opscrew credentials set <NAME>`), clone the repository and run
   `npx opscrew secrets restore --key-file <age key file>`. When public SSH is closed and no other device is
   on the network, https://docs.opscrew.dev/public-ssh/ says how to get back in.
2. **Cut the device off the private network,** when `opscrew_status` lists it there:
   `npx opscrew vpn revoke <device> <service>` for each access it has, then
   `npx opscrew vpn remove <device>`. Removal is refused until every access is revoked. For Valkey, Redis and
   Dragonfly also run `npx opscrew provision` and let its deploy finish: the login ends then.
3. **Replace what the lost computer held,** when OpsCrew ran on it (a phone or a computer that was
   only a device holds nothing more, and step 2 is all):
   - `npx opscrew rotate deploy-key` first, when `opscrew_credentials` lists it: the key
     on that computer opens the server, where it could read every new password;
   - `npx opscrew rotate --all`: every service's password and the app's own secrets, in one plan; users
     are logged out. It then lists the rest, to rotate one by one;
   - `npx opscrew rotate <provider>`, `cloudflare`, `github` and the other tokens the list names, so that
     every copy OpsCrew made takes the new token from step 1;
   - `npx opscrew rotate recovery-key --key-out <file>` when the age key was on that computer. Commits
     from before stay readable with the old key, which is why the passwords are rotated too.
   For a repository on another Git host than GitHub, every credential the app has rotates.
   `deploy-key`, `registry-token` and the `storage-` names need Forgejo 16.0 or Gitea 1.26 there. What exists
   only with GitHub stops before any change: https://docs.opscrew.dev/credential-rotation/ lists it. A deploy that starts during such a rotation
   fails at the app's hold; the user runs it again afterwards.
4. **Check:** `opscrew_status` no longer lists the device, and `opscrew_credentials` shows the new dates.

## Looking: what can be rotated

- Call `opscrew_credentials` (read-only, with `app` and `environment` when the repository has
  several). Each credential has the name the command takes, how it rotates, when it was made or
  last rotated (or "since the first deploy"), and what else changes. Then come the user's own
  tokens with their expiry where the provider shows it.
- `opscrew_advise` names credentials older than the plan's `credentials.maxAgeDays` (a year by
  default) with the command that rotates each.
- Never claim a credential exists, or has an age, that the tool didn't list.

## Rotating one

The user runs `npx opscrew rotate <name>` (add `--env <name>`, and `--app <key>` for a further app).
Before they run it, say what the list says it costs:

- **seamless** (MySQL, Valkey, Redis, Dragonfly, Garage's key, the SSH keys, the state passphrase):
  nothing the app does fails;
- **a short swap** (PostgreSQL, MariaDB, MongoDB, Neo4j, RabbitMQ, Kafka, Redpanda, OpenSearch,
  Elasticsearch, ClickHouse, NATS): new connections the running app opens fail for up to about 30
  seconds, until its switch; open ones stay (NATS closes them and the clients reconnect);
- **a restart** (Meilisearch, Typesense's start key, Garage's RPC secret): the service is down for
  a few seconds; a new Meilisearch master key changes every API key made from it;
- **users logged out**: app secrets other than Laravel's `APP_KEY` and `CRON_SECRET`, Better
  Auth's secret included (its old value stays only to decrypt). The plan says so and the user
  types the app's name;
- **devices**: `network` and `device:<name>` write new WireGuard configurations to import (`--qr`
  draws each as a QR code); `grant:<device>/<service>` shows the device login's new password once.

Several services and the app's own secrets rotate together in one plan
(`npx opscrew rotate db cache app`); everything else on its own. Other names: `app` and
`app:<NAME>` (the app's own secrets, on every target, a site through its GitHub secrets and a
deploy; `npx opscrew rotate app --drop-previous` drops Laravel's or Better Auth's previous value
once no data encrypted with it remains, after the user types the app's name), `deploy-key`,
`check-key`, `preview-key` (GitHub and GitLab, which run previews), `preview-token` (GitHub's token at
the preview gate in the user's Portainer; terminal only), `access-token`, `edge-origin-token` (behind
Bunny.net or Gcore; one that stopped is finished on the computer that began it), `tunnel-token` (terminal only), `state-passphrase`,
`monitoring`, `portainer`, `beszel`, and `recovery-key` (`--key-out <file>` for the new age key;
never read that file).

**The user's own tokens:** each cloud provider's token (`opscrew rotate <provider>`),
`cloudflare`, `github`, `cloudflare-deploy`, `ghcr`, `ntfy`, `dnssrv-acme` (OpsCrew Managed DNS
behind Bunny.net or Gcore) and `registry-token` (Azure DevOps and Bitbucket: the container registry's
login, in `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN`; Forgejo and Gitea: their own registry's
token, in `OPSCREW_REGISTRY_TOKEN` alone). OpsCrew never makes them. The user
makes the new token at the provider and sets it in its variables (all of them, where a provider
needs several: `npx opscrew providers` lists each one's, and the provider's guide page says how
to make a new one), then runs `npx opscrew rotate <name>`. OpsCrew checks it, replaces every copy
it made and names the page where the user deletes the old one.

After a rotation OpsCrew records its date in `opscrew/credentials.yaml` (names and dates only) and
refreshes the recovery copy, both in the deploy pull request.

## When a rotation stops

Pass on what the error says. Running the same command again goes on from where it stopped. For
services, app secrets and device logins, `--undo` puts the old values back until they begin to be
dropped. The add-ons (`monitoring`, `beszel`) only go forward. Until the rotation completes,
the old values stay on the user's computer and the servers keep the old env files as `.previous`.
Earlier values a snapshot still needs stay in the generated values on the user's computer and,
encrypted, in the recovery copy (`history`).

A rotation is refused while a deploy, a move or a snapshot runs. On another computer, provision
stops when its values are older than the record and says to run `npx opscrew secrets restore`.

The user's guide is `docs/guide/credential-rotation.md` in the OpsCrew repository.
